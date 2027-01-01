package dev.qywork.android

import android.util.Log
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject

/** 只订阅本机任务集合。断线期间保留已知占用，不接受停止指令，重新握手后整体替换。 */
class TaskMonitor(engine: Engine, scope: CoroutineScope) {
    private val client = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()
    private val active = ActiveTasks()
    val status = active.status
    val running = status.map { it.running }.distinctUntilChanged()
    private var connection: Pair<Endpoint, WebSocket>? = null

    init {
        scope.launch {
            engine.state.collectLatest { state ->
                if (state is EngineState.Ready) {
                    while (true) {
                        follow(state.endpoint)
                        delay(RECONNECT_MS)
                    }
                } else {
                    synchronized(active) { active.disconnect(engineStopped = true) }
                }
            }
        }
    }

    /** 通知只操作展示时的那一组任务。取消回执不修改运行集合，终态只来自服务事件与快照。 */
    fun interruptAll(actionId: String?) {
        val (endpoint, socket, targets) = synchronized(active) {
            val (endpoint, socket) = connection ?: return
            Triple(endpoint, socket, active.stopTargets(actionId) ?: return)
        }
        for (id in targets.first) {
            val command = JSONObject().put("type", "conversation.interrupt").put("conversationId", id)
            if (!socket.send(command.toString())) Log.w(Host.TAG, "会话停止指令未发出")
        }
        for (canvas in targets.second) {
            client.newCall(canvas.cancelRequest(endpoint)).enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        Log.w(Host.TAG, "停止画布任务未得到确认：${canvas.runId}", e)
                    }

                    override fun onResponse(call: Call, response: Response) {
                        val result = response.use { CanvasStop.read(it) }
                        val message = "画布任务 ${canvas.runId}：${result.message}（HTTP ${response.code}）"
                        if (result == CanvasStop.FAILED) Log.w(Host.TAG, message) else Log.i(Host.TAG, message)
                    }
                },
            )
        }
    }

    private suspend fun follow(endpoint: Endpoint) {
        val closed = CompletableDeferred<Unit>()
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (!webSocket.send(active.hello(endpoint.token))) closed.complete(Unit)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                synchronized(active) {
                    if (connection?.second !== webSocket || closed.isCompleted) return
                    try {
                        val frame = JSONObject(text)
                        if (frame.optString("type") == "command.rejected") {
                            Log.w(Host.TAG, "停止指令被拒绝：${frame.optString("reason")}")
                        } else {
                            active.accept(frame)
                        }
                    } catch (error: JSONException) {
                        Log.w(Host.TAG, "任务状态不完整，重新获取快照")
                        closed.complete(Unit)
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closed.complete(Unit)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                closed.complete(Unit)
            }
        }
        val request = Request.Builder().url("${endpoint.origin}/stream?origin=cli").build()
        val socket = synchronized(active) {
            client.newWebSocket(request, listener).also { connection = endpoint to it }
        }
        try {
            closed.await()
        } finally {
            synchronized(active) {
                connection = null
                active.disconnect(engineStopped = false)
            }
            socket.cancel()
        }
    }

    private companion object {
        const val RECONNECT_MS = 1_000L
    }
}

data class CanvasTask(
    val runId: String,
    val workspaceId: String,
    val path: String,
    val nodeId: String,
    val ownerConversationId: String?,
) {
    fun cancelRequest(endpoint: Endpoint): Request {
        val url = "${endpoint.origin}/api/canvas/cancel".toHttpUrl().newBuilder()
            .addQueryParameter("ws", workspaceId).build()
        val body = JSONObject().put("path", path).put("nodeId", nodeId).put("runId", runId)
        if (ownerConversationId != null) body.put("conversationId", ownerConversationId)
        return Request.Builder().url(url).header("Authorization", "Bearer ${endpoint.token}")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
    }
}

internal enum class CanvasStop(val message: String) {
    CANCELLED("远端已撤销"),
    STOPPED("已停止本地等待，未确认远端撤销"),
    NOT_SUBMITTED("未提交生成"),
    ENDED("任务已结束"),
    FAILED("停止请求未获确认");

