package dev.qywork.android.render

import android.content.Intent
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.qywork.android.EngineState
import dev.qywork.android.MainActivity
import dev.qywork.android.QyApplication
import dev.qywork.android.R
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 以随包服务提供的实际渲染页核对页面隔离与销毁，不向脚本传入应用凭据。 */
@RunWith(AndroidJUnit4::class)
class DocumentRenderDeviceTest {
    @Test
    fun bundledRendererIsIsolatedAndRemovedWithTheActivity() = runBlocking {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent)
        try {
            val engine = (activity.application as QyApplication).host.engine
            val endpoint = withTimeout(30_000) { engine.state.first { it is EngineState.Ready } as EngineState.Ready }.endpoint
            val renderer = withTimeout(30_000) {
                withContext(Dispatchers.Main) {
                    val root = activity.findViewById<FrameLayout>(R.id.root)
                    var found: WebView? = null
                    while (found == null) {
                        found = (0 until root.childCount).asSequence().mapNotNull { root.getChildAt(it) as? WebView }
                            .firstOrNull { it.webViewClient is RenderWindow && it.url == "${endpoint.origin}/render.html" && it.progress == 100 }
                        if (found == null) delay(100)
                    }
                    found
                }
            }
            val checked = CompletableDeferred<String>()
            instrumentation.runOnMainSync {
                assertTrue(renderer.isAttachedToWindow)
                assertFalse(renderer.settings.allowFileAccess)
                assertFalse(renderer.settings.allowContentAccess)
                assertFalse(renderer.settings.domStorageEnabled)
                renderer.evaluateJavascript(
                    """window === top && location.hash === '' && /^\w{64}$/.test(window.__QYWORK__?.token) &&
                        typeof window.__qyworkHost === 'undefined' && typeof window.__QYWORK_ANDROID__ === 'undefined' &&
                        typeof window.__QYWORK_VOICE__ === 'undefined' && typeof window.__QYWORK_SAVE_FILE__ === 'undefined' &&
                        !!document.querySelector('script[type=module][src^="/assets/render-"]')""",
                ) { checked.complete(it) }
            }
            assertEquals("true", withTimeout(5_000) { checked.await() })
            instrumentation.runOnMainSync { activity.finish() }
            withTimeout(10_000) {
                withContext(Dispatchers.Main) {
                    while (renderer.isAttachedToWindow) delay(100)
                }
            }
        } finally {
            instrumentation.runOnMainSync { if (!activity.isFinishing) activity.finish() }
        }
    }
}
