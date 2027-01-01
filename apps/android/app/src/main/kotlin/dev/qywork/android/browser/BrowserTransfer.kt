package dev.qywork.android.browser

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject

internal data class Upload(val source: File, val name: String, val bytes: Long)

/** 只按一次性交接编号寻址，不使用显示名和网站建议名构造路径。 */
internal class BrowserTransfer(private val directory: File) {
    private val fileId = Regex("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")

    private fun path(id: String): File {
        require(fileId.matches(id))
        require(directory.canonicalFile == directory.absoluteFile && directory.isDirectory)
        return File(directory, id)
    }

    fun uploads(files: JSONArray, multiple: Boolean): List<Upload> {
        require(files.length() > 0 && (multiple || files.length() == 1))
        val seen = mutableSetOf<String>()
        return List(files.length()) { index ->
            val item = files.getJSONObject(index)
            val id = item.id("id")
            require(seen.add(id))
            val source = path(id)
            val name = item.opt("name") as? String ?: refuse("invalid_argument")
            require(name.isNotEmpty() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it < ' ' })
            val bytes = item.opt("bytes")
            require(bytes is Int || bytes is Long)
            require(Files.isRegularFile(source.toPath(), NOFOLLOW_LINKS) && source.length() == item.getLong("bytes"))
            Upload(source, name, item.getLong("bytes"))
        }
    }

    fun checkDownload(id: String) {
        if (!Files.notExists(path(id).toPath(), NOFOLLOW_LINKS)) refuse("download_blocked")
    }

    /** 关流前或长度核对失败的文件不能交给服务，创建冲突不得删除已有文件。 */
    fun save(id: String, input: InputStream, length: Long, active: () -> Boolean): File {
        val file = path(id)
        if (!active()) refuse("aborted")
        val stream = Files.newOutputStream(file.toPath(), CREATE_NEW)
        try {
            stream.use { output ->
                val buffer = ByteArray(64 * 1024)
                var count = 0L
                while (active()) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (!active()) refuse("aborted")
                    output.write(buffer, 0, read)
                    count += read
                }
                if (!active()) refuse("aborted")
                if (length >= 0 && count != length) refuse("download_blocked")
            }
            return file
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    /** 仅接受本次点击对应的同源下载回调。不得把资料 Cookie 转发到重定向目标。 */
    suspend fun download(id: String, url: HttpUrl, cookie: String?, agent: String, idle: Long, length: Long): JSONObject {
        val client = OkHttpClient.Builder().dns(ExternalDns).followRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(idle, TimeUnit.MILLISECONDS).readTimeout(idle, TimeUnit.MILLISECONDS).build()
        val request = Request.Builder().url(url).header("User-Agent", agent).header("Accept-Encoding", "identity")
            .apply { if (cookie != null) header("Cookie", cookie) }.build()
        val file = suspendCancellableCoroutine { continuation ->
            val download = client.newCall(request)
            continuation.invokeOnCancellation { download.cancel() }
            download.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(Refusal("download_blocked"))
                }

                override fun onResponse(call: Call, response: Response) {
                    try {
                        val file = response.use {
                            if (it.code != 200) refuse("download_blocked")
                            val body = it.body ?: refuse("download_blocked")
                            if (length > 0 && body.contentLength() >= 0 && length != body.contentLength()) {
                                refuse("download_blocked")
                            }
                            save(id, body.byteStream(), if (length > 0) length else body.contentLength()) {
                                continuation.isActive
                            }
                        }
                        continuation.resume(file) { _, created, _ -> created.delete() }
                    } catch (_: Exception) {
                        continuation.resumeWithException(Refusal("download_blocked"))
                    }
                }
            })
        }
        return JSONObject().put("downloadId", id).put("bytes", file.length())
    }
}
