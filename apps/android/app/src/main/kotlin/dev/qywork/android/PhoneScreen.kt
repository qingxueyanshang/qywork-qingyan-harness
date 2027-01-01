package dev.qywork.android

import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.media.projection.MediaProjectionManager
import android.os.IBinder
import android.os.PowerManager
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle

/** 每次采集都由系统选择来源。旧选择器返回前不复用其回调。 */
class PhoneScreen(private val activity: ComponentActivity) {
    private val manager get() = activity.getSystemService(MediaProjectionManager::class.java)
    val available get() = manager != null
    private fun unlocked() = !activity.isFinishing && !activity.isDestroyed &&
        activity.getSystemService(PowerManager::class.java).isInteractive &&
        !activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    private var current: Grant? = null
    private var picking: Grant? = null
    private var service: PhoneProjectionService? = null
    private inner class Grant(ready: (Boolean) -> Unit, val ended: (String?) -> Unit) : ServiceConnection {
        var confirmation: AlertDialog? = null
        val frames = PhoneFrames(ready)
        var data: Intent? = null
        var bound = false
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            if (current !== this) return
            if (!unlocked()) return stop()
            val permission = data ?: return stop("屏幕共享授权已失效")
            data = null
            val projection = (binder as PhoneProjectionService.Connection).service
            service = projection
            projection.begin(permission, { jpeg ->
                if (current === this) {
                    if (unlocked()) frames.accept(jpeg) else stop()
                }
            }) { reason -> if (current === this) stop(reason) }
        }

        override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)
        override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)

        override fun onServiceDisconnected(name: ComponentName) {
            if (current === this) stop("屏幕共享已中断")
        }
    }

    private val picker = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val grant = picking
        picking = null
        if (grant == null || current !== grant) return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK || result.data == null) return@registerForActivityResult stop()
        if (!unlocked()) return@registerForActivityResult stop()
        grant.data = result.data
        grant.bound = runCatching {
            activity.bindService(Intent(activity, PhoneProjectionService::class.java), grant, Context.BIND_AUTO_CREATE)
        }.getOrDefault(false)
        if (!grant.bound) stop("无法启动屏幕共享")
    }

    internal fun start(target: String, ready: (Boolean) -> Unit, ended: (String?) -> Unit) {
        if (current != null || picking != null) return ended("已有屏幕共享请求")
        val grant = Grant(ready, ended)
        current = grant
        grant.confirmation = AlertDialog.Builder(activity)
            .setTitle("选择系统共享范围？")
            .setMessage("$target\n仅查看。取帧后在本机预览，确认选区后才上传。")
            .setNegativeButton("取消") { _, _ -> if (current === grant) stop() }
            .setOnCancelListener { if (current === grant) stop() }
            .setPositiveButton("选择范围") { _, _ ->
                if (current !== grant) return@setPositiveButton
                if (!unlocked() || !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
                    grant.confirmation?.window?.decorView?.hasWindowFocus() != true) return@setPositiveButton stop()
                grant.confirmation = null
                pick(grant)
            }.show().also { it.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true }
    }

    internal fun dismissConfirmation() {
        if (current?.confirmation != null) stop()
    }

    private fun pick(grant: Grant) {
        picking = grant
        try {
            picker.launch(manager.createScreenCaptureIntent())
        } catch (_: RuntimeException) {
            picking = null
            stop("系统不支持屏幕共享")
        }
    }

    internal fun snapshot(): ByteArray? = current?.frames?.latest?.takeIf { unlocked() && activity.hasWindowFocus() }

    fun stop() = stop(null)

    private fun stop(reason: String?) {
        val grant = current ?: return
        current = null
        grant.confirmation?.dismiss()
        grant.confirmation = null
        grant.frames.revoke()
        grant.data = null
        service?.end()
        service = null
        if (grant.bound) activity.unbindService(grant)
        grant.ended(reason)
    }
}

/** 采集范围变化时清除原图。释放后，编码线程迟到的结果既不能取帧也不能转交。 */
internal class PhoneFrames(private var ready: ((Boolean) -> Unit)?) {
    var latest: ByteArray? = null
        private set

    fun accept(jpeg: ByteArray?) {
        val notify = ready ?: return
        val wasReady = latest != null
        latest = jpeg
        if (wasReady != (jpeg != null)) notify(jpeg != null)
    }

    fun revoke() {
        val notify = ready
        ready = null
        if (latest != null) {
            latest = null
            notify?.invoke(false)
        }
    }
}
