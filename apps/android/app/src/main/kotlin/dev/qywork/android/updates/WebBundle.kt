package dev.qywork.android.updates

import java.io.File
import java.io.IOException
import java.util.zip.ZipInputStream

/** 只在新建私有目录中创建网页文件，不还原归档中的文件属性、链接或执行权限。 */
object WebBundle {
    private const val MAX_FILES = 4096
    private const val MAX_CONTENT = 256L * 1024 * 1024
    private val pages = setOf("index.html", "pet.html", "render.html")
    private val component = Regex("[a-zA-Z0-9_-][a-zA-Z0-9_.-]*")

    private fun allowed(name: String): Boolean = name in pages || (
        name.startsWith("assets/") && name.length <= 512 && !name.contains("..") &&
            name.split('/').all { component.matches(it) && !it.endsWith('.') } &&
            !name.endsWith(".html", ignoreCase = true)
        )

    /** 只检查时不写入磁盘，解压与检查使用相同的长度、条目和路径规则。 */
    fun read(file: File, target: File?) {
        val names = mutableSetOf<String>()
        var total = 0L
        val buffer = ByteArray(64 * 1024)
        try {
            ZipInputStream(file.inputStream().buffered()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    val name = entry.name
                    if (!allowed(name) || !names.add(name) || names.size > MAX_FILES) {
                        throw IOException("界面补丁包含无效的资源路径")
                    }
                    val out = target?.let { root ->
                        val path = File(root, name)
                        path.parentFile?.mkdirs()
                        if (!path.createNewFile()) throw IOException("界面补丁的资源路径重复")
                        path.outputStream()
                    }
                    val before = total
                    out.use {
                        while (true) {
                            val count = zip.read(buffer)
                            if (count < 0) break
                            total += count
                            if (total > MAX_CONTENT) throw IOException("界面补丁解压后过大")
                            it?.write(buffer, 0, count)
                        }
                    }
                    if (total == before) throw IOException("界面补丁包含空文件")
                }
            }
        } catch (error: IllegalArgumentException) {
            throw IOException("界面补丁压缩包无效", error)
        }
        if ("index.html" !in names) throw IOException("界面补丁缺少入口页")
    }
}
