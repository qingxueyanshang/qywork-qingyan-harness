package dev.qywork.android

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.qywork.android.browser.BrowserHost
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 真实 WebView 资料与页面隔离。不访问外部网站，不使用登录凭据。 */
@RunWith(AndroidJUnit4::class)
class BrowserDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private fun request(op: String, epoch: String = "", project: String = "one", url: String? = null): JSONObject {
        val id = UUID.randomUUID().toString()
        val cmd = JSONObject().put("requestId", id).put("op", op).put("epoch", epoch)
            .put("workspaceId", project).put("conversationId", "conversation").put("owner", "owner")
        if (url != null) cmd.put("url", url)
        val (status, bytes) = BrowserHost.answer(cmd.toString().toByteArray())
        assertEquals("200 OK", status)
        val result = JSONObject(String(bytes))
        assertEquals(id, result.getString("requestId"))
        return result
    }

    @Test
    fun profilesAndPageOwnership() {
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent)
        try {
            BrowserHost.profile(null)
            assertFalse(request("ready").getJSONObject("data").getBoolean("ready"))
            BrowserHost.profile("instrumentation-a")
            val first = request("ready").getJSONObject("data")
            assertTrue("系统未提供隔离 WebView", first.optBoolean("isolated"))
            val epoch = first.getString("epoch")
            assertTrue(request("show", epoch).getBoolean("ok"))
            fun tabs(key: String, project: String) = request("tabs", key, project).getJSONObject("data").getJSONArray("tabs")
            assertEquals(1, tabs(epoch, "one").length())
            assertFalse(tabs(epoch, "one").getJSONObject(0).getBoolean("controlled"))
            assertEquals(0, tabs(epoch, "two").length())
            assertFalse(request("open", epoch, url = "http://127.0.0.1/").getBoolean("ok"))
            BrowserHost.profile("instrumentation-b")
            val changed = request("ready").getJSONObject("data").getString("epoch")
            assertNotEquals(epoch, changed)
            assertEquals(0, tabs(changed, "one").length())
            assertEquals("browser_disconnected", request("tabs", epoch).getString("errorKind"))
            BrowserHost.profile(null)
            assertFalse(request("ready").getJSONObject("data").getBoolean("ready"))
        } finally {
            BrowserHost.profile(null)
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
