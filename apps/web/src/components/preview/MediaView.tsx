import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  onCleanup,
  Switch,
  useContext,
} from 'solid-js'
import { withoutToken } from '../../lib/client.ts'
import { reloadMedia } from '../../lib/devices/media.ts'
import { RegionPending, suspendUntil } from '../../lib/resource.ts'

const MEDIA_ERRORS: Readonly<Record<number, string>> = {
  1: '媒体加载已中止',
  2: '媒体加载发生网络错误',
  3: '媒体解码失败',
  4: '播放器无法使用此媒体源',
}

/** 当前帧可用后显示播放器。加载不能依赖挂载：未显示的分栏要等待同一个播放器就绪。 */
export function MediaView(props: { kind: 'video' | 'audio'; src: string }) {
  const pending = useContext(RegionPending)
  /**
   * 以地址字符串为判据：文件失效序号变化时文件页重新获取预览，结果对象的身份随之更新，
   * 而同一文件的地址不变。`current` 直接读取 `props.src` 时，每次重新获取都会重建播放器，
   * 正在播放的媒体回到加载状态。令牌更换同样不重建，旧令牌失效后由 `reloadMedia` 重试。
   */
  const source = createMemo(() => props.src, undefined, {
    equals: (a, b) => a !== undefined && withoutToken(a) === withoutToken(b),
  })
  const current = createMemo(() => {
    const [state, setState] = createSignal<'loading' | 'ready' | 'failed'>('loading')
    // JSX 模板的克隆在插入前属于非活动文档；在页面文档中创建元素才可在挂起期间加载。
    const media = document.createElement(props.kind)
    if (media instanceof HTMLVideoElement) {
      media.playsInline = true
      media.className = 'preview-media'
    } else {
      media.className = 'preview-audio'
    }
    media.controls = true
    media.preload = 'auto'
    media.onloadeddata = () => setState('ready')
    // 播放器在插入页面之前即开始加载，此时的失败不经过 `watchMedia`。
    media.onerror = () => {
      if (!reloadMedia(media)) setState('failed')
    }
    media.src = source()
    onCleanup(() => {
      media.onloadeddata = null
      media.onerror = null
      media.removeAttribute('src')
      media.load()
    })
    return { state, media, failure: () => MEDIA_ERRORS[media.error?.code ?? 0] ?? '无法播放此文件' }
  })
  suspendUntil(() => current().state() !== 'loading', null)
  return (
    <Switch fallback={<div class="preview-loading" role="progressbar" aria-label="正在加载预览" />}>
      <Match when={current().state() === 'ready' && current().media} keyed>
        {(media) => (
          <div
            classList={{ 'preview-video': media instanceof HTMLVideoElement }}
            ref={(host) => {
              // 嵌套预览须等外层一并显示。移入非活动模板文档会中止已解码的媒体。
              createEffect(() => {
                if (!pending?.()) host.append(media)
              })
            }}
          />
        )}
      </Match>
      <Match when={current().state() === 'failed'}>
        <div class="preview-note">{current().failure()}</div>
      </Match>
    </Switch>
  )
}
