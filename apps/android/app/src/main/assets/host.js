/**
 * 安卓宿主的页面脚本，由宿主在页面自身的脚本之前注入，只注入本机回环页面。
 *
 * - `__QYWORK_ANDROID__`：页面据此识别安卓宿主。
 * - `__QYWORK_SAVE_FILE__(name)`：系统「另存为」，返回可写流，用户取消时返回 null。
 * - `__QYWORK_PICK_TREE__()`：由用户在系统中选择并授权一个文件夹，返回 `{id, name}`，用户取消时返回 null。
 * - `__QYWORK_APP_UPDATE__(action)`：本机安装的更新，参数与返回值见 `core/protocol/updates.ts`。
 * - `__QYWORK_VOICE__(command)`：语音与只读共享；事件 `qywork-voice` 带本次交互标识。
 * - `__QYWORK_ANDROID_ACTION__({requestId, action, ...})`：本人确认后打开链接、分享文字或选择文件分享。
 * - `__QYWORK_ANDROID_REVOKE__(requestId)` 撤销指定动作；切换身份时调用 `__QYWORK_ANDROID_RESET__()`。
 * - WebView 不下载 `blob:` 与 `data:` 地址，带 `download` 属性的链接在此处改走同一个另存为流程。
 * - 页面底色报告给宿主，用于系统栏区域。
 *
 * `__qyworkHost` 由 WebMessageListener 提供，消息为 JSON：请求 `{id, method, …}`，答复 `{id, value}` 或 `{id, error}`。
 */
;(() => {
  if (window.top !== window) return
  const host = globalThis.__qyworkHost
  globalThis.__QYWORK_ANDROID__ = true

  let sequence = 0
  const pending = new Map()
  host.onmessage = (event) => {
    const reply = JSON.parse(event.data)
    if (reply.voice) {
      window.dispatchEvent(new CustomEvent('qywork-voice', { detail: reply.voice }))
      return
    }
    const call = pending.get(reply.id)
    if (!call) return
    pending.delete(reply.id)
    if (reply.error === undefined) call.resolve(reply.value)
    else call.reject(new Error(reply.error))
  }
  const request = (method, fields) =>
    new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      host.postMessage(JSON.stringify({ ...fields, id, method }))
    })

  /** 单条消息的原始字节数。消息整条载入内存，不随文件大小增长。 */
  const CHUNK = 384 * 1024
  const base64 = (bytes) => {
    let text = ''
    for (let at = 0; at < bytes.length; at += 0x8000)
      text += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000))
    return btoa(text)
  }

  const openFile = async (fields) => {
    const file = await request('save.open', fields)
    if (file === null) return null
    return new WritableStream({
      async write(chunk) {
        for (let at = 0; at < chunk.length; at += CHUNK)
          await request('save.write', { file, data: base64(chunk.subarray(at, at + CHUNK)) })
      },
      close: () => request('save.close', { file }),
      abort: () => request('save.abort', { file }),
    })
  }
  globalThis.__QYWORK_SAVE_FILE__ = (name) => openFile({ name: String(name) })
  globalThis.__QYWORK_PICK_TREE__ = () => request('tree.pick')
  globalThis.__QYWORK_APP_UPDATE__ = (action) => request('update', { action })
  globalThis.__QYWORK_VOICE__ = (command) => request('voice', command)
  globalThis.__QYWORK_ANDROID_ACTION__ = (command) => request('system.action', { command })
  globalThis.__QYWORK_ANDROID_REVOKE__ = (requestId) => request('system.revoke', { requestId })
  globalThis.__QYWORK_ANDROID_RESET__ = () => request('realtime.reset')

  // 页面在 click() 之后立即撤销地址，此时读取已失败，因此保留地址对应的 Blob，点击时直接取用。
  const blobs = new Map()
  const { createObjectURL, revokeObjectURL } = URL
  URL.createObjectURL = (object) => {
    const url = createObjectURL.call(URL, object)
    if (object instanceof Blob) blobs.set(url, object)
    return url
  }
  URL.revokeObjectURL = (url) => {
    blobs.delete(url)
    revokeObjectURL.call(URL, url)
  }

  /** 由宿主接管时返回 true。`notify` 使宿主显示结果：链接下载没有等待结果的调用方。 */
  const takeLink = (link) => {
    if (!link.hasAttribute('download')) return false
    const name = link.download
    const scheme = link.protocol
    if (scheme === 'blob:' || scheme === 'data:') {
      const source = blobs.get(link.href) ?? fetch(link.href).then((res) => res.blob())
      void (async () => {
        const blob = await source
        const file = await openFile({ name, mime: blob.type, notify: true })
        await (file && blob.stream().pipeTo(file))
      })().catch(() => {})
      return true
    }
    if (scheme !== 'http:' && scheme !== 'https:') return false
    void request('save.url', { name, url: link.href }).catch(() => {})
    return true
  }
  window.addEventListener('click', (event) => {
    const link = event.target instanceof Element && event.target.closest('a[download]')
    if (link && !event.defaultPrevented && takeLink(link)) event.preventDefault()
  })
  // 未加入文档的链接，其点击事件不会到达 window。
  const { click } = HTMLElement.prototype
  HTMLAnchorElement.prototype.click = function () {
    if (this.isConnected || !takeLink(this)) click.call(this)
  }

  let surface = ''
  const reportSurface = () => {
    if (!document.body) return
    const color = getComputedStyle(document.body).backgroundColor
    if (color === surface) return
    surface = color
    void request('surface', { color })
  }
  document.addEventListener('DOMContentLoaded', reportSurface)
  window.addEventListener('load', reportSurface)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', reportSurface)
  new MutationObserver(reportSurface).observe(document, {
    subtree: true,
    attributes: true,
    attributeFilter: ['data-theme'],
  })
})()
