package dev.qywork.android.browser

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext

/** 只由可信宿主设置资料身份。套接字线程等待各自的回执，不持有界面锁。 */
object BrowserHost {
    private var activity: Activity? = null
    private var root: FrameLayout? = null
    private var account: String? = null
    private var window: BrowserWindow? = null

    fun attach(activity: Activity, root: FrameLayout) {
        reset()
        this.activity = activity
        this.root = root
    }

    fun detach(activity: Activity) {
        if (this.activity !== activity) return
        reset()
        this.activity = null
        root = null
    }

    fun profile(accountKey: String?) {
        val key = accountKey?.takeIf { it.isNotBlank() }?.let(::profileName)
        fun update() {
            if (account == key) return
            reset()
            account = key
        }
        if (Looper.myLooper() == Looper.getMainLooper()) update()
        else runBlocking(Dispatchers.Main) { update() }
    }

    fun back(): Boolean = window?.panel?.back() == true

    fun answer(body: ByteArray): Pair<String, ByteArray> = runBlocking {
        withContext(Dispatchers.Main.immediate) {
            browserAnswer(body, window?.session ?: connect()?.session)
        }
    }

    private fun reset() {
        val previous = window
        window = null
        previous?.close()
    }

    private fun connect(): BrowserWindow? {
        val host = activity ?: return null
        val container = root ?: return null
        val name = account ?: return null
        if (host.isFinishing || host.isDestroyed || !BrowserUploadProvider.available(host)) return null
        return runCatching {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
            ) return null
            BrowserWindow(host, container, name) { source -> if (window === source) reset() }
                .also { window = it }
        }.getOrNull()
    }
}

/** ready 之前实际创建隔离 WebView；系统不支持独立资料时不得使用默认资料。 */
@SuppressLint("RequiresFeature")
internal class BrowserWindow(
    val activity: Activity,
    root: FrameLayout,
    private val name: String,
    private val disconnected: (BrowserWindow) -> Unit,
) {
    private val profile = ProfileStore.getInstance().getOrCreateProfile(name).apply {
        check(this.name == this@BrowserWindow.name)
        serviceWorkerController.serviceWorkerWebSettings.apply {
            allowContentAccess = false
            allowFileAccess = false
            blockNetworkLoads = true
        }
    }
    val cookies: CookieManager = profile.cookieManager
    private var spare: WebView? = isolatedView().apply {
        webViewClient = object : android.webkit.WebViewClient() {
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                disconnected(this@BrowserWindow)
                return true
            }
        }
    }
    val session = BrowserSession { area ->
        val view = spare ?: isolatedView()
        spare = null
        try {
            AndroidPage(area, view, this)
        } catch (error: Exception) {
            view.destroy()
            throw error
        }
    }
    val panel = BrowserPanel(activity, root, session)

    private fun isolatedView(): WebView {
        val view = WebView(activity)
        try {
            WebViewCompat.setProfile(view, name)
            check(WebViewCompat.getProfile(view).name == name)
            cookies.setAcceptThirdPartyCookies(view, false)
            WebViewCompat.addDocumentStartJavaScript(view, BrowserScript.start, setOf("*"))
            return view
        } catch (error: Exception) {
            view.destroy()
            throw error
        }
    }

    fun rendererGone() = disconnected(this)

    fun close() {
        session.close()
        spare?.destroy()
        spare = null
        panel.hide()
    }
}
