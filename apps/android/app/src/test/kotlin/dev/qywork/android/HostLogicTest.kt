package dev.qywork.android

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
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

/** 覆盖 Restart、Handshake、Tail、HostRequest、ActiveTasks、FileNames 与 SidecarFiles.unzip。 */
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

    private fun frame(event: String) = JSONObject("""{"seq":1,"event":$event}""")

    @Test
    fun activeTasksFollowSnapshotAndEvents() {
        val tasks = ActiveTasks()
        assertEquals(2, tasks.accept(JSONObject("""{"type":"hello.ok","busyConversations":["a","b"]}""")))
        assertEquals(1, tasks.accept(frame("""{"type":"conversation.busy","conversationId":"a","busy":false}""")))
        assertNull(tasks.accept(frame("""{"type":"git.state"}""")))
        val canvas = """"type":"canvas.run","workspaceId":"w","path":"p","nodeId":"n""""
        assertEquals(2, tasks.accept(frame("""{$canvas,"state":"running"}""")))
        assertEquals(2, tasks.accept(frame("""{$canvas,"state":"running"}""")))
        assertEquals(listOf("b") to listOf(CanvasTask("w", "p", "n")), tasks.snapshot())
        assertEquals(1, tasks.accept(frame("""{$canvas,"state":"failed"}""")))
        // 重新握手时以快照为准，不保留断线前的会话。
        assertEquals(0, tasks.accept(JSONObject("""{"type":"hello.ok","busyConversations":[]}""")))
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
