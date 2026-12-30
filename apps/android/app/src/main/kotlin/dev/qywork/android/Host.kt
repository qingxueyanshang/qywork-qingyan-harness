package dev.qywork.android

import android.app.Application
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/**
 * 进程级装配：本机服务、任务状态、应用可见性与更新。
 *
 * 本机服务是否运行只由两项决定：应用是否在使用中，以及是否有任务在运行。两项都为否并持续 [IDLE_GRACE_MS] 后停止服务，
 * 云端随之立即显示设备离线。不要改为在后台常驻：系统会冻结没有前台服务的后台进程，此时隧道连接仍在，
 * 其他设备看到的是「在线」，而发来的任务不会执行。
 */
class Host(private val app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** 交接目录位于服务的数据目录（`QYWORK_HOME`）中，由服务创建。 */
    val trees = DocumentTrees(app.contentResolver, File(app.filesDir, "qywork/tree-transfer"), app.cacheDir)
    val engine = Engine(app, scope, trees)
    val tasks = TaskMonitor(engine, scope)

    private val visible = MutableStateFlow(false)
    private val picking = MutableStateFlow(false)
    private val inUse = MutableStateFlow(false)
    val updater = Updater(app, engine, visible, scope)

    /** 应用界面可见，或正在等待由界面打开的系统选择器返回。 */
    val foreground: StateFlow<Boolean> = inUse

    /** 系统选择器打开期间界面不可见，但用户仍在操作本应用，不得停止服务。 */
    fun setPicking(value: Boolean) {
        picking.value = value
    }

    fun observe() {
        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStart(owner: LifecycleOwner) {
                    visible.value = true
                }

                override fun onStop(owner: LifecycleOwner) {
                    visible.value = false
                }
            },
        )
        scope.launch {
            combine(visible, picking) { shown, open -> shown || open }.collect { inUse.value = it }
        }
        scope.launch {
            combine(inUse, tasks.running) { used, running -> used || running > 0 }
                .distinctUntilChanged()
                .collectLatest { needed ->
                    if (needed) {
                        engine.start()
                    } else {
                        delay(IDLE_GRACE_MS)
                        engine.stop()
                    }
                }
        }
        scope.launch {
            // 可见性变化时重新判定：在后台启动前台服务会被系统拒绝，回到前台后须再次启动。
            combine(inUse, tasks.running) { _, running -> running > 0 }
                .collect { running -> if (running) TaskService.start(app) }
        }
        updater.observe()
    }

    /**
     * 系统规定的前台服务时限已用尽。应用不在使用中时停止本机服务，使运行中的任务写入中断的终态；
     * 继续运行时进程会被冻结，任务停留在「运行中」。
     */
    fun onBackgroundTimeExhausted() {
        if (inUse.value) return
        scope.launch {
            Log.w(TAG, "前台服务时限已用尽，停止本机服务")
            engine.stop()
        }
    }

    companion object {
        const val TAG = "QyWork"

        /** 切换到其他应用后短时间内返回时，不需要重新启动服务。 */
        const val IDLE_GRACE_MS = 60_000L
    }
}
