package dev.qywork.android

import java.util.UUID

/** 识别回调属于一次收音。停止收音可以保留尾句，接管则令全部回调和未交付语句失效。 */
internal class PhoneSession(val id: String, val call: Boolean) {
    var active = true
        private set
    var muted = false
        private set
    private var recording = 0L
    private var pending: Result.Text? = null
    private var reply: String? = null
    private var playback = ""

    fun listen(): Long = ++recording
    fun accepts(ticket: Long) = active && !muted && ticket == recording

    fun mute(value: Boolean) {
        muted = value
        ++recording
        pending = null
        reply = null
        playback = ""
    }

    fun revoke() {
        active = false
        mute(true)
    }

    sealed interface Result {
        data object Ignore : Result
        data object TakeOver : Result
        data class Text(val value: String, val utterance: String) : Result
    }

    fun finish(ticket: Long, text: String): Result {
        if (!accepts(ticket)) return Result.Ignore
        ++recording
        val value = text.trim()
        val normalized = words(value)
        if (normalized.isEmpty()) return Result.Ignore
        if (call && normalized in STOP) {
            revoke()
            return Result.TakeOver
        }
        if (call && playback.isNotEmpty() && playback.contains(normalized)) return Result.Ignore
        playback = ""
        val utterance = UUID.randomUUID().toString()
        return Result.Text(value, utterance).also { pending = it }
    }

    /** 页面收到最终字幕后再次向原生端领取一次性发送许可，接管后不得补领。 */
    fun claim(utterance: String, text: String): Boolean {
        if (!active || muted || !call || pending != Result.Text(text, utterance)) return false
        pending = null
        reply = utterance
        return true
    }

    fun beginPlayback(utterance: String, text: String): Boolean {
        if (!active || muted || reply != utterance || pending != null || text.isBlank()) return false
        reply = null
        playback = words(text)
        return true
    }

    fun interruptPlayback() {
        pending = null
        reply = null
    }

    companion object {
        private val STOP = setOf("停", "我来", "接管", "结束通话")
        private fun words(text: String) = text.filter { it.isLetterOrDigit() }.lowercase()
    }
}
