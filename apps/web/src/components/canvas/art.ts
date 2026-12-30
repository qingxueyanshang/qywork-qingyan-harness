/**
 * Art 页面在画布中的运行。iframe 加载 sidecar 的引导页（`/art/host`），界面读取页面 HTML、载入其引用的工作区文件（`loadArtPage`）、
 * 在最前面注入运行时与 importmap 后经 `postMessage` 交给引导页写入。实时页面、封面、截图与录制都经由 `connectArt` 返回的句柄。
 *
 * - iframe 必须带 `sandbox="allow-scripts"`：页面是模型写出的代码，不能访问界面的存储与 DOM，也不能使窗口跳转。
 * - 隐藏的页面（封面）用 `visibility: hidden` 放在视口内：放在视口外或被 `clip-path` 裁掉时，
 *   读取其中的 WebGL 画面会使渲染进程崩溃。
 * - 页面时钟由运行时接管（`artRuntime`）：手动模式下按界面给出的时刻逐帧推进，录制的帧率因此与机器性能无关。
 */

import {
  ART_MEDIA_REF_RE,
  ART_POSTER_MS,
  artImportMap,
  artMediaRefs,
  artPageSize,
  type CanvasPixels,
  insertAfterHead,
  isInlineVideo,
  resolveArtRef,
} from '@qywork/core'
import { client } from '../../lib/store/index.ts'
import { FPS, mp4Output, outputSize } from './render.ts'

/** 运行时的选项：`lib` 是库文件目录的地址，`manual` 为真时页面时钟从 0 开始、只由界面推进（封面）。 */
interface RuntimeOptions {
  lib: string
  manual: boolean
}

/**
 * 页面中的运行时。以源码形式注入页面，在页面自己的脚本之前执行，因此只能使用参数与页面的全局对象，
 * 不要引用本模块中的任何名称。
 *
 * - WebGL 上下文强制 `preserveDrawingBuffer`：截图在页面绘制之后的另一个任务中读取画布。
 * - 接管 `requestAnimationFrame`、`performance.now`、`Date.now`、CSS 动画与视频的进度：实时模式下随真实时间推进，
 *   手动模式下停在进入时的时刻，`frame` 消息给出相对该时刻的毫秒数，推进后截取一帧。
 * - 截图用 modern-screenshot 把整个视口栅格化：WebGL 画面与页面上的 DOM 叠加内容都在其中。
 */
