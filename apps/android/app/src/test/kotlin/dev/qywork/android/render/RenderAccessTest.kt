package dev.qywork.android.render

import dev.qywork.android.Endpoint
import dev.qywork.android.EngineState
import dev.qywork.android.HostRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** 覆盖私有套接字的凭据、领取就绪、进程换代、页面撤销和旧回调。 */
class RenderAccessTest {
    private val api = "a".repeat(64)
    private val key = "b".repeat(64)
    private val access = RenderAccess()
    private val ready = EngineState.Ready(Endpoint(41500, api), 0)
    private var peer = 11
    private fun call(path: String, method: String = "GET", body: String = "", pid: Int = peer): Pair<String, String> {
        val response = access.answer(HostRequest(method, path, body.toByteArray()), pid) { peer }
        return response.first to response.second.toString(Charsets.UTF_8)
    }
    private fun offer(value: String) = call("/render/key", "POST", value).first
    private fun status() = call("/render/status")
    private fun open() = checkNotNull(access.open(ready, checkNotNull(access.grants.value)))
    private fun poll(session: RenderSession) {
        assertEquals(RenderRoute.ENTRY, session.route("GET", session.entry, true, null))
        assertEquals(RenderRoute.NEXT, session.route("GET", session.origin + "/api/render/next", false, session.grant.bearer))
    }

    @Test
    fun credentialsAreNotReadinessAndNeverExposeTheApiToken() {
        assertTrue(status().first.startsWith("503"))
        assertTrue(call("/render/key").first.startsWith("400"))
        assertTrue(call("/render/status", "POST").first.startsWith("400"))
        assertTrue(call("/render/key", "POST", key, 12).first.startsWith("403"))
        for (bad in listOf("non-hex", "B".repeat(64), "$key\n", "{\"key\":\"$key\"}")) {
            assertTrue(offer(bad).startsWith("400"))
        }
        assertNull(access.grants.value)
        assertEquals("204 No Content", offer(api))
        assertNull(access.open(ready, checkNotNull(access.grants.value)))
        assertTrue(status().first.startsWith("503"))
        assertEquals("204 No Content", offer(key))
        val session = open()
        assertFalse(session.entry.contains(api))
        val init = session.grant.script(session.entry)
        assertFalse(init.contains(api))
        assertFalse(init.contains("__qyworkHost"))
        assertTrue(init.contains(key))
        assertTrue(status().first.startsWith("503"))
        poll(session)
        assertEquals("200 OK" to "ready", status())
        assertEquals("204 No Content", offer(key))
        assertSame(session.grant, access.grants.value)
        assertEquals("200 OK" to "ready", status())
        assertFalse(status().second.contains(key))
    }

    @Test
    fun replacingOrRevokingGrantIsImmediateAndOldFailureCannotCloseNewWindow() {
        offer(key)
        val old = open()
        poll(old)
        offer("c".repeat(64))
        assertFalse(old.live())
        assertFalse(old.receive(204, ""))
        assertNull(access.open(ready, old.grant))
        assertTrue(status().first.startsWith("503"))
        val active = open()
        poll(active)
        access.remove(old, "旧回调")
        assertEquals("200 OK" to "ready", status())
        assertEquals("204 No Content", offer(""))
        assertNull(access.grants.value)
        assertFalse(active.live())
        assertFalse(active.ready())
        assertTrue(status().first.startsWith("503"))
    }

    @Test
    fun backgroundAndProcessChangeDoNotAdoptOutstandingRequests() {
        offer(key)
        val first = open()
        poll(first)
        access.remove(first, "已退到后台")
        first.close()
        assertFalse(first.receive(204, ""))
        assertEquals("503 Service Unavailable" to "已退到后台", status())
        val resumed = open()
        poll(resumed)
        peer++
        assertFalse(resumed.ready())
        assertTrue(status().first.startsWith("503"))
        assertTrue(call("/render/key", "POST", "", 11).first.startsWith("403"))
        assertNull(access.open(ready, resumed.grant))
        offer("d".repeat(64))
        val replacement = open()
        poll(replacement)
        assertEquals("200 OK" to "ready", status())
    }
}
