package dev.qywork.android.render

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** 覆盖渲染来源、专用凭据、领取的文档、逐页提交、字体范围及生命周期。 */
class RenderSessionTest {
    private val origin = "http://127.0.0.1:43120"
    private val secret = "1a".repeat(32)
    private var pid = 37
    private val grant = RenderGrant(pid, secret) { pid }
    private val session = RenderSession(origin, grant)
    private val id = "2e59834c-3d08-4112-9a69-0f831bb9165a"
    private val other = "1f50df5e-57bd-42e5-b6c0-6e9eb13bbfa1"
    private val next = "/api/render/next"
    private val page = "/api/render/page?job=$id&key=1&label=%E7%AC%AC+1+%E9%A1%B5&width=800&height=600"

    private fun get(path: String) = session.route("GET", origin + path, false, grant.bearer)
    private fun post(path: String) = session.route("POST", origin + path, false, grant.bearer)
    private fun start() {
        assertEquals(RenderRoute.ENTRY, session.route("GET", session.entry, true, null))
        assertFalse(session.ready())
        assertEquals(RenderRoute.NEXT, get(next))
        assertTrue(session.ready())
    }

    @Test
    fun rejectsOtherOriginsFramesAndMainApplicationPaths() {
        for (bad in listOf("http://127.0.0.1:0", "https://127.0.0.1:123", "http://localhost:123", "http://example.org:123")) {
            assertThrows(IllegalArgumentException::class.java) { RenderSession(bad, grant) }
        }
        for (bad in listOf("", "abc", "0".repeat(63), "0".repeat(64) + "\n", "G".repeat(64))) {
            assertThrows(IllegalArgumentException::class.java) { RenderGrant(37, bad) { pid } }
        }
        for (bad in listOf("$origin/", "$origin/render.html#t=x", "$origin/render.html?ws=a", "$origin/api/config",
            "$origin/assets/../render.html", "$origin/assets/%2e%2e/main.js", "$origin/assets/p.js?token=other",
            "http://127.0.0.1:43121/render.html", "$origin@evil.example/assets/main.js", "https://example.org/",
            "file:///tmp/input", "content://example/a", "data:text/html,test", "javascript:alert(1)", "intent://start")) {
            for (main in listOf(true, false)) assertNull(bad, session.route("GET", bad, main, grant.bearer))
        }
        assertNull(get("/render.html"))
        assertNull(session.route("GET", "$origin/assets/render-a9_z.js", true, null))
        assertEquals(RenderRoute.ASSET, session.route("GET", "$origin/assets/render-a9_z.js", false, null))
        assertNull(session.route("GET", origin + next, false, null))
        assertNull(session.route("GET", origin + next, false, "Bearer ${"b".repeat(64)}"))
        assertNull(post(next))
        assertNull(get("$next?token=$secret"))
        assertFalse(session.ready())
    }

    @Test
    fun eachJobOwnsItsInputAndMayReturnMultiplePagesButNotAnotherDocument() {
        start()
        assertNull(get(next))
        assertTrue(session.receive(200, """{"id":"$id","format":"xlsx","name":"表.xlsx"}"""))
        assertNull(post(page))
        for (path in listOf("/api/render/file?job=$other", "/api/render/file?job=$id&path=a",
            "/api/render/file?job=$id&job=$id", "/api/render/file?job=$id&ws=w", "/api/render/done?job=$id")) {
            assertNull(get(path))
        }
        assertEquals(RenderRoute.FILE, get("/api/render/file?job=$id"))
        assertNull(get("/api/render/file?job=$id"))
        assertEquals(RenderRoute.FONT, get("/api/fonts/families"))
        assertEquals(RenderRoute.FONT, get("/api/fonts?name=Test%20Font"))
        val font = "/api/fonts/file?name=Test&id=${"a".repeat(64)}"
        assertEquals(RenderRoute.FONT, get(font))
        assertNull(get("$font&doc=other.docx&v=1"))
        assertNull(get("/api/fonts/file?name=Test&id=../file"))
        assertNull(post(page.replace(id, other)))
        assertNull(post("$page&path=other"))
        assertEquals(RenderRoute.PAGE, post(page))
        assertEquals(RenderRoute.PAGE, post("${page.replace("key=1", "key=Sheet1%3A2")}&range=A1%3AB5"))
        assertNull(post("/api/render/done?job=$other"))
        assertEquals(RenderRoute.DONE, post("/api/render/done?job=$id"))
        assertNull(post(page))
        assertNull(post("/api/render/fail?job=$id"))
        assertEquals(RenderRoute.NEXT, get(next))
        assertTrue(session.receive(200, """{"id":"$other","format":"docx"}"""))
        assertNull(post(page))
        assertEquals(RenderRoute.FAIL, post("/api/render/fail?job=$other"))
    }

    @Test
    fun revokedPageCannotReadAFileOrCompleteAJob() {
        start()
        assertTrue(session.receive(200, """{"id":"$id","format":"pptx"}"""))
        assertEquals(RenderRoute.FILE, get("/api/render/file?job=$id"))
        assertEquals(id, session.close())
        assertNull(session.close())
        assertFalse(session.ready())
        assertNull(post(page))
        assertNull(post("/api/render/done?job=$id"))
        assertNull(get(next))
        assertNull(get("/api/fonts/families"))
    }

    @Test
    fun cancelledDocumentCannotWriteBackAndAnIdleReloadDoesNotStartAnotherPoll() {
        start()
        assertTrue(session.receive(200, """{"id":"$id","format":"docx"}"""))
        assertEquals(RenderRoute.FILE, get("/api/render/file?job=$id"))
        session.gone("$origin/api/render/file?job=$other")
        assertTrue(session.ready())
        session.gone("$origin/api/render/file?job=$id")
        assertNull(post(page))
        assertNull(post("/api/render/done?job=$id"))
        assertEquals(RenderRoute.NEXT, get(next))
        assertTrue(session.receive(204, ""))
        assertNull(get(next))
        start()
    }

    @Test
    fun failedOrLatePickupDoesNotEnableRendering() {
        start()
        assertFalse(session.receive(401, ""))
        assertFalse(session.ready())
        assertEquals(RenderRoute.NEXT, get(next))
        assertFalse(session.receive(200, """{"id":"../other","format":"docx"}"""))
        assertFalse(session.ready())
        assertEquals(RenderRoute.NEXT, get(next))
        pid++
        assertFalse(session.receive(200, """{"id":"$id","format":"pptx"}"""))
        assertFalse(session.ready())
        assertNull(get(next))
        assertNull(get("/api/render/file?job=$id"))
    }
}
