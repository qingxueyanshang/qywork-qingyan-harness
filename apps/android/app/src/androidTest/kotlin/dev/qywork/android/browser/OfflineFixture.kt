package dev.qywork.android.browser

import android.graphics.Bitmap
import android.view.MotionEvent
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import androidx.test.platform.app.InstrumentationRegistry

/** 仅替换测试页的网络响应。提交、导航失败和进程退出仍由任务页的客户端处理。 */
internal class OfflineFixture(private val client: WebViewClient) : WebViewClient() {
    private val bytes = InstrumentationRegistry.getInstrumentation().context.assets
        .open("browser/fixture.html").use { it.readBytes() }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
        val serve = request.isForMainFrame && request.method == "GET" && request.url.toString() == URL
        return WebResourceResponse(
            if (serve) "text/html" else "text/plain",
            "utf-8",
            if (serve) 200 else 403,
            if (serve) "OK" else "Forbidden",
            mapOf("Cache-Control" to "no-store"),
            (if (serve) bytes else byteArrayOf()).inputStream(),
        )
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
        request.url.toString() != URL || client.shouldOverrideUrlLoading(view, request)

    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = client.onPageStarted(view, url, favicon)

    override fun onPageCommitVisible(view: WebView, url: String) = client.onPageCommitVisible(view, url)

    override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) =
        client.doUpdateVisitedHistory(view, url, isReload)

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) =
        client.onReceivedError(view, request, error)

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) =
        client.onReceivedHttpError(view, request, error)

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail) = client.onRenderProcessGone(view, detail)

    companion object {
        const val URL = "https://example.org/"

        fun handBack(root: View) {
            val matches = arrayListOf<View>()
            root.findViewsWithText(matches, "交还", View.FIND_VIEWS_WITH_TEXT)
            check(matches.filterIsInstance<Button>().single().performClick())
        }

        /** 触摸后立即取消手势，接管不应依赖站点点击回调。 */
        fun touch(view: WebView) {
            val time = android.os.SystemClock.uptimeMillis()
            for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_CANCEL)) {
                val event = MotionEvent.obtain(time, time, action, 1f, 1f, 0)
                try {
                    view.dispatchTouchEvent(event)
                } finally {
                    event.recycle()
                }
            }
        }
    }
}
