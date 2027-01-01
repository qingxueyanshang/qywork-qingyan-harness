package dev.qywork.android.render

import android.annotation.SuppressLint
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** 随包的 render.html 是唯一文档。只让原渲染器直接提交 POST，WebView 拦截器不提供 POST 正文。 */
internal class RenderWindow(
    private val root: FrameLayout,
    private val session: RenderSession,
    private val failed: (String) -> Unit,
) : WebViewClient() {
    private val client = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .retryOnConnectionFailure(false)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private var page: WebView? = null

    @SuppressLint("RequiresFeature", "SetJavaScriptEnabled")
    fun start() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) throw IOException("系统 WebView 不支持隔离渲染")
        val profile = ProfileStore.getInstance().getOrCreateProfile(PROFILE)
        profile.serviceWorkerController.serviceWorkerWebSettings.apply {
            allowContentAccess = false
            allowFileAccess = false
            blockNetworkLoads = true
        }
        val view = WebView(root.context)
        page = view
        WebViewCompat.setProfile(view, PROFILE)
        check(WebViewCompat.getProfile(view).name == PROFILE)
        profile.cookieManager.setAcceptThirdPartyCookies(view, false)
        view.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            javaScriptEnabled = true
        }
        view.webViewClient = this
        view.isFocusable = false
        view.isFocusableInTouchMode = false
        view.isSaveEnabled = false
        view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        view.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        view.alpha = 0f
        WebViewCompat.addDocumentStartJavaScript(view, session.grant.script(session.entry), setOf(session.origin))
        root.addView(view, 0, FrameLayout.LayoutParams(1, 1))
        view.loadUrl(session.entry)
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
        !request.isForMainFrame || request.url.toString() != session.entry || request.method != "GET"

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url.toString()
        val authorization = request.requestHeaders.entries.firstOrNull { it.key.equals("Authorization", true) }?.value
        val route = session.route(request.method, url, request.isForMainFrame, authorization) ?: return denied()
        return when (route) {
            RenderRoute.PAGE, RenderRoute.DONE, RenderRoute.FAIL -> null
            else -> try {
                read(route, url)
            } catch (_: IOException) {
                view.post { if (page === view) failed("无法读取本机渲染资源") }
                denied()
            }
        }
    }

    private fun read(route: RenderRoute, url: String): WebResourceResponse {
        val request = Request.Builder().url(url)
        if (route != RenderRoute.ASSET && route != RenderRoute.ENTRY) {
            request.header("Authorization", session.grant.bearer)
        }
        val response = client.newCall(request.build()).execute()
        val code = response.code
        val body = response.body
        if (body == null || code in 300..399 || code == 401 || code == 403 || !session.live()) {
            response.close()
            throw IOException("渲染请求失效")
        }
        val headers = mutableMapOf("Cache-Control" to "no-store", "Referrer-Policy" to "no-referrer")
        val mime = response.header("Content-Type")?.substringBefore(';') ?: "application/octet-stream"
        val data = when (route) {
            RenderRoute.ENTRY -> {
                val html = response.use { body.bytes() }
                if (code != 200 || mime != "text/html" || !ENTRY_SCRIPT.containsMatchIn(html.toString(Charsets.UTF_8))) {
                    throw IOException("本机服务未提供渲染页面")
                }
                val origin = session.origin
                headers["Content-Security-Policy"] = "default-src 'none'; base-uri 'none'; form-action 'none'; " +
                    "frame-ancestors 'none'; script-src $origin/assets/ 'wasm-unsafe-eval'; " +
                    "connect-src $origin/api/render/ $origin/api/fonts $origin/api/fonts/ $origin/assets/; " +
                    "style-src $origin/assets/ 'unsafe-inline'; img-src blob: data:; font-src blob: data: $origin/assets/"
                ByteArrayInputStream(html)
            }
            RenderRoute.NEXT -> {
                val bytes = response.use { body.bytes() }
                if (!session.receive(code, bytes.toString(Charsets.UTF_8))) throw IOException("领取渲染任务失败")
                ByteArrayInputStream(bytes)
            }
            else -> {
                if (route == RenderRoute.FILE && code == 410) session.gone(url)
                // WebView 消费完毕后关闭流；文档与字体不在宿主中复制整份字节。
                body.byteStream()
            }
        }
        return WebResourceResponse(mime, null, code, response.message.ifBlank { "Response" }, headers, data)
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
        if (page !== view) return
        if (request.isForMainFrame || response.statusCode == 401 || request.url.path?.startsWith("/assets/") == true ||
            (response.statusCode == 403 && request.url.path?.startsWith("/api/") == true && session.ready())
        ) failed("本机渲染请求被拒绝（HTTP ${response.statusCode}）")
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (page === view && request.isForMainFrame) failed("本机渲染页面加载失败")
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (page === view) failed("文档渲染进程已退出")
        return true
    }

    fun close(reason: String) {
        val job = session.close()
        client.dispatcher.cancelAll()
        val view = page
        page = null
        if (view != null) {
            root.removeView(view)
            view.destroy()
        }
        if (job == null || !session.grant.valid()) return
        val request = Request.Builder().url("${session.origin}/api/render/fail?job=$job")
            .header("Authorization", session.grant.bearer).post(reason.toByteArray().toRequestBody()).build()
        client.newCall(request).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) = response.close()
            override fun onFailure(call: Call, e: IOException) {
                android.util.Log.w("QyWork", "渲染窗口关闭，无法通知本机队列")
            }
        })
    }

    private companion object {
        const val PROFILE = "qywork-render"
        val ENTRY_SCRIPT = Regex("""<script\b[^>]*\bsrc="/assets/render-[\w-]+\.js"""")
        fun denied() = WebResourceResponse(
            "text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()),
        )
    }
}
