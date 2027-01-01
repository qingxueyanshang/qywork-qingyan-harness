package dev.qywork.android.browser

import java.net.InetAddress
import java.net.NetworkInterface
import java.security.MessageDigest
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal fun profileName(account: String): String {
    require(account.isNotBlank())
    val hash = MessageDigest.getInstance("SHA-256").digest(account.toByteArray())
    return "browser-" + hash.joinToString("") { "%02x".format(it) }
}

private val numeric = Regex("(?:0x[0-9a-f]+|[0-9]+)(?:\\.(?:0x[0-9a-f]+|[0-9]+))*")
private val blocked = listOf("localhost", "local", "qywork.io", "androidplatform.net")

/** 主框架、子资源和下载都只能使用外站 URL。拒绝浏览器会重解释的数字主机和用户信息。 */
internal fun external(raw: String): HttpUrl {
    val url = raw.toHttpUrlOrNull() ?: refuse("unsupported")
    val host = url.host.trimEnd('.')
    if (raw.any { it <= ' ' || it == '\\' } || '@' in raw.substringAfter("://").substringBefore('/').substringBefore('?') ||
        url.username.isNotEmpty() || url.password.isNotEmpty() || blocked.any { host == it || host.endsWith(".$it") }
    ) refuse("unsupported")
    if (numeric.matches(host) || ':' in host) {
        if (':' !in host && (host.split('.').size != 4 || host.split('.').any { it != it.toIntOrNull()?.toString() })) {
            refuse("unsupported")
        }
        val literal = runCatching { InetAddress.getByName(host) }.getOrNull() ?: refuse("unsupported")
        if (!publicAddress(literal)) refuse("unsupported")
    } else if ('.' !in host) refuse("unsupported")
    return url
}

private fun publicAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isSiteLocalAddress ||
        address.isLinkLocalAddress || address.isMulticastAddress
    ) return false
    val bytes = address.address
    val first = bytes[0].toInt() and 255
    return if (bytes.size == 4) {
        first != 0 && first < 224 && !(first == 100 && bytes[1].toInt() and 255 in 64..127)
    } else first in 32..63
}

/** 在网络线程核对全部解析结果；下载连接直接使用本次核对过的地址。 */
internal object ExternalDns : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        val addresses = Dns.SYSTEM.lookup(hostname)
        if (addresses.any { !publicAddress(it) || NetworkInterface.getByInetAddress(it) != null }) {
            throw java.net.UnknownHostException()
        }
        return addresses
    }
}
