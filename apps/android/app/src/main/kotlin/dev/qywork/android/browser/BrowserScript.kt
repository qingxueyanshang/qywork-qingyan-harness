package dev.qywork.android.browser

import android.webkit.WebView
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import org.json.JSONTokener

/** 脚本没有原生消息接口。定位和触摸核对同一节点；点击回执只接受浏览器派发的可信事件。 */
internal object BrowserScript {
    const val start = """
        if (window === top) (() => {
          const stringify = JSON.stringify, parse = JSON.parse
          const hit = document.elementFromPoint.bind(document)
          const listen = window.addEventListener.bind(window)
          let point, armed, clicked, file, href, sizes
          const sensitive = () => {
            if (document.querySelector('input[type=password],input[autocomplete~=one-time-code],'+
                'input[autocomplete~=username],iframe[src*="captcha" i]')) return true
            if (/[?&#](access_token|id_token|password|passwd|otp)=/i.test(location.href)) return true
            for (const n of document.querySelectorAll('input,textarea,[contenteditable=true]')) {
              const hint = [n.name,n.id,n.placeholder,n.getAttribute('aria-label'),n.getAttribute('autocomplete')].join(' ')
              const secret = /password|passwd|one.time|captcha|verification.?code|\botp\b|\busername\b|密码|验证码|口令|登录账号/i
              if (secret.test(hint)) return true
            }
            const body = document.body?.innerText || ''
            return /扫码登录|登录验证|输入验证码|输入密码|verify you are human/i.test(body) ||
              (!!document.querySelector('form input') && /登录|sign in|log in/i.test(body))
          }
          const reset = () => { point = armed = clicked = file = href = sizes = null }
          listen('pagehide', reset)
          listen('click', e => {
            if (!armed || !point) return
            if (!clicked && e.isTrusted && point.node.contains(e.target)) {
              clicked = true
              href = e.target.closest('a[href]')?.href
            }
            if (clicked && !file && e.target.type === 'file' && e.target.localName === 'input') file = e.target
          }, true)
          listen('change', e => {
            if (e.isTrusted && file && e.target === file) sizes = Array.from(file.files, f => f.size)
          }, true)
          const api = {
            inspect: () => stringify({private:sensitive()}),
            result: run => {
              if (sensitive()) return stringify({private:true})
              const raw = run(), r = parse(raw)
              if (r.private || sensitive()) return stringify({private:true})
              if (Number.isFinite(r.x) && Number.isFinite(r.y)) {
                reset()
                point = {x:r.x,y:r.y,node:hit(r.x,r.y)}
              }
              return raw
            },
            arm: (x,y,op) => {
              if (sensitive()) return stringify({private:true})
              if (armed || !point || point.x !== x || point.y !== y || !point.node?.isConnected ||
                  hit(x,y) !== point.node || point.node.matches('iframe,frame') || !document.hasFocus()) return '{}'
              if (op === 'upload' && !point.node.matches('input[type=file]')) return '{}'
              if (op === 'download') {
                const link = point.node.closest('a[href]')
                if (!link || link.origin !== location.origin || (link.target && link.target !== '_self')) return '{}'
              }
              armed = true
              const v = visualViewport
              return stringify({ok:true,x:(x-v.offsetLeft)*devicePixelRatio*v.scale,
                y:(y-v.offsetTop)*devicePixelRatio*v.scale,href:point.node.closest('a[href]')?.href})
            },
            state: () => sensitive() ? stringify({private:true}) : stringify({clicked:!!clicked,href,
              file:!!(file?.isConnected && file.ownerDocument === document && file.type === 'file' && !file.disabled),
              multiple:!!file?.multiple,sizes})
          }
          Object.defineProperty(window,'__qyBrowser',{value:Object.freeze(api)})
        })()
    """

    fun parse(value: String?): JSONObject {
        val raw = value?.let { JSONTokener(it).nextValue() as? String } ?: refuse("stale_ref")
        return JSONObject(raw)
    }

    suspend fun evaluate(view: WebView, expression: String): JSONObject {
        val result = suspendCancellableCoroutine<String?> { continuation ->
            view.evaluateJavascript("window.__qyBrowser?.$expression") { continuation.resume(it) }
        }
        return parse(result)
    }
}
