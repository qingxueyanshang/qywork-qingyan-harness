package dev.qywork.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * 任务运行期间的前台服务，类型为 `dataSync`：任务与模型服务交换数据并处理本机文件。
 *
 * 只在有任务运行时存在，不用于等待任务。任务在后台结束后保留到本机服务停止（[Host.IDLE_GRACE_MS]），
 * 使隧道正常关闭；此前释放时进程会被冻结，其他设备仍显示本机在线。
 */
class TaskService : LifecycleService() {
    private val host get() = (application as QyApplication).host
    private var wakeLock: PowerManager.WakeLock? = null
    private var following = false

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        if (intent?.action == ACTION_STOP) {
            host.tasks.interruptAll(intent.data?.schemeSpecificPart)
            if (!following) stopSelf(startId)
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION, notification(host.tasks.status.value), TYPE)
        } catch (error: IllegalStateException) {
            // 当日的后台运行时限已用尽，或系统不允许从后台启动。任务继续执行，直到系统冻结或终止进程。
            Log.w(Host.TAG, "系统未允许前台服务：${error.message}")
            stopSelf()
            return START_NOT_STICKY
        }
        if (!following) {
            following = true
            follow()
        }
        return START_NOT_STICKY
    }

    private fun follow() {
        lifecycleScope.launch {
            combine(host.tasks.status, host.foreground, host.engine.state) { status, foreground, engine ->
                status to (foreground || engine !is EngineState.Ready)
            }.collectLatest { (status, canStop) ->
                // 空闲宽限期只保留服务和隧道，不保持处理器唤醒。
                if (status.running == 0) {
                    releaseWakeLock()
                } else if (wakeLock == null) {
                    wakeLock = getSystemService(PowerManager::class.java)
                        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "qywork:task")
                        .apply { acquire(WAKE_LIMIT_MS) }
                }
                // 延时只用于撤下通知，结束时立即移除停止操作。
                getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(status))
                if (status.running == 0 && canStop) {
                    delay(SETTLE_MS)
                    if (host.tasks.status.value === status) stopSelf()
                }
            }
        }
    }

    /** 自 API 35 起 `dataSync` 每 24 小时最多运行 6 小时，到时后须立即停止，否则应用被系统终止。 */
    override fun onTimeout(startId: Int, fgsType: Int) {
        host.onBackgroundTimeExhausted()
        stopSelf()
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    private fun notification(status: TaskStatus): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(this, channel(this))
            .setSmallIcon(R.drawable.ic_status)
            .setContentTitle(getString(status.title))
            .setContentIntent(open)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        status.actionId?.let { actionId ->
            val stop = PendingIntent.getService(
                this,
                1,
                Intent(this, TaskService::class.java).setAction(ACTION_STOP)
                    .setData(Uri.fromParts("qywork-task", actionId, null)),
                PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(0, getString(R.string.task_stop), stop)
        }
        return builder.build()
    }

    companion object {
        private const val ACTION_STOP = "dev.qywork.android.STOP_TASKS"
        private const val NOTIFICATION = 1
        private const val SETTLE_MS = 2_000L
        private const val WAKE_LIMIT_MS = 6 * 60 * 60 * 1000L
        private const val TYPE = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC

        fun start(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, TaskService::class.java))
            } catch (error: IllegalStateException) {
                // 应用位于后台时系统拒绝启动。
                Log.w(Host.TAG, "无法启动前台服务：${error.message}")
            }
        }

        private fun channel(context: Context): String {
            val id = "tasks"
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(id, context.getString(R.string.task_channel), NotificationManager.IMPORTANCE_LOW),
            )
            return id
        }
    }
}

internal val TaskStatus.title: Int
    get() = when {
        !confirmed -> R.string.task_checking
        running > 0 -> R.string.task_running
        else -> R.string.task_finished
    }
