package dev.qywork.android

import android.app.Application
import android.os.Build
import android.os.Process as AndroidProcess
import android.os.SystemClock
import android.util.Log
import androidx.core.content.edit
import dev.qywork.android.browser.BrowserHost
import dev.qywork.android.updates.WebModule
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

sealed interface EngineState {
    data object Stopped : EngineState

    data object Starting : EngineState

    data class Ready(val endpoint: Endpoint, val revision: Long) : EngineState

    /** 连续启动失败，不再自动重启。`detail` 为服务最后的错误输出。 */
    data class Failed(val detail: String) : EngineState
}

/**
 * 托管随包的 Bun 与 `qy serve` 进程。启动参数、凭据交付与重启退避和桌面外壳的 `sidecar.rs` 一致。
 *
 * - 令牌只经标准输入交付，不进入命令行、环境变量与日志：环境由服务的全部子进程继承。
 * - 令牌在应用进程内固定，端口跨进程保存：页面的本地存储按来源隔离，端口改变后草稿与界面偏好随之丢失。
 */
class Engine(private val app: Application, private val scope: CoroutineScope, trees: DocumentTrees) {
    private class Child(val process: Process, val pid: Int?) {
        val stderr = Tail(STDERR_TAIL_CHARS)
    }

    private class Exit(val pid: Int?, val status: Int, val stderr: String, val wasReady: Boolean)

    private val _state = MutableStateFlow<EngineState>(EngineState.Stopped)
    val state: StateFlow<EngineState> = _state
    val web = WebModule(
        File(app.noBackupFilesDir, "web"),
        BuildConfig.UPDATE_CHANNEL,
        BuildConfig.VERSION_NAME,
        BuildConfig.VERSION_CODE.toLong(),
        BuildConfig.WEB_PUBLIC_KEY,
    )

    private val preferences = app.getSharedPreferences("engine", Application.MODE_PRIVATE)
    private val token = randomKey()

    /** 更新的内部接口凭据，页面与其他设备都不持有。交付方式与令牌相同。 */
    val updateKey = randomKey()
    private val lifecycle = Mutex()
    private var supervisor: Job? = null

    @Volatile private var child: Child? = null

    @Volatile private var stopping = false

    private val socket = HostSocket(
        directory = File(app.noBackupFilesDir, "host"),
        secrets = SecretVault(File(app.noBackupFilesDir, "secrets")),
        trees = trees,
        video = VideoCodecHost(File(app.filesDir, "qywork/tree-transfer")),
        peer = { child?.pid },
    )

    suspend fun start() = lifecycle.withLock {
        if (supervisor?.isActive == true) return@withLock
        stopping = false
        _state.value = EngineState.Starting
        supervisor = scope.launch(Dispatchers.IO) { supervise() }
    }

    /** 请求服务自行停止，使运行中的任务写入终态；限时未退出时终止进程。 */
    suspend fun stop() = withContext(NonCancellable + Dispatchers.IO) {
        // 停止开始后必须完成：中途取消会留下已退出但仍登记为运行中的服务，之后无法再次启动。
        lifecycle.withLock {
            val job = supervisor ?: return@withLock
            stopping = true
            child?.process?.let { process ->
                val asked = runCatching {
                    process.outputStream.write("stop\n".toByteArray())
                    process.outputStream.flush()
                }
                if (asked.isFailure || !process.waitFor(STOP_GRACE_MS, TimeUnit.MILLISECONDS)) {
                    process.destroyForcibly()
                }
            }
            job.cancelAndJoin()
            supervisor = null
            _state.value = EngineState.Stopped
            Log.i(Host.TAG, "本机服务已停止")
        }
    }

    private suspend fun supervise() {
        var attempt = 0
        var port = preferences.getInt(PORT_KEY, 0)
        var previous: JSONObject? = null
        while (true) {
            val startedAt = SystemClock.elapsedRealtime()
            val exit = try {
                runOnce(port, previous)
            } catch (error: IOException) {
                Exit(null, -1, error.message ?: error.toString(), wasReady = false)
            }
            if (stopping) return
            Log.e(Host.TAG, "本机服务退出：status=${exit.status} ready=${exit.wasReady}")
            previous = exit.pid?.let { observation(it, exit) }
            attempt = Restart.nextAttempt(attempt, SystemClock.elapsedRealtime() - startedAt)
            val wait = Restart.delayMs(attempt)
            if (wait == null) {
                _state.value = EngineState.Failed(exit.stderr)
                return
            }
            // 保存的端口被其他应用占用时改由系统分配。
            port = if (!exit.wasReady && exit.stderr.contains("EADDRINUSE")) 0 else preferences.getInt(PORT_KEY, 0)
            _state.value = EngineState.Starting
            delay(wait)
        }
    }