function artRuntime(opts: RuntimeOptions): void {
  type Message = { type: 'qywork-art'; op: string; id?: number; at?: number; on?: boolean }
  const post = (msg: Record<string, unknown>, transfer: Transferable[] = []) =>
    parent.postMessage({ type: 'qywork-art', ...msg }, '*', transfer)
  const text = (e: unknown) => String((e as { message?: unknown } | null)?.message ?? e)
  window.addEventListener('error', (e: ErrorEvent) =>
    post({ op: 'error', message: text(e.error ?? e.message) }),
  )
  window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) =>
    post({ op: 'error', message: text(e.reason) }),
  )

  const proto = HTMLCanvasElement.prototype as unknown as {
    getContext(kind: string, attrs?: Record<string, unknown>): unknown
  }
  const getContext = proto.getContext
  proto.getContext = function (this: HTMLCanvasElement, kind, attrs) {
    const gl = kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl'
    return getContext.call(this, kind, gl ? { ...attrs, preserveDrawingBuffer: true } : attrs)
  }

  const realFrame = requestAnimationFrame.bind(window)
  const realNow = performance.now.bind(performance)
  const wall = Date.now() - realNow()
  let manual = opts.manual
  /** 手动模式下的页面时刻；实时模式下页面时刻为 `realNow() - offset`。 */
  let clock = 0
  let offset = realNow()
  /** 进入手动模式时的页面时刻，`frame` 消息的时刻相对它计算。 */
  let base = 0
  const now = () => (manual ? clock : realNow() - offset)
  const queue = new Map<number, FrameRequestCallback>()
  let seq = 0
  window.requestAnimationFrame = (cb) => {
    seq += 1
    queue.set(seq, cb)
    return seq
  }
  window.cancelAnimationFrame = (id) => {
    queue.delete(id)
  }
  performance.now = now
  Date.now = () => Math.floor(wall + offset + now())
  const flush = (t: number) => {
    clock = t
    const list = [...queue.values()]
    queue.clear()
    for (const cb of list) {
      try {
        cb(t)
      } catch (e) {
        post({ op: 'error', message: text(e) })
      }
    }
  }
  const tick = () => {
    if (!manual) flush(realNow() - offset)
    realFrame(tick)
  }
  realFrame(tick)

  /** CSS 动画在手动模式下暂停，进度按页面时刻设定；首次见到时按其当前进度推算起点。 */
  const born = new WeakMap<Animation, number>()
  const seek = (t: number) => {
    for (const a of document.getAnimations()) {
      if (!born.has(a)) born.set(a, t - Number(a.currentTime ?? 0))
      a.pause()
      a.currentTime = t - (born.get(a) ?? t)
    }
  }
  /**
   * 视频在手动模式下随页面时钟定位：首次见到时记录当前的页面时刻、视频进度与是否在播放（含尚未开始的自动播放）并暂停，
   * 之后按页面时刻推算进度，循环播放的取余，其余不超过时长。定位完成后才执行动画帧回调：页面在回调中把视频绘制到画布时取得新的画面。
   * 截图库按视频的进度重新载入并定位克隆的视频后绘制。退出手动模式时，进入手动模式前在播放的视频恢复播放。
   */
  let tracks = new WeakMap<HTMLVideoElement, { at: number; time: number; playing: boolean }>()
  const settled = (v: HTMLVideoElement) =>
    new Promise<void>((resolve) => {
      if (!v.seeking) return resolve()
      v.addEventListener('seeked', () => resolve(), { once: true })
      setTimeout(resolve, 2000)
    })
  const seekVideos = async (t: number) => {
    const waits: Promise<void>[] = []
    for (const v of document.querySelectorAll('video')) {
      let track = tracks.get(v)
      if (!track) {
        track = { at: t, time: v.currentTime, playing: !v.paused || v.autoplay }
        tracks.set(v, track)
        v.pause()
      }
      if (!track.playing) continue
      let time = track.time + (t - track.at) / 1000
      const d = v.duration
      if (Number.isFinite(d) && d > 0) time = v.loop ? time % d : Math.min(time, d)
      v.currentTime = time
      waits.push(settled(v))
    }
    await Promise.all(waits)
  }
  // 从手动模式开始的页面（封面）：文档中的视频在页面时刻 0 记录。不要改为在第一次推进时记录：之后的进度会少算这段时间。
  if (opts.manual) addEventListener('DOMContentLoaded', () => void seekVideos(0))
  const step = async (t: number) => {
    await seekVideos(t)
    flush(t)
    seek(t)
  }
  const setManual = async (on: boolean) => {
    if (on === manual) return
    if (on) {
      clock = now()
      manual = true
      base = clock
      seek(clock)
      await seekVideos(clock)
      return
    }
    offset = realNow() - clock
    manual = false
    base = clock
    for (const a of document.getAnimations()) a.play()
    for (const v of document.querySelectorAll('video')) {
      if (tracks.get(v)?.playing) v.play().catch(() => {})
    }
    tracks = new WeakMap()
  }

  /** 视口的底色：根元素透明时取 body 的背景色（CSS 的背景传播），都透明时为白色，与页面实际显示一致。 */
  const background = () => {
    const clear = (c: string) => c === 'transparent' || /^rgba\(.*,\s*0\)$/.test(c)
    const root = getComputedStyle(document.documentElement).backgroundColor
    if (!clear(root)) return root
    const body = document.body ? getComputedStyle(document.body).backgroundColor : 'transparent'
    return clear(body) ? '#ffffff' : body
  }
  /** modern-screenshot 中用到的部分。 */
  type Shooter = {
    createContext(node: Node, options: Record<string, unknown>): Promise<{ sandbox?: Element }>
    domToCanvas(context: unknown): Promise<HTMLCanvasElement>
    destroyContext(context: unknown): void
  }
  // 经 Function 构造动态导入：本函数以源码注入页面，打包工具改写 `import()` 时会引用本模块中的辅助函数。
  const load = new Function('url', 'return import(url)') as (url: string) => Promise<Shooter>
  let shooter: Promise<Shooter> | null = null
  const capture = async () => {
    shooter ??= load(`${opts.lib}modern-screenshot.js`)
    const ms = await shooter
    const context = await ms.createContext(document.documentElement, {
      width: innerWidth,
      height: innerHeight,
      scale: 1,
      backgroundColor: background(),
    })
    // 未挂载的 iframe 没有 contentWindow，库按「没有缺省样式」处理，计算样式全部内联。不要省略：
    // 库的缺省做法是挂载一个 srcdoc iframe 读取缺省样式，它在沙箱中是另一个不透明源，读取即抛错。
    context.sandbox = document.createElement('iframe')
    try {
      return await createImageBitmap(await ms.domToCanvas(context))
    } finally {
      ms.destroyContext(context)
    }
  }

  // 消息按到达顺序逐条处理：推进须等待视频定位完成，后一条消息不能在前一条完成之前执行。
  let pending = Promise.resolve()
  const handle = async (m: Message) => {
    if (m.op === 'manual') await setManual(!!m.on)
    if (m.op === 'step' && manual && m.at !== undefined) await step(base + m.at)
    if (m.op !== 'frame') return
    try {
      if (manual && m.at !== undefined) await step(base + m.at)
      const bitmap = await capture()
      post({ op: 'frame', id: m.id, bitmap }, [bitmap])
    } catch (err) {
      post({ op: 'frame', id: m.id, error: text(err) })
    }
  }
  addEventListener('message', (e: MessageEvent<Message>) => {
    if (e.source !== parent || e.data?.type !== 'qywork-art') return
    const m = e.data
    pending = pending
      .then(() => handle(m))
      .catch((err: unknown) => post({ op: 'error', message: text(err) }))
  })
  // 不要改为等待下一个动画帧：不可见的跨源 iframe（封面）中动画帧暂停，加载完成不会被报告。
  addEventListener('load', () => setTimeout(() => post({ op: 'ready' })))
}

