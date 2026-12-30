package dev.qywork.android

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Message
import android.util.Log
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/** 顶层导航的去向。 */
enum class Navigation { PAGE, EXTERNAL, BLOCKED }

object PagePolicy {
    private val EXTERNAL_SCHEMES = setOf("http", "https", "mailto", "tel")

    /**
     * WebView 的顶层页面只能是本机服务的界面入口。同一来源的其他地址带有本机令牌，既不替换界面，也不交给浏览器；
     * 其他网址交给系统处理。`intent:` 等协议可指定任意组件，一律拒绝。
     */
    fun decide(target: String, origin: String): Navigation {
        val uri = Uri.parse(target)
        val scheme = uri.scheme?.lowercase()
        val own = Uri.parse(origin)
        return when {
            scheme == own.scheme && uri.encodedAuthority == own.encodedAuthority ->
                if (uri.path.isNullOrEmpty() || uri.path == "/") Navigation.PAGE else Navigation.BLOCKED
            scheme !in EXTERNAL_SCHEMES -> Navigation.BLOCKED
            uri.host == "127.0.0.1" || uri.host == "localhost" -> Navigation.BLOCKED
            else -> Navigation.EXTERNAL
        }
    }
}

/** 创建只用于本机界面的 WebView。 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
class PageView(
    context: Context,
    private val origin: String,
    private val listener: Listener,
) : WebView(context) {
    interface Listener {
        fun onPageStarted()

        fun onPageVisible()

        fun onChooseFiles(accept: Array<String>, multiple: Boolean, result: ValueCallback<Array<Uri>>)

        fun onDownload(url: String, name: String, mime: String?)

        fun onRendererGone()
    }

    init {
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            // 新窗口请求交给 onCreateWindow 判定；关闭时 target=_blank 的地址会替换界面。
            setSupportMultipleWindows(true)
        }
        overScrollMode = View.OVER_SCROLL_NEVER
        setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webViewClient = Client()
        webChromeClient = Chrome()
        setDownloadListener { url, _, disposition, mime, _ ->
            val uri = Uri.parse(url)
            if (uri.scheme == "http" || uri.scheme == "https") {
                listener.onDownload(url, FileNames.ofDownload(disposition, uri.path ?: ""), mime)
            }
        }
    }

    private fun openExternal(target: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target))
            .addCategory(Intent.CATEGORY_BROWSABLE)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Log.w(Host.TAG, "没有可打开该链接的应用")
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            val target = request.url.toString()
            return when (PagePolicy.decide(target, origin)) {
                Navigation.PAGE -> false
                Navigation.BLOCKED -> true
                Navigation.EXTERNAL -> {
                    if (request.hasGesture()) openExternal(target)
                    true
                }
            }
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) =
            listener.onPageStarted()

        override fun onPageCommitVisible(view: WebView, url: String) = listener.onPageVisible()

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(Host.TAG, "页面进程已退出 crashed=${detail.didCrash()}")
            listener.onRendererGone()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            result: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            listener.onChooseFiles(
                params.acceptTypes,
                params.mode == FileChooserParams.MODE_OPEN_MULTIPLE,
                result,
            )
            return true
        }

        /** 新窗口的地址只有在建立子窗口后才能取得，因此用一个不显示的 WebView 接收后销毁。 */
        override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, message: Message): Boolean {
            if (!gesture) return false
            val probe = WebView(view.context)
            probe.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(child: WebView, request: WebResourceRequest): Boolean {
                    val target = request.url.toString()
                    if (PagePolicy.decide(target, origin) == Navigation.EXTERNAL) openExternal(target)
                    child.post { child.destroy() }
                    return true
                }
            }
            (message.obj as WebViewTransport).webView = probe
            message.sendToTarget()
            return true
        }
    }
}
