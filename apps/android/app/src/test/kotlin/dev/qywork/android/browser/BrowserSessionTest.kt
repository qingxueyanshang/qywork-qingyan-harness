package dev.qywork.android.browser

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** 覆盖 BrowserSession 的套接字回执、隔离、接管、执行者撤销、文档换代和 BrowserOrigin 的地址裁决。 */
class BrowserSessionTest {
    private class Page(area: Area) : BrowserPage(area) {
        var gate: CompletableDeferred<Unit>? = null
        var granted = false
        fun navigate() {
            leaving()
            committed()
            metadata("https://example.org/?private", "内容")
        }
        override fun present() = Unit
        override fun changed() = Unit
        override fun revoke() { granted = false }
        override fun destroy() = Unit
        override suspend fun perform(call: BrowserCall): JSONObject {
            if (call.op == "open") navigate()
            if (call.op == "download") {
                granted = true
                call.sent = true
                gate!!.await()
            }
            if (call.input.optString("script") == "login") takeOver(true)
            return JSONObject().put("documentId", document)
        }
    }

    private lateinit var page: Page
    private val session = BrowserSession { Page(it).also { created -> page = created } }

    private fun input(op: String, who: String = "a"): JSONObject {
        val request = JSONObject().put("op", op).put("requestId", identifier()).put("epoch", session.epoch)
            .put("workspaceId", "w").put("conversationId", "c").put("owner", who)
        if (op == "open") request.put("url", "https://example.org/")
        if (this::page.isInitialized && op !in setOf("open", "tabs")) request.put("tabId", page.id)
        if (op == "download") request.put("documentId", page.document)
        return request
    }

    private suspend fun send(request: JSONObject, target: BrowserSession? = session): JSONObject {
        val (code, content) = browserAnswer(request.toString().toByteArray(), target)
        assertEquals("200 OK", code)
        val reply = JSONObject(String(content))
        assertEquals(request.getString("requestId"), reply.getString("requestId"))
        return reply
    }

    @Test
    fun onlyIsolatedLiveSessionIsReady() = runBlocking {
        val ready = input("ready")
        assertFalse(send(ready, null).getJSONObject("data").getBoolean("ready"))
        val capability = send(ready).getJSONObject("data")
        assertTrue(capability.getBoolean("ready") && capability.getBoolean("isolated"))
        assertEquals(session.epoch, capability.getString("epoch"))
        assertNotEquals(profileName("a"), profileName("b"))
        assertEquals(profileName("a"), profileName("a"))
        assertEquals("browser_disconnected", send(input("tabs"), BrowserSession(::Page)).getString("errorKind"))
    }

    @Test
    fun scopeAndOwnerAreNotInterchangeable() = runBlocking {
        assertTrue(send(input("open")).getBoolean("ok"))
        for (name in listOf("workspaceId", "conversationId")) {
            assertEquals(0, send(input("tabs").put(name, "other")).getJSONObject("data").getJSONArray("tabs").length())
            assertEquals("invalid_argument", send(input("close").put(name, "other")).getString("errorKind"))
        }
        assertEquals("browser_busy", send(input("bind", "b")).getString("errorKind"))
        send(input("release"))
        assertEquals("browser_unavailable", send(input("bind")).getString("errorKind"))
        assertTrue(send(input("bind", "b")).getBoolean("ok"))
        send(input("close.conversation"))
        assertTrue(page.closed)
        assertEquals("browser_unavailable", send(input("open", "b")).getString("errorKind"))
    }

    @Test
    fun loginHidesMetadataAndOnlyNewOwnerCanResume() = runBlocking {
        send(input("open"))
        val response = send(input("page").put("script", "login"))
        assertEquals("browser_login_required", response.getString("errorKind"))
        val tab = send(input("tabs")).getJSONObject("data").getJSONArray("tabs").getJSONObject(0)
        assertFalse(tab.getBoolean("controlled"))
        assertEquals("", tab.getString("url"))
        assertEquals("", tab.getString("title"))
        assertFalse(send(input("bind", "b")).getBoolean("ok"))
        page.handBack()
        assertFalse(send(input("bind")).getBoolean("ok"))
        assertTrue(send(input("bind", "b")).getBoolean("ok"))
    }

    @Test
    fun cancellationChecksOwnerAndCanArriveBeforeRequest() = runBlocking {
        send(input("open"))
        page.gate = CompletableDeferred()
        val request = input("download")
        val pending = async(start = CoroutineStart.UNDISPATCHED) { send(request) }
        send(input("cancel", "b").put("targetId", request.getString("requestId")))
        assertFalse(pending.isCompleted)
        send(input("cancel").put("targetId", request.getString("requestId")))
        val answer = pending.await()
        assertTrue(answer.getBoolean("executed"))
        assertEquals("aborted", answer.getString("errorKind"))
        val delayed = input("page")
        send(input("cancel").put("targetId", delayed.getString("requestId")))
        assertFalse(send(delayed).getBoolean("ok"))
    }

    @Test
    fun pageChangeReleaseTakeoverAndRendererExitCancelInFlightTransfers() = runBlocking {
        for (action in listOf("navigate", "release", "show", "close")) {
            val who = identifier()
            send(input("open", who))
            val stale = input("page", who).put("documentId", page.document)
            val gate = CompletableDeferred<Unit>()
            page.gate = gate
            val pending = async(start = CoroutineStart.UNDISPATCHED) { send(input("download", who)) }
            assertTrue(page.granted)
            when (action) {
                "navigate" -> page.navigate()
                "close" -> session.close()
                else -> send(input(action, who))
            }
            assertFalse(page.granted)
            gate.complete(Unit)
            assertFalse(pending.await().getBoolean("ok"))
            assertFalse(send(stale).getBoolean("ok"))
        }
    }

    @Test
    fun takeoverDoesNotCancelAnotherPageAndReplaysAreRejected() = runBlocking {
        val open = input("open")
        send(open)
        val first = page
        assertEquals("stale_ref", send(open).getString("errorKind"))
        send(input("open"))
        page.gate = CompletableDeferred()
        val pending = async(start = CoroutineStart.UNDISPATCHED) { send(input("download")) }
        assertTrue(send(input("show", "user").put("tabId", first.id)).getBoolean("ok"))
        assertTrue(first.manual)
        assertFalse(page.manual)
        assertFalse(pending.isCompleted)
        page.gate!!.complete(Unit)
        assertTrue(pending.await().getBoolean("ok"))
        first.handBack()
        assertFalse(send(input("close").put("tabId", first.id)).getBoolean("ok"))
        assertTrue(send(input("bind", "fresh").put("tabId", first.id)).getBoolean("ok"))
    }

    @Test
    fun refusesApplicationEntriesAndLocalAliases() {
        for (url in listOf("file:///tmp/a", "content://a/b", "intent://a", "https://user@example.org", "https://localhost.",
            "http://127.1", "https://0177.0.0.1", "https://0x7f000001", "https://2130706433", "http://[::1]",
            "https://[::ffff:127.0.0.1]", "https://app.qywork.io", "https://192.168.0.1", "https://169.254.1.1")) {
            assertThrows(url, Refusal::class.java) { external(url) }
        }
        assertEquals("example.org", external("https://example.org/").host)
    }
}
