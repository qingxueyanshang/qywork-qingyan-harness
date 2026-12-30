package dev.qywork.android

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.zip.ZipInputStream

/**
 * 把安装包中的服务脚本解压到私有目录。
 *
 * 目录名取内容标识：标识不变时直接使用，升级后解压到新目录再删除其余目录。解压先写入临时目录，
 * 全部写入后改名，中途中断不会留下看似完整的目录。
 */
object SidecarFiles {
    private const val PARTIAL = ".partial"

    fun install(context: Context): File {
        val id = context.assets.open("sidecar.id").bufferedReader().use { it.readText().trim() }
        if (!id.matches(Regex("[0-9a-f]{64}"))) throw IOException("安装包中的服务脚本标识无效")
        val root = File(context.noBackupFilesDir, "sidecar")
        val target = File(root, id)
        if (!target.isDirectory) {
            val partial = File(root, PARTIAL)
            partial.deleteRecursively()
            if (!partial.mkdirs()) throw IOException("无法创建服务脚本目录")
            ZipInputStream(context.assets.open("sidecar.zip").buffered()).use { unzip(it, partial) }
            if (!partial.renameTo(target)) throw IOException("无法启用服务脚本目录")
        }
        root.listFiles()?.filter { it.name != id }?.forEach { it.deleteRecursively() }
        return target
    }

    /** 拒绝解析后位于目标目录之外的条目。 */
    fun unzip(zip: ZipInputStream, target: File) {
        val base = target.canonicalPath + File.separator
        while (true) {
            val entry = zip.nextEntry ?: return
            val file = File(target, entry.name)
            if (!file.canonicalPath.startsWith(base)) throw IOException("压缩包条目越界：${entry.name}")
            if (entry.isDirectory) {
                file.mkdirs()
                continue
            }
            file.parentFile?.mkdirs()
            FileOutputStream(file).use { out ->
                zip.copyTo(out)
                // 改名先于数据落盘时，断电后得到的是名称完整而内容为空的目录。
                out.fd.sync()
            }
        }
    }
}
