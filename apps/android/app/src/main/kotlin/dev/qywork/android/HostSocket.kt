package dev.qywork.android

import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import android.system.Os
import android.util.Log
import dev.qywork.android.browser.BrowserHost
import dev.qywork.android.render.DocumentRenderHost
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * 供 `qy serve` 使用的宿主接口：私有目录中的 Unix 域套接字，其上为 HTTP/1.1。
 *
 * | 请求 | 答复 |
 * |---|---|
 * | `GET /secrets/<name>` | 200 与原始字节；404 没有该条目 |
 * | `PUT /secrets/<name>` | 204，已落盘；503 Keystore 不可用 |
 * | `DELETE /secrets/<name>` | 204 |
 * | `POST /tree` | 授权文件夹的操作，请求与答复见 [TreeRequest] 与 [DocumentTrees] |
 * | `POST /video` | 由 [VideoCodecHost] 核对本次交接标识并处理视频 |
 * | `POST /render/key`、`GET /render/status` | 更新专用渲染凭据、查询前台渲染窗口 |
 *
 * 鉴权依据是内核给出的对端进程号，只接受服务进程本身：同一应用的其他进程具有相同的 UID，
 * 只核对 UID 时，服务启动的插件与命令同样能读取凭据。日志不记录正文。
 */
class HostSocket(
    directory: File,
    private val secrets: SecretVault,
    private val trees: DocumentTrees,
    private val video: VideoCodecHost? = null,
    private val peer: () -> Int?,
) {
    private val file = File(directory, "host.sock")
    private val workers = Executors.newCachedThreadPool()

    /** 绑定后的套接字。持有引用以避免被回收后关闭描述符。 */
    private var bound: LocalSocket? = null

    /** 开始监听，返回套接字文件。已在监听时直接返回。 */
    @Synchronized
    fun open(): File {
        if (bound != null) return file
        file.parentFile?.run {
            mkdirs()
            Os.chmod(path, PRIVATE_DIRECTORY)
        }
        // 上一个应用进程留下的套接字文件，存在时绑定失败。
        file.delete()
        val socket = LocalSocket()
        socket.bind(LocalSocketAddress(file.path, LocalSocketAddress.Namespace.FILESYSTEM))
        Os.chmod(file.path, PRIVATE_FILE)
        val server = LocalServerSocket(socket.fileDescriptor)
        bound = socket
        thread(name = "qy-host-socket", isDaemon = true) {
            while (true) {
                val connection = try {
                    server.accept()
                } catch (error: IOException) {
                    Log.e(Host.TAG, "宿主套接字停止接受连接：${error.message}")
                    break
                }
                workers.execute { serve(connection) }
            }
        }
        return file
    }

    private fun serve(connection: LocalSocket) {
        connection.use {
            try {
                val credentials = it.peerCredentials
                if (credentials.uid != Process.myUid() || credentials.pid != peer()) {
                    Log.w(Host.TAG, "拒绝宿主套接字连接 pid=${credentials.pid}")
                    return
                }
                it.soTimeout = TIMEOUT_MS
                val request = HostRequest.read(it.inputStream)
                val (status, body) = when {
                    request == null -> BAD_REQUEST to EMPTY
                    request.path == "/render/key" || request.path == "/render/status" ->
                        DocumentRenderHost.answer(request, credentials.pid, peer)
                    else -> answer(request)
                }
                if (request != null) Log.i(Host.TAG, "宿主接口 ${request.method} ${request.path} $status")
                // 204 答复不允许带 Content-Length。
                val length = if (status == NO_CONTENT) "" else "Content-Length: ${body.size}\r\n"
                val head = "HTTP/1.1 $status\r\n${length}Connection: close\r\n\r\n"
                it.outputStream.write(head.toByteArray() + body)
                it.outputStream.flush()
            } catch (error: IOException) {
                Log.w(Host.TAG, "宿主套接字连接中断：${error.message}")
            }
        }
    }

    private fun answer(request: HostRequest): Pair<String, ByteArray> {
        if (request.method == "POST" && request.path == "/tree") {
            val (status, body) = trees.answer(request.body)
            return status to body.toByteArray()
        }
        if (request.method == "POST" && request.path == "/video" && video != null) return video.answer(request.body)
        if (request.method == "POST" && request.path == "/browser/profile") {
            val identity = request.body.toString(Charsets.UTF_8)
            if (identity.isNotEmpty() && !identity.matches(Regex("[0-9a-f]{64}"))) return BAD_REQUEST to EMPTY
            BrowserHost.profile(identity.ifEmpty { null })
            return NO_CONTENT to EMPTY
        }
        if (request.method == "POST" && request.path == "/browser") return BrowserHost.answer(request.body)
        val name = SECRET_PATH.matchEntire(request.path)?.groupValues?.get(1) ?: return BAD_REQUEST to EMPTY
        return try {
            when (request.method) {
                "GET" -> secrets.read(name)?.let { "200 OK" to it } ?: ("404 Not Found" to EMPTY)
                "PUT" -> if (request.body.isEmpty()) {
                    BAD_REQUEST to EMPTY
                } else {
                    secrets.write(name, request.body)
                    NO_CONTENT to EMPTY
                }
                "DELETE" -> {
                    secrets.delete(name)
                    NO_CONTENT to EMPTY
                }
                else -> "405 Method Not Allowed" to EMPTY
            }
        } catch (error: Exception) {
            // Keystore 的失败以多种受检与非受检异常抛出，统一答复为不可用，原有条目不变。
            Log.e(Host.TAG, "凭据存储不可用", error)
            "503 Service Unavailable" to EMPTY
        }
    }

    private companion object {
        const val TIMEOUT_MS = 5_000
        const val PRIVATE_DIRECTORY = 448 // 0700
        const val PRIVATE_FILE = 384 // 0600
        const val BAD_REQUEST = "400 Bad Request"
        const val NO_CONTENT = "204 No Content"
        val EMPTY = ByteArray(0)
        val SECRET_PATH = Regex("/secrets/([a-z0-9][a-z0-9-]{0,63})")
    }
}