    /** 启动一次服务并等待其退出。 */
    private suspend fun runOnce(port: Int, previousExit: JSONObject?): Exit {
        val script = File(SidecarFiles.install(app), "index.js")
        val webDirectory = try {
            web.start()
        } catch (error: IOException) {
            Log.w(Host.TAG, "界面补丁未启用，使用随包界面：${error.message}")
            null
        }
        val hostSocket = socket.open()
        val process = ProcessBuilder(
            File(app.applicationInfo.nativeLibraryDir, "libbun.so").path,
            script.path,
            "serve",
            "--port",
            port.toString(),
            "--host",
            "127.0.0.1",
            "--print-token",
            "--parent-pid",
            AndroidProcess.myPid().toString(),
            "--credentials-stdin",
        ).directory(directory("home")).apply {
            if (webDirectory != null) command().addAll(listOf("--static", webDirectory.path))
            environment().putAll(
                mapOf(
                    "HOME" to directory("home").path,
                    "QYWORK_HOME" to directory("qywork").path,
                    "TMPDIR" to File(app.cacheDir, "tmp").apply { mkdirs() }.path,
                    "QYWORK_HOST_SOCKET" to hostSocket.path,
                    "QYWORK_DEVICE_MODEL" to Build.MODEL,
                    // 安卓没有 /etc/localtime，缺省时服务按 UTC 计算日期与定时任务。
                    "TZ" to TimeZone.getDefault().id,
                    "LANG" to "zh_CN.UTF-8",
                ),
            )
            Lab.cloudOrigin(app)?.let { environment()["QYWORK_CLOUD"] = it }
        }.start()

        val current = Child(process, pidOf(process))
        // 先登记再交付凭据：服务读到凭据之后才会连接宿主套接字，届时须能按进程号核对。
        child = current
        try {
            if (stopping) process.destroyForcibly()
            var ready = false
            val errors = thread(name = "qy-stderr") {
                process.errorStream.bufferedReader().forEachLine {
                    current.stderr.append(it)
                    if (BuildConfig.DEBUG) Log.d(Host.TAG, it)
                }
            }
            val output = thread(name = "qy-stdout") {
                val handshake = Handshake()
                process.inputStream.bufferedReader().forEachLine { line ->
                    val endpoint = if (ready) null else handshake.accept(line)
                    if (endpoint != null) {
                        ready = true
                        publish(endpoint)
                    }
                }
            }
            val credentials = JSONObject().put("token", token).put("updateKey", updateKey)
            if (previousExit != null) credentials.put("previousExit", previousExit)
            try {
                process.outputStream.write("$credentials\n".toByteArray())
                process.outputStream.flush()
            } catch (error: IOException) {
                Log.w(Host.TAG, "凭据交付失败：${error.message}")
            }
            val status = runInterruptible { process.waitFor() }
            output.join()
            errors.join()
            return Exit(current.pid, status, current.stderr.toString(), ready)
        } finally {
            process.destroyForcibly()
            child = null
            BrowserHost.profile(null)
        }
    }

    private fun publish(endpoint: Endpoint) {
        preferences.edit { putInt(PORT_KEY, endpoint.port) }
        Log.i(Host.TAG, "本机服务已就绪 $endpoint")
        Lab.onReady(app, endpoint)
        _state.value = EngineState.Ready(endpoint, web.revision)
    }

    private fun directory(name: String): File = File(app.filesDir, name).apply { mkdirs() }

    /** 字段与 `server/process-exit.ts` 的 `processExitObservationOf` 一致。进程被信号终止时状态为 128 加信号编号。 */
    private fun observation(pid: Int, exit: Exit): JSONObject = JSONObject()
        .put("pid", pid)
        .put("kind", "terminated")
        .put("code", if (exit.status > 128) JSONObject.NULL else exit.status)
        .put("signal", if (exit.status > 128) exit.status - 128 else JSONObject.NULL)
        .put("observedAtMs", System.currentTimeMillis())
        .put("stderrTail", exit.stderr)

    companion object {
        private const val PORT_KEY = "port"
        private const val STDERR_TAIL_CHARS = 8 * 1024
        private const val STOP_GRACE_MS = 5_000L

        private fun randomKey(): String =
            ByteArray(32).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }

        /** `Process.pid()` 不在安卓的公开接口中，`toString()` 自 API 24 起包含进程号。 */
        fun pidOf(process: Process): Int? =
            Regex("pid=(\\d+)").find(process.toString())?.groupValues?.get(1)?.toInt()
    }
}

/** 只保留最后 `limit` 个字符的行缓冲。 */
class Tail(private val limit: Int) {
    private val text = StringBuilder()

    @Synchronized
    fun append(line: String) {
        text.append(line).append('\n')
        if (text.length > limit) text.delete(0, text.length - limit)
    }

    @Synchronized
    override fun toString(): String = text.toString().trim()
}
