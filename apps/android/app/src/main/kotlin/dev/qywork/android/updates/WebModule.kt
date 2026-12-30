package dev.qywork.android.updates

import dev.qywork.android.Release
import dev.qywork.android.UpdateDownload
import dev.qywork.android.UpdateManifest
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/** 模块签名覆盖适用范围和压缩包摘要。公钥只取安装包内的 P-256 公钥，下载地址由本机计算。 */
class WebModule(
    private val directory: File,
    private val channel: String,
    private val version: String,
    private val build: Long,
    private val publicKey: String,
) {
    private val manifest = File(directory, "selected.json")
    private val enabled get() = publicKey.isNotEmpty()

    @Volatile var revision = 0L
        private set

    private fun base(root: String) = "$root/web/$version/$build"

    suspend fun candidate(downloads: UpdateDownload, root: String): Release? {
        if (!enabled) return null
        val text = downloads.manifest("${base(root)}/latest.json") ?: return null
        return parse(text, root).takeIf { it.revision!! > revision }
    }

    fun parse(text: String, root: String): Release {
        val data = UpdateManifest.json(text)
        if (data.opt("os") != "android" || data.opt("channel") != channel || data.opt("version") != version ||
            UpdateManifest.integer(data.opt("build")) != build
        ) throw IOException("界面补丁与本机版本、构建号或更新通道不符")
        val number = UpdateManifest.integer(data.opt("revision"))?.takeIf { it in 1..UpdateManifest.MAX_VERSION_CODE }
            ?: throw IOException("界面修订号无效")
        val size = UpdateManifest.integer(data.opt("bytes"))?.takeIf { it in 1..MAX_BYTES }
            ?: throw IOException("界面补丁长度无效")
        val hash = (data.opt("sha256") as? String)?.takeIf { it.matches(Regex("[a-f0-9]{64}")) }
            ?: throw IOException("界面补丁摘要无效")
        val notes = data.opt("notes") as? String ?: throw IOException("界面补丁缺少更新说明")
        val signature = data.opt("signature") as? String ?: throw IOException("界面补丁缺少签名")
        val payload = "QyWork-Web-1\n$channel\nandroid\n$version\n$build\n$number\n$size\n$hash\n"
        if (!validSignature(payload, signature)) throw IOException("界面补丁签名无效")
        return Release(version, build, notes, "${base(root)}/$number/web.zip", hash, size, channel, number, text)
    }

    private fun validSignature(payload: String, encoded: String): Boolean = try {
        val decoder = Base64.getDecoder()
        val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(decoder.decode(publicKey)))
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(key)
            update(payload.toByteArray())
            verify(decoder.decode(encoded))
        }
    } catch (_: GeneralSecurityException) {
        false
    } catch (_: IllegalArgumentException) {
        false
    }

    private fun archive(release: Release) = File(directory, "${release.sha256}.zip")

    /** 仅原子替换选择记录，不改写正在提供给本机服务的静态文件。 */
    @Synchronized
    fun install(file: File, release: Release) {
        val text = release.manifest ?: throw IOException("缺少界面补丁清单")
        val verified = parse(text, "")
        if (verified.revision!! <= revision) throw IOException("界面修订号未递增")
        directory.mkdirs()
        val temp = File.createTempFile("web-", ".tmp", directory)
        try {
            temp.outputStream().use { out ->
                file.inputStream().use { it.copyTo(out) }
                out.fd.sync()
            }
            verify(temp, verified)
            WebBundle.read(temp, null)
            Files.move(temp.toPath(), archive(verified).toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
            temp.outputStream().use {
                it.write(text.toByteArray())
                it.fd.sync()
            }
            Files.move(temp.toPath(), manifest.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            temp.delete()
        }
    }

    /** 每次启动都由已验签的原件重建独立目录，绝不直接信任上次解压的脚本。 */
    @Synchronized
    fun start(): File? {
        revision = 0
        if (!enabled || !manifest.isFile) return null
        if (manifest.length() > UpdateManifest.MAX_CHARS) throw IOException("界面补丁清单过长")
        val release = parse(manifest.readText(), "")
        val zip = archive(release)
        verify(zip, release)
        val target = Files.createTempDirectory(directory.toPath(), "static-").toFile()
        try {
            WebBundle.read(zip, target)
        } catch (error: IOException) {
            target.deleteRecursively()
            throw error
        }
        directory.listFiles()?.forEach { file ->
            if (file != zip && file.name.matches(Regex("[a-f0-9]{64}\\.zip"))) file.delete()
            if (file != target && file.name.startsWith("static-") && file.isDirectory) {
                // 不跟随旧目录中的链接。
                Files.walk(file.toPath()).use { paths ->
                    paths.sorted(Comparator.reverseOrder()).forEach { it.toFile().delete() }
                }
            }
        }
        revision = release.revision!!
        return target
    }

    private fun verify(file: File, release: Release) {
        if (file.length() != release.bytes || UpdateDownload.sha256(file) != release.sha256) {
            throw IOException("界面补丁与签名清单不符")
        }
    }

    private companion object {
        const val MAX_BYTES = 64L * 1024 * 1024
    }
}
