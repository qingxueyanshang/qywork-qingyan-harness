package dev.qywork.android

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/**
 * 更新清单与安装包的下载。
 *
 * 更新文件以清单中的 SHA-256 命名，长度与哈希都相符后才从 `.part` 改名。未完成的部分保留，
 * 连接中断、应用被系统终止后从断点继续。
 */
class UpdateDownload(
    private val directory: File,
    private val userAgent: String,
    private val retryDelaysMs: List<Long> = listOf(1_000, 3_000, 10_000),
    private val previewToken: String = "",
) {
    /** 重试不能改变结果的失败。 */
    private class Rejected(message: String) : IOException(message)

    // 不跟随重定向：来源只核对清单中的地址，跳转会绕过该核对。
    // 只限制两次读取的间隔，不限制总时长：慢速网络下数据仍在到达时不中止。
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    @Volatile private var call: Call? = null

    /** 中断进行中的请求。调用方同时取消所在的协程。 */
    fun cancel() {
        call?.cancel()
    }

    suspend fun manifest(url: String): String? = withContext(Dispatchers.IO) {
        open(url).use { response ->
            if (response.code == 404 || response.code == 204) return@use null
            if (response.code != 200) throw IOException("无法读取更新清单（${response.code}）")
            val source = response.body!!.source()
            if (source.request(UpdateManifest.MAX_CHARS + 1)) throw IOException("更新清单无效：内容过长")
            source.readUtf8()
        }
    }

    /** 已下载并且内容完整的安装包。 */
    fun stored(release: Release): File? {
        val file = File(directory, "${release.sha256}.${release.extension}")
        if (file.length() != release.bytes) return null
        if (sha256(file) == release.sha256) return file
        file.delete()
        return null
    }

    /** 删除 `release` 以外的安装包与未完成的部分。 */
    fun retain(release: Release?) {
        directory.listFiles()?.forEach { if (release == null || it.nameWithoutExtension != release.sha256) it.delete() }
    }

    suspend fun fetch(release: Release, onProgress: (Double) -> Unit): File = withContext(Dispatchers.IO) {
        if (!directory.isDirectory && !directory.mkdirs()) throw IOException("无法创建下载目录")
        val part = File(directory, "${release.sha256}.part")
        var failures = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val before = part.length()
            try {
                receive(release, part, onProgress)
                break
            } catch (error: IOException) {
                currentCoroutineContext().ensureActive()
                if (error is Rejected) throw error
                // 只累计没有取得新数据的失败：不稳定的网络下每次都能前进时继续下载。
                failures = if (part.length() > before) 1 else failures + 1
                if (failures > retryDelaysMs.size) throw IOException("下载中断：${error.message}", error)
                delay(retryDelaysMs[failures - 1])
            }
        }
        if (sha256(part) != release.sha256) {
            part.delete()
            throw IOException("安装包校验未通过：内容与清单不符")
        }
        val file = File(directory, "${release.sha256}.${release.extension}")
        if (!part.renameTo(file)) throw IOException("无法保存安装包")
        file
    }

    private suspend fun receive(release: Release, part: File, onProgress: (Double) -> Unit) {
        if (part.length() > release.bytes) part.delete()
        val have = part.length()
        if (have == release.bytes) return
        if (directory.usableSpace < release.bytes - have) throw Rejected("存储空间不足，无法下载更新")
        open(release.url, have).use { response ->
            val offset = when (response.code) {
                200 -> 0
                206 -> have
                416 -> {
                    part.delete()
                    throw IOException("服务器不接受断点")
                }
                408, 429, in 500..599 -> throw IOException("服务器返回 ${response.code}")
                else -> throw Rejected("无法下载安装包（${response.code}）")
            }
            val range = response.header("Content-Range")
            if (response.code == 206 && range != "bytes $have-${release.bytes - 1}/${release.bytes}") {
                part.delete()
                throw IOException("服务器返回的断点不符")
            }
            val body = response.body!!
            if (body.contentLength() !in setOf(-1, release.bytes - offset)) {
                part.delete()
                throw Rejected("安装包校验未通过：长度与清单不符")
            }
            var received = offset
            FileOutputStream(part, offset > 0).use { output ->
                val buffer = ByteArray(64 * 1024)
                val input = body.byteStream()
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    received += count
                    if (received > release.bytes) break
                    output.write(buffer, 0, count)
                    onProgress(received * 100.0 / release.bytes)
                }
                output.fd.sync()
            }
            if (received > release.bytes) {
                part.delete()
                throw Rejected("安装包校验未通过：长度与清单不符")
            }
            if (received < release.bytes) throw IOException("连接提前结束")
        }
    }

    private fun open(url: String, offset: Long = 0): Response {
        val request = Request.Builder().url(url)
            .header("User-Agent", userAgent)
            .header("Cache-Control", "no-cache")
            // 压缩传输时长度与断点按压缩后的内容计算，无法与清单核对。
            .header("Accept-Encoding", "identity")
        if (previewToken.isNotEmpty()) request.header("Authorization", "Bearer $previewToken")
        if (offset > 0) request.header("Range", "bytes=$offset-")
        return client.newCall(request.build()).also { call = it }.execute()
    }

    companion object {
        fun sha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    digest.update(buffer, 0, count)
                }
            }
            return hex(digest.digest())
        }

        fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
    }
}