/** sidecar 的地址：桌面端页面来自外壳的资源协议，引导页与库文件必须由 sidecar 提供（见 `server/src/art.ts`）。 */
const hostUrl = () => `${client.base}/art/host`
const libUrl = () => `${client.base}/art/lib/`

/** 在页面最前面注入运行时与 importmap。importmap 必须位于页面自己的模块脚本之前。 */
export function prepareArt(html: string, opts: RuntimeOptions): string {
  return insertAfterHead(
    html,
    `<script>(${artRuntime.toString()})(${JSON.stringify(opts)})</script>${artImportMap(opts.lib)}`,
  )
}

/** 页面文件的工作区路径：取自 `client.fileUrl` 生成的地址中的 `path`。 */
function pagePathOf(url: string): string | null {
  try {
    return new URL(url).searchParams.get('path')
  } catch {
    return null
  }
}

/** 交给引导页写入的页面：HTML，以及其中视频的占位地址与文件（引导页把 `token` 换成该文件的 Blob 地址）。 */
export interface ArtPage {
  html: string
  media: { token: string; blob: Blob }[]
}

/**
 * 页面中按相对路径引用的工作区文件载入页面：图片换成 data URL；视频换成占位地址，文件随页面交给引导页，
 * 由引导页在沙箱中生成 Blob 地址（`server/src/art.ts` 的 `HOST_PAGE`）。页面在不透明源的沙箱 iframe 中运行，无法读取工作区文件。
 * 视频不要改用 data URL：截图库每次截取都按 `src` 重新载入视频（modern-screenshot 的 `cloneVideo`），录制时每帧重新解码整段视频。
 * 不要改为写入 `client.fileUrl` 的地址：地址中带访问令牌，页面脚本可以读取它并调用接口。
 * 网络地址、data URL 与读取失败的引用保持原样；保存的页面文件不改动，直接用浏览器打开时同样按相对路径显示。
 */
