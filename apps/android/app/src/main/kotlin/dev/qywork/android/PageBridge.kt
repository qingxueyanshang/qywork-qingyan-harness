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
import java.net.URI
import java.net.URISyntaxException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.json.JSONException
import org.json.JSONObject

/**
 * 页面与宿主之间的接口，协议见 `assets/host.js`。
 *
 * 只对当前本机服务的来源开放，并只处理主框架的消息：预览中的网页与插件界面位于子框架，不得使用宿主能力。
 */
internal class PageBridge(
    private val scope: CoroutineScope,
    private val saver: FileSaver,
    private val updater: Updater,
    private val voice: PhoneVoice,
    private val actions: SystemActions,
    private val pickTree: suspend () -> JSONObject?,
    private val onSurface: (Int) -> Unit,
) {
    @SuppressLint("RequiresFeature") // 由 `supported` 在创建 WebView 之前统一检查。
    fun attach(view: WebView, script: String, origin: String) {
        val rules = setOf(origin)
        VideoCodecHost.attach(view, origin)
        WebViewCompat.addWebMessageListener(view, OBJECT, rules) { _, message, source, mainFrame, reply ->
            if (view.isAttachedToWindow && mainFrame && source == Uri.parse(origin)) handle(message, reply)
        }
        WebViewCompat.addDocumentStartJavaScript(view, script, rules)
    }

    @SuppressLint("RequiresFeature")
    private fun handle(message: WebMessageCompat, reply: JavaScriptReplyProxy) {
        val request = try {
            JSONObject(message.data ?: return)
        } catch (_: JSONException) {
            return
        }
        val id = request.opt("id") as? Number ?: return
        if (request.optString("method") == "voice") {
            voice.handle(request) { reply.postMessage(it) }
            return
        }
        val answer = JSONObject().put("id", id)
        scope.launch {
            try {
                answer.put("value", run(request) ?: JSONObject.NULL)
            } catch (error: IOException) {
                answer.put("error", error.message ?: "操作失败")
            } catch (_: JSONException) {
                answer.put("error", "宿主请求参数无效")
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
            "system.action" -> return actions.run(SystemAction.parse(request.getJSONObject("command")), voice::handoff)
            "system.revoke" -> return actions.revoke(request.opt("requestId") as? String ?: return false)
            "realtime.reset" -> {
                actions.revoke()
                voice.reset()
            }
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

/** 每次授权只对应一个动作。交给系统后无法证明外部应用是否处理，撤销不得报告未执行。 */
internal class SystemAction private constructor(val id: String, val kind: String, val value: String) {
    private val result = CompletableDeferred<String>()
    private val approval = CompletableDeferred<Unit>()
    private enum class Phase { CONFIRM, PICKING, RETURNED, DISPATCHED }
    private var phase = Phase.CONFIRM
    val active get() = !result.isCompleted
    val prompt get() = when (kind) {
        "open" -> "打开链接？\n\n$value"
        "shareText" -> "分享以下文字？\n\n$value"
        else -> "选择文件并分享？"
    }

    /** 只有本次确认界面的原生按钮可以授予许可。 */
    fun approve() = active && approval.complete(Unit)

    suspend fun awaitApproval() = approval.await()

    fun beginPicker(): Boolean {
        if (!active || !approval.isCompleted || kind != "shareFile" || phase != Phase.CONFIRM) return false
        phase = Phase.PICKING
        return true
    }

    fun pickerReturned(): Boolean {
        if (!active || phase != Phase.PICKING) return false
        phase = Phase.RETURNED
        return true
    }

    /** 选择文件和已交给系统的动作都会正常遮住主窗口；其余失焦不得在回到前台时补发。 */
    fun loseForeground() {
        if (phase == Phase.CONFIRM || phase == Phase.RETURNED) revoke(id)
    }

    fun dispatch(launch: () -> Unit) {
        val required = if (kind == "shareFile") Phase.RETURNED else Phase.CONFIRM
        if (!active || !approval.isCompleted || phase != required) return
        phase = Phase.DISPATCHED
        launch()
    }

    fun revoke(requestId: String): Boolean =
        requestId == id && result.complete(if (phase == Phase.DISPATCHED) "unknown" else "revoked")

    fun finish(status: String) = result.complete(status)

    suspend fun reply(): JSONObject = JSONObject().put("requestId", id).put("status", result.await())

    companion object {
        /** 不接受网页提供的 Intent、组件、文件地址或授权标志。 */
        fun parse(command: JSONObject): SystemAction {
            val id = command.opt("requestId") as? String
            if (id.isNullOrBlank()) throw IOException("缺少系统操作编号")
            val action = command.opt("action") as? String ?: throw IOException("缺少系统操作")
            val field = when (action) {
                "open" -> "url"
                "shareText" -> "text"
                "shareFile" -> null
                else -> throw IOException("不支持此系统操作")
            }
            if (command.keys().asSequence().any { it != "requestId" && it != "action" && it != field }) {
                throw IOException("系统操作包含无效参数")
            }
            val value = if (field == null) "" else (command.opt(field) as? String)?.takeIf { it.isNotBlank() }
                ?: throw IOException("缺少系统操作内容")
            if (action == "open" && !allowedLink(value)) throw IOException("不支持此链接")
            return SystemAction(id, action, value)
        }

        private fun allowedLink(value: String): Boolean {
            val uri = try {
                URI(value)
            } catch (_: URISyntaxException) {
                return false
            }
            return when (uri.scheme) {
                "https" -> {
                    val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
                    uri.rawUserInfo == null && host != "localhost" && !host.endsWith(".localhost") &&
                        !host.startsWith("127.") && host != "[::1]" && host != "0.0.0.0"
                }
                "geo" -> uri.isOpaque && uri.rawSchemeSpecificPart.substringBefore('?')
                    .matches(Regex("-?\\d+(?:\\.\\d+)?,-?\\d+(?:\\.\\d+)?"))
                else -> false
            }
        }
    }
}
