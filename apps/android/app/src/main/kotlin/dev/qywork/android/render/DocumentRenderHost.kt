package dev.qywork.android.render

import android.app.KeyguardManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.qywork.android.EngineState
import dev.qywork.android.HostRequest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

/** 只在同一服务进程和同一前台界面内使用本次授权，未取得队列任务时不接触文档。 */
internal object DocumentRenderHost {
    private val access = RenderAccess()

    /** 入口仅由已校验对端的宿主套接字调用。状态查询不持有队列锁。 */
    fun answer(request: HostRequest, pid: Int, peer: () -> Int?): Pair<String, ByteArray> =
        runBlocking(Dispatchers.Main.immediate) { access.answer(request, pid, peer) }

    fun attach(activity: ComponentActivity, root: FrameLayout, engine: StateFlow<EngineState>) {
        activity.lifecycleScope.launch {
            activity.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                combine(engine, access.grants) { state, grant -> state to grant }.collectLatest { (state, grant) ->
                    if (state !is EngineState.Ready || grant == null || activity.isFinishing || activity.isDestroyed ||
                        activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked
                    ) return@collectLatest
                    val session = access.open(state, grant) ?: return@collectLatest
                    val failure = CompletableDeferred<String>()
                    val window = RenderWindow(root, session) { failure.complete(it) }
                    var reason = "渲染窗口已关闭"
                    try {
                        try {
                            window.start()
                        } catch (_: Exception) {
                            reason = "系统 WebView 无法启动隔离渲染"
                            return@collectLatest
                        }
                        reason = failure.await()
                    } finally {
                        access.remove(session, reason)
                        window.close(reason)
                    }
                }
            }
        }
    }
}

/** 只有当前进程可更新凭据。窗口仅在真实领取请求到达后报告就绪。所有方法在主线程调用。 */
internal class RenderAccess {
    private val credentials = MutableStateFlow<RenderGrant?>(null)
    val grants: StateFlow<RenderGrant?> = credentials
    private var active: RenderSession? = null
    private var reason = "渲染页面未启动"

    fun answer(request: HostRequest, pid: Int, peer: () -> Int?): Pair<String, ByteArray> {
        if (pid != peer()) return "403 Forbidden" to byteArrayOf()
        val grant = credentials.value
        if (request.path == "/render/key" && request.method == "POST") {
            val key = request.body.toString(Charsets.US_ASCII)
            if (key.isNotEmpty() && !RenderSession.HEX.matches(key)) return "400 Bad Request" to byteArrayOf()
            if (grant?.matches(pid, key) != true) {
                grant?.revoke()
                credentials.value = if (key.isEmpty()) null else RenderGrant(pid, key, peer)
                reason = if (key.isEmpty()) "渲染授权已撤销" else "等待本机前台渲染窗口"
            }
            return "204 No Content" to byteArrayOf()
        }
        if (request.path == "/render/status" && request.method == "GET" && request.body.isEmpty()) {
            val current = active
            if (current != null && current.grant === grant && grant.pid == pid && current.ready()) {
                return "200 OK" to "ready".toByteArray()
            }
            return "503 Service Unavailable" to reason.toByteArray()
        }
        return "400 Bad Request" to byteArrayOf()
    }

    fun open(state: EngineState.Ready, grant: RenderGrant): RenderSession? {
        if (credentials.value !== grant || !grant.valid()) return null
        if (grant.matches(grant.pid, state.endpoint.token)) {
            reason = "渲染凭据不得使用本机接口令牌"
            return null
        }
        reason = "渲染页面尚未领取任务"
        active?.close()
        return RenderSession(state.endpoint.origin, grant).also { active = it }
    }

    fun remove(session: RenderSession, message: String) {
        if (active !== session) return
        active = null
        if (credentials.value === session.grant) reason = message
    }
}
