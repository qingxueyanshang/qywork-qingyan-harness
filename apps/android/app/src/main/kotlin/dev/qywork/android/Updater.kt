package dev.qywork.android

import android.app.Application
import android.content.Intent
import android.util.Log
import dev.qywork.android.updates.WebBundle
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONException
import org.json.JSONObject

/**
 * 本机安装的更新：检查、下载、校验与安装。状态与操作和桌面外壳的 `updater.rs` 一致，界面共用同一套更新设置。
 *
 * 退出时机由本机服务裁决（`/internal/app-update`）：有任务运行时等待，取得退出时机后服务不再接受新任务，
 * 直到安装结束或取消。
 */
class Updater(
    private val app: Application,
    private val engine: Engine,
    private val visible: StateFlow<Boolean>,
    private val scope: CoroutineScope,
) {
    /** 需要在应用界面上进行的系统交互。 */
    interface Prompts {
        /** 打开系统的「安装未知应用」设置，用户返回后给出是否已允许。 */
        suspend fun allowInstalls(): Boolean

        /** 在应用界面位于前台时打开系统的安装确认窗口，窗口关闭后返回。 */
        suspend fun confirmInstall(intent: Intent)
    }

    @Volatile var prompts: Prompts? = null

    private val installer = UpdateInstaller(app)
    private val downloads = UpdateDownload(
        File(app.cacheDir, "updates"),
        "QyWork-Android/${BuildConfig.VERSION_NAME}",
        previewToken = BuildConfig.PREVIEW_TOKEN,
    )
    private val local = OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).build()

    private val lock = Any()
    private var job: Job? = null
    private var paused = false
    private var snapshot = UpdateSnapshot(BuildConfig.VERSION_NAME)
    private var selected: Release? = null
    private var ready: File? = null

    /** 执行页面的一个操作，返回操作开始后的状态。操作的结果由页面轮询 `status` 取得。 */
    fun act(action: String): JSONObject {
        when (action) {
            "status" -> Unit
            "check", "download", "install" -> begin(action)
            "cancel" -> cancel()
            else -> throw IOException("更新操作无效")
        }
        // 没有更新来源的测试包只显示版本。
        val mode = if (Lab.updateOrigin(app) == null) "manual" else "installed"
        return synchronized(lock) { snapshot.copy(revision = engine.web.revision) }.toJson(mode)
    }

    /** 应用在前台时按更新设置自动检查与下载：启动后立即进行，之后按间隔重复。 */
    fun observe() {
        scope.launch {
            visible.collectLatest { shown ->
                while (shown) {
                    engine.state.first { it is EngineState.Ready }
                    automate()
                    delay(AUTOMATE_MS)
                }
            }
        }
    }

    private suspend fun automate() {
        if (Lab.updateOrigin(app) == null) return
        val preferences = try {
            UpdatePreferences.parse(internal("preferences"))
        } catch (error: IOException) {
            Log.w(Host.TAG, "未取得更新设置，本轮不自动检查：${error.message}")
            null
        } ?: return
        val next = synchronized(lock) {
            // 重新开启自动下载后恢复下载。
            if (!preferences.autoDownload) paused = false
            UpdatePlan.next(preferences, snapshot, paused, System.currentTimeMillis())
        }
        if (next != null) begin(next)
    }

    private fun begin(action: String): Unit = synchronized(lock) {
        if (job?.isActive == true || Lab.updateOrigin(app) == null) return
        if (action == "download") paused = false
        val stage = when (action) {
            "check" -> "checking"
            "download" -> "downloading"
            else -> "waiting"
        }
        snapshot = snapshot.copy(stage = stage, error = null, retry = action, progress = null)
        job = scope.launch(Dispatchers.IO) {
            try {
                execute(action)
            } catch (error: CancellationException) {
                settle()
                throw error
            } catch (_: InstallAborted) {
                settle()
            } catch (error: IOException) {
                Log.w(Host.TAG, "更新失败：${error.message}")
                change { copy(stage = "error", error = error.message ?: "更新失败") }
            }
        }
    }

    private fun cancel(): Unit = synchronized(lock) {
        if (snapshot.stage !in setOf("downloading", "waiting")) return
        if (snapshot.stage == "downloading") paused = true
        job?.cancel()
        downloads.cancel()
    }

    private fun change(edit: UpdateSnapshot.() -> UpdateSnapshot) = synchronized(lock) { snapshot = snapshot.edit() }

    /** 操作被取消后回到取消之前可以继续的位置。 */
    private fun settle() = change {
        copy(
            stage = when {
                ready != null -> "ready"
                version != null -> "available"
                else -> "idle"
            },
            progress = if (ready != null) 100.0 else null,
        )
    }

    /** 从发现版本到安装可能相隔数天，每个操作都先复核清单。 */
    private suspend fun execute(action: String) {
        val origin = Lab.updateOrigin(app) ?: return
        change { copy(checkedAt = System.currentTimeMillis()) }
        val release = candidate(origin)
        if (release == null) {
            downloads.retain(null)
            synchronized(lock) {
                selected = null
                ready = null
                snapshot = snapshot.candidate(null).copy(stage = "latest", progress = null)
            }
            return
        }
        // 不把用户对一个文件的确认用于复核时出现的另一个文件。
        val confirmed = synchronized(lock) {
            val same = release.sameArtifact(selected) && ready != null
            selected = release
            ready = null
            snapshot = snapshot.candidate(release)
            same
        }
        downloads.retain(release)
        val stored = downloads.stored(release)?.also { verify(it, release) }
        synchronized(lock) { ready = stored }
        if (stored == null) {
            if (action == "check") return change { copy(stage = "available") }
            change { copy(stage = "downloading", retry = "download", progress = 0.0) }
            val file = downloads.fetch(release) { change { copy(progress = it) } }
            verify(file, release)
            synchronized(lock) { ready = file }
        }
        if (action == "install" && confirmed) install(release)
        else change { copy(stage = "ready", progress = 100.0) }
    }

    private suspend fun candidate(origin: String): Release? {
        val channel = BuildConfig.UPDATE_CHANNEL
        val installed = installer.installed
        val abi = installed.abis.single()
        val root = UpdateManifest.root(origin, channel)
        val text = downloads.manifest("$root/latest.json")
        val native = when {
            text != null -> UpdateManifest.parse(text, origin, abi, channel)
            channel == "stable" -> downloads.manifest(origin + UpdateManifest.PATH)?.let {
                UpdateManifest.parse(it, origin, abi)
            }
            else -> null
        }
        return native?.takeIf { it.upgrades(installed) } ?: engine.web.candidate(downloads, root)
    }

    /** 校验未通过的安装包不保留，重试时重新下载。 */
    private fun verify(file: File, release: Release) {
        try {
            if (release.revision == null) installer.inspect(file).requireUpgrade(release, installer.installed)
            else WebBundle.read(file, null)
        } catch (error: IOException) {
            file.delete()
            synchronized(lock) { ready = null }
            throw error
        }
    }

    private suspend fun install(release: Release) {
        change { copy(stage = "waiting", retry = "install") }
        val file = ready ?: throw IOException("请先下载更新")
        // 先取得系统许可再占用退出时机：用户在系统设置中停留期间，任务仍可开始。
        if (release.revision == null && !installer.allowed() && !prompts().allowInstalls()) {
            throw IOException("系统未允许 QyWork 安装应用，请允许后重试")
        }
        try {
            // 系统不允许后台应用打开确认窗口，应用回到前台后才占用退出时机。
            while (true) {
                visible.first { it }
                engine.state.first { it is EngineState.Ready }
                if (internal("claim").optBoolean("claimed")) break
                delay(CLAIM_MS)
            }
            change { copy(stage = "installing") }
            if (release.revision != null) {
                applyWeb(file, release)
                return
            }
            coroutineScope {
                val installation = launch { installer.install(file, release) { prompts().confirmInstall(it) } }
                // 服务停止后退出时机随之失效，重新启动的服务会接受新任务，此时不得继续等待确认。
                val guard = launch {
                    engine.state.first { it !is EngineState.Ready }
                    throw InstallAborted()
                }
                installation.join()
                guard.cancel()
                // 等待期间界面已销毁，确认窗口没有打开。
                if (installation.isCancelled) throw InstallAborted()
            }
        } finally {
            withContext(NonCancellable) { runCatching { internal("cancel") } }
        }
    }

    /** 取得本机服务的退出许可后只重启服务，不退出应用，也不创建系统安装会话。 */
    private suspend fun applyWeb(file: File, release: Release) {
        engine.web.install(file, release)
        engine.stop()
        engine.start()
        val state = engine.state.first { it is EngineState.Ready || it is EngineState.Failed }
        if (state !is EngineState.Ready || state.revision != release.revision) {
            throw IOException("界面补丁未能启用")
        }
        downloads.retain(null)
        synchronized(lock) {
            selected = null
            ready = null
            snapshot = snapshot.candidate(null).copy(stage = "latest", progress = null)
        }
    }

    private fun prompts(): Prompts = prompts ?: throw IOException("请在应用界面中安装更新")

    private suspend fun internal(action: String): JSONObject = withContext(Dispatchers.IO) {
        val endpoint = (engine.state.value as? EngineState.Ready)?.endpoint ?: throw IOException("本机服务尚未就绪")
        val body = JSONObject().put("action", action).toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("${endpoint.origin}/internal/app-update")
            .header("x-qywork-update-key", engine.updateKey).post(body).build()
        local.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IOException("本机服务拒绝更新操作（${response.code}）")
            try {
                JSONObject(response.body!!.string())
            } catch (error: JSONException) {
                throw IOException("本机服务的答复无效", error)
            }
        }
    }

    private companion object {
        const val AUTOMATE_MS = 15_000L
        const val CLAIM_MS = 1_000L
    }
}
