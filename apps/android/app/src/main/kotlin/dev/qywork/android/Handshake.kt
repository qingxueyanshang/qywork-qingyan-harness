package dev.qywork.android

/** 本机服务的接入点。端口与令牌在应用进程存活期间不变，服务重启后页面可以直接重连。 */
data class Endpoint(val port: Int, val token: String) {
    val origin: String get() = "http://127.0.0.1:$port"

    /** 页面地址。令牌只放在 fragment 中，页面读取后立即从地址栏清除。 */
    val pageUrl: String get() = "$origin/?android=1#t=$token"

    /** 令牌不得随日志输出。 */
    override fun toString(): String = "Endpoint(port=$port)"
}

/** 从 `qy serve --print-token` 的标准输出中取得接入点，两行齐全后返回。 */
class Handshake {
    private var token: String? = null
    private var port: Int? = null

    fun accept(line: String): Endpoint? {
        val text = line.trim()
        when {
            text.startsWith(TOKEN) -> token = text.removePrefix(TOKEN).ifEmpty { null }
            text.startsWith(PORT) -> port = text.removePrefix(PORT).toIntOrNull()?.takeIf { it in 1..65535 }
            else -> return null
        }
        return Endpoint(port ?: return null, token ?: return null)
    }

    private companion object {
        const val TOKEN = "QYWORK_TOKEN="
        const val PORT = "QYWORK_PORT="
    }
}
