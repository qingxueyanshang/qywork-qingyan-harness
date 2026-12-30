package dev.qywork.android

import android.app.Application
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.zip.ZipFile
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull

/** 用户在系统的确认窗口中取消，或确认窗口没有结果就已关闭。 */
class InstallAborted : IOException("已取消安装")

/** 读取安装包身份，并经系统安装程序覆盖安装。是否安装由用户在系统的确认窗口中决定。 */
class UpdateInstaller(private val app: Application) {
    private val packages = app.packageManager

    val installed: PackageIdentity by lazy {
        val info = packages.getPackageInfo(app.packageName, SIGNING)
        // 系统按安装时选定的架构命名该目录。
        val abi = if (File(app.applicationInfo.nativeLibraryDir).name == "arm64") "arm64-v8a" else "x86_64"
        identity(info, setOf(abi))
    }

    fun inspect(apk: File): PackageIdentity {
        val info = packages.getPackageArchiveInfo(apk.path, SIGNING) ?: throw IOException("安装包校验未通过：无法解析")
        val abis = ZipFile(apk).use { zip ->
            zip.entries().asSequence().mapNotNull { LIBRARY.find(it.name)?.groupValues?.get(1) }.toSet()
        }
        return identity(info, abis)
    }

    @Suppress("DEPRECATION") // 部分系统版本读取安装包文件时只填写旧字段。
    private fun identity(info: PackageInfo, abis: Set<String>): PackageIdentity {
        val certificates = info.signingInfo?.apkContentsSigners ?: info.signatures ?: emptyArray()
        val sha256 = MessageDigest.getInstance("SHA-256")
        return PackageIdentity(
            name = info.packageName,
            versionCode = PackageInfoCompat.getLongVersionCode(info),
            versionName = info.versionName,
            signers = certificates.map { UpdateDownload.hex(sha256.digest(it.toByteArray())) }.toSet(),
            abis = abis,
            channel = info.applicationInfo?.metaData?.getString("dev.qywork.android.UPDATE_CHANNEL"),
        )
    }

    fun allowed(): Boolean = packages.canRequestPackageInstalls()

    /**
     * 提交安装并等待结果。安装成功时系统终止本进程，因此只以失败或取消返回。
     * `confirm` 打开系统的确认窗口，窗口关闭后返回。
     */
    suspend fun install(apk: File, release: Release, confirm: suspend (Intent) -> Unit) {
        val installer = packages.packageInstaller
        val action = "${app.packageName}.INSTALL_STATUS"
        val results = Channel<Intent>(Channel.UNLIMITED)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                results.trySend(intent)
            }
        }
        ContextCompat.registerReceiver(app, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        var id = -1
        try {
            id = installer.createSession(parameters(release))
            // 系统在答复中填写结果，因此须可变；限定本应用后其他应用收不到也不能代发。
            val status = PendingIntent.getBroadcast(
                app,
                id,
                Intent(action).setPackage(app.packageName),
                PendingIntent.FLAG_UPDATE_CURRENT or
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0,
            )
            installer.openSession(id).use { session ->
                write(apk, release, session)
                session.commit(status.intentSender)
            }
            var closed: Float? = null
            while (true) {
                val result = next(installer, id, results, closed)
                if (result.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != id) continue
                when (result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                    PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                        val pending = installer.getSessionInfo(id)?.progress
                        confirm(
                            IntentCompat.getParcelableExtra(result, Intent.EXTRA_INTENT, Intent::class.java)
                                ?: throw IOException("系统没有提供安装确认窗口"),
                        )
                        closed = pending
                    }
                    PackageInstaller.STATUS_SUCCESS -> return
                    PackageInstaller.STATUS_FAILURE_ABORTED -> throw InstallAborted()
                    PackageInstaller.STATUS_FAILURE_STORAGE -> throw IOException("存储空间不足，无法安装更新")
                    else -> throw IOException(
                        "安装失败：${result.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "系统未说明原因"}",
                    )
                }
            }
        } catch (error: SecurityException) {
            throw IOException("系统拒绝安装：${error.message}", error)
        } catch (error: IllegalStateException) {
            throw IOException("系统拒绝安装：${error.message}", error)
        } finally {
            app.unregisterReceiver(receiver)
            // 仍在等待确认的安装随之失效；已结束的安装没有对应的会话。
            if (id >= 0) runCatching { installer.abandonSession(id) }
        }
    }

    /**
     * 等待下一个结果。`closed` 为确认窗口打开前的进度，窗口尚未打开过时为 `null`。
     *
     * 用户从桌面图标返回应用时，系统直接清除确认窗口而不给出结果。用户确认后安装进度随即变化，
     * 限时内既没有结果也没有进展时按取消处理，否则本机服务会一直拒绝新任务。
     */
    private suspend fun next(
        installer: PackageInstaller,
        id: Int,
        results: Channel<Intent>,
        closed: Float?,
    ): Intent {
        if (closed != null) {
            withTimeoutOrNull(CLOSED_GRACE_MS) { results.receive() }?.let { return it }
            val progress = installer.getSessionInfo(id)?.progress
            if (progress == null || progress == closed) throw InstallAborted()
        }
        return results.receive()
    }

    private fun parameters(release: Release) =
        PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(app.packageName)
            setSize(release.bytes)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
            }
        }

    /** 写入的同时重新计算哈希：校验与安装之间文件可能被改动。 */
    private fun write(apk: File, release: Release, session: PackageInstaller.Session) {
        val digest = MessageDigest.getInstance("SHA-256")
        session.openWrite("base.apk", 0, release.bytes).use { output ->
            apk.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    digest.update(buffer, 0, count)
                    output.write(buffer, 0, count)
                }
            }
            session.fsync(output)
        }
        if (UpdateDownload.hex(digest.digest()) != release.sha256) {
            throw IOException("安装包校验未通过：内容与清单不符")
        }
    }

    private companion object {
        @Suppress("DEPRECATION")
        const val SIGNING = PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES or
            PackageManager.GET_META_DATA
        const val CLOSED_GRACE_MS = 10_000L
        val LIBRARY = Regex("^lib/([^/]+)/")
    }
}
