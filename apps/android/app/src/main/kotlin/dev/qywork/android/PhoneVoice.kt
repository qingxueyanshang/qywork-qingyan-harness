package dev.qywork.android

import android.Manifest
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioManager
import android.os.Build
import android.util.Base64
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import org.json.JSONObject

/** 仅由本机主框架请求；启用录音必须由原生按钮确认。接管和静音不依赖页面线程。 */
class PhoneVoice(private val activity: ComponentActivity, private val onTakeOver: () -> Unit = {}) {
    val screen = PhoneScreen(activity)
    private val speech by lazy { PhoneSpeech(activity.applicationContext) }
    private var dialog: AlertDialog? = null
    private var controls: LinearLayout? = null
    private var selected: PhoneSession? = null
    private var emit: ((String, String?, String?) -> Unit)? = null
    private var sharing: String? = null
    private var permitted = false
    private var callAvailable = false
    private var closed = false
    private var listening = false
    private var finishing = false
    private var permissionPending: PhoneSession? = null
    private val permission = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val ticket = permissionPending
        permissionPending = null
        if (ticket != null && selected === ticket) {
            if (!granted) finish("麦克风不可用") else confirm(ticket)
        }
    }

    private fun visible() = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        !activity.isFinishing && !activity.isDestroyed && !activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    private fun canRecord() = visible() && hasMicrophone() &&
        !activity.getSystemService(AudioManager::class.java).isMicrophoneMute &&
        (activity.hasWindowFocus() || dialog?.window?.decorView?.hasWindowFocus() == true)

    private fun hasMicrophone() = activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    fun handle(request: JSONObject, respond: (String) -> Unit) {
        val answer = JSONObject().put("id", request.opt("id"))
        fun ok(result: Any = true) = respond(answer.put("value", result).toString())
        fun fail(message: String) = respond(answer.put("error", message).toString())
        val id = request.optString("session")
        val op = request.optString("op")
        val text = request.optString("text")
        val utterance = request.optString("utterance")
        val event = { kind: String, content: String?, phrase: String? ->
            val body = JSONObject().put("session", id).put("kind", kind).put("text", content).put("utterance", phrase)
            respond(JSONObject().put("voice", body).toString())
        }
        if (closed) return fail("页面已关闭")
        if (op == "capabilities") {
            speech.probe { available, call ->
                permitted = available
                callAvailable = call
                ok(JSONObject().put("dictation", available).put("call", call).put("screen", screen.available))
            }
            return
        }
        if (id.isBlank()) return fail("缺少交互标识")
        val live = selected
        if (op == "endScreen") {
            if (sharing == id) screen.stop()
            return ok()
        }
        if (op == "abort") {
            if (live?.id == id) finish()
            return ok()
        }
        if (op == "start" || op == "screen") {
            if (!visible()) return fail("请在应用前台操作")
            if (live != null || sharing != null || permissionPending != null) return fail("已有授权请求")
            if (!activity.hasWindowFocus()) return fail("应用未获得焦点")
            val target = (request.opt("target") as? String)?.trim().orEmpty()
            if (target.isEmpty()) return fail("未选择会话")
            if (op == "screen") {
                if (!screen.available) return fail("系统不支持屏幕共享")
                sharing = id
                val bar = makeBar("仅查看 · $target")
                val capture = bar.button("取一帧") {
                    val jpeg = screen.snapshot()
                    if (jpeg != null && sharing == id) {
                        event("frame", Base64.encodeToString(jpeg, Base64.NO_WRAP), null)
                        screen.stop()
                    } else {
                        android.widget.Toast.makeText(activity, "尚未取得共享画面", android.widget.Toast.LENGTH_SHORT).show()
                    }
                }
                capture.isEnabled = false
                bar.button("结束共享") { if (sharing == id) screen.stop() }
                screen.start(target, { ready -> capture.isEnabled = ready }) { error ->
                    if (sharing == id) {
                        sharing = null
                        removeBar()
                        event("screenEnded", error, null)
                    }
                }
                return ok()
            }
            val mode = request.optString("mode")
            if (!permitted || mode !in setOf("dictation", "call") || (mode == "call" && !callAvailable)) {
                return fail("本机语音不可用")
            }
            val next = PhoneSession(id, mode == "call")
            selected = next
            emit = event
            label = target
            confirm(next)
            return ok()
        }
        if (live == null || id != live.id || !listening) return fail("本次语音已结束")
        if (!canRecord()) {
            finish("音频已中断")
            return fail("本次语音已结束")
        }
        when (op) {
            "stop" -> if (!live.call && !finishing) {
                finishing = true
                speech.finishInput()
            }
            "interrupt" -> {
                if (!live.call) return ok(false)
                live.interruptPlayback()
                speech.stopSpeaking()
            }
            "claim" -> return ok(live.claim(utterance, text))
            "speak" -> {
                if (!live.beginPlayback(utterance, text)) return ok(false)
                if (!speech.speak(utterance, text)) return fail("本机播报失败")
            }
            else -> return fail("未知的语音操作")
        }
        ok()
    }

    private var label = ""

    private fun confirm(session: PhoneSession) {
        if (selected !== session) return
        if (activity.isFinishing || activity.isDestroyed || activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked) return finish()
        dialog = AlertDialog.Builder(activity)
            .setTitle(if (session.call) "开始通话并发送最终语句？" else "开始语音输入？")
            .setMessage(label)
            .setNegativeButton("取消") { _, _ -> if (selected === session) finish() }
            .setOnCancelListener { if (selected === session) finish() }
            .setPositiveButton("开始") { _, _ ->
                if (selected !== session) return@setPositiveButton
                if (!visible()) {
                    finish()
                } else if (!hasMicrophone()) {
                    permissionPending = session
                    permission.launch(Manifest.permission.RECORD_AUDIO)
                } else {
                    open(session)
                }
            }.show().also { it.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true }
    }

    private fun open(session: PhoneSession) {
        val bar = makeBar(label)
        if (session.call) {
            bar.button("静音") { button ->
                if (selected !== session) return@button
                session.mute(!session.muted)
                speech.release()
                button.text = if (session.muted) "开麦" else "静音"
                emit?.invoke("muted", session.muted.toString(), null)
                if (!session.muted) listen(session)
            }
            bar.button("接管") { if (selected === session) takeOver() }
            bar.button("结束") { if (selected === session) finish() }
        } else {
            bar.button("取消听写") { if (selected === session) finish() }
        }
        listening = true
        emit?.invoke("ready", null, null)
        listen(session)
    }

    private fun listen(session: PhoneSession) {
        if (selected !== session || session.muted || !session.active || finishing) return
        if (!canRecord() || Build.VERSION.SDK_INT < 33) return finish("麦克风不可用")
        val ticket = session.listen()
        if (!speech.acquire { if (selected === session) finish("音频已中断") }) return finish("无法取得音频焦点")
        var interrupted = false
        fun interrupt() {
            if (!interrupted && session.call && session.accepts(ticket)) {
                interrupted = true
                session.interruptPlayback()
                speech.stopSpeaking()
                emit?.invoke("barge", null, null)
            }
        }
        speech.start(::interrupt, { text, final ->
            if (session.accepts(ticket)) {
                if (!canRecord()) {
                    finish()
                } else if (!final) {
                    if (text.isNotBlank()) interrupt()
                    emit?.invoke("partial", text, null)
                } else {
                    if (text.isNotBlank()) interrupt()
                    speech.cancelInput()
                    when (val result = session.finish(ticket, text)) {
                        PhoneSession.Result.TakeOver -> takeOver()
                        PhoneSession.Result.Ignore -> if (!session.call) finish("未检测到语音输入")
                        is PhoneSession.Result.Text -> {
                            emit?.invoke("final", result.value, result.utterance)
                            if (!session.call) finish()
                        }
                    }
                    if (selected === session && session.call) activity.window.decorView.post {
                        if (session.accepts(ticket + 1)) listen(session)
                    }
                }
            }
        }, { reason -> if (session.accepts(ticket)) finish(reason) })
    }

    private fun makeBar(target: String): LinearLayout {
        removeBar()
        val bar = LinearLayout(activity)
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setBackgroundColor(Color.rgb(32, 35, 42))
        bar.addView(TextView(activity).apply {
            setTextColor(Color.WHITE)
            text = target
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        ViewCompat.setOnApplyWindowInsetsListener(bar) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, 0)
            insets
        }
        activity.addContentView(bar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        controls = bar
        return bar
    }

    private fun LinearLayout.button(title: String, click: (Button) -> Unit): Button =
        Button(activity).apply {
            text = title
            filterTouchesWhenObscured = true
            setOnClickListener { click(this) }
        }.also { addView(it) }

    private fun removeBar() {
        controls?.let { (it.parent as? ViewGroup)?.removeView(it) }
        controls = null
    }

    /** 本人已在原生确认页批准这一次系统操作。先关麦，不把打开选择器当成用户接管。 */
    internal fun handoff() = finish(handoff = true)

    private fun finish(error: String? = null, handoff: Boolean = false) {
        val session = selected ?: return
        val revokeActions = listening && session.call && !handoff
        session.revoke()
        selected = null
        listening = false
        finishing = false
        dialog?.dismiss()
        dialog = null
        label = ""
        speech.release()
        removeBar()
        val output = emit
        emit = null
        if (revokeActions) onTakeOver()
        val kind = when {
            handoff -> "handoff"
            error != null -> "error"
            else -> "ended"
        }
        output?.invoke(kind, error, null)
    }

    fun takeOver() {
        finish()
        screen.stop()
    }

    fun blur() { if (listening) finish() }
    fun pause() {
        screen.dismissConfirmation()
        if (permissionPending == null) finish()
    }
    fun reset() {
        finish()
        screen.stop()
    }

    fun close() {
        closed = true
        reset()
        speech.close()
    }
}
