package dev.qywork.android.browser

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Message
import android.security.NetworkSecurityPolicy
import android.view.MotionEvent
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import kotlinx.coroutines.CompletableDeferred
import org.json.JSONObject

/** 外站只能在绑定资料的任务页内导航，不转发到应用界面、系统浏览器或其他应用。 */
@SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
internal class AndroidPage(area: Area, val view: WebView, private val window: BrowserWindow) : BrowserPage(area) {
    private var loading: CompletableDeferred<Unit>? = null
    private var started: String? = null
    private var historyTarget: String? = null
    private val input = BrowserInput(this, window)

    init {
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
        }
        view.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        view.isSaveEnabled = false
        view.webViewClient = Client()
        view.webChromeClient = Chrome()
        view.setOnTouchListener { _, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN && !input.dispatching) takeOver()
            false
        }
        view.setOnKeyListener { _, _, _ -> takeOver(); false }
        view.setDownloadListener { url, _, _, _, length -> input.downloadStarted(url, length) }
    }

    override fun present() = window.panel.show(this)
    override fun changed() = window.panel.update(this)
    override fun revoke() = input.revoke()

    override fun cancel(who: Owner, request: String) {
        super.cancel(who, request)
        if (owner == who) input.cancelChooser(request)
    }

    override fun destroy() {
        window.panel.remove(this)
        view.destroy()
    }

    private fun allowed(raw: String): Boolean = runCatching {
        val url = external(raw)
        url.isHttps || NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(url.host)
    }.getOrDefault(false)

    private fun failure(reason: String) {
        started = null
        historyTarget = null
        leaving()
        loading?.completeExceptionally(Refusal(reason))
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (allowed(request.url.toString())) return false
            if (request.isForMainFrame) failure("unsupported")
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val raw = request.url.toString()
            if (allowed(raw) && runCatching { ExternalDns.lookup(external(raw).host) }.isSuccess) return null
            if (request.isForMainFrame) view.post { if (!closed && started == raw) failure("unsupported") }
            return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()))
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (closed) return
            leaving()
            if (!allowed(url)) {
                view.stopLoading()
                failure("unsupported")
                return
            }
            historyTarget = null
            started = url
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (closed || started == null || url != view.url || !allowed(url)) return
            started = null
            committed()
            loading?.complete(Unit)
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            if (!closed && started == null && !isReload && (document != null || url == historyTarget) &&
                url == view.url && allowed(url)
            ) {
                historyTarget = null
                committed()
                loading?.complete(Unit)
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!closed && request.isForMainFrame) failure("target_blocked")
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
            if (!closed && request.isForMainFrame) failure("target_blocked")
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (!closed && error.url == started) failure("target_blocked")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (!closed) window.rendererGone()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            result: android.webkit.ValueCallback<Array<android.net.Uri>>,
            params: FileChooserParams,
        ): Boolean = input.choose(result, params)

        override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, message: Message): Boolean {
            current?.stop("unsupported")
            return false
        }
    }

    private suspend fun navigate(call: BrowserCall) {
        val command = call.input
        val action = if (call.op == "navigate") command.getString("action") else "goto"
        var target: String? = null
        val navigate: () -> Unit = when (action) {
            "goto" -> {
                val address = external(command.getString("url")).toString()
                if (!allowed(address)) refuse("unsupported")
                target = address
                val load: () -> Unit = { view.loadUrl(address) }
                load
            }
            "back", "forward" -> {
                val offset = if (action == "back") -1 else 1
                if (!view.canGoBackOrForward(offset)) refuse("target_blocked")
                val history = view.copyBackForwardList()
                target = history.getItemAtIndex(history.currentIndex + offset).url
                if (!allowed(target)) refuse("unsupported")
                val go: () -> Unit = { view.goBackOrForward(offset) }
                go
            }
            "reload" -> view::reload
            else -> refuse("invalid_argument")
        }
        leaving()
        started = null
        historyTarget = target?.takeIf { it.substringBefore('#') == view.url?.substringBefore('#') }
        val pending = CompletableDeferred<Unit>()
        loading = pending
        try {
            call.sent = true
            navigate()
            pending.await()
        } finally {
            if (!pending.isCompleted && !closed) {
                started = null
                historyTarget = null
                view.stopLoading()
            }
            loading = null
        }
    }

    suspend fun evaluate(expression: String): JSONObject {
        val generation = document ?: refuse("stale_ref")
        val data = BrowserScript.evaluate(view, expression)
        if (document != generation || closed) refuse("stale_ref")
        if (data.optBoolean("private")) {
            takeOver(login = true)
            refuse("browser_login_required")
        }
        return data
    }

    override suspend fun perform(call: BrowserCall): JSONObject {
        when (call.op) {
            "open", "navigate", "show" -> navigate(call)
            "page" -> {
                val script = call.input.opt("script") as? String ?: refuse("invalid_argument")
                call.sent = true
                val result = evaluate("result(()=>($script))")
                metadata(view.url.orEmpty(), view.title.orEmpty())
                return JSONObject().put("documentId", document).put("result", result)
            }
            "tap", "upload", "download" -> {
                present()
                return input.execute(call)
            }
        }
        if (!manual && document != null) {
            evaluate("inspect()")
            metadata(view.url.orEmpty(), view.title.orEmpty())
        }
        return JSONObject()
    }
}
