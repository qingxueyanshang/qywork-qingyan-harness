package dev.qywork.android

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.service.chooser.ChooserResult
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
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
import dev.qywork.android.browser.BrowserHost
import dev.qywork.android.render.DocumentRenderHost
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.UUID
import org.json.JSONObject

/** 应用的唯一界面：在 WebView 中显示本机服务提供的 QyWork 界面。 */
class MainActivity : ComponentActivity(), PageView.Listener, Updater.Prompts {
    private val host get() = (application as QyApplication).host
    private lateinit var root: FrameLayout
    private lateinit var saver: FileSaver
    private var page: PageView? = null
    private val actions = SystemActions(this, ::fileChooserOpen) { host.setPicking(it) }
    private val voice = PhoneVoice(this) { actions.revoke() }

    private fun resetRealtime() {
        actions.revoke()
        voice.reset()
    }

    // 锁屏时可能还在系统授权页，录音和投屏服务均未启动，不能只等服务自行停机。
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = resetRealtime()
    }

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
        ContextCompat.registerReceiver(this, screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF), ContextCompat.RECEIVER_NOT_EXPORTED)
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
                    if (BrowserHost.back()) return
                    // 页面以历史记录登记浮层，后退先关闭浮层；没有浮层时退到后台，不结束界面。
                    if (page?.canGoBack() == true) page?.goBack() else moveTaskToBack(true)
                }
            },
        )
        if (!PageBridge.supported()) {
            showStatus(getString(R.string.webview_outdated), detail = null, retry = false)
            return
        }
        BrowserHost.attach(this, root)
        DocumentRenderHost.attach(this, root, host.engine.state)
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) { host.engine.state.collect(::render) }
        }
        // 系统共享允许切换到其他应用，后台也须响应本机连接失效。
        lifecycleScope.launch {
            host.tasks.status.collect { if (!it.confirmed) resetRealtime() }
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
        PageBridge(lifecycleScope, saver, host.updater, voice, actions, ::chooseTree, ::applySurface)
            .attach(view, script, endpoint.origin)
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
        resetRealtime()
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
    private fun choosing() = fileChooserOpen() || actions.busy

    private fun fileChooserOpen() = saveResult != null || fileResult != null || treeResult != null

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

    override fun onPageStarted() {
        resetRealtime()
        saver.abortAll()
    }

    override fun onPageVisible() = hideStatus()

    override fun onRendererGone() {
        val endpoint = loaded ?: return
        load(endpoint)
    }

    override fun onStart() {
        super.onStart()
        page?.onResume()
    }

    override fun onPause() {
        voice.pause()
        actions.focus(false)
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) voice.blur()
        actions.focus(hasFocus)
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
        unregisterReceiver(screenOff)
        BrowserHost.detach(this)
        fileResult?.onReceiveValue(null)
        saveResult?.complete(null)
        treeResult?.complete(null)
        installsResult?.complete(packageManager.canRequestPackageInstalls())
        confirmClosed?.complete(Unit)
        host.setPicking(false)
        if (host.updater.prompts === this) host.updater.prompts = null
        removePage()
        voice.close()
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

/** 每个请求独立登记系统回调。撤销后旧选择器不能把文件或结果交给下一次请求。 */
internal class SystemActions(
    private val activity: ComponentActivity,
    private val choosing: () -> Boolean,
    private val picking: (Boolean) -> Unit,
) {
    private var current: SystemAction? = null
    private var awaitingFocus: CompletableDeferred<Unit>? = null
    val busy get() = current != null

    fun revoke(requestId: String? = null): Boolean {
        val action = current ?: return false
        return action.revoke(requestId ?: action.id)
    }

    fun focus(focused: Boolean) {
        if (focused) awaitingFocus?.complete(Unit) else current?.loseForeground()
    }

    private fun available() = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        !activity.isFinishing && !activity.isDestroyed &&
        !activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    suspend fun run(action: SystemAction, handoff: () -> Unit): JSONObject = coroutineScope {
        if (busy || choosing()) throw IOException("已有系统操作等待确认")
        if (!available() || !activity.hasWindowFocus()) throw IOException("请在应用前台确认操作")
        current = action
        val work = launch {
            try {
                confirm(action)
                if (!action.active || !available() || !activity.hasWindowFocus()) {
                    action.revoke(action.id)
                    return@launch
                }
                handoff()
                if (action.kind == "open") {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(action.value))
                    if (intent.scheme == "https") intent.addCategory(Intent.CATEGORY_BROWSABLE)
                    action.dispatch { activity.startActivity(intent) }
                    action.finish("launched")
                } else {
                    picking(true)
                    try {
                        val intent = if (action.kind == "shareFile") chooseFile(action) else {
                            Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, action.value)
                        }
                        if (intent == null) action.finish("cancelled") else share(action, intent)
                    } finally {
                        picking(false)
                    }
                }
            } catch (error: ActivityNotFoundException) {
                throw IOException("没有支持此操作的应用", error)
            } catch (error: SecurityException) {
                throw IOException("系统拒绝了此操作", error)
            }
        }
        try {
            action.reply()
        } finally {
            work.cancel()
            current = null
        }
    }

    /** 在主窗口内确认，不以新窗口夺取通话焦点；接管栏在确认界面上方仍可操作。 */
    private suspend fun confirm(action: SystemAction) {
        val root = activity.findViewById<FrameLayout>(R.id.root)
        val padding = (activity.resources.displayMetrics.density * 20).toInt()
        val prompt = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            isClickable = true
            setBackgroundResource(R.color.surface)
            setPadding(padding, padding * 4, padding, padding)
            addView(ScrollView(activity).apply {
                addView(TextView(activity).apply {
                    text = action.prompt
                    setTextColor(activity.getColor(R.color.on_surface))
                    textSize = 16f
                })
            }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            addView(LinearLayout(activity).apply {
                gravity = Gravity.END
                for ((label, allow) in listOf("取消" to false, "继续" to true)) {
                    addView(Button(activity).apply {
                        text = label
                        filterTouchesWhenObscured = true
                        setOnClickListener { if (allow) action.approve() else action.finish("cancelled") }
                    })
                }
            })
        }
        val back = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                action.finish("cancelled")
            }
        }
        activity.onBackPressedDispatcher.addCallback(back)
        root.addView(prompt)
        try {
            action.awaitApproval()
        } finally {
            back.remove()
            root.removeView(prompt)
        }
    }

    /** 只转交本次系统选择器授权的真实内容，接收方仅取得临时读取许可。 */
    private suspend fun chooseFile(action: SystemAction): Intent? {
        val answer = CompletableDeferred<Uri?>()
        val picker = activity.activityResultRegistry.register(
            UUID.randomUUID().toString(), ActivityResultContracts.OpenDocument(),
        ) { if (action.pickerReturned()) answer.complete(it) }
        val uri = try {
            if (!action.beginPicker()) return null
            picker.launch(arrayOf("*/*"))
            answer.await() ?: return null
        } finally {
            picker.unregister()
        }
        if (uri.scheme != "content" || uri.authority.isNullOrEmpty()) throw IOException("文件地址无效")
        // 系统可能先交回 URI，后恢复窗口焦点。期间若再次离开，本次请求已经撤销。
        activity.lifecycle.withResumed { }
        if (!activity.hasWindowFocus()) {
            val ready = CompletableDeferred<Unit>()
            awaitingFocus = ready
            try {
                ready.await()
            } finally {
                awaitingFocus = null
            }
        }
        if (!action.active || !available() || !activity.hasWindowFocus()) {
            action.revoke(action.id)
            return null
        }
        val type = withContext(Dispatchers.IO) {
            val resolver = activity.contentResolver
            val descriptor = resolver.openFileDescriptor(uri, "r") ?: throw IOException("无法读取所选文件")
            descriptor.use { resolver.getType(uri) ?: "application/octet-stream" }
        }
        return Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).apply { clipData = ClipData.newRawUri(null, uri) }
    }

    /** 只有系统选择回调能证明已选择接收应用，选择窗口关闭不能证明对方已收到或保存。 */
    private suspend fun share(action: SystemAction, send: Intent) {
        val key = "${activity.packageName}.SHARE.${UUID.randomUUID()}"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action != key || !action.active) return
                val selected = if (Build.VERSION.SDK_INT >= 35) {
                    IntentCompat.getParcelableExtra(intent, Intent.EXTRA_CHOOSER_RESULT, ChooserResult::class.java)
                        ?.selectedComponent
                } else {
                    IntentCompat.getParcelableExtra(intent, Intent.EXTRA_CHOSEN_COMPONENT, ComponentName::class.java)
                }
                action.finish(if (selected != null) "selected" else "unknown")
            }
        }
        val flags = PendingIntent.FLAG_ONE_SHOT or
            if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val callback = PendingIntent.getBroadcast(activity, 0, Intent(key).setPackage(activity.packageName), flags)
        val chooser = activity.activityResultRegistry.register(key, ActivityResultContracts.StartActivityForResult()) {
            action.finish("unknown")
        }
        ContextCompat.registerReceiver(activity, receiver, IntentFilter(key), ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            if (!available() || !activity.hasWindowFocus()) action.revoke(action.id)
            else action.dispatch { chooser.launch(Intent.createChooser(send, null, callback.intentSender)) }
            action.reply()
        } finally {
            callback.cancel()
            chooser.unregister()
            activity.unregisterReceiver(receiver)
        }
    }
}
