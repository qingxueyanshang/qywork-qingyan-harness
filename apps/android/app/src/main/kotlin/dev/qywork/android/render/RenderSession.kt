package dev.qywork.android.render

import java.net.URI
import java.net.URISyntaxException
import org.json.JSONObject

/** 只保存当前服务的专用凭据；不持有页面的 API 令牌。 */
internal class RenderGrant(val pid: Int, private val key: String, private val peer: () -> Int?) {
    init {
        require(RenderSession.HEX.matches(key))
    }

    @Volatile private var revoked = false
    fun revoke() { revoked = true }
    fun valid() = !revoked && peer() == pid
    fun matches(pid: Int, key: String) = this.pid == pid && this.key == key
    val bearer get() = "Bearer $key"

    /** 当前渲染模块从 __QYWORK__ 读取请求凭据。禁止重定向、Cookie 和引用来源。 */
    fun script(entry: String): String = """
        if (window === top && location.href === '$entry') {
          Object.defineProperty(window, '__QYWORK__', {value: Object.freeze({token:'$key'})});
          const request = window.fetch.bind(window);
          Object.defineProperty(window, 'fetch', {value:(url, init) => request(url, {
            ...init, credentials:'omit', redirect:'error', referrerPolicy:'no-referrer'
          })});
        }
    """.trimIndent()
}

internal enum class RenderRoute { ENTRY, ASSET, NEXT, FILE, FONT, PAGE, DONE, FAIL }

/** 路径来自随包渲染器；文件读取与逐页回传只接受本页刚从队列领取的任务。 */
internal class RenderSession(val origin: String, val grant: RenderGrant) {
    val entry = "$origin/render.html"
    private var polling = false
    private var job: String? = null
    private var loaded = false
    private var worked = false
    private var reloading = false
    private var closed = false

    init {
        val port = origin.removePrefix("http://127.0.0.1:").toIntOrNull()
        require(port != null && port in 1..65535 && origin == "http://127.0.0.1:$port")
    }

    @Synchronized
    fun live() = !closed && grant.valid()

    @Synchronized
    fun ready() = live() && (polling || job != null)

    @Synchronized
    fun route(method: String, url: String, main: Boolean, authorization: String?): RenderRoute? {
        if (closed || !grant.valid()) return null
        if (main) {
            if (method != "GET" || url != entry || job != null || polling) return null
            worked = false
            reloading = false
            return RenderRoute.ENTRY
        }
        val uri = try {
            URI(url)
        } catch (_: URISyntaxException) {
            return null
        }
        if (uri.rawFragment != null || "${uri.scheme}://${uri.rawAuthority}" != origin) return null
        val path = uri.rawPath ?: return null
        if (method == "GET" && uri.rawQuery == null && ASSET.matches(path)) return RenderRoute.ASSET
        if (authorization != grant.bearer) return null
        if (method == "GET" && url == "$origin/api/render/next") {
            if (polling || job != null || reloading) return null
            polling = true
            return RenderRoute.NEXT
        }
        val current = job ?: return null
        val q = mutableMapOf<String, String>()
        for (part in uri.rawQuery?.split('&').orEmpty()) {
            val value = part.substringAfter('=', "")
            if (value.isEmpty() || q.put(part.substringBefore('='), value) != null) return null
        }
        if (method == "GET") {
            when (path) {
                "/api/render/file" -> if (!loaded && q.size == 1 && q["job"] == current) {
                    loaded = true
                    return RenderRoute.FILE
                }
                "/api/fonts/families" -> if (loaded && q.isEmpty()) return RenderRoute.FONT
                "/api/fonts" -> if (loaded && q.keys == setOf("name")) return RenderRoute.FONT
                "/api/fonts/file" -> if (loaded && q.keys == setOf("name", "id") && HEX.matches(q.getValue("id"))) {
                    return RenderRoute.FONT
                }
            }
        }
        if (method != "POST" || q["job"] != current) return null
        if (path == "/api/render/page" && loaded && q.keys - "range" == PAGE_KEYS) return RenderRoute.PAGE
        if (q.size != 1) return null
        val terminal = when {
            path == "/api/render/done" && loaded -> RenderRoute.DONE
            path == "/api/render/fail" -> RenderRoute.FAIL
            else -> return null
        }
        clearJob()
        return terminal
    }

    /** 只接收本次轮询的回执。拒绝不完整或无归属的响应，不把它当成空队列。 */
    @Synchronized
    fun receive(code: Int, body: String): Boolean {
        if (!polling || closed || !grant.valid()) return false
        polling = false
        if (code == 204) {
            // 完成过任务的页面空闲后会自行重载。旧脚本退出前的下一次领取不得抢占新任务。
            reloading = worked
            return true
        }
        if (code != 200) return false
        val record = runCatching { JSONObject(body) }.getOrNull() ?: return false
        val id = record.opt("id") as? String ?: return false
        if (!JOB.matches(id) || record.optString("format") !in FORMATS) return false
        job = id
        worked = true
        return true
    }

    @Synchronized
    fun gone(url: String) {
        if (job != null && url == "$origin/api/render/file?job=$job") clearJob()
    }

    private fun clearJob() {
        job = null
        loaded = false
    }

    @Synchronized
    fun close(): String? {
        if (closed) return null
        closed = true
        polling = false
        return job.also { clearJob() }
    }

    companion object {
        val HEX = Regex("[0-9a-f]{64}")
        private val JOB = Regex("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
        private val ASSET = Regex("/assets/[A-Za-z0-9_-]+\\.(?:js|css|woff2?|wasm)")
        private val FORMATS = setOf("docx", "pptx", "xlsx")
        private val PAGE_KEYS = setOf("job", "key", "label", "width", "height")
    }
}
