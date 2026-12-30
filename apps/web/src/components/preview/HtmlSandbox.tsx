/** 未连接浏览器宿主时，以文件原文在当前设备的隔离页面中预览。 */
import { createResource, createSignal, onCleanup, onMount, Show } from 'solid-js'
import { ApiError, rawFilePath } from '../../lib/client.ts'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { client, explainApiError } from '../../lib/store/index.ts'
import { loadArtPage, mountSandboxPage } from '../canvas/art.ts'

export default function HtmlSandbox(props: {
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
      return loadArtPage(html, new URL(path, client.base).href)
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
