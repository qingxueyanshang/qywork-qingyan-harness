package dev.qywork.android

import java.io.EOFException
import java.io.InputStream

/** 宿主套接字上的一个 HTTP/1.1 请求。只支持带 `Content-Length` 的正文。 */
class HostRequest(val method: String, val path: String, val body: ByteArray) {
    companion object {
        private const val MAX_HEAD_BYTES = 8 * 1024
        const val MAX_BODY_BYTES = 64 * 1024

        /** 请求格式无效或超出上限时返回 `null`。 */
        fun read(input: InputStream): HostRequest? {
            val head = readHead(input) ?: return null
            val lines = head.split("\r\n")
            val start = lines.first().split(' ')
            if (start.size != 3 || !start[2].startsWith("HTTP/1.")) return null
            val headers = lines.drop(1).associate { line ->
                line.substringBefore(':').trim().lowercase() to line.substringAfter(':', "").trim()
            }
            if ("transfer-encoding" in headers) return null
            val length = headers["content-length"]?.let { it.toIntOrNull() ?: return null } ?: 0
            if (length !in 0..MAX_BODY_BYTES) return null
            val body = ByteArray(length)
            var at = 0
            while (at < length) {
                val count = input.read(body, at, length - at)
                if (count < 0) throw EOFException()
                at += count
            }
            return HostRequest(start[0], start[1], body)
        }

        private fun readHead(input: InputStream): String? {
            val head = StringBuilder()
            while (!head.endsWith("\r\n\r\n")) {
                val byte = input.read()
                if (byte < 0) throw EOFException()
                if (head.length >= MAX_HEAD_BYTES) return null
                head.append(byte.toChar())
            }
            return head.removeSuffix("\r\n\r\n").toString()
        }
    }
}
