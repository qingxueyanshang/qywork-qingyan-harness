package dev.qywork.android

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Log
import android.webkit.CookieManager
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * 把页面交来的内容写入用户在系统「另存为」中选择的位置。
 *
 * 只有 [close] 成功的文件保留，其余一律删除，不留下内容不完整的文件。`choose` 打开系统选择器，取消时返回 `null`。
 */
class FileSaver(
    private val resolver: ContentResolver,
    private val scope: CoroutineScope,
    private val choose: suspend (name: String, mime: String) -> Uri?,
    private val report: (Int) -> Unit,
) {
    private class Target(val uri: Uri, val out: OutputStream, val notify: Boolean)

    private val client = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).build()
    private val targets = HashMap<Int, Target>()
    private var sequence = 0

    suspend fun open(name: String, mime: String?, notify: Boolean): Int? {
        val safe = FileNames.safe(name)
        val uri = choose(safe, FileNames.mimeOf(safe, mime)) ?: return null
        val out = withContext(Dispatchers.IO) { resolver.openOutputStream(uri, "wt") }
            ?: throw IOException("无法写入所选位置")
        return synchronized(targets) { (++sequence).also { targets[it] = Target(uri, out, notify) } }
    }

    suspend fun write(file: Int, bytes: ByteArray) = withContext(Dispatchers.IO) {
        val target = synchronized(targets) { targets[file] } ?: throw IOException("文件已关闭")
        try {
            target.out.write(bytes)
        } catch (error: IOException) {
            abort(file)
            if (target.notify) report(R.string.save_failed)
            throw IOException("写入失败，可能是存储空间不足", error)
        }
    }

    suspend fun close(file: Int) = withContext(Dispatchers.IO) {
        val target = synchronized(targets) { targets.remove(file) } ?: throw IOException("文件已关闭")
        try {
            target.out.close()
        } catch (error: IOException) {
            discard(target)
            if (target.notify) report(R.string.save_failed)
            throw IOException("写入失败，可能是存储空间不足", error)
        }
        if (target.notify) report(R.string.save_done)
    }

    suspend fun abort(file: Int) = withContext(Dispatchers.IO) {
        synchronized(targets) { targets.remove(file) }?.let(::discard)
    }

    /** 页面离开后不会再有后续内容。 */
    fun abortAll() {
        val open = synchronized(targets) { targets.values.toList().also { targets.clear() } }
        if (open.isNotEmpty()) scope.launch(Dispatchers.IO) { open.forEach(::discard) }
    }

    /** 由宿主请求 `url` 并保存。选择器先于请求打开，取消时不产生请求。 */
    suspend fun download(url: String, name: String, mime: String?) {
        val file = try {
            open(name, mime, notify = true) ?: return
        } catch (error: IOException) {
            Log.w(Host.TAG, "无法打开保存位置：${error.message}")
            return report(R.string.save_failed)
        }
        try {
            withContext(Dispatchers.IO) {
                val request = Request.Builder().url(url).apply {
                    CookieManager.getInstance().getCookie(url)?.let { header("Cookie", it) }
                }.build()
                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
                    val input = response.body!!.byteStream()
                    val buffer = ByteArray(128 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        write(file, buffer.copyOf(count))
                    }
                }
            }
            close(file)
        } catch (error: IOException) {
            Log.w(Host.TAG, "下载失败：${error.message}")
            // 写入与关闭失败时已删除文件并提示，此处只处理请求失败。
            if (synchronized(targets) { file in targets }) {
                abort(file)
                report(R.string.save_failed)
            }
        }
    }

    private fun discard(target: Target) {
        runCatching { target.out.close() }
        runCatching { DocumentsContract.deleteDocument(resolver, target.uri) }
            .onFailure { Log.w(Host.TAG, "无法删除未完成的文件：${it.message}") }
    }
}
