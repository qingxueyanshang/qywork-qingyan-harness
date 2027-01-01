package dev.qywork.android

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.WindowManager
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.util.UUID

/** 只读显示器与任务服务独立。每次系统授权只建立一个虚拟显示器，尺寸变化时更换接收面。 */
class PhoneProjectionService : Service() {
    inner class Connection : Binder() { val service get() = this@PhoneProjectionService }
    override fun onBind(intent: Intent) = Connection()

    private val main = Handler(Looper.getMainLooper())
    private var worker: HandlerThread? = null
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var output: ((ByteArray?) -> Unit)? = null
    private var stopped: ((String?) -> Unit)? = null
    private var token: String? = null
    private var registered = false
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = end()
    }
    private var callback: MediaProjection.Callback? = null

    internal fun begin(data: Intent, frame: (ByteArray?) -> Unit, ended: (String?) -> Unit) {
        if (token != null) return ended("屏幕正在共享")
        val session = UUID.randomUUID().toString()
        token = session
        output = frame
        stopped = ended
        try {
            val channel = "qywork-screen"
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channel, "屏幕共享", NotificationManager.IMPORTANCE_LOW),
            )
            val stop = PendingIntent.getService(this, 0, Intent(this, javaClass).setAction(session), PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(this, channel).setSmallIcon(android.R.drawable.ic_menu_view)
                .setContentTitle("正在共享屏幕 · 仅查看").setOngoing(true)
                .addAction(Notification.Action.Builder(null, "结束共享", stop).build()).build()
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(24031, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            } else {
                startForeground(24031, notification)
            }
            ContextCompat.registerReceiver(this, screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF), ContextCompat.RECEIVER_NOT_EXPORTED)
            registered = true
            if (getSystemService(KeyguardManager::class.java).isKeyguardLocked) return end()
            val source = getSystemService(MediaProjectionManager::class.java).getMediaProjection(Activity.RESULT_OK, data)
                ?: return end("共享授权已失效")
            projection = source
            val events = object : MediaProjection.Callback() {
                override fun onStop() { if (token == session) end() }
                override fun onCapturedContentResize(width: Int, height: Int) {
                    if (token == session && width > 0 && height > 0) resize(width, height)
                }
            }
            callback = events
            source.registerCallback(events, main)
            worker = HandlerThread("qy-projection").apply { start() }
            val metrics = resources.displayMetrics
            if (Build.VERSION.SDK_INT >= 30) {
                val bounds = getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
                resize(bounds.width(), bounds.height())
            } else {
                resize(metrics.widthPixels, metrics.heightPixels)
            }
        } catch (_: RuntimeException) {
            end("无法取得系统共享画面")
        }
    }

    private fun resize(width: Int, height: Int) {
        val thread = worker ?: return
        val source = projection ?: return
        val previous = reader
        output?.invoke(null)
        try {
            val next = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
            reader = next
            next.setOnImageAvailableListener({ queue ->
                val result = runCatching { encode(queue) }
                main.post {
                    if (reader !== queue) return@post
                    result.fold({ jpeg -> if (jpeg != null) output?.invoke(jpeg) }, { end("共享画面读取失败") })
                }
            }, Handler(thread.looper))
            val density = resources.displayMetrics.densityDpi
            val live = display
            if (live == null) {
                display = source.createVirtualDisplay("QyWork", width, height, density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, next.surface, null, main)
                    ?: return end("共享画面不可用")
            } else {
                live.resize(width, height, density)
                live.surface = next.surface
            }
        } catch (_: RuntimeException) {
            end("共享画面尺寸不可用")
        } finally {
            if (previous != null) Handler(thread.looper).post { previous.close() }
        }
    }

    /** 仅传递可见像素，行尾对齐字节不进入图像。 */
    private fun encode(queue: ImageReader): ByteArray? {
        val image = queue.acquireLatestImage() ?: return null
        image.use {
            val plane = it.planes.first()
            val stride = plane.rowStride / plane.pixelStride
            val full = Bitmap.createBitmap(stride, it.height, Bitmap.Config.ARGB_8888)
            try {
                full.copyPixelsFromBuffer(plane.buffer)
                val rect = it.cropRect
                val visible = Bitmap.createBitmap(full, rect.left, rect.top, rect.width(), rect.height())
                try {
                    val bytes = ByteArrayOutputStream()
                    check(visible.compress(Bitmap.CompressFormat.JPEG, 85, bytes))
                    return bytes.toByteArray()
                } finally {
                    if (visible !== full) visible.recycle()
                }
            } finally {
                full.recycle()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == token) end()
        stopSelf(startId)
        return START_NOT_STICKY
    }

    internal fun end(reason: String? = null) {
        if (token == null) return
        token = null
        output = null
        val notify = stopped
        stopped = null
        if (registered) unregisterReceiver(screenOff)
        registered = false
        callback?.let { projection?.unregisterCallback(it) }
        callback = null
        display?.release()
        display = null
        val queue = reader
        reader = null
        if (queue != null) worker?.let { Handler(it.looper).post { queue.close() } }
        worker?.quitSafely()
        worker = null
        projection?.stop()
        projection = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        notify?.invoke(reason)
    }

    override fun onDestroy() {
        end()
        super.onDestroy()
    }
}
