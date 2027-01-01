package dev.qywork.android.browser

import android.net.Uri
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import org.json.JSONObject

/** 选择器与下载监听器仅在本次原生触摸期间接收回调，不能由脚本直接请求文件。 */
internal class BrowserInput(private val page: AndroidPage, private val window: BrowserWindow) {
    private class Selection(
        val request: String,
        val document: String,
        val multiple: Boolean,
        val result: ValueCallback<Array<Uri>>,
    ) {
        val id = identifier()
    }

    private class Touch(val call: BrowserCall, val document: String, val url: HttpUrl?) {
        val download = CompletableDeferred<Long>()
        val chooser = CompletableDeferred<Selection>()
    }

    private val view = page.view
    private val transfer = BrowserTransfer(File(window.activity.filesDir.canonicalFile, "qywork/browser-transfer"))
    private var pending: Touch? = null
    private var selection: Selection? = null
    private val grants = mutableListOf<BrowserUploadProvider.Grant>()
    var dispatching = false
        private set

    private fun dismiss() {
        val chooser = selection
        selection = null
        chooser?.result?.onReceiveValue(null)
    }

    fun cancelChooser(request: String) {
        if (selection?.request == request) dismiss()
    }

    fun revoke() {
        pending = null
        dismiss()
        grants.forEach { it.close() }
        grants.clear()
    }

    fun choose(result: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
        val touch = pending
        dismiss()
        if (touch == null || touch.document != page.document || touch.call !== page.current || touch.call.op == "download" ||
            touch.chooser.isCompleted || params.mode !in setOf(FileChooserParams.MODE_OPEN, FileChooserParams.MODE_OPEN_MULTIPLE)
        ) {
            result.onReceiveValue(null)
            touch?.call?.stop("unsupported")
            return true
        }
        val chooser = Selection(touch.call.id, touch.document, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE, result)
        selection = chooser
        touch.chooser.complete(chooser)
        return true
    }

    fun downloadStarted(url: String, length: Long) {
        val touch = pending ?: return
        if (touch.call !== page.current || touch.call.op != "download" || touch.document != page.document) return
        if (touch.url != runCatching { external(url) }.getOrNull() || !touch.download.complete(length)) {
            touch.call.stop("download_blocked")
        }
    }

    private fun send(call: BrowserCall, x: Float, y: Float) {
        if (!view.isShown || !view.hasWindowFocus() || !view.hasFocus() ||
            !x.isFinite() || !y.isFinite() || x < 0 || y < 0 || x >= view.width || y >= view.height
        ) refuse("target_blocked")
        val down = SystemClock.uptimeMillis()
        call.sent = true
        dispatching = true
        try {
            for (type in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), type, x, y, 0)
                try {
                    event.source = InputDevice.SOURCE_TOUCHSCREEN
                    if (!view.dispatchTouchEvent(event)) refuse("unsupported")
                } finally {
                    event.recycle()
                }
            }
        } finally {
            dispatching = false
        }
    }

    private suspend fun tap(call: BrowserCall): Touch {
        dismiss()
        val data = call.input
        val x = data.getDouble("x")
        val y = data.getDouble("y")
        require(x.isFinite() && y.isFinite() && x >= 0 && y >= 0)
        if (!view.requestFocus()) refuse("target_blocked")
        val point = page.evaluate("arm($x,$y,'${call.op}')")
        if (!point.optBoolean("ok")) refuse("unsupported")
        val url = if (call.op == "download") {
            val source = external(view.url ?: refuse("stale_ref"))
            val link = external(point.getString("href"))
            if (link.host != source.host || link.port != source.port || link.scheme != source.scheme) refuse("download_blocked")
            link
        } else null
        val touch = Touch(call, data.id("documentId"), url)
        pending = touch
        send(call, point.getDouble("x").toFloat(), point.getDouble("y").toFloat())
        val receipt = withTimeoutOrNull(2_000L) {
            var state = page.evaluate("state()")
            while (!state.optBoolean("clicked")) {
                delay(25)
                state = page.evaluate("state()")
            }
            state
        } ?: refuse("unsupported")
        if (url != null && external(receipt.getString("href")) != url) refuse("download_blocked")
        if (receipt.optBoolean("file")) {
            val chooser = withTimeoutOrNull(2_000L) { touch.chooser.await() } ?: refuse("unsupported")
            if (selection !== chooser || chooser.multiple != receipt.optBoolean("multiple")) refuse("stale_ref")
        } else if (selection != null || call.op == "upload") refuse("unsupported")
        return touch
    }

    private suspend fun upload(call: BrowserCall): JSONObject {
        val data = call.input
        if (data.has("chooserId")) {
            require(!data.has("x") && !data.has("y"))
        } else tap(call)
        val chooser = selection ?: refuse("stale_ref")
        val batch = withContext(Dispatchers.IO) { transfer.uploads(data.getJSONArray("files"), chooser.multiple) }
        val state = page.evaluate("state()")
        if (selection !== chooser || chooser.document != page.document || !state.optBoolean("file") ||
            state.optBoolean("multiple") != chooser.multiple
        ) refuse("stale_ref")
        val retained = BrowserUploadProvider.retain(window.activity, batch)
        try {
            selection = null
            call.sent = true
            chooser.result.onReceiveValue(retained.map { it.uri }.toTypedArray())
            val sizes = withTimeoutOrNull(5_000L) {
                var actual = page.evaluate("state()").optJSONArray("sizes")
                while (actual == null) {
                    delay(25)
                    actual = page.evaluate("state()").optJSONArray("sizes")
                }
                actual
            } ?: refuse("target_blocked")
            if (sizes.length() != batch.size || batch.indices.any { sizes.getLong(it) != batch[it].bytes }) {
                refuse("target_blocked")
            }
            grants.addAll(retained)
        } catch (error: Exception) {
            retained.forEach { it.close() }
            throw error
        }
        return JSONObject().put("count", retained.size)
    }

    private suspend fun download(call: BrowserCall): JSONObject {
        val idle = call.input.getLong("idleMs")
        require(idle in 1..Int.MAX_VALUE.toLong())
        val id = call.input.id("downloadId")
        withContext(Dispatchers.IO) { transfer.checkDownload(id) }
        val (url, length) = withTimeoutOrNull(idle) {
            val touch = tap(call)
            val url = touch.url ?: refuse("download_blocked")
            url to touch.download.await()
        } ?: refuse("download_blocked")
        pending = null
        val cookie = window.cookies.getCookie(url.toString())
        return transfer.download(id, url, cookie, view.settings.userAgentString, idle, length)
    }

    suspend fun execute(call: BrowserCall): JSONObject {
        if (call.op == "upload" && call.input.has("chooserId") && call.input.id("chooserId") != selection?.id) {
            refuse("stale_ref")
        }
        try {
            return when (call.op) {
                "upload" -> upload(call)
                "download" -> download(call)
                else -> {
                    tap(call)
                    val chooser = selection ?: return JSONObject()
                    JSONObject().put("chooserId", chooser.id).put("multiple", chooser.multiple)
                }
            }
        } catch (error: Exception) {
            dismiss()
            throw error
        } finally {
            pending = null
        }
    }
}
