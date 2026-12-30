package dev.qywork.android

import android.webkit.MimeTypeMap
import java.net.URLDecoder

/** 文件选择与保存中的名称和类型换算。 */
object FileNames {
    private const val ANY = "*/*"
    private const val FALLBACK = "download"

    /** `accept` 的条目（MIME 类型或 `.扩展名`）换算为系统选择器使用的类型。含无法识别的扩展名时不限制类型。 */
    fun pickerTypes(accept: Array<String>, mimeOf: (String) -> String? = ::mimeOfExtension): List<String> {
        val entries = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        val types = entries.map { entry ->
            if (entry.startsWith('.')) mimeOf(entry.drop(1)) ?: return listOf(ANY) else entry
        }
        return types.distinct().ifEmpty { listOf(ANY) }
    }

    /** 建议文件名：去掉路径与系统不接受的字符。 */
    fun safe(name: String): String = name.substringAfterLast('/').substringAfterLast('\\')
        .map { if (it < ' ' || it in ":*?\"<>|") '_' else it }.joinToString("")
        .trim().ifEmpty { FALLBACK }

    /** 名称的扩展名优先：系统按类型补充扩展名，类型与名称不符时会得到两个扩展名。 */
    fun mimeOf(name: String, declared: String?): String = mimeOfExtension(name.substringAfterLast('.', ""))
        ?: declared?.substringBefore(';')?.trim()?.takeIf { it.contains('/') && !name.contains('.') }
        ?: "application/octet-stream"

    /** `Content-Disposition` 中的文件名，`filename*` 优先；没有时取地址的最后一段。 */
    fun ofDownload(disposition: String?, path: String): String {
        val extended = disposition?.let { Regex("filename\\*\\s*=\\s*UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(it) }
        if (extended != null) return safe(decode(extended.groupValues[1].trim()))
        val plain = disposition?.let { Regex("filename\\s*=\\s*(\"[^\"]*\"|[^;]+)", RegexOption.IGNORE_CASE).find(it) }
        return safe(plain?.groupValues?.get(1)?.trim()?.trim('"') ?: decode(path.substringAfterLast('/')))
    }

    private fun decode(text: String): String =
        runCatching { URLDecoder.decode(text.replace("+", "%2B"), "UTF-8") }.getOrDefault(text)

    private fun mimeOfExtension(extension: String): String? =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension.lowercase())
}