export async function loadArtPage(html: string, url: string): Promise<ArtPage> {
  const page = pagePathOf(url)
  if (!page) return { html, media: [] }
  const found = new Map<string, string | null>()
  const media: ArtPage['media'] = []
  for (const rel of artMediaRefs(html)) {
    const path = resolveArtRef(page, rel)
    const blob = path ? await blobOf(path) : null
    if (!blob) {
      found.set(rel, null)
    } else if (isInlineVideo(rel)) {
      // 占位地址等长且互不为前缀：引导页按字符串整体替换。
      const token = `qywork-media:${crypto.randomUUID()}`
      media.push({ token, blob })
      found.set(rel, token)
    } else {
      found.set(rel, await dataUrlOf(blob))
    }
  }
  return {
    html: html.replace(ART_MEDIA_REF_RE, (whole, lead: string, rel: string) => {
      const value = found.get(rel)
      return value ? `${lead}${value}` : whole
    }),
    media,
  }
}

async function blobOf(path: string): Promise<Blob | null> {
  try {
    const res = await client.raw(`/api/files/raw?path=${encodeURIComponent(path)}`, {
      cache: 'no-store',
    })
    return res.ok ? await res.blob() : null
  } catch {
    return null
  }
}

function dataUrlOf(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(blob)
  })
}

/** 与一个 art 页面通信的句柄。 */
export interface ArtHandle {
  /** 页面加载完成（`load` 之后）时兑现；加载超时时拒绝。 */
  ready: Promise<void>
  /** 进入或退出手动模式。 */
  manual(on: boolean): void
  /** 手动模式下把页面时钟推进到 `at`（相对进入手动模式时刻的毫秒数），不截取。 */
  step(at: number): void
  /** 截取一帧。`at` 为相对进入手动模式时刻的毫秒数，只在手动模式下推进页面时钟。 */
  capture(at?: number): Promise<ImageBitmap>
  /** 停止监听；iframe 由调用方移除。 */
  dispose(): void
}

/** 页面加载的时限：超过即视为失败，封面显示失败图标。 */
const LOAD_MS = 15_000

/** 文件预览与画布共用不透明源的引导页。普通文件不注入画布的录制时钟。 */
export function mountSandboxPage(frame: HTMLIFrameElement, page: ArtPage, ready: () => void) {
  const receive = (event: MessageEvent) => {
    if (
      !frame.contentWindow ||
      event.source !== frame.contentWindow ||
      event.data?.type !== 'qywork-art-host'
    )
      return
    removeEventListener('message', receive)
    frame.contentWindow.postMessage({ type: 'qywork-art-load', ...page }, '*')
    ready()
  }
  addEventListener('message', receive)
  frame.src = hostUrl()
  return () => removeEventListener('message', receive)
}

/**
 * 把页面放入 `frame` 运行。`frame` 必须已带 `sandbox="allow-scripts"` 并已挂载；此处设置地址并处理消息。
 * 页面脚本的错误经 `onError` 报告。
 */
export function connectArt(
  frame: HTMLIFrameElement,
  page: ArtPage,
  opts: { manual: boolean; onError?: (message: string) => void },
): ArtHandle {
  const waiters = new Map<number, { resolve(b: ImageBitmap): void; reject(e: Error): void }>()
  let seq = 0
  let loaded!: () => void
  let failed!: (e: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    loaded = resolve
    failed = reject
  })
  const timer = setTimeout(() => failed(new Error('页面加载超时')), LOAD_MS)
  const send = (msg: Record<string, unknown>) =>
    frame.contentWindow?.postMessage({ type: 'qywork-art', ...msg }, '*')
  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || !e.data || typeof e.data !== 'object') return
    const d = e.data as {
      type?: string
      op?: string
      id?: number
      message?: string
      bitmap?: ImageBitmap
      error?: string
    }
    if (d.type !== 'qywork-art') return
    if (d.op === 'ready') {
      clearTimeout(timer)
      loaded()
    }
    if (d.op === 'error' && d.message) opts.onError?.(d.message)
    if (d.op === 'frame' && d.id !== undefined) {
      const w = waiters.get(d.id)
      waiters.delete(d.id)
      if (d.bitmap) w?.resolve(d.bitmap)
      else w?.reject(new Error(d.error ?? '截取失败'))
    }
  }
  addEventListener('message', onMessage)
  const html = prepareArt(page.html, { lib: libUrl(), manual: opts.manual })
  const detach = mountSandboxPage(frame, { html, media: page.media }, () => {})
  return {
    ready,
    manual: (on) => send({ op: 'manual', on }),
    step: (at) => send({ op: 'step', at }),
    capture: (at) =>
      new Promise<ImageBitmap>((resolve, reject) => {
        seq += 1
        waiters.set(seq, { resolve, reject })
        send({ op: 'frame', id: seq, ...(at === undefined ? {} : { at }) })
      }),
    dispose: () => {
      clearTimeout(timer)
      detach()
      removeEventListener('message', onMessage)
      for (const w of waiters.values()) w.reject(new Error('页面已关闭'))
      waiters.clear()
    },
  }
}

