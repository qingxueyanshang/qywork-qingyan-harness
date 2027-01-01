package dev.qywork.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 验证听写与通话的提交边界、接管优先级和音频回调隔离。 */
class PhoneSessionTest {
    @Test fun dictationKeepsStopWordsWithoutGrantingSend() {
        val session = PhoneSession("a", false)
        val result = session.finish(session.listen(), "我来") as PhoneSession.Result.Text
        assertEquals("我来", result.value)
        assertFalse(session.claim(result.utterance, result.value))
    }

    @Test fun oneFinalOneClaimOnePlayback() {
        val session = PhoneSession("a", true)
        val ticket = session.listen()
        val result = session.finish(ticket, "继续") as PhoneSession.Result.Text
        assertEquals(PhoneSession.Result.Ignore, session.finish(ticket, "重复"))
        assertFalse(session.claim("b", result.value))
        assertFalse(session.claim(result.utterance, "替换正文"))
        assertTrue(session.claim(result.utterance, result.value))
        assertFalse(session.claim(result.utterance, result.value))
        assertFalse(session.beginPlayback("b", "错误"))
        assertTrue(session.beginPlayback(result.utterance, "操作完成。"))
        assertFalse(session.beginPlayback(result.utterance, "操作完成。"))
        assertEquals(PhoneSession.Result.Ignore, session.finish(session.listen(), "操作完成"))
    }

    @Test fun voiceTakeoverPreventsLateSend() {
        for (word in listOf("停！", "我 来。", "接管", "结束通话")) {
            val session = PhoneSession("a", true)
            val result = session.finish(session.listen(), "待确认") as PhoneSession.Result.Text
            assertEquals(PhoneSession.Result.TakeOver, session.finish(session.listen(), word))
            assertFalse(session.active)
            assertFalse(session.claim(result.utterance, result.value))
        }
    }

    @Test fun muteAndBargeInRevokePreviousTurn() {
        val session = PhoneSession("a", true)
        val late = session.listen()
        session.mute(true)
        session.mute(false)
        assertEquals(PhoneSession.Result.Ignore, session.finish(late, "迟到"))
        val result = session.finish(session.listen(), "停止测试这项任务") as PhoneSession.Result.Text
        assertTrue(session.claim(result.utterance, result.value))
        session.interruptPlayback()
        assertFalse(session.beginPlayback(result.utterance, "迟到答复"))
        val ticket = session.listen()
        session.revoke()
        assertFalse(session.accepts(ticket))
    }

    @Test fun interruptionBeforeClaimInvalidatesOnlyThatUtterance() {
        val session = PhoneSession("call", true)
        val first = session.finish(session.listen(), "未提交") as PhoneSession.Result.Text
        val ticket = session.listen()
        session.interruptPlayback()
        assertFalse(session.claim(first.utterance, first.value))
        assertTrue(session.accepts(ticket))
        val next = session.finish(ticket, "改口") as PhoneSession.Result.Text
        assertTrue(session.claim(next.utterance, next.value))
        session.revoke()
        assertFalse(session.beginPlayback(next.utterance, "旧答复"))
    }

    @Test fun screenResizeAndRevokeDiscardOldFrames() {
        val enabled = mutableListOf<Boolean>()
        val frames = PhoneFrames { enabled.add(it) }
        frames.accept(byteArrayOf(0))
        frames.accept(byteArrayOf(1))
        assertEquals(listOf(true), enabled)
        assertEquals(1, frames.latest?.first()?.toInt())
        frames.accept(null)
        assertEquals(null, frames.latest)
        frames.accept(byteArrayOf(2))
        assertEquals(2, frames.latest?.first()?.toInt())
        frames.revoke()
        frames.accept(byteArrayOf(3))
        assertEquals(null, frames.latest)
        assertEquals(listOf(true, false, true, false), enabled)
    }
}
