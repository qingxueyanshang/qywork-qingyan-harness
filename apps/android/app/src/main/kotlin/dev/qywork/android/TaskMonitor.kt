package dev.qywork.android

import android.util.Log
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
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
import org.json.JSONObject

/**
 * 运行中的任务数量，取自本机服务的事件流。
 *
 * 以空订阅连接：`conversation.busy` 与 `canvas.run` 是工作区级事件，不受订阅过滤，消息正文不会发送到这里。
 * 本类不自行推断任务状态，连接断开时数量归零，重连后取握手中的快照。
 */
class TaskMonitor(engine: Engine, private val scope: CoroutineScope) {
    private val client = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()
    private val active = ActiveTasks()
    private val _running = MutableStateFlow(0)
    val running: StateFlow<Int> = _running

    @Volatile private var connection: Pair<Endpoint, WebSocket>? = null

    init {
        scope.launch {
            engine.state.collectLatest { state ->
                if (state is EngineState.Ready) {
                    while (true) {
                        follow(state.endpoint)
                        delay(RECONNECT_MS)
                    }
                }
            }
        }
    }

    /** 停止全部运行中的任务。会话由服务按会话停止，画布生成逐张取消。 */
    fun interruptAll() {
        val (endpoint, socket) = connection ?: return
        val (conversations, canvases) = active.snapshot()
        for (id in conversations) {
            socket.send(JSONObject().put("type", "conversation.interrupt").put("conversationId", id).toString())
        }
        for (canvas in canvases) {
            val url = "${endpoint.origin}/api/canvas/cancel".toHttpUrl().newBuilder()
                .addQueryParameter("ws", canvas.workspaceId).build()
            val body = JSONObject().put("path", canvas.path).put("nodeId", canvas.nodeId).toString()
            val request = Request.Builder().url(url).header("Authorization", "Bearer ${endpoint.token}")
                .post(body.toRequestBody("application/json".toMediaType())).build()
            client.newCall(request).enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: java.io.IOException) {
                        Log.w(Host.TAG, "取消画布生成失败：${e.message}")
                    }

                    override fun onResponse(call: Call, response: Response) = response.close()
                },
            )
        }
    }

    /** 保持一条连接，断开后返回。 */
    private suspend fun follow(endpoint: Endpoint) {
        try {
            suspendCancellableCoroutine { continuation ->
                val listener = object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        webSocket.send(active.hello(endpoint.token))
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        active.accept(JSONObject(text))?.let { _running.value = it }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(code, null)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = finish()

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = finish()

                    private fun finish() {
                        if (continuation.isActive) continuation.resumeWith(Result.success(Unit))
                    }
                }
                val request = Request.Builder().url("${endpoint.origin}/stream?origin=cli").build()
                val socket = client.newWebSocket(request, listener)
                connection = endpoint to socket
                continuation.invokeOnCancellation { socket.cancel() }
            }
        } finally {
            connection = null
            active.clear()
            _running.value = 0
        }
    }

    private companion object {
        const val RECONNECT_MS = 1_000L
    }
}

data class CanvasTask(val workspaceId: String, val path: String, val nodeId: String)

/** 由事件帧维护的运行中任务集合。 */
class ActiveTasks {
    private val conversations = linkedSetOf<String>()
    private val canvases = linkedSetOf<CanvasTask>()

    fun hello(token: String): String = JSONObject()
        .put("type", "hello")
        .put("token", token)
        .put("origin", "cli")
        .put("subscribe", org.json.JSONArray())
        .put("canvas", JSONObject.NULL)
        .toString()

    /** 处理一帧，返回变化后的任务数量；与任务状态无关的帧返回 `null`。 */
    @Synchronized
    fun accept(frame: JSONObject): Int? {
        if (frame.optString("type") == "hello.ok") {
            conversations.clear()
            val busy = frame.getJSONArray("busyConversations")
            repeat(busy.length()) { conversations += busy.getString(it) }
            return size()
        }
        val event = frame.optJSONObject("event") ?: return null
        when (event.optString("type")) {
            "conversation.busy" -> {
                val id = event.getString("conversationId")
                if (event.getBoolean("busy")) conversations += id else conversations -= id
            }
            "canvas.run" -> {
                val task = CanvasTask(
                    event.getString("workspaceId"),
                    event.getString("path"),
                    event.getString("nodeId"),
                )
                if (event.getString("state") == "running") canvases += task else canvases -= task
            }
            else -> return null
        }
        return size()
    }

    @Synchronized
    fun snapshot(): Pair<List<String>, List<CanvasTask>> = conversations.toList() to canvases.toList()

    @Synchronized
    fun clear() {
        conversations.clear()
        canvases.clear()
    }

    private fun size() = conversations.size + canvases.size
}
