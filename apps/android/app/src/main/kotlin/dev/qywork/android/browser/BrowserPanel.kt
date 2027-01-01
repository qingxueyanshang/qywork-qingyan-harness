package dev.qywork.android.browser

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.text.InputType
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout

/** 页面与主界面共用可见区域，不共用 WebView。只有本机用户可交还手动页面。 */
@SuppressLint("SetTextI18n")
internal class BrowserPanel(
    private val host: Activity,
    private val root: FrameLayout,
    private val session: BrowserSession,
) {
    private var active: AndroidPage? = null
    private var secure = false
    private val content = LinearLayout(host).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Color.WHITE)
        isClickable = true
    }
    private val bar = LinearLayout(host).apply { orientation = LinearLayout.HORIZONTAL }
    private val address = EditText(host).apply {
        setSingleLine()
        setTextColor(Color.BLACK)
        setBackgroundColor(Color.WHITE)
        setHintTextColor(Color.DKGRAY)
        hint = "网址"
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        isSaveEnabled = false
        setOnFocusChangeListener { _, focused -> if (focused) active?.takeOver() }
        setOnEditorActionListener { _, action, _ ->
            if (action != EditorInfo.IME_ACTION_GO) return@setOnEditorActionListener false
            val text = text.toString().trim()
            val target = runCatching { external(if ("://" in text) text else "https://$text") }.getOrNull()
            val page = active ?: return@setOnEditorActionListener false
            if (target == null) error = "网址不可用" else {
                page.takeOver()
                page.view.requestFocus()
                page.view.loadUrl(target.toString())
            }
            true
        }
    }
    private val toggle = button("接管") { page ->
        if (page.manual) {
            address.clearFocus()
            page.handBack()
        } else page.takeOver()
    }
    private val next = button("切换") { page ->
        val tabs = session.tabs(page.area)
        val target = tabs[(tabs.indexOf(page) + 1) % tabs.size] as AndroidPage
        show(target)
    }

    init {
        content.addView(address, MATCH_PARENT, WRAP_CONTENT)
        content.addView(bar, MATCH_PARENT, WRAP_CONTENT)
        button("后退") { page ->
            page.takeOver()
            if (page.view.canGoBack()) page.view.goBack()
        }
        button("关闭") { session.closePage(it) }
        button("收起") { hide() }
    }

    private fun button(caption: String, action: (AndroidPage) -> Unit) = Button(host).apply {
        text = caption
        minWidth = 0
        setSingleLine()
        setOnClickListener { active?.let(action) }
        bar.addView(this, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
    }

    fun show(page: AndroidPage) {
        if (page.closed) return
        if (content.parent == null) {
            secure = host.window.attributes.flags and FLAG_SECURE == 0
            if (secure) host.window.addFlags(FLAG_SECURE)
            root.addView(content, MATCH_PARENT, MATCH_PARENT)
        }
        if (active !== page) {
            address.clearFocus()
            active?.let { content.removeView(it.view) }
            active = page
            content.addView(page.view, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            page.view.requestFocus()
        }
        update(page)
    }

    fun update(page: AndroidPage) {
        if (active !== page || page.closed) return
        toggle.text = if (page.manual) "交还" else "接管"
        next.isEnabled = session.tabs(page.area).size > 1
        if (!address.hasFocus()) address.setText(page.view.url.orEmpty())
    }

    fun remove(page: AndroidPage) {
        if (active === page) hide() else active?.let(::update)
    }

    fun back(): Boolean {
        val page = active ?: return false
        if (page.manual && page.view.canGoBack()) page.view.goBack() else hide()
        return true
    }

    fun hide() {
        val page = active ?: return
        active = null
        content.removeView(page.view)
        root.removeView(content)
        address.setText("")
        if (secure) host.window.clearFlags(FLAG_SECURE)
    }
}
