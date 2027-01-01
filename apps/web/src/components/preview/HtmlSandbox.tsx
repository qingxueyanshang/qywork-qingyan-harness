/** 手机本机文件在沙箱中预览。只有电脑浏览器可为依赖相邻文件的页面提供远程查看。 */
import { createResource, createSignal, onCleanup, onMount, Show } from 'solid-js'
import { ApiError, rawFilePath } from '../../lib/client.ts'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { browserReady, localMobileBrowser } from '../../lib/store/browser.ts'
import { client, explainApiError } from '../../lib/store/index.ts'
import { loadArtPage, mountSandboxPage } from '../canvas/art.ts'
import RemoteHtmlPreview from '../remote-browser/RemoteHtmlPreview.tsx'

/** 在未挂载的模板中检查文件引用，不执行脚本或请求资源。页内 SVG 引用不依赖项目目录。 */
function needsFileOrigin(html: string): boolean {
  const template = document.createElement('template')
  template.innerHTML = html
  const doc = template.content
  for (const el of doc.querySelectorAll('[src], [href], [poster], object[data], [srcset]')) {
    for (const key of ['src', 'href', 'poster', 'data', 'srcset']) {
      const ref = el.getAttribute(key)?.trim()
      if (ref && !/^(?:#|data:|blob:)/i.test(ref)) return true
    }
  }
  for (const el of doc.querySelectorAll('style, [style]')) {
    const css = el.localName === 'style' ? el.textContent : el.getAttribute('style')
    if (css && /@import\b|url\(\s*['"]?(?![\s'"#]|data:|blob:)/i.test(css)) return true
  }
  return Array.from(doc.querySelectorAll('script')).some((script) =>
    /\b(?:import\b\s*[("'{*\w]|fetch\s*\(|new\s+(?:Worker|XMLHttpRequest)\b)/.test(
      script.textContent ?? '',
    ),
  )
}

export default function HtmlFilePreview(props: {
  path: string
  mtime: number
  content: string | undefined
}) {
  const [page] = createResource(
    () => rawFilePath(props.path, props.mtime),
    async (path) => {
      let html = props.content
      if (html === undefined) {
        // 不能执行被文本预览截断的脚本。原件仍经项目的文件接口读取。
        const res = await client.raw(path)
        if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
        html = await res.text()
      }
      return {
        html,
        url: new URL(path, client.base).href,
        needsHost: !localMobileBrowser() && needsFileOrigin(html),
      }
    },
  )
  suspendUntil(() => !page.loading, null)
  return (
    <Show
      when={loaded(page)}
      keyed
      fallback={
        page.error ? (
          <div class="preview-note">{explainApiError(page.error, '无法打开页面')}</div>
        ) : (
          <div class="preview-loading" />
        )
      }
    >
      {(data) => (
        <Show
          when={data.needsHost && browserReady()}
          fallback={<HtmlSandbox html={data.html} url={data.url} />}
        >
          <RemoteHtmlPreview path={props.path} mtime={props.mtime} />
        </Show>
      )}
    </Show>
  )
}

function HtmlSandbox(props: { html: string; url: string }) {
  const [page] = createResource(() => loadArtPage(props.html, props.url))
  suspendUntil(() => !page.loading, null)
  return (
    <Show
      when={loaded(page)}
      keyed
      fallback={
        page.error ? (
          <div class="preview-note">{explainApiError(page.error, '无法打开页面')}</div>
        ) : (
          <div class="preview-loading" />
        )
      }
    >
      {(data) => {
        let frame!: HTMLIFrameElement
        const [failed, setFailed] = createSignal(false)
        onMount(() => {
          const timer = setTimeout(() => setFailed(true), 15_000)
          const detach = mountSandboxPage(frame, data, () => clearTimeout(timer))
          onCleanup(() => {
            clearTimeout(timer)
            detach()
          })
        })
        return (
          <Show when={!failed()} fallback={<div class="preview-note">页面加载超时</div>}>
            <iframe
              ref={frame}
              class="html-preview html-file-frame"
              title="HTML 预览"
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
            />
          </Show>
        )
      }}
    </Show>
  )
}