    companion object {
        fun read(response: Response): CanvasStop {
            if (!response.isSuccessful) return FAILED
            return try {
                when (JSONObject(response.body?.string() ?: return FAILED).optString("outcome")) {
                    "cancelled" -> CANCELLED
                    "stopped" -> STOPPED
                    "not_submitted" -> NOT_SUBMITTED
                    "ended" -> ENDED
                    else -> FAILED
                }
            } catch (_: IOException) {
                FAILED
            } catch (_: JSONException) {
                FAILED
            }
        }
    }
}

/** 操作编号随任务集合变更，同一数量的不同任务也不能复用停止按钮。 */
class TaskStatus(val running: Int, val confirmed: Boolean) {
    val actionId: String? = if (confirmed && running > 0) UUID.randomUUID().toString() else null
}

/** 由同一连接的握手和后续事件维护，调用方持有此对象的锁。 */
class ActiveTasks {
    private val conversations = linkedSetOf<String>()
    private val canvases = linkedMapOf<String, CanvasTask>()
    private val ended = mutableSetOf<String>()
    private var lastSeq: Long? = null
    private val current = MutableStateFlow(TaskStatus(0, false))
    val status: StateFlow<TaskStatus> = current

    fun hello(token: String): String = JSONObject()
        .put("type", "hello")
        .put("token", token)
        .put("origin", "cli")
        .put("subscribe", org.json.JSONArray())
        .put("canvas", JSONObject.NULL)
        .toString()

    fun accept(frame: JSONObject) {
        if (frame.optString("type") == "hello.ok") {
            val seq = frame.getLong("currentSeq")
            val busy = frame.getJSONArray("busyConversations")
            val cards = frame.getJSONArray("busyCanvas")
            val ids = List(busy.length()) { busy.getString(it) }
            val runs = List(cards.length()) { cards.getJSONObject(it).let { item -> card(item, item) } }
            conversations.clear()
            conversations.addAll(ids)
            canvases.clear()
            for (run in runs) canvases[run.runId] = run
            ended.clear()
            lastSeq = seq
        } else {
            val previous = lastSeq ?: return
            val event = frame.optJSONObject("event") ?: return
            val seq = frame.getLong("seq")
            if (seq <= previous) return
            lastSeq = seq
            val changed = when (event.optString("type")) {
                "conversation.busy" -> {
                    val id = event.getString("conversationId")
                    if (event.getBoolean("busy")) conversations.add(id) else conversations.remove(id)
                }
                "canvas.run" -> updateCanvas(event)
                else -> false
            }
            if (!changed) return
        }
        current.value = TaskStatus(conversations.size + canvases.size, true)
    }

    private fun card(source: JSONObject, progress: JSONObject?): CanvasTask = CanvasTask(
        source.getString("runId"),
        source.getString("workspaceId"),
        source.getString("path"),
        source.getString("nodeId"),
        progress?.opt("ownerConversationId") as? String,
    )

    private fun updateCanvas(event: JSONObject): Boolean {
        val id = event.getString("runId")
        if (id in ended) return false
        return when (event.getString("state")) {
            "running" -> {
                // 取消接口校验运行的发起位置；改名后终态中的路径可与之不同。
                val initial = canvases[id]
                val task = if (initial == null) {
                    card(event, event.optJSONObject("progress"))
                } else {
                    if (initial.ownerConversationId != null) return false
                    val owner = event.optJSONObject("progress")?.opt("ownerConversationId") as? String ?: return false
                    initial.copy(ownerConversationId = owner)
                }
                canvases[id] = task
                true
            }
            "done", "failed" -> {
                ended += id
                canvases.remove(id) != null
            }
            else -> throw JSONException("未知的画布任务状态")
        }
    }

    fun stopTargets(actionId: String?): Pair<List<String>, List<CanvasTask>>? =
        if (actionId != null && current.value.actionId == actionId) snapshot() else null

    fun snapshot(): Pair<List<String>, List<CanvasTask>> = conversations.toList() to canvases.values.toList()

    fun disconnect(engineStopped: Boolean) {
        lastSeq = null
        ended.clear()
        if (engineStopped) {
            conversations.clear()
            canvases.clear()
        }
        current.value = TaskStatus(conversations.size + canvases.size, false)
    }
}
