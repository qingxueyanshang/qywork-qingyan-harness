package dev.qywork.android

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.core.view.updatePadding
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.withResumed
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import org.json.JSONObject

/** 应用的唯一界面：在 WebView 中显示本机服务提供的 QyWork 界面。 */
class MainActivity : ComponentActivity(), PageView.Listener, Updater.Prompts {
    private val host get() = (application as QyApplication).host
    private lateinit var root: FrameLayout
    private lateinit var saver: FileSaver
    private var page: PageView? = null

    /** 只有接入点发生变化才重建 WebView；同源的界面更新通过刷新保留会话存储和草稿。 */
    private var loaded: Endpoint? = null
    private var loadedRevision = 0L

    private var fileResult: ValueCallback<Array<Uri>>? = null
    private var saveResult: CompletableDeferred<Uri?>? = null
    private var treeResult: CompletableDeferred<Uri?>? = null
    private var installsResult: CompletableDeferred<Boolean>? = null
    private var confirmClosed: CompletableDeferred<Unit>? = null

    private val openFiles = registerForActivityResult(OpenFiles()) { uris ->
        host.setPicking(false)
        fileResult?.onReceiveValue(uris)
        fileResult = null
    }
    private val createFile = registerForActivityResult(CreateFile()) { uri ->
        host.setPicking(false)
        saveResult?.complete(uri)
        saveResult = null
    }
    private val openTree = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        host.setPicking(false)
        treeResult?.complete(uri)
        treeResult = null
    }
    private val openInstallSettings = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        host.setPicking(false)
        installsResult?.complete(packageManager.canRequestPackageInstalls())
        installsResult = null
    }
    private val openConfirmation = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        confirmClosed?.complete(Unit)
        confirmClosed = null
    }
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        Lab.applyIntent(this, intent)
        setContentView(R.layout.main)
        root = findViewById(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            view.updatePadding(bars.left, bars.top, bars.right, bars.bottom)
            // 已在此处避让，继续下发时页面的 safe-area 与键盘避让会重复计算。
            WindowInsetsCompat.CONSUMED
        }
        findViewById<View>(R.id.retry).setOnClickListener { lifecycleScope.launch { host.engine.start() } }
        saver = FileSaver(contentResolver, host.scope, ::chooseSaveLocation) { message ->
            runOnUiThread { Toast.makeText(applicationContext, message, Toast.LENGTH_SHORT).show() }
        }
        host.updater.prompts = this
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    // 页面以历史记录登记浮层，后退先关闭浮层；没有浮层时退到后台，不结束界面。
                    if (page?.canGoBack() == true) page?.goBack() else moveTaskToBack(true)
                }
            },
        )
        if (!PageBridge.supported()) {
            showStatus(getString(R.string.webview_outdated), detail = null, retry = false)
            return
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) { host.engine.state.collect(::render) }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                host.tasks.running.first { it > 0 }
                requestNotifications()
            }
        }
    }

    private fun render(state: EngineState) {
        when (state) {
            is EngineState.Ready -> {
                when {
                    loaded != state.endpoint -> load(state.endpoint)
                    loadedRevision != state.revision -> page?.reload()
                    else -> hideStatus()
                }
                loadedRevision = state.revision
            }
            is EngineState.Failed -> showStatus(getString(R.string.engine_failed), state.detail, retry = true)
            else -> if (loaded == null) showStatus(getString(R.string.engine_starting), detail = null, retry = false)
        }
    }

    private fun load(endpoint: Endpoint) {
        removePage()
        val view = PageView(this, endpoint.origin, this)
        val script = assets.open("host.js").bufferedReader().use { it.readText() }
        PageBridge(lifecycleScope, saver, host.updater, ::chooseTree, ::applySurface).attach(view, script, endpoint.origin)
        root.addView(
            view,
            0,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        page = view
        loaded = endpoint
        view.loadUrl(endpoint.pageUrl)
    }

    private fun removePage() {
        saver.abortAll()
        page?.let {
            root.removeView(it)
            it.destroy()
        }
        page = null
        loaded = null
    }

    private fun showStatus(title: String, detail: String?, retry: Boolean) {
        findViewById<TextView>(R.id.status_title).text = title
        findViewById<TextView>(R.id.status_detail).apply {
            text = detail
            isVisible = !detail.isNullOrEmpty()
        }
        findViewById<View>(R.id.retry).isVisible = retry
        findViewById<View>(R.id.progress).isVisible = !retry && PageBridge.supported()
        findViewById<View>(R.id.status).isVisible = true
    }

    private fun hideStatus() {
        findViewById<View>(R.id.status).isVisible = false
    }

    /** 系统栏区域使用页面底色，图标明暗随之切换。 */
    private fun applySurface(color: Int) {
        root.setBackgroundColor(color)
        val light = ColorUtils.calculateLuminance(color) > 0.5
        WindowCompat.getInsetsController(window, root).run {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val preferences = getPreferences(MODE_PRIVATE)
        // 只询问一次。未授权时前台服务照常运行，通知显示在系统的「正在运行的应用」中。
        if (preferences.getBoolean(ASKED, false)) return
        preferences.edit().putBoolean(ASKED, true).apply()
        askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    /** 系统选择器同时只能打开一个。 */
    private fun choosing() = saveResult != null || fileResult != null || treeResult != null

    private suspend fun chooseSaveLocation(name: String, mime: String): Uri? {
        if (choosing()) throw IOException(CHOOSING)
        val result = CompletableDeferred<Uri?>()
        saveResult = result
        host.setPicking(true)
        createFile.launch(name to mime)
        return result.await()
    }

    private suspend fun chooseTree(): JSONObject? {
        if (choosing()) throw IOException(CHOOSING)
        val result = CompletableDeferred<Uri?>()
        treeResult = result
        host.setPicking(true)
        try {
            openTree.launch(null)
        } catch (error: ActivityNotFoundException) {
            host.setPicking(false)
            treeResult = null
            throw IOException("系统没有提供文件夹选择器", error)
        }
        val tree = result.await() ?: return null
        return withContext(Dispatchers.IO) { host.trees.grant(tree) }
    }

    override suspend fun allowInstalls(): Boolean = withContext(Dispatchers.Main) {
        val result = CompletableDeferred<Boolean>()
        installsResult = result
        host.setPicking(true)
        try {
            openInstallSettings.launch(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", packageName, null)),
            )
        } catch (error: ActivityNotFoundException) {
            host.setPicking(false)
            installsResult = null
            throw IOException("系统没有「安装未知应用」设置", error)
        }
        result.await()
    }

    override suspend fun confirmInstall(intent: Intent) {
        val closed = CompletableDeferred<Unit>()
        // 进程级的可见性在离开应用约 0.7 秒后才更新，以界面自身的状态为准，否则窗口会弹在其他应用之上。
        withContext(Dispatchers.Main) {
            lifecycle.withResumed {
                confirmClosed = closed
                // 在新任务中打开的界面不给出关闭的结果。
                openConfirmation.launch(Intent(intent).apply { removeFlags(Intent.FLAG_ACTIVITY_NEW_TASK) })
            }
        }
        closed.await()
    }

    override fun onChooseFiles(accept: Array<String>, multiple: Boolean, result: ValueCallback<Array<Uri>>) {
        if (choosing()) return result.onReceiveValue(null)
        fileResult = result
        host.setPicking(true)
        openFiles.launch(FileNames.pickerTypes(accept) to multiple)
    }

    override fun onDownload(url: String, name: String, mime: String?) {
        lifecycleScope.launch { saver.download(url, name, mime) }
    }

    override fun onPageStarted() = saver.abortAll()

    override fun onPageVisible() = hideStatus()

    override fun onRendererGone() {
        val endpoint = loaded ?: return
        load(endpoint)
    }

    override fun onStart() {
        super.onStart()
        page?.onResume()
    }

    /** 页面据此得知自己不可见，回到前台时立即重连。选择器打开期间同样触发。 */
    override fun onStop() {
        page?.onPause()
        super.onStop()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // 不重建界面以保留页面状态。WebView 的明暗偏好取自主题，须按新配置重新应用主题。
        setTheme(R.style.Theme_QyWork)
        page?.dispatchConfigurationChanged(newConfig)
    }

    override fun onDestroy() {
        fileResult?.onReceiveValue(null)
        saveResult?.complete(null)
        treeResult?.complete(null)
        installsResult?.complete(packageManager.canRequestPackageInstalls())
        confirmClosed?.complete(Unit)
        host.setPicking(false)
        if (host.updater.prompts === this) host.updater.prompts = null
        removePage()
        super.onDestroy()
    }

    /** 从系统选择器读取用户选择的条目，可多选。 */
    private class OpenFiles : ActivityResultContract<Pair<List<String>, Boolean>, Array<Uri>?>() {
        override fun createIntent(context: Context, input: Pair<List<String>, Boolean>): Intent {
            val (types, multiple) = input
            return Intent(Intent.ACTION_GET_CONTENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(types.singleOrNull() ?: "*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        }

        override fun parseResult(resultCode: Int, intent: Intent?): Array<Uri>? {
            if (resultCode != Activity.RESULT_OK || intent == null) return null
            val several = intent.clipData?.run { List(itemCount) { getItemAt(it).uri } }
            // 只接受其他应用提供的条目，不接受指向本应用私有文件的地址。
            val uris = (several ?: listOfNotNull(intent.data)).filter { it.scheme == "content" }
            return uris.toTypedArray().takeIf { it.isNotEmpty() }
        }
    }

    private class CreateFile : ActivityResultContract<Pair<String, String>, Uri?>() {
        override fun createIntent(context: Context, input: Pair<String, String>): Intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(input.second)
                .putExtra(Intent.EXTRA_TITLE, input.first)

        override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
            intent?.data?.takeIf { resultCode == Activity.RESULT_OK }
    }

    private companion object {
        const val ASKED = "asked-notifications"
        const val CHOOSING = "已有打开的文件选择窗口"
    }
}
