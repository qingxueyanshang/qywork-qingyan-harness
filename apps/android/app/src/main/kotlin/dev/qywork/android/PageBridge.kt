package dev.qywork.android

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.util.Base64
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 页面与宿主之间的接口，协议见 `assets/host.js`。
 *
 * 只对当前本机服务的来源开放，并只处理主框架的消息：预览中的网页与插件界面位于子框架，不得使用宿主能力。
 */
class PageBridge(
    private val scope: CoroutineScope,
    private val saver: FileSaver,
    private val updater: Updater,
    private val pickTree: suspend () -> JSONObject?,
    private val onSurface: (Int) -> Unit,
) {
    @SuppressLint("RequiresFeature") // 由 `supported` 在创建 WebView 之前统一检查。
    fun attach(view: WebView, script: String, origin: String) {
        val rules = setOf(origin)
        WebViewCompat.addWebMessageListener(view, OBJECT, rules) { _, message, source, mainFrame, reply ->
            if (mainFrame && source == Uri.parse(origin)) handle(message, reply)
        }
        WebViewCompat.addDocumentStartJavaScript(view, script, rules)
    }

    @SuppressLint("RequiresFeature")
    private fun handle(message: WebMessageCompat, reply: JavaScriptReplyProxy) {
        val request = JSONObject(message.data ?: return)
        val answer = JSONObject().put("id", request.getInt("id"))
        scope.launch {
            try {
                answer.put("value", run(request) ?: JSONObject.NULL)
            } catch (error: IOException) {
                answer.put("error", error.message ?: "操作失败")
            }
            reply.postMessage(answer.toString())
        }
    }

    private suspend fun run(request: JSONObject): Any? {
        when (val method = request.getString("method")) {
            "save.open" -> return saver.open(
                request.getString("name"),
                request.optString("mime").ifEmpty { null },
                request.optBoolean("notify"),
            )
            "save.write" ->
                saver.write(request.getInt("file"), Base64.decode(request.getString("data"), Base64.DEFAULT))
            "save.close" -> saver.close(request.getInt("file"))
            "save.abort" -> saver.abort(request.getInt("file"))
            "save.url" -> {
                val url = request.getString("url")
                val name = request.getString("name").ifEmpty { FileNames.ofDownload(null, Uri.parse(url).path ?: "") }
                saver.download(url, name, null)
            }
            "tree.pick" -> return pickTree()
            "update" -> return updater.act(request.getString("action"))
            "surface" -> surfaceColor(request.getString("color"))?.let(onSurface)
            else -> throw IOException("未知的宿主方法：$method")
        }
        return null
    }

    companion object {
        private const val OBJECT = "__qyworkHost"

        /** 系统 WebView 版本过旧时缺少的能力没有替代做法，页面不能安全加载。 */
        fun supported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

        /** 解析计算样式中的 `rgb()` / `rgba()`。透明或其他写法返回 `null`。 */
        fun surfaceColor(css: String): Int? {
            val parts = Regex("^rgba?\\(([^)]+)\\)$").find(css)?.groupValues?.get(1)
                ?.split(',')?.map { it.trim().toFloatOrNull() ?: return null } ?: return null
            if (parts.size < 3 || parts.getOrElse(3) { 1f } < 1f) return null
            return Color.rgb(parts[0].toInt(), parts[1].toInt(), parts[2].toInt())
        }
    }
}
