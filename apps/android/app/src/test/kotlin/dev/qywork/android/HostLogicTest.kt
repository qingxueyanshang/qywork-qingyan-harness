package dev.qywork.android

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONException
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 覆盖 Restart、Handshake、Tail、HostRequest、ActiveTasks、停止回执、通知、系统操作、FileNames 与 SidecarFiles.unzip。 */
class HostLogicTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun restartBacksOffThenGivesUp() {
        assertEquals(listOf(500L, 1_000L, 2_000L, 4_000L, 8_000L, null), (0..5).map(Restart::delayMs))
        assertEquals(5, Restart.nextAttempt(4, 80))
        assertEquals(0, Restart.nextAttempt(4, 60_000))
    }

    @Test
    fun handshakeNeedsBothLinesAndHidesToken() {
        val handshake = Handshake()
        assertNull(handshake.accept("INFO 启动"))
        assertNull(handshake.accept("QYWORK_TOKEN=secret"))
        assertNull(handshake.accept("QYWORK_PORT=0"))
        val endpoint = handshake.accept("QYWORK_PORT=4321")
        assertEquals("http://127.0.0.1:4321/?android=1#t=secret", endpoint?.pageUrl)
        assertFalse(endpoint.toString().contains("secret"))
    }

    @Test
    fun tailKeepsOnlyTheEnd() {
        val tail = Tail(10)
        repeat(100) { tail.append("line$it") }
        assertTrue(tail.toString().length <= 10)
        assertTrue(tail.toString().endsWith("line99"))
    }

    private fun request(text: String) = HostRequest.read(ByteArrayInputStream(text.toByteArray()))

    @Test
    fun requestReadsBodyByLength() {
        val put = request("PUT /secrets/a HTTP/1.1\r\nHost: host\r\nContent-Length: 6\r\n\r\n凭据tail")
        assertEquals("PUT", put?.method)
        assertEquals("/secrets/a", put?.path)
        assertArrayEquals("凭据".toByteArray(), put?.body)
    }

    @Test
    fun requestRejectsWhatItCannotBound() {
        assertNull(request("GET /secrets/a\r\n\r\n"))
        assertNull(request("PUT /secrets/a HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"))
        assertNull(request("PUT /secrets/a HTTP/1.1\r\nContent-Length: ${HostRequest.MAX_BODY_BYTES + 1}\r\n\r\n"))
        assertNull(request("PUT /secrets/a HTTP/1.1\r\nContent-Length: -1\r\n\r\n"))
        assertNull(request("GET / HTTP/1.1\r\nX: ${"a".repeat(9_000)}\r\n\r\n"))
        assertThrows(IOException::class.java) { request("PUT /a HTTP/1.1\r\nContent-Length: 9\r\n\r\nabc") }
    }

    private fun frame(event: String, seq: Int = 1) = JSONObject("""{"seq":$seq,"event":$event}""")

    private fun hello(seq: Int, busy: String = "", cards: String = "") = JSONObject(
        """{"type":"hello.ok","currentSeq":$seq,"busyConversations":[$busy],"busyCanvas":[$cards]}""",
    )

    private fun card(run: String, path: String = "p") =
        """"runId":"$run","workspaceId":"w","path":"$path","nodeId":"n""""

    private fun canvas(seq: Int, run: String, state: String, owner: String? = null, path: String = "p"): JSONObject {
        val progress = JSONObject().put("ownerConversationId", owner)
        return frame("""{"type":"canvas.run",${card(run, path)},"state":"$state","progress":$progress}""", seq)
    }

    @Test
    fun activeTasksFollowSnapshotAndEvents() {
        val tasks = ActiveTasks()
        tasks.accept(hello(0, "\"a\",\"b\""))
        assertEquals(2, tasks.status.value.running)
        tasks.accept(frame("""{"type":"conversation.busy","conversationId":"a","busy":false}"""))
        tasks.accept(frame("""{"type":"git.state"}""", 2))
        assertEquals(1, tasks.status.value.running)
        tasks.accept(canvas(3, "r", "running", "b"))
        val action = tasks.status.value.actionId
        tasks.accept(canvas(4, "r", "running", "b"))
        assertEquals(action, tasks.status.value.actionId)
        assertEquals(2, tasks.status.value.running)
        assertEquals(listOf("b") to listOf(CanvasTask("r", "w", "p", "n", "b")), tasks.snapshot())
        tasks.accept(canvas(5, "r", "failed"))
        assertEquals(1, tasks.status.value.running)
        tasks.accept(hello(6))
        assertEquals(0, tasks.status.value.running)
    }

    @Test
    fun canvasOnlySnapshotRestoresRunningCard() {
        val tasks = ActiveTasks()
        val card = """"runId":"r","workspaceId":"w","path":"a.canvas.json","nodeId":"n""""
        val hello = JSONObject("""{"type":"hello.ok","currentSeq":10,"busyConversations":[],"busyCanvas":[{$card}]}""")
        tasks.accept(hello)
        assertEquals(1, tasks.snapshot().second.size)
        tasks.accept(frame("""{"type":"canvas.run",$card,"state":"done"}""").put("seq", 11))
        assertTrue(tasks.snapshot().second.isEmpty())
    }

    @Test
    fun renamedCanvasEndsTheOriginalRun() {
        val tasks = ActiveTasks()
        tasks.accept(JSONObject("""{"type":"hello.ok","currentSeq":0,"busyConversations":[],"busyCanvas":[]}"""))
        val run = """"type":"canvas.run","runId":"r","workspaceId":"w","nodeId":"n""""
        tasks.accept(frame("""{$run,"path":"a.canvas.json","state":"running","progress":{"ownerConversationId":"c"}}"""))
        tasks.accept(frame("""{$run,"path":"b.canvas.json","state":"done"}""").put("seq", 2))
        assertTrue(tasks.snapshot().second.isEmpty())
    }

    @Test
    fun cancelUsesTheExactRunAndItsOwnerWithoutReusingEarlierAttribution() {
        val tasks = ActiveTasks()
        val endpoint = Endpoint(9000, "local")
        tasks.accept(hello(0))
        fun request(): JSONObject {
            val req = tasks.snapshot().second.single().cancelRequest(endpoint)
            assertEquals("http://127.0.0.1:9000/api/canvas/cancel?ws=w", req.url.toString())
            assertEquals("Bearer local", req.header("Authorization"))
            assertEquals("POST", req.method)
            val buffer = Buffer()
            checkNotNull(req.body).writeTo(buffer)
            return JSONObject(buffer.readUtf8())
        }
        tasks.accept(canvas(1, "one", "running", "a"))
        val first = request()
        assertEquals("a", first.getString("conversationId"))
        assertEquals("one", first.getString("runId"))
        tasks.accept(canvas(2, "one", "done"))
        tasks.accept(canvas(3, "two", "running", "b"))
        tasks.accept(canvas(4, "one", "failed"))
        tasks.accept(canvas(5, "one", "running", "a"))
        val second = request()
        assertEquals("b", second.getString("conversationId"))
        assertEquals("two", second.getString("runId"))
        tasks.accept(canvas(6, "two", "done"))
        tasks.accept(canvas(7, "three", "running"))
        val third = request()
        assertFalse(third.has("conversationId"))
        assertEquals("p", third.getString("path"))
        assertEquals("n", third.getString("nodeId"))
    }

    @Test
    fun rejectedOrUnconfirmedStopIsNotCancellation() {
        val request = CanvasTask("r", "w", "p", "n", "a").cancelRequest(Endpoint(9000, "local"))
        fun outcome(code: Int, text: String): CanvasStop = Response.Builder().request(request)
            .protocol(Protocol.HTTP_1_1).message("test").code(code).body(text.toResponseBody()).build()
            .use { CanvasStop.read(it) }
        assertEquals(CanvasStop.FAILED, outcome(409, """{"message":"请在发起生成的会话中停止"}"""))
        assertEquals(CanvasStop.FAILED, outcome(502, """{"outcome":"cancelled"}"""))
        assertEquals(CanvasStop.FAILED, outcome(200, "not JSON"))
        assertEquals(CanvasStop.FAILED, outcome(200, "{}"))
        assertEquals(CanvasStop.FAILED, outcome(200, """{"outcome":"other"}"""))
        assertEquals(CanvasStop.STOPPED, outcome(200, """{"outcome":"stopped"}"""))
        assertEquals(CanvasStop.CANCELLED, outcome(200, """{"outcome":"cancelled"}"""))
        assertEquals(CanvasStop.NOT_SUBMITTED, outcome(200, """{"outcome":"not_submitted"}"""))
        assertEquals(CanvasStop.ENDED, outcome(200, """{"outcome":"ended"}"""))
    }

    @Test
    fun reconnectReplacesBothSetsAndIgnoresStaleProgress() {
        val tasks = ActiveTasks()
        tasks.accept(hello(1, "\"c\"", "{${card("r")}}"))
        tasks.disconnect(engineStopped = false)
        assertFalse(tasks.status.value.confirmed)
        assertEquals(2, tasks.status.value.running)
        tasks.accept(canvas(2, "r", "failed"))
        assertEquals(2, tasks.status.value.running)
        val incomplete = hello(8).apply { remove("busyCanvas") }
        assertThrows(JSONException::class.java) { tasks.accept(incomplete) }
        assertEquals(2, tasks.status.value.running)
        tasks.accept(hello(8, cards = """{${card("t")},"ownerConversationId":"other"}"""))
        tasks.accept(canvas(7, "r", "running"))
        tasks.accept(canvas(8, "t", "failed"))
        tasks.accept(canvas(10, "t", "running", path = "moved"))
        assertEquals(1, tasks.status.value.running)
        assertEquals(CanvasTask("t", "w", "p", "n", "other"), tasks.snapshot().second.single())
        tasks.disconnect(engineStopped = true)
        assertFalse(tasks.status.value.confirmed)
        assertEquals(0, tasks.status.value.running)
        tasks.accept(hello(0))
        assertTrue(tasks.status.value.confirmed)
    }

    @Test
    fun notificationStopsOfferingOldActionsBeforeTheGracePeriod() {
        val tasks = ActiveTasks()
        tasks.accept(hello(2, "\"a\""))
        val id = checkNotNull(tasks.status.value.actionId)
        assertEquals(R.string.task_running, tasks.status.value.title)
        tasks.accept(frame("""{"type":"conversation.busy","conversationId":"a","busy":false}""", 3))
        assertEquals(R.string.task_finished, tasks.status.value.title)
        assertNull(tasks.status.value.actionId)
        tasks.accept(canvas(4, "next", "running"))
        val next = checkNotNull(tasks.status.value.actionId)
        assertNull(tasks.stopTargets(id))
        assertEquals("next", tasks.stopTargets(next)?.second?.single()?.runId)
        tasks.disconnect(engineStopped = false)
        assertNull(tasks.stopTargets(next))
        assertEquals(R.string.task_checking, tasks.status.value.title)
        assertNull(tasks.status.value.actionId)
        tasks.accept(hello(5, cards = "{${card("next")}}"))
        assertEquals(R.string.task_running, tasks.status.value.title)
        assertTrue(tasks.status.value.actionId != null)
        assertNull(tasks.stopTargets(next))
    }

    @Test
    fun sameSizeSnapshotDoesNotReuseAnotherRunsStopButton() {
        val tasks = ActiveTasks()
        tasks.accept(hello(1, cards = "{${card("one")}}"))
        val previous = checkNotNull(tasks.status.value.actionId)
        tasks.accept(hello(2, cards = "{${card("two")}}"))
        assertNull(tasks.stopTargets(previous))
        val current = checkNotNull(tasks.status.value.actionId)
        assertEquals("two", tasks.stopTargets(current)?.second?.single()?.runId)
    }

    private fun action(kind: String) = JSONObject().put("requestId", "ticket").put("action", kind)

    @Test
    fun systemActionsRequireExplicitPublicDestinations() {
        for (url in listOf("geo:0,0?q=上海", "https://example.org/map?q=上海")) {
            assertEquals(url, SystemAction.parse(action("open").put("url", url)).value)
        }
        for (url in listOf("intent://x#Intent;end", "file:///tmp/a", "content://other/a", "javascript:alert(1)",
            "http://127.0.0.1:3000", "https://127.0.0.1", "https://localhost", "https://a@b", "geo://server")) {
            assertThrows(IOException::class.java) { SystemAction.parse(action("open").put("url", url)) }
        }
        assertThrows(IOException::class.java) { SystemAction.parse(action("tap")) }
        assertThrows(IOException::class.java) { SystemAction.parse(action("shareFile").put("uri", "content://a/b")) }
        assertThrows(IOException::class.java) { SystemAction.parse(action("shareFile").put("path", "/private")) }
        assertThrows(IOException::class.java) { SystemAction.parse(action("shareText").put("text", "  ")) }
        assertThrows(IOException::class.java) { SystemAction.parse(action("shareFile").put("requestId", "")) }
        assertEquals("正文", SystemAction.parse(action("shareText").put("text", "正文")).value)
    }

    @Test
    fun confirmationDisplaysTheExactTargetAndGrantsOnlyOneDispatch() = runBlocking {
        val open = SystemAction.parse(action("open").put("url", "geo:0,0?q=上海"))
        assertEquals("打开链接？\n\ngeo:0,0?q=上海", open.prompt)
        val share = SystemAction.parse(action("shareText").put("text", "正文\n下一行"))
        assertEquals("分享以下文字？\n\n正文\n下一行", share.prompt)
        assertEquals("选择文件并分享？", SystemAction.parse(action("shareFile")).prompt)
        open.dispatch { throw AssertionError("未经本人确认就打开链接") }
        assertTrue(open.approve())
        assertFalse(open.approve())
        open.awaitApproval()
        open.dispatch { open.finish("launched") }
        assertEquals("launched", open.reply().getString("status"))
        assertTrue(share.finish("cancelled"))
        assertFalse(share.approve())
        share.dispatch { throw AssertionError("取消后仍然分享") }
        assertEquals("cancelled", share.reply().getString("status"))
    }

    @Test
    fun revokedActionCannotDispatchOrResolveAnotherRequest() = runBlocking {
        val old = SystemAction.parse(action("shareFile"))
        assertFalse(old.revoke("other"))
        assertTrue(old.approve())
        assertTrue(old.revoke("ticket"))
        old.dispatch { throw AssertionError("撤销后仍然交付文件") }
        assertFalse(old.finish("selected"))
        val next = SystemAction.parse(action("shareFile").put("requestId", "next"))
        assertTrue(next.active)
        assertEquals("revoked", old.reply().getString("status"))
        assertTrue(next.approve())
        assertTrue(next.beginPicker())
        assertTrue(next.pickerReturned())
        next.dispatch { }
        next.dispatch { throw AssertionError("重复交付") }
        assertFalse(next.revoke("ticket"))
        assertTrue(next.revoke("next"))
        assertFalse(next.finish("selected"))
        assertEquals("unknown", next.reply().getString("status"))
        assertEquals("next", next.reply().getString("requestId"))
    }

    @Test
    fun onlyThePickerCanTemporarilyCoverAnUndispatchedAction() = runBlocking {
        fun file() = SystemAction.parse(action("shareFile"))
        val prompt = file()
        assertFalse(prompt.beginPicker())
        prompt.loseForeground()
        assertFalse(prompt.approve())
        assertEquals("revoked", prompt.reply().getString("status"))
        val pending = file()
        assertTrue(pending.approve())
        pending.dispatch { throw AssertionError("未选择文件") }
        assertTrue(pending.beginPicker())
        pending.loseForeground()
        assertTrue(pending.active)
        assertFalse(pending.beginPicker())
        assertTrue(pending.pickerReturned())
        assertFalse(pending.pickerReturned())
        pending.loseForeground()
        pending.dispatch { throw AssertionError("失焦后交付了文件") }
        assertEquals("revoked", pending.reply().getString("status"))
        val locked = file()
        assertTrue(locked.approve())
        assertTrue(locked.beginPicker())
        assertTrue(locked.revoke(locked.id))
        assertFalse(locked.pickerReturned())
        locked.dispatch { throw AssertionError("撤销后仍将文件交给系统") }
        assertEquals("revoked", locked.reply().getString("status"))
        val chosen = file()
        assertTrue(chosen.approve())
        assertTrue(chosen.beginPicker())
        chosen.loseForeground()
        assertTrue(chosen.pickerReturned())
        var launches = 0
        chosen.dispatch { launches++ }
        chosen.loseForeground()
        assertTrue(chosen.finish("selected"))
        assertEquals(1, launches)
        assertEquals("selected", chosen.reply().getString("status"))
    }

    @Test
    fun dispatchClaimsTheActionBeforeCallingTheSystem() = runBlocking {
        val share = SystemAction.parse(action("shareText").put("text", "原文"))
        assertTrue(share.approve())
        var launches = 0
        share.dispatch {
            launches++
            share.dispatch { launches++ }
            assertTrue(share.revoke("ticket"))
        }
        assertEquals(1, launches)
        assertEquals("unknown", share.reply().getString("status"))
        assertFalse(share.finish("selected"))
    }

    @Test
    fun pickerTypesFallBackWhenAnExtensionIsUnknown() {
        val known = mapOf("zip" to "application/zip")
        assertEquals(listOf("*/*"), FileNames.pickerTypes(arrayOf(""), known::get))
        assertEquals(listOf("image/*", "application/zip"), FileNames.pickerTypes(arrayOf("image/*,.ZIP"), known::get))
        assertEquals(listOf("*/*"), FileNames.pickerTypes(arrayOf("image/*", ".qyx"), known::get))
    }

    @Test
    fun downloadNamesNeverCarryAPath() {
        assertEquals("报告 1.txt", FileNames.ofDownload("attachment; filename=\"a.txt\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%201.txt", "/x"))
        assertEquals("a.txt", FileNames.ofDownload("attachment; filename=\"../../a.txt\"", "/x"))
        assertEquals("b+c.txt", FileNames.ofDownload(null, "/files/b+c.txt"))
        assertEquals("a_b.txt", FileNames.safe("dir\\a:b.txt"))
        assertEquals("download", FileNames.safe("  "))
    }

    private fun zip(name: String, content: String): ZipInputStream {
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use {
            it.putNextEntry(ZipEntry(name))
            it.write(content.toByteArray())
        }
        return ZipInputStream(ByteArrayInputStream(bytes.toByteArray()))
    }

    @Test
    fun unzipStaysInsideTheTarget() {
        val target = folder.newFolder("target")
        SidecarFiles.unzip(zip("python/a.py", "x"), target)
        assertEquals("x", File(target, "python/a.py").readText())
        assertThrows(IOException::class.java) { SidecarFiles.unzip(zip("../escaped", "x"), target) }
        assertFalse(File(folder.root, "escaped").exists())
    }
}
