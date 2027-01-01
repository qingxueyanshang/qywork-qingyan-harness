package dev.qywork.android.browser

import android.app.Activity
import android.os.Build
import android.view.ViewGroup
import android.webkit.CookieManager
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 覆盖系统 WebView、真实触摸、登录接管、上传描述符与撤回。下载单独使用指定的 HTTPS 测试站。 */
@RunWith(AndroidJUnit4::class)
class BrowserDeviceTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun retainedFilesSurviveUnlinkButNotRevocation() {
        assertTrue(BrowserUploadProvider.available(app))
        val source = File.createTempFile("browser-", ".txt", app.cacheDir)
        try {
            val bytes = "授权文件".toByteArray()
            source.writeBytes(bytes)
            val grant = BrowserUploadProvider.retain(app, listOf(Upload(source, "报表.txt", source.length()))).single()
            grant.use {
                assertTrue(source.delete())
                repeat(2) {
                    assertArrayEquals(bytes, app.contentResolver.openInputStream(grant.uri)!!.use { it.readBytes() })
                }
            }
            assertTrue(runCatching { app.contentResolver.openInputStream(grant.uri)?.close() }.isFailure)
        } finally {
            source.delete()
        }
    }

    @Test
    fun offlineWebView() = exerciseWindow(OfflineFixture.URL, null)

    @Test
    fun fixtureInAnIsolatedProfile() {
        val args = InstrumentationRegistry.getArguments()
        val fixture = args.getString("browserFixture").orEmpty()
        val digest = args.getString("browserSha256").orEmpty()
        assumeTrue(app.packageName.endsWith(".lab") && fixture.startsWith("https://") && digest.length == 64)
        exerciseWindow(fixture, digest)
    }

    private fun exerciseWindow(fixture: String, digest: String?) {
        val intent = checkNotNull(app.packageManager.getLaunchIntentForPackage(app.packageName))
        ActivityScenario.launch<Activity>(intent).use { scenario ->
            lateinit var host: Activity
            scenario.onActivity { host = it }
            runBlocking {
                withContext(Dispatchers.Main) {
                    val root = FrameLayout(host)
                    host.addContentView(root, ViewGroup.LayoutParams(-1, -1))
                    val profile = profileName(identifier())
                    val browser = BrowserWindow(host, root, profile) { it.close() }
                    val directory = File(app.filesDir.canonicalFile, "qywork/browser-transfer").apply { mkdirs() }
                    val staged = File(directory, identifier())
                    val download = File(directory, identifier())
                    try {
                        val cookie = "session=${identifier()}"
                        browser.cookies.setCookie(fixture, "$cookie; Secure; Path=/")
                        assertTrue(browser.cookies.getCookie(fixture).orEmpty().contains(cookie))
                        assertFalse(CookieManager.getInstance().getCookie(fixture).orEmpty().contains(cookie))
                        exercise(root, browser.session, fixture, staged, download, digest)
                        browser.close()
                        val other = BrowserWindow(host, root, profileName(identifier())) { it.close() }
                        assertFalse(other.cookies.getCookie(fixture).orEmpty().contains(cookie))
                        other.close()
                        val same = BrowserWindow(host, root, profile) { it.close() }
                        assertTrue(same.cookies.getCookie(fixture).orEmpty().contains(cookie))
                        same.close()
                    } finally {
                        browser.close()
                        staged.delete()
                        download.delete()
                        (root.parent as ViewGroup).removeView(root)
                    }
                }
            }
        }
    }

    private suspend fun exercise(
        root: FrameLayout,
        session: BrowserSession,
        fixture: String,
        staged: File,
        download: File,
        digest: String?,
    ) {
        var who = identifier()
        var tab: String? = null
        var document: String? = null
        suspend fun request(op: String, vararg args: Pair<String, Any>): JSONObject {
            val input = JSONObject().put("requestId", identifier()).put("epoch", session.epoch)
                .put("conversationId", "c").put("workspaceId", "w").put("owner", who)
                .put("op", op).put("tabId", tab).put("documentId", document)
            for ((key, value) in args) input.put(key, value)
            val (status, result) = browserAnswer(input.toString().toByteArray(), session)
            assertEquals("200 OK", status)
            return JSONObject(String(result))
        }
        suspend fun run(op: String, vararg args: Pair<String, Any>): JSONObject {
            val reply = request(op, *args)
            assertTrue("$op: ${reply.optString("errorKind")} executed=${reply.optBoolean("executed")}", reply.getBoolean("ok"))
            return reply.getJSONObject("data")
        }
        suspend fun evaluate(body: String): JSONObject {
            val value = run("page", "script" to "JSON.stringify((()=>{$body})())")
            document = value.getString("documentId")
            return value.getJSONObject("result")
        }
        suspend fun hit(selector: String, op: String, vararg args: Pair<String, Any>): JSONObject {
            val point = evaluate("const n=document.querySelector('$selector');n.scrollIntoView();" +
                "const r=Array.from(n.getClientRects()).sort((a,b)=>b.width*b.height-a.width*a.height)[0];" +
                "const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:n.contains(document.elementFromPoint(x,y))}")
            assertTrue("$selector: $point", point.getBoolean("hit"))
            return run(op, "x" to point.getDouble("x"), "y" to point.getDouble("y"), *args)
        }
        if (digest == null) {
            // 空白页由原生浏览器创建，第一次导航前安装仅供本用例使用的网络响应。
            run("show")
            val page = session.tabs(Area("w", "c")).single() as AndroidPage
            tab = page.id
            page.view.webViewClient = OfflineFixture(page.view.webViewClient)
            OfflineFixture.handBack(root)
            run("bind")
            run("navigate", "action" to "goto", "url" to fixture)
        } else {
            tab = run("open", "url" to fixture).getString("tabId")
        }
        assertEquals(1, run("tabs").getJSONArray("tabs").length())
        val page = session.tabs(Area("w", "c")).single() as AndroidPage
        withTimeout(5_000L) {
            while (!page.view.hasWindowFocus() || page.view.width == 0 || page.view.height == 0) delay(25)
        }
        val observed = evaluate("return {url:location.href,title:document.title,bridge:!!window.__qyworkHost," +
            "text:document.querySelector('output').textContent}")
        assertEquals(fixture, observed.getString("url"))
        assertEquals("项目明细", observed.getString("title"))
        assertEquals("未核对", observed.getString("text"))
        assertFalse(observed.getBoolean("bridge"))
        evaluate("document.querySelector('#batch').value='abc';" +
            "document.querySelector('#submit').addEventListener('click',e=>window.trusted=e.isTrusted);return {}")
        hit("#submit", "tap")
        val clicked = evaluate("return {trusted:window.trusted,text:document.querySelector('output').textContent}")
        assertTrue(clicked.getBoolean("trusted"))
        assertEquals("abc", clicked.getString("text"))
        val competing = request("bind", "owner" to identifier())
        assertEquals("browser_busy", competing.getString("errorKind"))
        staged.writeText("文件原件")
        val second = File(staged.parentFile, identifier())
        val files = JSONArray().put(JSONObject().put("id", staged.name).put("name", "原件.txt").put("bytes", staged.length()))
        val batch = JSONArray(files.toString()).put(JSONObject().put("id", second.name).put("name", "附表.txt").put("bytes", 6))
        val missing = hit("#choose", "tap")
        val denied = request("upload", "chooserId" to missing.getString("chooserId"), "files" to batch)
        assertFalse(denied.getBoolean("executed"))
        assertEquals(0, evaluate("return {count:document.querySelector('#hidden').files.length}").getInt("count"))
        val choose = hit("#choose", "tap")
        assertTrue(choose.getBoolean("multiple"))
        try {
            second.writeText("附表")
            assertEquals(2, run("upload", "chooserId" to choose.getString("chooserId"), "files" to batch).getInt("count"))
        } finally {
            second.delete()
        }
        assertTrue(staged.delete())
        evaluate("Promise.all(Array.from(document.querySelector('#hidden').files,f=>f.text()))" +
            ".then(t=>window.received=t.join('|'));return {}")
        withTimeout(5_000L) {
            while (!evaluate("return {met:window.received==='文件原件|附表'}").getBoolean("met")) delay(25)
        }
        if (digest != null) {
            val result = hit("a[download]", "download", "downloadId" to download.name, "idleMs" to 10_000)
            assertEquals(download.length(), result.getLong("bytes"))
            val actual = MessageDigest.getInstance("SHA-256").digest(download.readBytes())
            assertEquals(digest, actual.joinToString("") { "%02x".format(it) })
        }
        // 使用仍有效的文件，确保拒绝来自选择请求失效而非暂存文件缺失。
        staged.writeText("文件原件")
        val previous = hit("#choose", "tap")
        run("navigate", "action" to "reload")
        val stale = request("upload", "chooserId" to previous.getString("chooserId"), "files" to files)
        assertEquals("stale_ref", stale.getString("errorKind"))
        val oldDocument = document
        document = null
        assertEquals("未核对", evaluate("return {text:document.querySelector('output').textContent}").getString("text"))
        assertTrue(document != oldDocument)
        val pending = hit("#choose", "tap").getString("chooserId")
        OfflineFixture.touch(page.view)
        assertFalse(run("tabs").getJSONArray("tabs").getJSONObject(0).getBoolean("controlled"))
        assertEquals("browser_unavailable", request("bind").getString("errorKind"))
        OfflineFixture.handBack(root)
        assertEquals("browser_unavailable", request("bind").getString("errorKind"))
        who = identifier()
        assertTrue(run("bind").getBoolean("controlled"))
        val withdrawn = request("upload", "chooserId" to pending, "files" to files)
        assertEquals("stale_ref", withdrawn.getString("errorKind"))
        assertFalse(withdrawn.getBoolean("executed"))
        assertEquals(0, evaluate("return {count:document.querySelector('#hidden').files.length}").getInt("count"))
        val setPassword = "JSON.stringify((()=>{document.querySelector('#batch').type='password';return {}})())"
        val login = request("page", "script" to setPassword)
        assertEquals("browser_login_required", login.getString("errorKind"))
        assertFalse(run("tabs").getJSONArray("tabs").getJSONObject(0).getBoolean("controlled"))
        if (digest == null && Build.VERSION.SDK_INT >= 29 && app.packageName.endsWith(".lab")) {
            // 仅结束隔离测试页面的渲染进程，验证宿主收到真实退出回调后撤销旧请求。
            assertTrue(checkNotNull(page.view.webViewRenderProcess).terminate())
            withTimeout(10_000L) { while (!page.closed) delay(25) }
            assertTrue(session.tabs(Area("w", "c")).isEmpty())
            val late = request("upload", "chooserId" to pending, "files" to files)
            assertEquals("browser_disconnected", late.getString("errorKind"))
            assertFalse(late.getBoolean("executed"))
        }
    }
}
