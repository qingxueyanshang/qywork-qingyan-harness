package dev.qywork.android.browser

import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

internal fun identifier() = UUID.randomUUID().toString()

internal class Refusal(val kind: String) : Exception(kind)

internal fun refuse(kind: String): Nothing = throw Refusal(kind)

private val ID = Regex("[a-zA-Z0-9_.:-]{1,160}")

internal fun JSONObject.id(key: String): String = (opt(key) as? String)?.takeIf(ID::matches)
    ?: refuse("invalid_argument")

internal data class Area(val workspace: String, val conversation: String)

internal data class Owner(val area: Area, val id: String)

/** 仅在主线程登记和撤销。所有异步结果都须在同一次调用内消费。 */
internal class BrowserCall(val input: JSONObject, val owner: Owner, private val job: Job) {
    val op = input.getString("op")
    val id = input.id("requestId")
    var sent = false
    var refusal: String? = null
        private set

    fun stop(reason: String) {
        if (refusal != null) return
        refusal = reason
        job.cancel()
    }

    fun check() = job.ensureActive()
}

/** 控制权属于执行者，接管与交还只影响当前页；交还不恢复旧执行者。 */
internal abstract class BrowserPage(val area: Area) {
    val id = identifier()
    private val retired = mutableSetOf<Owner>()
    var owner: Owner? = null
        private set
    var manual = false
        private set
    var privatePage = false
        private set
    var document: String? = null
        private set
    var current: BrowserCall? = null
        private set
    var closed = false
        private set
    private var url = ""
    private var title = ""

    fun summary() = JSONObject().put("tabId", id).put("controlled", !manual)
        .put("url", if (manual) "" else url).put("title", if (manual) "" else title)

    protected fun metadata(address: String, caption: String) {
        if (manual || closed || document == null) return
        url = address
        title = caption
    }

    fun takeOver(login: Boolean = false) {
        if (closed) return
        owner?.let(retired::add)
        manual = true
        privatePage = privatePage || login
        release(if (login) "browser_login_required" else "browser_unavailable")
        if (login) present()
    }

    fun handBack() {
        if (!manual || closed) return
        manual = false
        privatePage = false
        url = ""
        title = ""
        changed()
    }

    fun release(reason: String) {
        owner = null
        current?.stop(reason)
        revoke()
        changed()
    }

    open fun cancel(who: Owner, request: String) {
        val pending = current
        if (pending?.owner == who && pending.id == request) pending.stop("aborted")
    }

    protected fun leaving() {
        document = null
        url = ""
        title = ""
        val call = current
        if (call != null && call.op !in setOf("navigate", "open", "show")) call.stop("stale_ref")
        revoke()
    }

    protected fun committed() {
        if (document != null) leaving()
        document = identifier()
        changed()
    }

    fun canClose(who: Owner) = !manual && who !in retired && (owner == null || owner == who)

    fun close() {
        if (closed) return
        closed = true
        release("browser_disconnected")
        destroy()
    }

    suspend fun execute(call: BrowserCall): JSONObject {
        if (closed || call.owner.area != area) refuse("invalid_argument")
        if (call.op == "show") {
            takeOver()
            call.sent = true
            present()
            if (!call.input.has("url")) return JSONObject()
            current = call
            try {
                return perform(call)
            } finally {
                current = null
            }
        }
        if (manual || call.owner in retired) {
            refuse(if (privatePage) "browser_login_required" else "browser_unavailable")
        }
        if (current != null || owner != null && owner != call.owner) refuse("browser_busy")
        if (call.op in setOf("page", "tap", "upload", "download")) {
            if (document == null || (call.op != "page" || call.input.has("documentId")) &&
                call.input.id("documentId") != document
            ) refuse("stale_ref")
        }
        owner = call.owner
        current = call
        try {
            if (call.op == "open" || call.op == "bind") present()
            val answer = perform(call)
            call.check()
            return if (call.op == "open" || call.op == "bind") summary() else answer
        } finally {
            if (call.refusal != null) revoke()
            current = null
        }
    }

    protected abstract fun present()
    protected abstract fun changed()
    protected abstract fun revoke()
    protected abstract fun destroy()
    protected abstract suspend fun perform(call: BrowserCall): JSONObject
}

