package dev.qywork.android

import android.content.Context
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith

/** 覆盖 DocumentTrees 在没有授权时的答复。有授权时的读写由 `apps/android/test/tree.ts` 经 [serveTreeProxy] 核对。 */
@RunWith(AndroidJUnit4::class)
class TreeDeviceTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val trees =
        DocumentTrees(context.contentResolver, File(context.filesDir, "qywork/tree-transfer"), context.cacheDir)

    private fun ask(op: String, path: String): Pair<String, JSONObject> {
        val request = JSONObject().put("id", "0".repeat(64)).put("op", op).put("path", path)
        val (status, body) = trees.answer(request.toString().toByteArray())
        return status to JSONObject(body)
    }

    @Test
    fun unknownTreesAreRefused() {
        val (status, body) = ask("list", "")
        assertEquals("403 Forbidden" to "EACCES", status to body.getString("code"))
        assertEquals("400 Bad Request", ask("list", "..").first)
        assertEquals("200 OK", ask("release", "").first)
    }

    @Test
    fun onlyFoldersGrantedByTheSystemAreAccepted() {
        val folder = "content://com.android.externalstorage.documents/tree/primary%3ADocuments"
        for (uri in listOf(folder, "content://com.android.externalstorage.documents/document/primary%3Aa", "file:///sdcard")) {
            val error = assertThrows(TreeError::class.java) { trees.grant(Uri.parse(uri)) }
            assertFalse(error.message, error.message!!.contains("primary"))
        }
    }

    /**
     * 供电脑上的脚本以随包的 Bun 调用宿主套接字，运行到脚本要求结束。没有 `treeProxy` 参数时跳过。
     *
     * 套接字只接受服务进程，正式的服务不提供转发，因此转发只存在于测试包中。
     */
    @Test
    fun serveTreeProxy() {
        val arguments = InstrumentationRegistry.getArguments()
        val script = arguments.getString("treeProxy")
        assumeNotNull(script)
        script!!
        val directory = File(context.cacheDir, "tree-proxy-${System.nanoTime()}")
        try {
            var peer: Int? = null
            val socket = HostSocket(File(directory, "s"), SecretVault(File(directory, "v")), trees) { peer }.open()
            val bun = File(context.applicationInfo.nativeLibraryDir, "libbun.so").path
            // Bun 须能列出脚本所在的目录，应用无权列出 /data/local/tmp。
            val local = File(script).copyTo(File(directory, "proxy.js"))
            val process = ProcessBuilder(bun, local.path).redirectErrorStream(true).apply {
                environment()["TREE_SOCKET"] = socket.path
                environment()["TREE_TRANSFER"] = File(context.filesDir, "qywork/tree-transfer").path
                environment()["TREE_PORT"] = arguments.getString("treePort")
                environment()["TREE_KEY"] = arguments.getString("treeKey")
            }.start()
            // 先登记进程号再允许脚本连接。
            peer = Engine.pidOf(process)
            process.outputStream.close()
            val output = process.inputStream.bufferedReader().readText()
            assertEquals(output, 0, process.waitFor())
        } finally {
            directory.deleteRecursively()
        }
    }
}
