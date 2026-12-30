package dev.qywork.android

import android.content.Context
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 覆盖依赖系统实现的部分：SecretVault、HostSocket、PagePolicy、PageBridge.surfaceColor 与 Engine.pidOf。 */
@RunWith(AndroidJUnit4::class)
class HostDeviceTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val directory = File(context.cacheDir, "host-test-${System.nanoTime()}")

    private val trees = DocumentTrees(context.contentResolver, File(directory, "transfer"), context.cacheDir)

    @After
    fun clean() {
        directory.deleteRecursively()
    }

    @Test
    fun secretsAreSealedAndBoundToTheirName() {
        val vault = SecretVault(directory)
        val value = "控制会话".toByteArray()
        assertNull(vault.read("a"))
        vault.write("a", value)
        assertArrayEquals(value, SecretVault(directory).read("a"))
        assertFalse(String(File(directory, "a").readBytes()).contains("控制会话"))

        File(directory, "a").copyTo(File(directory, "b"))
        assertNull(vault.read("b"))
        assertFalse(File(directory, "b").exists())

        vault.delete("a")
        assertNull(vault.read("a"))
    }

    private fun exchange(socket: File, request: String): String = LocalSocket().use {
        it.connect(LocalSocketAddress(socket.path, LocalSocketAddress.Namespace.FILESYSTEM))
        it.outputStream.write(request.toByteArray())
        String(it.inputStream.readBytes())
    }

    @Test
    fun socketServesOnlyTheExpectedProcess() {
        var peer: Int? = Process.myPid()
        val socket = HostSocket(File(directory, "s"), SecretVault(File(directory, "v")), trees) { peer }.open()
        val name = "0123456789abcdef".repeat(4)
        assertTrue(exchange(socket, "GET /secrets/$name HTTP/1.1\r\n\r\n").startsWith("HTTP/1.1 404"))
        val put = "PUT /secrets/$name HTTP/1.1\r\nContent-Length: 5\r\n\r\nvalue"
        assertTrue(exchange(socket, put).startsWith("HTTP/1.1 204"))
        assertTrue(exchange(socket, "GET /secrets/$name HTTP/1.1\r\n\r\n").endsWith("\r\n\r\nvalue"))
        assertTrue(exchange(socket, "GET /secrets/../x HTTP/1.1\r\n\r\n").startsWith("HTTP/1.1 400"))

        peer = Process.myPid() + 1
        assertEquals("", runCatching { exchange(socket, "GET /secrets/$name HTTP/1.1\r\n\r\n") }.getOrDefault(""))
    }

    /** 以随包的 Bun 验证 `qy serve` 使用的调用方式，并确认同一应用的其他进程被拒绝。 */
    @Test
    fun bundledBunReachesTheSocket() {
        var peer: Int? = null
        val socket = HostSocket(File(directory, "s"), SecretVault(File(directory, "v")), trees) { peer }.open()
        val script = """
            await Bun.stdin.text()
            const call = (method, body) => fetch('http://host/secrets/bun', { unix: ${'"'}${socket.path}${'"'}, method, body })
            try {
              const put = await call('PUT', '值')
              const get = await call('GET')
              console.log(put.status, get.status, await get.text(), (await call('DELETE')).status, (await call('GET')).status)
            } catch (error) { console.log('refused') }
        """.trimIndent()
        fun run(expected: (Int) -> Int): String {
            val process = ProcessBuilder(File(context.applicationInfo.nativeLibraryDir, "libbun.so").path, "-e", script)
                .redirectErrorStream(true).start()
            peer = expected(checkNotNull(Engine.pidOf(process)))
            process.outputStream.close()
            return process.inputStream.bufferedReader().readText().trim()
        }
        assertEquals("204 200 值 204 404", run { it })
        assertEquals("refused", run { it + 1 })
    }

    @Test
    fun onlyTheEntryPageStaysInTheApplication() {
        val origin = "http://127.0.0.1:4321"
        fun decide(url: String) = PagePolicy.decide(url, origin)
        assertEquals(Navigation.PAGE, decide("$origin/?android=1"))
        assertEquals(Navigation.BLOCKED, decide("$origin/api/files/raw?token=x"))
        assertEquals(Navigation.BLOCKED, decide("http://127.0.0.1:9999/"))
        assertEquals(Navigation.BLOCKED, decide("http://127.0.0.1:4321@example.com:80/".replace("example.com:80", "localhost")))
        assertEquals(Navigation.BLOCKED, decide("intent://x#Intent;component=a/b;end"))
        assertEquals(Navigation.BLOCKED, decide("file:///data/data/x"))
        assertEquals(Navigation.BLOCKED, decide("javascript:alert(1)"))
        assertEquals(Navigation.EXTERNAL, decide("https://example.com/"))
        assertEquals(Navigation.EXTERNAL, decide("http://127.0.0.1:4321@example.com/"))
    }

    @Test
    fun surfaceColorIgnoresTransparent() {
        assertEquals(0xFF0C0C0D.toInt(), PageBridge.surfaceColor("rgb(12, 12, 13)"))
        assertNull(PageBridge.surfaceColor("rgba(0, 0, 0, 0)"))
        assertNull(PageBridge.surfaceColor("color(srgb 1 1 1)"))
    }
}