/** 一个隔离资料实例对应一个 epoch。旧请求号在该实例结束前不可重放。 */
internal class BrowserSession(private val create: (Area) -> BrowserPage) {
    val epoch = identifier()
    private val pages = linkedMapOf<String, BrowserPage>()
    private val released = mutableSetOf<Owner>()
    private val seen = mutableSetOf<String>()
    private val cancelled = mutableSetOf<Pair<Owner, String>>()
    private val removed = mutableSetOf<String>()
    private var closed = false

    fun tabs(area: Area) = pages.values.filter { it.area == area }

    fun closePage(page: BrowserPage) {
        pages.remove(page.id)?.close()
    }

    fun close() {
        closed = true
        pages.values.toList().forEach(::closePage)
    }

    suspend fun dispatch(input: JSONObject, started: (BrowserCall) -> Unit): JSONObject {
        if (closed) refuse("browser_disconnected")
        val op = input.getString("op")
        if (op == "ready") return JSONObject().put("ready", true).put("isolated", true).put("epoch", epoch)
        if (input.id("epoch") != epoch) refuse("browser_disconnected")
        val conversation = input.id("conversationId")
        if (op == "close.conversation") {
            removed.add(conversation)
            pages.values.filter { it.area.conversation == conversation }.forEach(::closePage)
            return JSONObject()
        }
        val area = Area(input.id("workspaceId"), conversation)
        val owner = Owner(area, input.id("owner"))
        if (op == "release") {
            released.add(owner)
            tabs(area).filter { it.owner == owner }.forEach { it.release("browser_unavailable") }
            return JSONObject()
        }
        if (op == "cancel") {
            val target = input.id("targetId")
            cancelled.add(owner to target)
            tabs(area).forEach { it.cancel(owner, target) }
            return JSONObject()
        }
        if (owner in released || conversation in removed) refuse("browser_unavailable")
        if (op == "tabs") return JSONObject().put("tabs", JSONArray(tabs(area).map { it.summary() }))
        val id = input.id("requestId")
        if (owner to id in cancelled || !seen.add(id)) refuse("stale_ref")
        if (op !in setOf("open", "show", "bind", "close", "navigate", "page", "tap", "upload", "download")) {
            refuse("invalid_argument")
        }
        if (op == "show" && input.has("tabId") && input.has("url")) refuse("invalid_argument")
        if (op == "open" || op == "show" && input.has("url")) external(input.getString("url"))
        val selected = when {
            op == "open" || op == "show" && input.has("url") -> null
            op == "show" && !input.has("tabId") -> tabs(area).lastOrNull()
            else -> pages[input.id("tabId")]?.takeIf { it.area == area } ?: refuse("invalid_argument")
        }
        val page = selected ?: create(area).also { pages[it.id] = it }
        if (op == "close") {
            if (!page.canClose(owner)) refuse("browser_busy")
            closePage(page)
            return JSONObject()
        }
        try {
            return coroutineScope {
                val call = BrowserCall(input, owner, coroutineContext.job)
                started(call)
                page.execute(call)
            }
        } catch (error: Exception) {
            if (selected == null && !page.manual) closePage(page)
            throw error
        }
    }
}

/** 失败只传递协议类别，不转交页面、文件名、异常或脚本文本。 */
internal suspend fun browserAnswer(body: ByteArray, session: BrowserSession?): Pair<String, ByteArray> {
    val reply = JSONObject()
    var call: BrowserCall? = null
    try {
        val input = JSONObject(String(body, Charsets.UTF_8))
        reply.put("requestId", input.id("requestId"))
        val data = when {
            session == null && input.getString("op") == "ready" -> JSONObject().put("ready", false)
            session == null -> refuse("browser_unavailable")
            input.getString("op") == "download" -> session.dispatch(input) { call = it }
            else -> withTimeoutOrNull(29_000L) { session.dispatch(input) { call = it } }
                ?: refuse("browser_disconnected")
        }
        reply.put("ok", true).put("data", data)
    } catch (error: Exception) {
        val kind = call?.refusal ?: when (error) {
            is Refusal -> error.kind
            is JSONException, is IllegalArgumentException -> "invalid_argument"
            is CancellationException -> "aborted"
            else -> "browser_disconnected"
        }
        reply.put("ok", false).put("errorKind", kind).put("executed", call?.sent == true)
    }
    return "200 OK" to reply.toString().toByteArray()
}
