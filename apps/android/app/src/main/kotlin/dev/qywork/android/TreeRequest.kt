package dev.qywork.android

import java.io.IOException
import org.json.JSONException
import org.json.JSONObject

/** 目录操作的失败。`message` 显示给用户并可能进入远程答复，不得包含目录的系统地址。 */
class TreeError(val code: String, message: String) : IOException(message) {
    /** HTTP 状态行。调用方以 `code` 区分原因，状态只表示类别。 */
    val status: String
        get() = when (code) {
            "ENOENT" -> "404 Not Found"
            "EACCES" -> "403 Forbidden"
            "EINVAL" -> "400 Bad Request"
            "EIO" -> "500 Internal Server Error"
            else -> "409 Conflict"
        }
}

/** `POST /tree` 的一个请求，字段已按操作核对。路径为逐级名称，根为空列表。 */
class TreeRequest private constructor(
    val id: String,
    val op: String,
    val path: List<String>,
    val to: List<String>,
    val file: String,
    val expected: String?,
    val offset: Long,
    val length: Long,
) {
    companion object {
        private val HASH = Regex("[0-9a-f]{64}")
        private val TRANSFER = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
        private val OPERATIONS = setOf("stat", "list", "read", "write", "mkdir", "rename", "delete", "release")
        private val CHANGES = setOf("write", "mkdir", "rename", "delete")

        fun parse(body: ByteArray): TreeRequest {
            val json = try {
                JSONObject(String(body))
            } catch (_: JSONException) {
                invalid("请求格式无效")
            }
            val op = json.text("op")?.takeIf { it in OPERATIONS } ?: invalid("不支持的文件夹操作")
            val path = segments(json.text("path") ?: invalid("缺少路径"))
            if (path.isEmpty() && op in CHANGES) invalid("不能修改项目的根文件夹")
            if (path.isNotEmpty() && op == "release") invalid("只能解除整个文件夹的授权")
            val to = if (op == "rename") segments(json.text("to") ?: invalid("缺少新名称")) else emptyList()
            if (op == "rename" && to.isEmpty()) invalid("不能替换项目的根文件夹")
            val file = json.text("file") ?: ""
            if ((op == "read" || op == "write") && !TRANSFER.matches(file)) invalid("交接文件名无效")
            return TreeRequest(
                id = json.text("id")?.takeIf(HASH::matches) ?: invalid("文件夹授权标识无效"),
                op = op,
                path = path,
                to = to,
                file = file,
                expected = json.text("expected")?.also { if (!HASH.matches(it)) invalid("原文件校验值无效") },
                offset = json.count("offset") ?: 0,
                length = json.count("length") ?: Long.MAX_VALUE,
            )
        }

        /** 名称按字面使用，不解码。反斜杠在其他设备上是分隔符，不接受。 */
        private fun segments(path: String): List<String> {
            if (path.isEmpty()) return emptyList()
            return path.split('/').onEach {
                if (!addressable(it) || '\\' in it) invalid("路径无效")
            }
        }

        /** 能否作为路径中的一级名称。 */
        fun addressable(name: String): Boolean =
            name.isNotEmpty() && name != "." && name != ".." && '/' !in name && '\u0000' !in name

        private fun JSONObject.text(key: String): String? =
            if (has(key)) opt(key) as? String ?: invalid("字段 $key 无效") else null

        private fun JSONObject.count(key: String): Long? {
            if (!has(key)) return null
            val value = when (val raw = opt(key)) {
                is Int -> raw.toLong()
                is Long -> raw
                else -> -1
            }
            return if (value >= 0) value else invalid("字段 $key 无效")
        }

        private fun invalid(message: String): Nothing = throw TreeError("EINVAL", message)
    }
}