/** 位图编码为 PNG。 */
export async function pngOf(bitmap: ImageBitmap): Promise<Blob> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
  bitmap.close()
  return canvas.convertToBlob({ type: 'image/png' })
}

/**
 * 已生成的封面（PNG），按页面地址缓存。地址带页面及其引用的图片的版本（`fileUrlOf`），任一文件被改写后
 * 地址变化，封面随之重新生成。
 */
const posters = new Map<string, Promise<Blob>>()

/**
 * 页面的封面：在隐藏的 iframe 中从 0 开始逐帧推进到 `ART_POSTER_MS`，截取后关闭。页面脚本报错或加载超时时拒绝。
 */
export function artPoster(url: string): Promise<Blob> {
  let png = posters.get(url)
  if (!png) {
    png = renderPoster(url)
    posters.set(url, png)
  }
  return png
}

async function renderPoster(url: string): Promise<Blob> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`页面读取失败：${res.status}`)
  const html = await res.text()
  const page = await loadArtPage(html, url)
  const size = artPageSize(html)
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.width = String(size.w)
  frame.height = String(size.h)
  frame.style.cssText =
    'position:fixed;left:0;top:0;border:0;visibility:hidden;pointer-events:none;z-index:-1'
  document.body.append(frame)
  const errors: string[] = []
  const art = connectArt(frame, page, { manual: true, onError: (m) => errors.push(m) })
  try {
    await art.ready
    // 逐帧推进：页面按帧累积状态（物理、阻尼）时一次跳到终点与实际显示不同。消息按发送顺序处理。
    for (let t = 0; t < ART_POSTER_MS; t += 1000 / FPS) art.step(t)
    const bitmap = await art.capture(ART_POSTER_MS)
    if (errors.length) {
      bitmap.close()
      throw new Error(errors[0])
    }
    return await pngOf(bitmap)
  } finally {
    art.dispose()
    frame.remove()
  }
}

/**
 * 录制：从页面当前的状态起逐帧推进 `seconds` 秒（30 帧/秒），编码为 mp4，字节按块交给 `write`（同时间线导出）。
 * 期间页面停在手动模式，结束或失败后恢复实时。`signal` 中止时抛出 `AbortError`。
 */
export async function recordArt(
  art: ArtHandle,
  size: CanvasPixels,
  seconds: number,
  onProgress: (ratio: number) => void,
  signal: AbortSignal,
  write: (bytes: Uint8Array<ArrayBuffer>, at: number) => Promise<void>,
): Promise<void> {
  const mb = await import('mediabunny')
  const { width, height } = outputSize(size.w, size.h)
  const frames = Math.round(seconds * FPS)
  const { output, video, ctx } = mp4Output(mb, width, height, frames, write)
  await output.start()
  art.manual(true)
  try {
    for (let i = 0; i < frames; i++) {
      if (signal.aborted) throw new DOMException('录制已取消', 'AbortError')
      const bitmap = await art.capture((i * 1000) / FPS)
      ctx.drawImage(bitmap, 0, 0, width, height)
      bitmap.close()
      await video.add(i / FPS, 1 / FPS)
      onProgress((i + 1) / frames)
    }
    await output.finalize()
  } catch (err) {
    await output.cancel().catch(() => {})
    throw err
  } finally {
    art.manual(false)
  }
}
