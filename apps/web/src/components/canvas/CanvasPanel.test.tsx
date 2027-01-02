/**
 * 覆盖 `canvas/CanvasPanel.tsx` 与 `canvas/board/`、`canvas/nodes/`、`canvas/layers/`、`canvas/input/` 下的全部文件，
 * `canvas/GeneratePanel.tsx`、`canvas/SourcePicker.tsx`、`lib/file-search.ts`、
 * `canvas/Rail.tsx`、`canvas/Bitmap.tsx`、`canvas/Player.tsx`、`canvas/Timeline.tsx`、`canvas/ArtView.tsx`、
 * `canvas/prompt.ts`、`canvas/frame.ts` 与 `canvas/art.ts` 的纯函数，以及 `lib/store/ui.ts` 的 `openCanvasTab`。
 * `art.ts` 中运行时在页面中的行为（时钟、截图、录制）由真实浏览器验证，happy-dom 不执行 iframe 中的页面。
 *
 * 服务端由内存中的一份画布模拟：`client.api` 的桩按路径分派，操作经 core 的 `applyCanvasOps` 应用，
 * 每次提交的操作都被记录，断言针对发送了哪几批操作。
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { CanvasDoc, CanvasOp, CanvasView, MediaQuote } from '@qywork/core'

beforeAll(async () => {
  GlobalRegistrator.register({
    url: 'http://localhost/',
    settings: {
      fetch: {
        interceptor: {
          async beforeAsyncRequest({ request, window }) {
            if (new URL(request.url).pathname === '/art/host')
              return new window.Response('<!doctype html>', {
                headers: { 'content-type': 'text/html' },
              })
          },
        },
      },
    },
  })
  // 组件可能已由导航用例导入；委托事件属于 document，不随模块缓存恢复。
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
  // happy-dom 不提供这两个 API，真实 WebView 中均有提供。尺寸由 `resize` 手动报告。
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    constructor(private readonly callback: () => void) {}
    observe(el: Element) {
      observed.set(el, this.callback)
    }
    disconnect() {}
  }
  HTMLElement.prototype.setPointerCapture = () => {}
  Object.defineProperty(HTMLMediaElement, 'HAVE_CURRENT_DATA', { value: 2, configurable: true })
  // 图片由 Bitmap 自行获取文件；测试中一律获取失败，进入解码失败分支。
  globalThis.fetch = ((url: string) => {
    fetched.push(String(url))
    return Promise.reject(new Error('测试中不获取文件'))
  }) as unknown as typeof fetch
})

const observed = new Map<Element, () => void>()
/** Bitmap 发出的文件请求，按请求顺序记录地址。 */
const fetched: string[] = []

/** 为画布区设定测得的尺寸：happy-dom 不进行布局，`clientWidth` 恒为 0。 */
function resize(el: HTMLElement, width: number, height: number) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height })
  observed.get(el)?.()
}

let dispose: (() => void) | undefined
let restore: (() => void) | undefined

afterEach(async () => {
  dispose?.()
  dispose = undefined
  restore?.()
  restore = undefined
  document.body.replaceChildren()
  const store = await import('../../lib/store/index.ts')
  store.setState({ fileVersion: 0, fileTouched: null, canvasRevision: null, canvasEvent: null })
  // 视口、选中与草稿在挂载之间保留（刷新恢复），每条用例从未记录的状态开始。
  const { flushSession } = await import('../../lib/session.ts')
  flushSession()
  sessionStorage.clear()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面没有在时限内更新：${detail()}`)
}

/**
 * 让出一轮事件循环。服务端桩同步返回，响应、按键与指针事件的后续处理只经过微任务：让出一轮之后
 * 这些处理都已完成，断言某个结果没有出现时不需要按时长等待。经计时器延后的处理不在此列。
 */
const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0))

const MODELS = {
  providers: [],
  library: [],
  mediaLibrary: [],
  media: [
    {
      provider: 'qwen',
      id: 'wan3.0-video',
      kind: 'dashscope_videos',
      output: 'video',
      label: 'Wan 3.0 Video',
      operations: [
        'text_to_video',
        'image_to_video',
        'first_last_frame',
        'reference_to_video',
        'video_to_video',
      ],
      maxImages: 10,
      maxVideos: 5,
      maxAudios: 5,
      isDefault: true,
      known: true,
      params: [
        {
          name: 'ratio',
          label: '宽高比',
          type: 'enum',
          values: ['adaptive', '16:9', '9:16'],
          default: 'adaptive',
        },
        {
          name: 'resolution',
          label: '分辨率',
          type: 'enum',
          values: ['1080P', '720P'],
          default: '1080P',
        },
        {
          name: 'duration',
          label: '时长',
          type: 'integer',
          min: 2,
          max: 30,
          auto: -1,
          default: 5,
        },
      ],
    },
    {
      provider: 'qwen',
      id: 'qwen-image-3.0',
      kind: 'dashscope_images',
      output: 'image',
      label: 'Qwen Image 3.0',
      operations: ['generate', 'edit'],
      maxImages: 3,
      maxVideos: 0,
      isDefault: true,
      known: true,
      params: [
        {
          name: 'size',
          label: '尺寸',
          type: 'string',
          shapes: [
            {},
            { ratio: '16:9', tier: '1K', value: '1360*768' },
            { ratio: '1:1', tier: '1K', value: '1024*1024' },
            { ratio: '16:9', tier: '2K', value: '2720*1536' },
            { ratio: '1:1', tier: '2K', value: '2048*2048' },
          ],
        },
        { name: 'n', label: '张数', type: 'integer', min: 1, max: 4, default: 1 },
      ],
    },
  ],
}

interface Server {
  ops: CanvasOp[][]
  runs: { nodeId: string; ops: CanvasOp[]; conversationId?: string }[]
  reads: number
  doc: () => CanvasDoc
  setView(next: Partial<CanvasView>): void
  broken: boolean
  quote: MediaQuote | null
  quoteParams?: Record<string, unknown>
  quotes: number
  /** 上传请求的查询字符串，按请求顺序记录。 */
  uploads: URLSearchParams[]
  /** 撤销与重做请求，按请求顺序记录。 */
  restores: { from: string; to: string }[]
  /** 时间线导出会话的请求，按请求顺序记录：开始、写入、完成、放弃。 */
  exports: string[]
  /** 为真时开始导出返回 409：该时间线的导出已由另一个界面认领。 */
  exportClaimed: boolean
  /** 为真时写入返回 404：导出会话已被服务端结束（大模型停止了导出）。 */
  exportGone: boolean
  /** 停止请求的节点 id，按请求顺序记录；返回结果取 `cancelOutcome`。 */
  cancels: string[]
  retrievals: { nodeId: string; version?: string }[]
  cancelOutcome: 'cancelled' | 'stopped' | 'not_submitted' | 'ended'
  cancelHold: Promise<void> | null
  cancelError: Error | null
  /** 设置时，编辑的响应体先按收到请求时的画布计算，等该 Promise 兑现后才返回：模拟响应晚于其后的重新读取到达。 */
  hold: Promise<void> | null
  /** 同 `hold`，作用于运行与读取画布的响应体。 */
  runHold: Promise<void> | null
  readHold: Promise<void> | null
}

async function mount(
  seed: CanvasOp[],
  states: CanvasView['states'] = {},
  catalog: unknown = MODELS,
): Promise<{
  host: HTMLElement
  server: Server
  refs: Record<string, string>
  setActive: (active: boolean) => void
}> {
  const core = await import('@qywork/core')
  const store = await import('../../lib/store/index.ts')
  let n = 0
  const ids = () => `n${++n}`
  const seeded = core.applyCanvasOps(core.emptyCanvas(), seed, ids)
  if (!seeded.ok) throw new Error(seeded.error)
  let doc = seeded.doc
  let extraStates = states
  let extraTasks: NonNullable<CanvasView['tasks']> = {}
  let extraReferences: CanvasView['references']
  let extraRelabels: CanvasView['relabels']
  let extraMentions: CanvasView['mentions']
  let extraRevisions: CanvasView['revisions']
  let written = 0
  let fingerprint = 'd0'
  const snapshots = new Map<string, CanvasDoc>([['d0', doc]])
  // HTTP JSON 响应不会保留上次读取的对象引用。
  const view = (): CanvasView =>
    structuredClone({
      path: 'board.canvas.json',
      doc,
      states: extraStates,
      tasks: extraTasks,
      ...(extraReferences ? { references: extraReferences } : {}),
      ...(extraRelabels ? { relabels: extraRelabels } : {}),
      ...(extraMentions ? { mentions: extraMentions } : {}),
      ...(extraRevisions ? { revisions: extraRevisions } : {}),
    })
  const server: Server = {
    hold: null,
    runHold: null,
    readHold: null,
    cancels: [],
    retrievals: [],
    cancelOutcome: 'stopped',
    cancelHold: null,
    cancelError: null,
    ops: [],
    runs: [],
    reads: 0,
    doc: () => doc,
    setView(next) {
      if (next.doc) {
        doc = next.doc
        // 外部修改：文档被替换，指纹随之变化，撤销应被拒绝。
        fingerprint = `x${++written}`
      }
      if (next.states) extraStates = next.states
      if (next.tasks) extraTasks = next.tasks
      if (next.references) extraReferences = next.references
      if (next.relabels) extraRelabels = next.relabels
      if (next.mentions) extraMentions = next.mentions
      if (next.revisions) extraRevisions = next.revisions
    },
    broken: false,
    quote: null,
    quotes: 0,
    uploads: [],
    restores: [],
    exports: [],
    exportClaimed: false,
    exportGone: false,
  }
  const original = store.client.api
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    if (path.startsWith('/api/models')) return catalog
    if (path.startsWith('/api/canvas?')) {
      server.reads += 1
      if (server.broken) {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(
          422,
          path,
          '{"error":"invalid","message":"画布文件格式错误：不是合法的 JSON"}',
        )
      }
      const reply = view()
      if (server.readHold) await server.readHold
      return reply
    }
    if (path.startsWith('/api/canvas/ops')) {
      server.ops.push(body.ops)
      const r = core.applyCanvasOps(doc, body.ops, ids)
      if (!r.ok) {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(422, path, JSON.stringify({ error: 'invalid', message: r.error }))
      }
      // 与服务端约定相同：每次写入文件时记录修改前后两份文档的指纹。
      const before = fingerprint
      doc = r.doc
      fingerprint = `d${++written}`
      snapshots.set(fingerprint, doc)
      const reply = { ...view(), refs: r.refs, step: { before, after: fingerprint } }
      if (server.hold) await server.hold
      return reply
    }
    if (path.startsWith('/api/canvas/restore')) {
      server.restores.push({ from: body.from, to: body.to })
      if (body.from !== fingerprint || !snapshots.has(body.to)) {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(
          409,
          path,
          '{"error":"conflict","message":"画布在此之后已被修改，无法撤销"}',
        )
      }
      doc = snapshots.get(body.to)!
      fingerprint = body.to
      return { ...view(), refs: {}, step: { before: body.from, after: body.to } }
    }
    if (path.startsWith('/api/canvas/cancel')) {
      server.cancels.push(body.nodeId)
      const outcome = server.cancelOutcome
      const error = server.cancelError
      await server.cancelHold
      if (error) throw error
      return { outcome }
    }
    if (path.startsWith('/api/canvas/retrieve')) {
      server.retrievals.push({ nodeId: body.nodeId, version: body.version })
      return view()
    }
    if (path.startsWith('/api/canvas/run')) {
      server.runs.push({
        nodeId: body.nodeId,
        ops: body.ops ?? [],
        ...(body.conversationId ? { conversationId: body.conversationId } : {}),
      })
      if (body.ops) {
        const r = core.applyCanvasOps(doc, body.ops, ids)
        if (r.ok) doc = r.doc
      }
      const reply = view()
      if (server.runHold) await server.runHold
      return reply
    }
    if (path.startsWith('/api/canvas/quote')) {
      server.quoteParams = body.params
      server.quotes++
      return { quote: server.quote }
    }
    // 文本卡的节点预览；内容不参与断言。
    if (path.startsWith('/api/files/preview')) return { content: '' }
    if (path.startsWith('/api/files/find')) {
      const params = new URLSearchParams(path.split('?')[1])
      const q = params.get('q')
      if (q === '坏') {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(500, path, '{"error":"internal","message":"磁盘读不了"}')
      }
      // 与服务端相同：带 `kinds` 时只返回这几类文件，查询可以为空。
      const kinds = params.get('kinds')
      const wanted = kinds === null ? null : new Set(kinds.split(','))
      const all = [
        { path: '角色/小满.png', kind: 'file' },
        { path: '角色', kind: 'dir' },
        { path: '合同.pdf', kind: 'file' },
        { path: '镜头/雨夜.mp4', kind: 'file' },
      ]
      return {
        matches: all.filter(
          (m) =>
            (wanted ? m.kind === 'file' && wanted.has(core.canvasFileKind(m.path) ?? '') : !!q) &&
            (!q || m.path.includes(q)),
        ),
        truncated: false,
      }
    }
    if (path.startsWith('/api/canvas/upload')) {
      // 与服务端行为相同：保存到 uploads/ 并添加节点。
      const q = new URLSearchParams(path.split('?')[1])
      server.uploads.push(q)
      const file = `uploads/${q.get('name')}`
      const beside = q.get('beside')
      const r = core.applyCanvasOps(
        doc,
        [
          {
            op: 'add_file',
            ref: '$u',
            path: file,
            ...(beside ? { beside } : { near: { x: Number(q.get('x')), y: Number(q.get('y')) } }),
          },
        ],
        ids,
      )
      if (!r.ok) throw new Error(r.error)
      doc = r.doc
      return { nodeId: r.refs.$u, path: file }
    }
    if (path.startsWith('/api/canvas/export/')) {
      server.exports.push(path.split('?')[0]!.slice('/api/canvas/export/'.length))
      if (path.startsWith('/api/canvas/export/start') && server.exportClaimed) {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(
          409,
          path,
          JSON.stringify({ error: 'conflict', message: '该时间线正在由另一个界面导出' }),
        )
      }
      if (path.startsWith('/api/canvas/export/start')) return { upload: 'u1' }
      if (path.startsWith('/api/canvas/export/write') && server.exportGone) {
        const { ApiError } = await import('../../lib/client.ts')
        throw new ApiError(
          404,
          path,
          JSON.stringify({ error: 'not_found', message: '本次导出已结束或超时，请重新导出' }),
        )
      }
      if (path.startsWith('/api/canvas/export/write')) return { ok: true }
      if (path.startsWith('/api/canvas/export/finish'))
        return { nodeId: 'exported', path: 'generated/成片.mp4' }
      if (path.startsWith('/api/canvas/export/abort')) return { ok: true }
      throw new Error('测试中不写入磁盘')
    }
    throw new Error(`未定义该路径的桩：${path}`)
  }
  restore = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }
  // 模型目录在模块中只获取一次；同一进程中先运行的测试文件可能已获取过其他目录。
  await store.reloadModelCatalog()
  const { render } = await import('solid-js/web')
  const { Suspense, createSignal } = await import('solid-js')
  const { default: CanvasPanel } = await import('./CanvasPanel.tsx')
  const [active, setActive] = createSignal(true)
  const host = document.createElement('div')
  host.style.width = '1000px'
  host.style.height = '700px'
  document.body.append(host)
  // 与侧栏相同，包裹在 Suspense 中：组件内读取尚在获取的 resource 时，整块画布被占位替换。
  dispose = render(
    () => (
      <Suspense fallback={<div class="suspended" />}>
        <CanvasPanel path="board.canvas.json" active={active()} />
      </Suspense>
    ),
    host,
  )
  await waitFor(
    () => host.querySelectorAll('[data-node]').length === doc.nodes.length && doc.nodes.length > 0,
    () => host.innerHTML.slice(0, 300),
  )
  return { host, server, refs: seeded.refs, setActive }
}

/** 当前视口缩放（`--z`）。屏幕上的位移除以该值才是画布坐标中的位移。 */
function zoom(host: HTMLElement): number {
  return Number(host.querySelector<HTMLElement>('.canvas-stage')!.style.getPropertyValue('--z'))
}

/** 当前视口平移量：节点层 `translate` 的两个分量（屏幕像素）。 */
function offset(host: HTMLElement): { x: number; y: number } {
  const t = host.querySelector<HTMLElement>('.canvas-world')!.style.transform
  const m = /translate\(([^,]+)px, ([^)]+)px\)/.exec(t)
  if (!m) throw new Error(`无法解析节点层的平移：${t}`)
  return { x: Number(m[1]), y: Number(m[2]) }
}

function node(host: HTMLElement, id: string): HTMLElement {
  const el = host.querySelector<HTMLElement>(`[data-node="${id}"]`)
  if (!el) throw new Error(`未找到节点 ${id}`)
  return el
}

/**
 * 从文件树把 `path` 拖到画布上的 `onto` 处松开：经拖放的接收方投递（`dropFile`）。
 * happy-dom 不进行布局：画布区的矩形与落点处的元素直接替换为固定值。
 */
async function treeDrop(host: HTMLElement, onto: Element, path: string) {
  const store = await import('../../lib/store/index.ts')
  const stage = host.querySelector<HTMLElement>('.canvas-stage')!
  const rect = stage.getBoundingClientRect
  const from = document.elementFromPoint
  const all = document.elementsFromPoint
  stage.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 1000, bottom: 800, x: 0, y: 0, width: 1000, height: 800 }) as DOMRect
  document.elementFromPoint = () => onto
  document.elementsFromPoint = () => [onto]
  try {
    expect(store.dropFile(path, { x: 400, y: 300 })).toBe(true)
  } finally {
    stage.getBoundingClientRect = rect
    document.elementFromPoint = from
    document.elementsFromPoint = all
  }
}

function pointer(el: Element, type: string, x: number, y: number, extra: PointerEventInit = {}) {
  el.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      button: 0,
      pointerId: 1,
      ...extra,
    }),
  )
}

/** 一张图片与一张视频生成卡。 */
const CARD: CanvasOp[] = [
  { op: 'add_file', ref: '$a', path: 'a.png', name: '小满', x: 0, y: 0 },
  { op: 'add_generate', ref: '$v', output: 'video', x: 300, y: 0 },
]

const FILES: CanvasOp[] = [
  { op: 'add_file', ref: '$a', path: 'a.png', name: '小满', x: 0, y: 0 },
  { op: 'add_file', ref: '$b', path: 'b.png', name: '妈妈', x: 300, y: 0 },
]

describe('画布：节点操作', () => {
  test('无法获取图片时节点中显示图片图标', async () => {
    const { host } = await mount(FILES)
    await waitFor(
      () => host.querySelectorAll('.canvas-bitmap-failed').length === 2,
      () => host.innerHTML.slice(0, 400),
    )
  })

  test('恢复放大的视口时不请求屏幕外的预览，平移后只加载进入视口的图片', async () => {
    const store = await import('../../lib/store/index.ts')
    const { writeSession } = await import('../../lib/session.ts')
    const key = `qywork.canvas:${store.workspace()?.id ?? ''}:${store.state.activeConversation ?? ''}:board.canvas.json`
    writeSession(`${key}.z`, 1)
    const start = fetched.length
    const { host } = await mount([
      FILES[0]!,
      { op: 'add_file', path: 'distant.jpg', x: 3000, y: 0 },
    ])
    const stage = host.querySelector<HTMLElement>('.canvas-stage')!
    resize(stage, 800, 600)
    await waitFor(
      () => fetched.length > start,
      () => String(fetched.length),
    )
    expect(fetched.slice(start).some((url) => url.includes('distant.jpg'))).toBe(false)
    const cards = host.querySelectorAll('.canvas-node')
    expect(cards[0]!.classList.contains('offscreen')).toBe(false)
    expect(cards[1]!.classList.contains('offscreen')).toBe(true)
    stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 3000, bubbles: true }))
    expect(cards[0]!.classList.contains('offscreen')).toBe(true)
    expect(cards[1]!.classList.contains('offscreen')).toBe(false)
    await waitFor(
      () => fetched.slice(start).some((url) => url.includes('distant.jpg')),
      () => String(fetched.length),
    )
    expect(fetched.slice(start)).toHaveLength(2)
  })

  test('大量图片等待缩放时视频可在首个空闲名额取帧，预览总并发不增加', async () => {
    const { limited } = await import('./Bitmap.tsx')
    const order: string[] = []
    const release: (() => void)[] = []
    const images = Array.from({ length: 8 }, (_, i) =>
      limited('image', async () => {
        order.push(`image${i}`)
        if (i < 4) await new Promise<void>((resolve) => release.push(resolve))
      }),
    )
    const frame = limited('video', async () => {
      order.push('video')
    })
    try {
      expect(order).toHaveLength(4)
      release[0]!()
      await nextTurn()
      expect(order[4]).toBe('video')
    } finally {
      for (const end of release) end()
      await Promise.all([...images, frame])
    }
    expect(order.slice(5)).toEqual(['image4', 'image5', 'image6', 'image7'])
  })

  test('首次适配按最终比例请求缩略图，不保留初始放大档位', async () => {
    const start = fetched.length
    const { host } = await mount(FILES)
    resize(host.querySelector<HTMLElement>('.canvas-stage')!, 380, 800)
    await waitFor(
      () => fetched.length >= start + 2,
      () => JSON.stringify(fetched.slice(start)),
    )
    expect(fetched.slice(start).map((url) => new URL(url).searchParams.get('w'))).toEqual([
      '256',
      '256',
    ])
  })

  test('首次适配等待画布区测得尺寸，测得后全部节点位于画布区内', async () => {
    const { host, server } = await mount(FILES)
    const stage = host.querySelector<HTMLElement>('.canvas-stage')!
    // 适配在读取结果或尺寸变化时同步执行。
    await nextTurn()
    expect(zoom(host)).toBe(1)
    resize(stage, 380, 800)
    await waitFor(
      () => zoom(host) !== 1,
      () => String(zoom(host)),
    )
    const px = offset(host).x
    for (const n of server.doc().nodes) {
      expect(px + n.x * zoom(host)).toBeGreaterThanOrEqual(0)
      expect(px + (n.x + n.w) * zoom(host)).toBeLessThanOrEqual(380)
    }
  })

  test('视频节点未选中时只绘制封面，选中后才挂载播放器，使用自有控件而非浏览器自带控件', async () => {
    const { host, refs } = await mount([
      { op: 'add_file', ref: '$v', path: 'clip.mp4', x: 0, y: 0 },
    ])
    const video = node(host, refs.$v!)
    expect(video.querySelector('video')).toBeNull()
    const cover = video.querySelector('canvas.canvas-bitmap')!
    expect(cover).not.toBeNull()
    pointer(video, 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!video.querySelector('video') && !!video.querySelector('.canvas-player'),
      () => video.innerHTML,
    )
    const player = video.querySelector('video')!
    expect(player.hasAttribute('controls')).toBe(false)
    expect(player.hasAttribute('src')).toBe(false)
    expect(video.querySelector('.canvas-bitmap')).toBe(cover)
    expect(player.style.visibility).toBe('hidden')
    const play = spyOn(player, 'play').mockResolvedValue(undefined)
    try {
      video.querySelector<HTMLButtonElement>('[aria-label="播放"]')!.click()
      expect(player.src).toContain('clip.mp4')
      player.dispatchEvent(new Event('play'))
      expect(player.style.visibility).toBe('hidden')
      Object.defineProperty(player, 'readyState', { configurable: true, value: 4 })
      player.dispatchEvent(new Event('playing'))
      player.dispatchEvent(new Event('pause'))
      expect(player.style.visibility).toBe('visible')
      player.dispatchEvent(new Event('error'))
      expect(player.style.visibility).toBe('hidden')
    } finally {
      play.mockRestore()
    }
    const stage = host.querySelector('.canvas-stage')!
    pointer(stage, 'pointerdown', 420, 320)
    pointer(stage, 'pointerup', 420, 320)
    expect(player.hasAttribute('src')).toBe(false)
    expect(video.querySelector('video')).toBeNull()
    expect(video.querySelector('.canvas-bitmap')).toBe(cover)
    pointer(video, 'pointerdown', 10, 10)
    pointer(stage, 'pointerup', 10, 10)
    expect(video.querySelector('video')!.hasAttribute('src')).toBe(false)
    expect(video.querySelector('.canvas-bitmap')).toBe(cover)
  })

  /**
   * 原始失败形状：视频无法载入或解码时，点击播放没有任何反应，时间读数停在 00:00 / 00:00。
   * 播放被随后的暂停或换源打断（AbortError）是正常情形，不显示为失败。
   */
  test('视频无法播放时时间读数改为失败说明，播放被打断不算失败', async () => {
    const { host, refs } = await mount([
      { op: 'add_file', ref: '$v', path: 'broken.mp4', x: 0, y: 0 },
    ])
    const card = node(host, refs.$v!)
    pointer(card, 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!card.querySelector('.canvas-player'),
      () => card.innerHTML,
    )
    const media = card.querySelector('video')!
    const readout = () => card.querySelector('.canvas-player > span')!.textContent
    media.dispatchEvent(new Event('error'))
    expect(readout()).toBe('无法播放，请重试')
    media.dispatchEvent(new Event('play'))
    expect(readout()).toBe('00:00 / 00:00')
    media.dispatchEvent(new Event('pause'))

    const refuse = (name: string) => {
      media.play = () => Promise.reject(Object.assign(new Error(name), { name }))
    }
    refuse('AbortError')
    card.querySelector<HTMLButtonElement>('.canvas-player button[aria-label="播放"]')!.click()
    await new Promise((r) => setTimeout(r, 0))
    expect(readout()).toBe('00:00 / 00:00')
    refuse('NotSupportedError')
    card.querySelector<HTMLButtonElement>('.canvas-player button[aria-label="播放"]')!.click()
    await waitFor(
      () => readout() === '无法播放，请重试',
      () => readout() ?? '',
    )
  })

  test('音频控件读取时长、同步播放进度与静音，操作进度时不拖动节点', async () => {
    const { host, refs, server } = await mount([{ op: 'add_file', ref: '$a', path: 'voice.wav' }])
    const card = node(host, refs.$a!)
    const audio = card.querySelector('audio')!
    const track = card.querySelector<HTMLInputElement>('input[aria-label="音频进度"]')!
    expect(card.style.width).toBe('300px')
    expect(card.style.height).toBe('96px')
    expect(audio.hasAttribute('controls')).toBe(false)
    expect(track.disabled).toBe(true)
    Object.defineProperty(audio, 'duration', { configurable: true, value: 125 })
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(track.disabled).toBe(false)
    expect(card.querySelector('.canvas-audio-time')!.textContent).toBe('00:0002:05')
    audio.currentTime = 12
    audio.dispatchEvent(new Event('timeupdate'))
    expect(track.value).toBe('12')
    audio.dispatchEvent(new Event('play'))
    expect(card.querySelector('button[aria-label="暂停"]')).not.toBeNull()
    audio.dispatchEvent(new Event('pause'))
    expect(card.querySelector('button[aria-label="播放"]')).not.toBeNull()

    const stage = host.querySelector('.canvas-stage')!
    pointer(track, 'pointerdown', 30, 30)
    track.value = '62'
    track.dispatchEvent(new Event('input', { bubbles: true }))
    pointer(stage, 'pointermove', 100, 30)
    pointer(stage, 'pointerup', 100, 30)
    expect(audio.currentTime).toBe(62)
    expect(server.ops).toEqual([])
    card.querySelector<HTMLButtonElement>('button[aria-label="静音"]')!.click()
    expect(audio.muted).toBe(true)
    card.querySelector<HTMLButtonElement>('button[aria-label="开启声音"]')!.click()
    expect(audio.muted).toBe(false)
    audio.dispatchEvent(new Event('ended'))
    expect(track.value).toBe('125')
    expect(card.querySelector('button[aria-label="播放"]')).not.toBeNull()
    audio.dispatchEvent(new Event('error'))
    expect(card.querySelector('output')!.textContent).toBe('无法播放，请重试')
  })

  test('更换音频来源时释放旧播放器，进度和失败状态随来源重置', async () => {
    const { host, refs, server } = await mount([{ op: 'add_file', ref: '$a', path: 'old.wav' }])
    const card = node(host, refs.$a!)
    const before = card.querySelector('audio')!
    const pause = spyOn(before, 'pause')
    before.currentTime = 18
    before.dispatchEvent(new Event('timeupdate'))
    before.dispatchEvent(new Event('error'))
    const core = await import('@qywork/core')
    const next = core.applyCanvasOps(server.doc(), [
      { op: 'update', id: refs.$a!, path: 'new.wav' },
    ])
    if (!next.ok) throw new Error(next.error)
    server.setView({ doc: next.doc })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', 1)
    await waitFor(
      () => card.querySelector('audio') !== before,
      () => card.innerHTML,
    )
    expect(pause).toHaveBeenCalled()
    expect(before.hasAttribute('src')).toBe(false)
    expect(card.querySelector<HTMLInputElement>('input')!.value).toBe('0')
    expect(card.querySelector('output')!.textContent).toBe('音频')
    pause.mockRestore()
  })

  test('同一路径的音频被改写后重新载入；文件未变时重新读取画布不重新载入', async () => {
    const { host, refs, server } = await mount([{ op: 'add_file', ref: '$a', path: 'voice.mp3' }])
    const card = node(host, refs.$a!)
    const store = await import('../../lib/store/index.ts')
    const reload = async (version: number) => {
      const reads = server.reads
      store.setState('fileVersion', version)
      await waitFor(
        () => server.reads > reads,
        () => `reads=${server.reads}`,
      )
      await new Promise((r) => setTimeout(r, 0))
    }
    server.setView({ revisions: { 'voice.mp3': '1000' } })
    await reload(1)
    const before = card.querySelector('audio')!
    expect(before.getAttribute('src')).toBe(store.client.fileUrl('voice.mp3', '1000'))

    // 执行命令后路径未知、整张画布重新读取；该文件未变，播放器保留。
    await reload(2)
    expect(card.querySelector('audio')).toBe(before)

    server.setView({ revisions: { 'voice.mp3': '2000' } })
    await reload(3)
    const after = card.querySelector('audio')!
    expect(after).not.toBe(before)
    expect(after.getAttribute('src')).toBe(store.client.fileUrl('voice.mp3', '2000'))
  })

  test('Art 页面引用的图片被改写时重新读取画布，封面按新版本重新生成', async () => {
    const { server } = await mount([{ op: 'add_file', path: '页面/首页.html', x: 0, y: 0 }])
    const store = await import('../../lib/store/index.ts')
    const touch = async (paths: string[] | null) => {
      const reads = server.reads
      store.setState({ fileVersion: store.state.fileVersion + 1, fileTouched: paths })
      await waitFor(
        () => server.reads > reads,
        () => `reads=${server.reads}`,
      )
    }
    const poster = (revision: string) => store.client.fileUrl('页面/首页.html', revision)
    server.setView({ revisions: { '页面/首页.html': '1|2', '角色/a.png': '2' } })
    await touch(null)
    await waitFor(
      () => fetched.includes(poster('1|2')),
      () => fetched.join('\n'),
    )

    // 只改写了页面引用的图片：该图片在依据的文件中，画布重新读取，页面地址随版本变化。
    server.setView({ revisions: { '页面/首页.html': '1|3', '角色/a.png': '3' } })
    await touch(['角色/a.png'])
    await waitFor(
      () => fetched.includes(poster('1|3')),
      () => fetched.join('\n'),
    )
  })

  test('切换选中节点后沿用静音设置', async () => {
    const { host, refs } = await mount([
      { op: 'add_file', ref: '$v', path: 'clip.mp4', x: 0, y: 0 },
      { op: 'add_file', ref: '$w', path: 'other.mp4', x: 400, y: 0 },
    ])
    const stage = host.querySelector('.canvas-stage')!
    const select = async (id: string) => {
      pointer(node(host, id), 'pointerdown', 10, 10)
      pointer(stage, 'pointerup', 10, 10)
      await waitFor(
        () => !!node(host, id).querySelector('video'),
        () => node(host, id).innerHTML,
      )
      return node(host, id).querySelector('video')!
    }
    expect((await select(refs.$v!)).muted).toBe(false)
    node(host, refs.$v!).querySelector<HTMLButtonElement>('button[aria-label="静音"]')!.click()
    expect(node(host, refs.$v!).querySelector('video')!.muted).toBe(true)
    expect((await select(refs.$w!)).muted).toBe(true)
    expect((await select(refs.$v!)).muted).toBe(true)
    node(host, refs.$v!).querySelector<HTMLButtonElement>('button[aria-label="开启声音"]')!.click()
    expect((await select(refs.$w!)).muted).toBe(false)
  })

  test('取帧打开取帧条并占据工具条的位置；拖动时刻定位播放器；Esc 关闭', async () => {
    const { host, refs } = await mount([
      { op: 'add_file', ref: '$v', path: 'clip.mp4', x: 0, y: 0 },
    ])
    pointer(node(host, refs.$v!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-tools button'),
      () => host.innerHTML.slice(0, 300),
    )
    const video = node(host, refs.$v!).querySelector('video')!
    Object.defineProperty(video, 'duration', { configurable: true, value: 5 })
    video.dispatchEvent(new Event('loadedmetadata'))
    host.querySelector<HTMLButtonElement>('.canvas-tools button')!.click()
    await waitFor(
      () => !!host.querySelector('.canvas-frame-bar'),
      () => host.innerHTML.slice(0, 300),
    )
    expect(host.querySelector('.canvas-tools')).toBeNull()
    const bar = host.querySelector('.canvas-frame-bar')!
    const time = bar.querySelector<HTMLInputElement>('input[aria-label="时刻"]')!
    time.value = '5'
    time.dispatchEvent(new Event('input', { bubbles: true }))
    expect(video.hasAttribute('src')).toBe(true)
    expect(video.style.visibility).toBe('hidden')
    expect(video.currentTime).toBe(0)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 })
    video.dispatchEvent(new Event('loadedmetadata'))
    video.dispatchEvent(new Event('seeked'))
    expect(video.style.visibility).toBe('visible')
    expect(video.currentTime).toBeCloseTo(5 - 1 / 30, 6)
    expect(bar.querySelector('.canvas-frame-row span')!.textContent).toBe('00:05.0 / 00:05')
    expect(bar.querySelector<HTMLButtonElement>('.canvas-frame-take')!.disabled).toBe(false)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await waitFor(
      () => !host.querySelector('.canvas-frame-bar') && !!host.querySelector('.canvas-tools'),
      () => host.innerHTML.slice(0, 300),
    )
  })

  test('修改一个节点不会使任何图片重新获取文件', async () => {
    const { host, server, refs } = await mount(FILES)
    await waitFor(
      () => host.querySelectorAll('.canvas-bitmap-failed').length === 2,
      () => host.innerHTML.slice(0, 300),
    )
    const before = fetched.length
    const stage = host.querySelector('.canvas-stage')!
    // 图片的解码经计时器延后，由假计时器推进：响应处理完毕后推进 1 秒，期间排定的解码都已发出请求。
    // 松开指针时同步发出编辑，下面的等待在首次判断时即成立。
    jest.useFakeTimers()
    try {
      pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
      pointer(stage, 'pointermove', 110, 60)
      pointer(stage, 'pointerup', 110, 60)
      await waitFor(
        () => server.ops.length === 1,
        () => JSON.stringify(server.ops),
      )
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(1_000)
      expect(fetched.slice(before)).toEqual([])
    } finally {
      jest.useRealTimers()
    }
  })

  test('修改一个节点后其余节点的元素保持不变，不重建', async () => {
    const { host, server, refs } = await mount(FILES)
    const other = node(host, refs.$b!)
    const stage = host.querySelector('.canvas-stage')!
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 110, 60)
    pointer(stage, 'pointerup', 110, 60)
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    await nextTurn()
    expect(node(host, refs.$b!)).toBe(other)
  })

  test('拖动节点时其余连线所在的图层不发生修改，连到该节点的连线随位置更新', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'add_file', ref: '$b', path: 'b.png', x: 0, y: 300 },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'connect', from: '$b', to: '$v', role: 'reference' },
    ])
    const edge = (from: string) => {
      const id = server.doc().edges.find((e) => e.from === from)!.id
      return host.querySelector<SVGPathElement>(`.canvas-edge-hit[data-edge="${id}"]`)!
    }
    const stage = host.querySelector('.canvas-stage')!
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 60, 30)
    const rest = edge(refs.$b!).closest('svg')!
    expect(edge(refs.$a!).closest('svg')).not.toBe(rest)
    const d = edge(refs.$a!).getAttribute('d')
    const observer = new MutationObserver(() => {})
    observer.observe(rest, { subtree: true, attributes: true, childList: true })
    pointer(stage, 'pointermove', 110, 60)
    expect(observer.takeRecords()).toEqual([])
    observer.disconnect()
    expect(edge(refs.$a!).getAttribute('d')).not.toBe(d)
    pointer(stage, 'pointerup', 110, 60)
  })

  test('拖动只在松开指针时提交一次位置', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 30, 20)
    pointer(stage, 'pointermove', 60, 40)
    pointer(stage, 'pointermove', 110, 60)
    expect(server.ops).toHaveLength(0)
    pointer(stage, 'pointerup', 110, 60)
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      {
        op: 'update',
        id: refs.$a!,
        x: Math.round(100 / zoom(host)),
        y: Math.round(50 / zoom(host)),
      },
    ])
  })

  test('触屏：单指拖动空白处平移视口并取消选中，不框选', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    const touch = { pointerType: 'touch' }
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10, touch)
    pointer(stage, 'pointerup', 10, 10, touch)
    expect(host.querySelector(`[data-node="${refs.$a!}"].selected`)).not.toBeNull()
    const before = offset(host)
    pointer(stage, 'pointerdown', 600, 500, touch)
    pointer(stage, 'pointermove', 640, 530, touch)
    expect(host.querySelector('.canvas-marquee')).toBeNull()
    pointer(stage, 'pointerup', 640, 530, touch)
    expect(offset(host)).toEqual({ x: before.x + 40, y: before.y + 30 })
    expect(host.querySelector('[data-node].selected')).toBeNull()
    expect(server.ops).toHaveLength(0)
  })

  /** 原始失败形状：卡片铺满视野时，单指滑动画布多从卡片上开始，按下即拖动卡片。 */
  test('触屏：连线上的滑动平移画布，轻点才选中连线', async () => {
    const { host, server } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const stage = host.querySelector('.canvas-stage')!
    const edge = host.querySelector('.canvas-edge-hit')!
    const touch = { pointerType: 'touch' }
    const before = offset(host)
    pointer(edge, 'pointerdown', 164, 392, touch)
    pointer(stage, 'pointermove', 228, 320, touch)
    pointer(stage, 'pointerup', 228, 320, touch)
    expect(offset(host)).toEqual({ x: before.x + 64, y: before.y - 72 })
    expect(host.querySelector('.canvas-edge-cut')).toBeNull()
    pointer(edge, 'pointerdown', 228, 320, touch)
    pointer(stage, 'pointerup', 228, 320, touch)
    expect(host.querySelector('.canvas-edge-cut')).not.toBeNull()
    expect(server.ops).toHaveLength(0)
  })

  test('触屏：从未选中的节点开始滑动为平移，节点不移动；轻点选中后才可拖动', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    const touch = { pointerType: 'touch' }
    const before = offset(host)
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, touch)
    pointer(stage, 'pointermove', 160, 140, touch)
    pointer(stage, 'pointermove', 100, 100, touch)
    pointer(stage, 'pointerup', 100, 100, touch)
    expect(host.querySelector('[data-node].selected')).toBeNull()
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, touch)
    pointer(stage, 'pointermove', 160, 140, touch)
    pointer(stage, 'pointerup', 160, 140, touch)
    expect(offset(host)).toEqual({ x: before.x + 60, y: before.y + 40 })
    expect(host.querySelector('[data-node].selected')).toBeNull()
    await nextTurn()
    expect(server.ops).toHaveLength(0)
    // 手指抖动不超过允许的移动距离时为轻点，选中该节点。
    const panned = offset(host)
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, touch)
    pointer(stage, 'pointermove', 104, 103, touch)
    pointer(stage, 'pointerup', 104, 103, touch)
    expect(host.querySelector(`[data-node="${refs.$a!}"].selected`)).not.toBeNull()
    const tapped = offset(host)
    expect(tapped).toEqual({ x: panned.x + 4, y: panned.y + 3 })
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, touch)
    pointer(stage, 'pointermove', 200, 150, touch)
    pointer(stage, 'pointerup', 200, 150, touch)
    expect(offset(host)).toEqual(tapped)
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      {
        op: 'update',
        id: refs.$a!,
        x: Math.round(100 / zoom(host)),
        y: Math.round(50 / zoom(host)),
      },
    ])
  })

  test('触屏：双指按间距缩放，两指中点下的画布位置不变；第二根手指按下时取消正在拖动的节点', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    const z = zoom(host)
    const before = offset(host)
    // 轻点选中节点后第一根手指拖动它，第二根手指按下后节点回到原位，松开后不提交位置。
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, { pointerType: 'touch', pointerId: 1 })
    pointer(stage, 'pointerup', 100, 100, { pointerType: 'touch', pointerId: 1 })
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, { pointerType: 'touch', pointerId: 1 })
    pointer(stage, 'pointermove', 120, 110, { pointerType: 'touch', pointerId: 1 })
    pointer(stage, 'pointerdown', 200, 100, { pointerType: 'touch', pointerId: 2 })
    pointer(stage, 'pointermove', 320, 110, { pointerType: 'touch', pointerId: 2 })
    // 两指由 (120, 110)、(200, 100) 移到 (120, 110)、(320, 110)：中点由 (160, 105) 移到 (220, 110)。
    const nz = Math.min(3, (z * 200) / Math.hypot(80, 10))
    expect(zoom(host)).toBeCloseTo(nz, 6)
    const world = { x: (160 - before.x) / z, y: (105 - before.y) / z }
    const after = offset(host)
    expect(after.x + world.x * nz).toBeCloseTo(220, 6)
    expect(after.y + world.y * nz).toBeCloseTo(110, 6)
    pointer(stage, 'pointerup', 320, 110, { pointerType: 'touch', pointerId: 2 })
    pointer(stage, 'pointermove', 400, 300, { pointerType: 'touch', pointerId: 1 })
    pointer(stage, 'pointerup', 400, 300, { pointerType: 'touch', pointerId: 1 })
    expect(offset(host)).toEqual(after)
    await Promise.resolve()
    expect(server.ops).toHaveLength(0)
  })

  test('拖动时向其余节点的边对齐：相距数个像素内时吸附并绘制对齐线，松开指针时提交对齐后的位置', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    const z = zoom(host)
    // $b 原与 $a 顶边齐平；横向移动 120、向下移动 3 个屏幕像素后仍在吸附范围内，吸附回顶边。
    pointer(node(host, refs.$b!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 10 + 120 * z, 13)
    expect(host.querySelectorAll('.canvas-guide').length).toBe(1)
    pointer(stage, 'pointerup', 10 + 120 * z, 13)
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$b!, x: 420, y: 0 }])
    expect(host.querySelector('.canvas-guide')).toBeNull()
  })

  test('编辑的响应晚于其后的重新读取到达：不覆盖重新读取取得的更新状态', async () => {
    const { host, server, refs } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const stage = host.querySelector('.canvas-stage')!
    let release = () => {}
    server.hold = new Promise((r) => {
      release = r
    })
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 210, 110)
    pointer(stage, 'pointerup', 210, 110)
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    // 编辑发出之后，其他位置的修改引起一次重新读取：$b 的文件已被删除。
    server.setView({ states: { [refs.$b!]: { state: 'missing' } } })
    store.setState('fileVersion', (n) => n + 1)
    await waitFor(
      () => node(host, refs.$b!).textContent?.includes('缺失') === true,
      () => node(host, refs.$b!).innerHTML,
    )
    release()
    await nextTurn()
    expect(node(host, refs.$b!).textContent).toContain('缺失')
  })

  test('拖动中因文件变更重新读取时，被拖动的节点不跳回原位', async () => {
    const { host, server, refs } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const stage = host.querySelector('.canvas-stage')!
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 210, 110)
    const reads = server.reads
    store.setState('fileVersion', 1)
    await waitFor(
      () => server.reads > reads,
      () => `reads=${server.reads}`,
    )
    await nextTurn()
    const style = node(host, refs.$a!).style
    expect(parseFloat(style.left)).toBe(0)
    expect(parseFloat(style.transform.slice('translate3d('.length))).toBeCloseTo(
      200 / zoom(host),
      3,
    )
    pointer(stage, 'pointerup', 210, 110)
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    await waitFor(
      () => style.left === `${Math.round(200 / zoom(host))}px` && !style.transform,
      () => node(host, refs.$a!).style.left,
    )
  })

  test('框选后按 Delete 发送一批删除操作', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    // 测试中视口没有尺寸：fit 把初始平移计算为 (w/2, h/2) 以外的值，因此直接按屏幕坐标框选两个节点。
    pointer(stage, 'pointerdown', -5000, -5000, { shiftKey: true })
    pointer(stage, 'pointermove', 5000, 5000, { shiftKey: true })
    pointer(stage, 'pointerup', 5000, 5000)
    await waitFor(
      () => host.querySelectorAll('.canvas-node.selected').length === 2,
      () => '',
    )
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]).toEqual([
      { op: 'remove', id: refs.$a! },
      { op: 'remove', id: refs.$b! },
    ])
  })

  test('从文件树拖入时添加一个文件节点；拖放到缺失节点上即替换路径', async () => {
    const { host, server, refs } = await mount(FILES, { n2: { state: 'missing' } })
    const stage = host.querySelector('.canvas-stage')!
    await treeDrop(host, stage, 'c.png')
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_file', path: 'c.png' })
    await treeDrop(host, node(host, refs.$b!), 'b2.png')
    await waitFor(
      () => server.ops.length === 2,
      () => '',
    )
    expect(server.ops[1]).toEqual([{ op: 'update', id: refs.$b!, path: 'b2.png' }])
  })

  /** 双击按浏览器的顺序派发：按下时画布捕获指针，随后的 dblclick 以画布为目标（Chromium 实测）。 */
  const doubleClick = (host: HTMLElement, el: Element) => {
    const stage = host.querySelector('.canvas-stage')!
    pointer(el, 'pointerdown', 10, 10)
    pointer(stage, 'pointerup', 10, 10)
    stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  }

  test('双击标题重命名', async () => {
    const { host, server, refs } = await mount(FILES)
    const title = node(host, refs.$a!).querySelector('.canvas-node-title')!
    doubleClick(host, title)
    await waitFor(
      () => !!title.querySelector('input'),
      () => title.innerHTML,
    )
    const input = title.querySelector('input')!
    input.value = '小满（校服）'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$a!, name: '小满（校服）' }])
  })

  /** 原始失败形状：dblclick 的目标是画布本身，双击卡片既不打开文件也不重命名。 */
  test('双击卡片内容在主区打开文件；摘录卡打开后选中摘录的一段', async () => {
    const MD = '## 1-1\n推门。\n## 1-2\n握手。\n'
    const original = globalThis.fetch
    globalThis.fetch = ((url: string) =>
      String(url).includes(encodeURIComponent('脚本.md'))
        ? Promise.resolve(new Response(MD))
        : original(url)) as unknown as typeof fetch
    const store = await import('../../lib/store/index.ts')
    const workspace = store.workspace()
    store.setWorkspace({ id: 'ws_canvas_open', root: 'C:/w', name: 'w' })
    try {
      const { host, refs } = await mount([
        { op: 'add_file', ref: '$a', path: 'a.png', name: '小满', x: 0, y: 0 },
        {
          op: 'add_file',
          ref: '$e',
          path: '脚本.md',
          name: '1-2 段',
          excerpt: { after: '## 1-2', start: '握手', end: '。' },
          x: 0,
          y: 300,
        },
      ])
      doubleClick(host, node(host, refs.$a!).querySelector('.canvas-media')!)
      expect(store.openFile()).toBe('a.png')
      expect(store.fileSelectRequest()).toBeNull()
      await waitFor(
        () => !!node(host, refs.$e!).querySelector('.canvas-text')?.textContent,
        () => node(host, refs.$e!).innerHTML,
      )
      doubleClick(host, node(host, refs.$e!).querySelector('.canvas-text')!)
      expect(store.openFile()).toBe('脚本.md')
      await waitFor(
        () => store.fileSelectRequest() !== null,
        () => '没有选中请求',
      )
      const from = MD.indexOf('握手。')
      expect(store.fileSelectRequest()).toEqual({ path: '脚本.md', from, to: from + 3 })
    } finally {
      globalThis.fetch = original
      store.setFileSelectRequest(null)
      store.setOpenFile(null)
      store.setWorkspace(workspace)
    }
  })

  /** 原始失败形状：生成时每次写文件文件版本加一，文本卡重新读取期间外层 Suspense 显示占位，整块画布闪烁。 */
  test('文件修改时间变化时文本卡重新读取，画布不被占位替换；文件未变时不重新读取', async () => {
    let reads = 0
    /** 已返回的响应数。 */
    let served = 0
    const original = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
      if (!String(url).includes(encodeURIComponent('脚本.md'))) return original(url)
      reads += 1
      await new Promise((r) => setTimeout(r, 30))
      served += 1
      return new Response('## 1-1\n推门。\n')
    }) as unknown as typeof fetch
    try {
      const { host, server } = await mount([
        {
          op: 'add_file',
          path: '脚本.md',
          name: '1-1 段',
          excerpt: { start: '推门', end: '。' },
          x: 0,
          y: 0,
        },
      ])
      const text = () => host.querySelector('.canvas-text')?.textContent
      await waitFor(
        () => text() === '推门。',
        () => text() ?? '',
      )
      const store = await import('../../lib/store/index.ts')
      let suspended = false
      const watch = new MutationObserver(() => {
        if (host.querySelector('.suspended')) suspended = true
      })
      watch.observe(host, { childList: true, subtree: true })
      server.setView({ revisions: { '脚本.md': '2000' } })
      store.setState('fileVersion', store.state.fileVersion + 1)
      await waitFor(
        () => reads === 2,
        () => `reads=${reads}`,
      )
      // 重新读取的响应返回并处理完毕后再判定：占位只会在读取期间出现。
      await waitFor(
        () => served === 2,
        () => `served=${served}`,
      )
      await nextTurn()
      watch.disconnect()
      expect(suspended).toBe(false)
      expect(text()).toBe('推门。')

      const canvasReads = server.reads
      store.setState('fileVersion', store.state.fileVersion + 1)
      await waitFor(
        () => server.reads > canvasReads,
        () => `reads=${server.reads}`,
      )
      // 文本卡的读取在画布读取结果写入时同步发起。
      await nextTurn()
      expect(reads).toBe(2)
    } finally {
      globalThis.fetch = original
    }
  })

  test('只更新本画布的进度，迟到的旧文档保留新进度，其他画布的读写不触发刷新', async () => {
    const store = await import('../../lib/store/index.ts')
    const original = store.workspace()
    const waiting = Promise.withResolvers<void>()
    try {
      store.setWorkspace({ id: 'ws_progress', root: 'C:/w', name: '进度' })
      const { host, server, refs } = await mount(CARD, {
        n2: { state: 'running', startedAt: 1, phase: 'queued' },
      })
      const before = server.reads
      const first = node(host, refs.$a!)
      const card = node(host, refs.$v!)
      const base = {
        type: 'canvas.run' as const,
        workspaceId: 'ws_progress',
        path: 'board.canvas.json',
        nodeId: 'n2',
        state: 'running' as const,
      }
      let seq = 0
      const progress = (received: number, path = base.path) =>
        store.applyEvent({
          seq: ++seq,
          at: 0,
          event: {
            ...base,
            path,
            progress: { state: 'running', startedAt: 1, download: { received, total: 100 } },
          },
        })
      jest.useFakeTimers()
      for (let i = 1; i <= 20; i++) {
        progress(i, 'other.canvas.json')
        store.applyEvent({
          seq: ++seq,
          at: 0,
          event: {
            type: 'file.changed',
            runId: null,
            changes: [],
            canvas: { workspaceId: base.workspaceId, path: 'other.canvas.json' },
          },
        })
        jest.advanceTimersByTime(500)
      }
      expect(server.reads).toBe(before)
      expect(card.textContent).not.toContain('下载中')
      for (let i = 1; i <= 20; i++) {
        progress(i)
        jest.advanceTimersByTime(500)
      }
      expect(server.reads).toBe(before)
      expect(card.textContent).toContain('下载中 20%')
      expect(node(host, refs.$a!)).toBe(first)
      server.readHold = waiting.promise
      store.applyEvent({
        seq: ++seq,
        at: 0,
        event: {
          type: 'file.changed',
          runId: null,
          changes: [],
          canvas: { workspaceId: base.workspaceId, path: base.path },
        },
      })
      jest.advanceTimersByTime(500)
      expect(server.reads).toBe(before + 1)
      progress(75)
      waiting.resolve()
      await new Promise((resolve) => setImmediate(resolve))
      expect(card.textContent).toContain('下载中 75%')
      server.setView({ states: { n2: { state: 'failed', message: '上游拒绝' } } })
      store.applyEvent({
        seq: ++seq,
        at: 0,
        event: { ...base, state: 'failed', message: '上游拒绝' },
      })
      jest.advanceTimersByTime(500)
      await new Promise((resolve) => setImmediate(resolve))
      expect(card.textContent).toContain('上游拒绝')
      expect(server.reads).toBe(before + 2)
    } finally {
      waiting.resolve()
      jest.useRealTimers()
      store.setWorkspace(original)
    }
  })

  test('文件快照或本画布生成结束时重新读取', async () => {
    const { server } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const before = server.reads
    store.setState({
      canvasEvent: {
        type: 'canvas.run',
        workspaceId: store.workspace()?.id ?? '',
        path: 'board.canvas.json',
        nodeId: 'n1',
        state: 'done',
      },
    })
    await waitFor(
      () => server.reads === before + 1,
      () => `reads=${server.reads}`,
    )
    store.setState('fileVersion', 1)
    await waitFor(
      () => server.reads === before + 2,
      () => `reads=${server.reads}`,
    )
  })

  test('只在变动涉及画布引用的文件时重新读取，连续变动合并为一次', async () => {
    const { server } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const touch = (paths: string[] | null) =>
      store.setState({ fileVersion: store.state.fileVersion + 1, fileTouched: paths })
    const before = server.reads
    // 合并变动的等待由假计时器推进：读取在计时器回调中同步发出，推进返回时即可判定，
    // 其后的等待在首次判断时即成立。
    jest.useFakeTimers()
    try {
      touch(['notes/无关.md'])
      jest.advanceTimersByTime(1_000)
      expect(server.reads).toBe(before)
      touch(['A.png'])
      touch(['b.png'])
      touch(null)
      jest.advanceTimersByTime(1_000)
      await waitFor(
        () => server.reads === before + 1,
        () => `reads=${server.reads}`,
      )
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(1_000)
      expect(server.reads).toBe(before + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  test('变动的是引用文件所在的文件夹或工作区外的绝对路径时同样重新读取', async () => {
    const { server } = await mount([
      { op: 'add_file', path: '素材/a.png', name: '小满', x: 0, y: 0 },
    ])
    const store = await import('../../lib/store/index.ts')
    const touch = (paths: string[]) =>
      store.setState({ fileVersion: store.state.fileVersion + 1, fileTouched: paths })
    let before = server.reads
    touch(['素材'])
    await waitFor(
      () => server.reads === before + 1,
      () => `reads=${server.reads}`,
    )
    before = server.reads
    // 合并变动的等待由假计时器推进：读取在计时器回调中同步发出，推进返回时即可判定。
    jest.useFakeTimers()
    try {
      touch(['素材库/x.png'])
      jest.advanceTimersByTime(1_000)
      expect(server.reads).toBe(before)
      touch(['C:/其他/x.png'])
      jest.advanceTimersByTime(1_000)
      await waitFor(
        () => server.reads === before + 1,
        () => `reads=${server.reads}`,
      )
    } finally {
      jest.useRealTimers()
    }
  })

  test('页签不在显示时只记录变动，切回时读取一次', async () => {
    const { server, setActive } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const before = server.reads
    // 合并变动的等待由假计时器推进；切回时同步读取，其后的等待在首次判断时即成立。
    jest.useFakeTimers()
    try {
      setActive(false)
      store.setState({ fileVersion: store.state.fileVersion + 1, fileTouched: null })
      store.setState('fileVersion', (v) => v + 1)
      jest.advanceTimersByTime(1_000)
      expect(server.reads).toBe(before)
      setActive(true)
      await waitFor(
        () => server.reads === before + 1,
        () => `reads=${server.reads}`,
      )
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(1_000)
      expect(server.reads).toBe(before + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  test('重新读取后内容未变的卡片不重建，变化的卡片正常更新', async () => {
    const { host, server } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    const first = host.querySelector('[data-node="n1"]')
    const before = server.reads
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => server.reads === before + 1,
      () => `reads=${server.reads}`,
    )
    await nextTurn()
    expect(host.querySelector('[data-node="n1"]')).toBe(first)
    expect(host.querySelector('[data-node="n1"] .canvas-node-title span')?.textContent).toBe('小满')
  })

  test('画布文件损坏时显示原文，按 Delete 不发送任何写操作', async () => {
    const { host, server, refs } = await mount(FILES)
    const store = await import('../../lib/store/index.ts')
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    server.broken = true
    store.setState('fileVersion', 1)
    await waitFor(
      () => host.textContent?.includes('画布文件格式错误') === true,
      () => host.textContent ?? '',
    )
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await nextTurn()
    expect(server.ops).toHaveLength(0)
  })
})

describe('画布：生成卡与生成面板', () => {
  const select = async (host: HTMLElement, id: string) => {
    pointer(node(host, id), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-panel'),
      () => host.innerHTML.slice(0, 200),
    )
  }

  test('共享画布的生成按钮按点击时的会话发起，切换会话不改变已发请求', async () => {
    const store = await import('../../lib/store/index.ts')
    const previous = store.state.activeConversation
    const pending = Promise.withResolvers<void>()
    try {
      store.setState('activeConversation', 'cv_submit_a')
      const { host, server, refs } = await mount([
        ...CARD,
        { op: 'update', id: '$v', prompt: '日出' },
      ])
      const send = async () => {
        await select(host, refs.$v!)
        const button = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
        await waitFor(
          () => !button.disabled,
          () => button.outerHTML,
        )
        button.click()
      }
      server.runHold = pending.promise
      await send()
      store.setState('activeConversation', 'cv_submit_b')
      pending.resolve()
      await nextTurn()
      await send()
      expect(server.runs.map((r) => r.conversationId)).toEqual(['cv_submit_a', 'cv_submit_b'])
    } finally {
      pending.resolve()
      store.setState('activeConversation', previous)
    }
  })

  test('选中生成卡时显示面板，取消选中时关闭；两档高度都是固定值', async () => {
    const { host, refs } = await mount(CARD)
    await select(host, refs.$v!)
    const panel = host.querySelector<HTMLElement>('.canvas-panel')!
    expect(panel.classList.contains('tall')).toBe(false)
    panel.querySelector<HTMLButtonElement>('.canvas-panel-expand')!.click()
    await waitFor(
      () => panel.classList.contains('tall'),
      () => panel.className,
    )
    pointer(host.querySelector('.canvas-stage')!, 'pointerdown', 900, 650)
    await waitFor(
      () => !host.querySelector('.canvas-panel'),
      () => '',
    )
  })

  /**
   * 原始失败形状：《第三趟》中「钟家楼下_朝单元门_上午」卡当前选定 Seedream，切换到由 qwen 生成的版本时，
   * 标题仍显示 Seedream 5.0 Pro。标题应为当前显示的版本实际使用的模型，没有结果时为卡片选定的模型。
   */
  test('标题栏的模型名为当前版本实际使用的模型，与卡片之后选定的模型无关；没有结果时为选定的模型', async () => {
    const made = (provider: string, model: string) => ({
      prompt: 'p',
      provider,
      model,
      params: {},
      inputs: [],
      at: 't',
    })
    const { host, refs, server } = await mount([
      {
        op: 'add_generate',
        ref: '$g',
        output: 'image',
        name: '楼下',
        x: 0,
        y: 0,
        provider: 'qwen',
        model: 'qwen-image-3.0',
      },
      {
        op: 'add_generate',
        ref: '$e',
        output: 'image',
        name: '空卡',
        x: 400,
        y: 0,
        provider: 'qwen',
        model: 'qwen-image-3.0',
      },
    ])
    const doc = server.doc()
    const g = doc.nodes.find((n) => n.id === refs.$g)!
    if (g.type !== 'generate') throw new Error('不是生成卡')
    g.versions = [
      { id: 'v1', path: 'a.png', made: made('qwen', 'wan3.0-video') },
      { id: 'v2', path: 'a.png', made: made('qwen', 'qwen-image-3.0') },
    ]
    g.current = 'v1'
    server.setView({ doc })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', (v) => v + 1)
    const title = (id: string) =>
      node(host, id).querySelector('.canvas-node-title .model')?.textContent
    await waitFor(
      () => title(refs.$g!) === 'Wan 3.0 Video',
      () => String(title(refs.$g!)),
    )
    expect(title(refs.$e!)).toBe('Qwen Image 3.0')
  })

  test('服务端报告运行前须修正的问题时，生成面板在提示词下方显示，不等点击生成', async () => {
    const { host, refs, server } = await mount(CARD)
    server.setView({
      references: {
        [refs.$v!]: ['提示词引用至图片2，该卡连接了1张图片；图片编号须与连线数量一致'],
      },
    })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', (v) => v + 1)
    await select(host, refs.$v!)
    await waitFor(
      () => !!host.querySelector('.canvas-check-notice'),
      () => host.querySelector('.canvas-panel')?.innerHTML.slice(0, 300) ?? '',
    )
    expect(host.querySelector('.canvas-check-notice')?.textContent).toContain('引用至图片2')
    expect(host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')?.disabled).toBe(true)
  })

  test('画布区比面板窄时面板宽度缩小到画布区宽度', async () => {
    const { host, refs } = await mount(CARD)
    resize(host.querySelector<HTMLElement>('.canvas-stage')!, 380, 800)
    await select(host, refs.$v!)
    const panel = host.querySelector<HTMLElement>('.canvas-panel')!
    expect(panel.style.width).toBe('364px')
  })

  test('面板只按节点定位：节点靠近画布区底边时面板仍位于节点下方，不向画布区内收回而遮挡节点', async () => {
    const { host, server, refs } = await mount(CARD)
    const stage = host.querySelector<HTMLElement>('.canvas-stage')!
    resize(stage, 1000, 300)
    await waitFor(
      () => zoom(host) !== 1,
      () => String(zoom(host)),
    )
    await select(host, refs.$v!)
    const n = server.doc().nodes.find((x) => x.id === refs.$v)!
    const z = zoom(host)
    const { x: px, y: py } = offset(host)
    const panel = host.querySelector<HTMLElement>('.canvas-panel')!
    const bottom = py + (n.y + n.h) * z
    // 面板（180）放在节点下方时超出画布区底边。
    expect(bottom + 16 + 180).toBeGreaterThan(300 - 8)
    expect(Number.parseFloat(panel.style.top)).toBeCloseTo(bottom + 16, 3)
    expect(Number.parseFloat(panel.style.left)).toBeCloseTo(px + (n.x + n.w / 2) * z - 240, 3)
  })

  test('画布上的菜单挂载在文档根节点，不在画布区的层叠上下文中', async () => {
    const { host, refs } = await mount(CARD)
    pointer(node(host, refs.$v!), 'pointerdown', 10, 10, { button: 2 })
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10, { button: 2 })
    await waitFor(
      () => !!document.querySelector('.canvas-context-menu'),
      () => document.body.innerHTML.slice(0, 300),
    )
    expect(document.querySelector('.canvas-context-menu')!.closest('.canvas-stage')).toBeNull()
  })

  test('大跨度连线只占视口和预留区，平移跨格和缩放后坐标仍与节点层一致', async () => {
    const { host } = await mount([
      ...CARD,
      { op: 'update', id: '$v', x: 6500, y: 7700 },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const stage = host.querySelector<HTMLElement>('.canvas-stage')!
    resize(stage, 390, 762)
    const svg = host.querySelector<SVGSVGElement>('.canvas-edges')!
    const group = svg.querySelector('g')!
    expect(svg.style.width).toBe('calc(100% + 64px)')
    expect(svg.style.height).toBe('calc(100% + 64px)')
    for (const deltaX of [175, -425, 310]) {
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY: -73, bubbles: true }))
      const pos = offset(host)
      const dx = Math.ceil(pos.x / 64) * 64
      const dy = Math.ceil(pos.y / 64) * 64
      expect(group.getAttribute('transform')).toBe(`translate(${dx} ${dy}) scale(${zoom(host)})`)
      expect(svg.style.transform).toBe(`translate(${pos.x - dx}px, ${pos.y - dy}px)`)
      expect(group.querySelector('.canvas-edge-hit')).not.toBeNull()
    }
  })

  test('无法使用 WebGL 时，流向运行中卡片的连线在连线层中显示静止的渐变虚线', async () => {
    const { host } = await mount(
      [...CARD, { op: 'connect', from: '$a', to: '$v', role: 'reference' }],
      { n2: { state: 'running', startedAt: Date.now() } },
    )
    const live = host.querySelector<SVGPathElement>('.canvas-edges path.live')!
    const id = /url\("?#([^)"]+)"?\)/.exec(live.style.stroke)?.[1]
    expect(id).toBeDefined()
    expect(host.querySelector(`linearGradient#${id}`)).not.toBeNull()
    expect(live.getAttribute('stroke')).toBeNull()
    expect(live.style.getPropertyValue('stroke-dashoffset')).toBe('')
  })

  /** 替身 WebGL2 上下文：着色器与程序一律编译成功，记录每次绘制与流动位移。调用方负责 `restore`。 */
  function fakeGl() {
    const flows: number[] = []
    const counter = { draws: 0 }
    const gl = new Proxy({} as Record<string, unknown>, {
      get(_target, key) {
        if (key === 'getShaderParameter' || key === 'getProgramParameter') return () => true
        if (key === 'getUniformLocation') return (_program: unknown, name: string) => name
        if (key === 'getAttribLocation') return () => 0
        if (key === 'uniform1f')
          return (at: unknown, value: number) => {
            if (at === 'uFlow') flows.push(value)
          }
        if (key === 'drawElements')
          return () => {
            counter.draws += 1
          }
        if (typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)) return 0
        return () => ({})
      },
    })
    const context = spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
      type: string,
    ) => (type === 'webgl2' ? gl : null)) as unknown as HTMLCanvasElement['getContext'])
    return { flows, draws: () => counter.draws, restore: () => context.mockRestore() }
  }

  test('流动虚线由 WebGL 层绘制，生成期间连线层不随推进修改', async () => {
    const { flows, draws, restore } = fakeGl()
    try {
      const { host, server } = await mount(
        [...CARD, { op: 'connect', from: '$a', to: '$v', role: 'reference' }],
        { n2: { state: 'running', startedAt: Date.now() } },
      )
      const canvas = host.querySelector<HTMLCanvasElement>('canvas.canvas-flow')!
      resize(canvas, 800, 600)
      await waitFor(
        () =>
          host.querySelector<SVGPathElement>('.canvas-edges path.live')?.style.stroke === 'none',
        () => host.querySelector('.canvas-edges')!.innerHTML,
      )
      const live = host.querySelector<SVGPathElement>('.canvas-edges path.live')!
      expect(host.querySelector('.canvas-edges linearGradient')).toBeNull()
      const changes: MutationRecord[] = []
      const observer = new MutationObserver((records) => changes.push(...records))
      for (const layer of host.querySelectorAll('.canvas-edges')) {
        observer.observe(layer, {
          attributes: true,
          childList: true,
          subtree: true,
          characterData: true,
        })
      }
      const before = draws()
      // 观察窗口按推进次数界定：窗口内至少重绘四次，随推进修改连线层时必然留下记录。
      await waitFor(
        () => draws() - before > 3 && new Set(flows).size > 3,
        () => `draws=${draws() - before} flows=${new Set(flows).size}`,
      )
      observer.disconnect()
      expect(changes).toEqual([])
      expect(live.style.getPropertyValue('stroke-dashoffset')).toBe('')
      expect(draws() - before).toBeGreaterThan(3)
      expect(new Set(flows).size).toBeGreaterThan(3)
      // 生成结束后停止推进。
      server.setView({ states: {} })
      const store = await import('../../lib/store/index.ts')
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () => !host.querySelector('.canvas-edges path.live'),
        () => host.querySelector('.canvas-edges')!.innerHTML,
      )
      // 重绘经动画帧执行：此后登记的一帧执行时，之前排定的重绘都已完成。
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      await frame()
      const settled = flows.length
      // 推进的间隔为 1000/24 ms：此后设置的同间隔计时器触发时，仍在推进的计时器至少已触发一次，
      // 它排定的重绘在下一帧执行。
      await new Promise((resolve) => setTimeout(resolve, 1000 / 24))
      await frame()
      expect(flows.length).toBe(settled)
    } finally {
      restore()
    }
  })

  test('打开画布时没有生成中的卡片，开始生成后流动虚线推进', async () => {
    const { flows, restore } = fakeGl()
    try {
      const { host, server } = await mount([
        ...CARD,
        { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      ])
      resize(host.querySelector<HTMLCanvasElement>('canvas.canvas-flow')!, 800, 600)
      expect(host.querySelector('.canvas-edges path.live')).toBeNull()
      server.setView({ states: { n2: { state: 'running', startedAt: Date.now() } } })
      const store = await import('../../lib/store/index.ts')
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () =>
          host.querySelector<SVGPathElement>('.canvas-edges path.live')?.style.stroke === 'none',
        () => host.querySelector('.canvas-edges')!.innerHTML,
      )
      await waitFor(
        () => new Set(flows).size > 3,
        () => `flows=${new Set(flows).size}`,
      )
      expect(new Set(flows).size).toBeGreaterThan(3)
    } finally {
      restore()
    }
  })

  test('选中节点时其连线持续显示同一渐变，其余连线不使用渐变', async () => {
    const { host, refs } = await mount([
      ...CARD,
      { op: 'add_file', ref: '$b', path: 'b.png', x: 0, y: 300 },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'connect', from: '$b', to: '$v', role: 'reference' },
    ])
    expect(host.querySelector('.canvas-edges path.hot')).toBeNull()
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => host.querySelectorAll('.canvas-edges path.hot').length === 1,
      () => host.querySelector('.canvas-edges')!.innerHTML,
    )
    const hot = host.querySelector<SVGPathElement>('.canvas-edges path.hot')!
    const id = /url\("?#([^)"]+)"?\)/.exec(hot.style.stroke)?.[1]
    expect(host.querySelector(`linearGradient#${id}`)).not.toBeNull()
  })

  test('加载后的第一帧即显示阶段与计时；阶段变化只更新文字，不插入布局行', async () => {
    const { host, server, refs } = await mount(
      [
        ...CARD,
        { op: 'add_generate', ref: '$w', output: 'video', x: 600, y: 0 },
        { op: 'add_generate', ref: '$g', output: 'image', x: 900, y: 0 },
      ],
      {
        n2: { state: 'running', startedAt: Date.now(), phase: 'queued' },
        n3: { state: 'running', startedAt: Date.now() },
        n4: { state: 'running', startedAt: Date.now() },
      },
    )
    expect(node(host, refs.$v!).querySelector('.canvas-live .phase')?.textContent).toBe('排队中')
    const live = node(host, refs.$w!).querySelector('.canvas-live')!
    const phase = live.querySelector('.phase')!
    const snake = live.querySelector('.canvas-snake')!
    expect(phase.textContent).toBe('提交中')
    expect(live.querySelector('.time')?.textContent).toBe('00:00')
    expect(node(host, refs.$g!).querySelector('.canvas-live .phase')?.textContent).toBe('提交中')
    const store = await import('../../lib/store/index.ts')
    server.setView({
      states: {
        n3: { state: 'running', startedAt: Date.now(), taskId: 'submitted-task', phase: 'created' },
      },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => phase.textContent === '任务已创建，等待生成',
      () => phase.textContent ?? '',
    )
    expect(phase.getAttribute('data-tip')).toBe('查询编号：submitted-task')
    server.setView({
      states: {
        n3: { state: 'running', startedAt: Date.now(), taskId: 'submitted-task', phase: 'running' },
      },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => phase.textContent === '生成中',
      () => live.textContent ?? '',
    )
    expect(live.querySelector('.phase')).toBe(phase)
    expect(live.querySelector('.canvas-snake')).toBe(snake)
    expect(live.children).toHaveLength(3)
  })

  test.each(['首次', '再次'])('%s生成视频：新版本进度先于文档到达时加载动画连续', async (run) => {
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const original = store.workspace()
    const workspaceId = 'ws_video'
    store.setWorkspace({ id: workspaceId, root: 'C:/w', name: '视频' })
    try {
      const { host, server, refs } = await mount(
        [...CARD, { op: 'update', id: '$v', prompt: '视频' }],
        { n2: { state: 'empty' } },
      )
      const id = refs.$v!
      const card = node(host, id)
      await select(host, id)
      const made = {
        prompt: '视频',
        provider: 'qwen',
        model: 'wan3.0-video',
        params: {},
        inputs: [],
        at: '2026-10-13T08:00:00Z',
      }
      if (run === '再次') {
        const previous = core.addVersions(server.doc(), id, [{ id: 'old', path: 'old.mp4', made }])
        if (!previous.ok) throw new Error(previous.error)
        server.setView({ doc: previous.doc, states: { [id]: { state: 'normal' } } })
        store.setState('fileVersion', (v) => v + 1)
        await waitFor(
          () => !!card.querySelector('video'),
          () => card.innerHTML,
        )
      }
      const send = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
      await waitFor(
        () => !send.disabled,
        () => send.outerHTML,
      )
      const path = 'board.canvas.json'
      const preparing = {
        state: 'running',
        action: 'run',
        startedAt: Date.now(),
        stage: 'preparing',
      } as const
      const submitting = { ...preparing, version: 'task', stage: 'submitting' } as const
      const uploading = { ...submitting, phase: 'uploading' } as const
      const base = { type: 'canvas.run', workspaceId, path, nodeId: id, state: 'running' } as const
      const push = (
        seq: number,
        progress: typeof preparing | typeof submitting | typeof uploading,
      ) => store.applyEvent({ seq, at: 0, event: { ...base, progress } })
      server.setView({ states: { [id]: preparing } })
      send.click()
      push(1, preparing)
      await nextTurn()
      expect(server.runs).toHaveLength(1)
      const live = card.querySelector('.canvas-live')!
      const snake = live.querySelector('.canvas-snake')!
      const block = snake.firstElementChild
      const check = (label: string) => {
        expect(card.querySelector('.phase')?.textContent).toBe(label)
        expect(card.querySelector('.canvas-live')).toBe(live)
        expect(card.querySelector('.canvas-snake')).toBe(snake)
        expect(snake.firstElementChild).toBe(block)
      }
      check('准备中')
      const added = core.addVersions(server.doc(), id, [
        { id: 'task', path: 'generated/task.task.json', made },
      ])
      if (!added.ok) throw new Error(added.error)
      server.setView({ doc: added.doc, states: { [id]: uploading } })
      const reads = server.reads
      store.applyEvent({
        seq: 2,
        at: 0,
        event: { type: 'file.changed', runId: null, changes: [], canvas: { workspaceId, path } },
      })
      push(3, submitting)
      check('提交中')
      push(4, uploading)
      check('上传中')
      expect(server.reads).toBe(reads)
      await waitFor(
        () => server.reads > reads,
        () => card.innerHTML,
      )
      await nextTurn()
      check('上传中')
      if (run === '再次') {
        card.querySelector<HTMLButtonElement>('.canvas-badge.version')!.click()
        document.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click()
        await waitFor(
          () => !!card.querySelector('video'),
          () => card.innerHTML,
        )
        expect(card.querySelector('video')!.hasAttribute('src')).toBe(false)
        card.querySelector<HTMLButtonElement>('.canvas-player button[aria-label="播放"]')!.click()
        expect(card.querySelector('video')?.src).toContain('old.mp4')
        expect(card.querySelector('.canvas-live')).toBeNull()
      }
    } finally {
      store.setWorkspace(original)
    }
  })

  test('已有视频再次发送时立即显示准备与提交进度，失败后恢复原视频', async () => {
    const { host, server, refs } = await mount(CARD)
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    const previous = {
      id: 'completed',
      path: 'generated/completed.mp4',
      made: {
        prompt: '视频',
        provider: 'qwen',
        model: 'wan3.0-video',
        params: {},
        inputs: [],
        at: '2026-10-13T08:00:00Z',
      },
    }
    const added = core.addVersions(server.doc(), id, [previous])
    if (!added.ok) throw new Error(added.error)
    server.setView({ doc: added.doc, states: { [id]: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    await select(host, id)
    await waitFor(
      () => !!node(host, id).querySelector('video'),
      () => node(host, id).innerHTML,
    )
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '重新生成视频'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    const send = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    await waitFor(
      () => !send.disabled,
      () => send.outerHTML,
    )
    const startedAt = Date.now() - 20_000
    server.setView({
      states: { [id]: { state: 'running', action: 'run', startedAt, stage: 'preparing' } },
    })
    send.click()
    const phase = () => node(host, id).querySelector('.canvas-live .phase')?.textContent
    await waitFor(
      () => phase() === '准备中',
      () => node(host, id).textContent ?? '',
    )
    expect(server.runs).toHaveLength(1)
    expect(node(host, id).querySelector('video')).toBeNull()
    expect(node(host, id).querySelector('.canvas-live .time')?.textContent).toMatch(/^00:2\d$/)
    server.setView({
      states: { [id]: { state: 'running', action: 'run', startedAt, stage: 'submitting' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => phase() === '提交中',
      () => node(host, id).textContent ?? '',
    )
    expect(node(host, id).querySelector('video')).toBeNull()
    const card = server.doc().nodes.find((n) => n.id === id)
    expect(card?.type === 'generate' && card.current).toBe(previous.id)
    expect(card?.type === 'generate' && card.versions).toEqual([previous])
    server.setView({ states: { [id]: { state: 'failed', message: '生成请求被拒绝' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !!node(host, id).querySelector('video'),
      () => node(host, id).innerHTML,
    )
    const restored = node(host, id)
    expect(restored.querySelector('video')!.hasAttribute('src')).toBe(false)
    restored.querySelector<HTMLButtonElement>('.canvas-player button[aria-label="播放"]')!.click()
    expect(restored.querySelector('video')?.src).toContain('completed.mp4')
    expect(node(host, id).querySelector('.canvas-live')).toBeNull()
    expect(node(host, id).querySelector('[role="alert"]')).toBeNull()
    const notice = node(host, id).querySelector<HTMLDetailsElement>('.canvas-retry-failure')
    expect(notice?.open).toBe(false)
    expect(notice?.textContent).toContain('生成请求被拒绝')
    server.setView({
      states: { [id]: { state: 'unknown', message: '已结束：未取得任务号，积分已退回' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () =>
        node(host, id)
          .querySelector('.canvas-retry-failure')
          ?.textContent?.includes('积分已退回') === true,
      () => node(host, id).innerHTML,
    )
    expect(host.querySelector('.canvas-result-notice')).toBeNull()
    expect(server.runs).toHaveLength(1)
  })

  /**
   * 原始失败形状：远程访问时运行状态的事件先于运行的响应体到达并发起重新读取，响应体到达后因不是最后发出的请求而被丢弃，
   * 卡片在重新读取返回之前一直不显示运行状态。
   */
  test('运行的响应体在其后发起的重新读取返回之前到达时，立即显示运行状态', async () => {
    const { host, server, refs } = await mount(CARD)
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    await select(host, id)
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '生成视频'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    const send = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    await waitFor(
      () => !send.disabled,
      () => send.outerHTML,
    )
    let releaseRun!: () => void
    let releaseRead!: () => void
    server.runHold = new Promise((r) => {
      releaseRun = r
    })
    server.readHold = new Promise((r) => {
      releaseRead = r
    })
    try {
      server.setView({
        states: {
          [id]: { state: 'running', action: 'run', startedAt: Date.now(), stage: 'preparing' },
        },
      })
      send.click()
      await waitFor(
        () => server.runs.length === 1,
        () => JSON.stringify(server.runs),
      )
      const reads = server.reads
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () => server.reads === reads + 1,
        () => String(server.reads),
      )
      const phase = () => node(host, id).querySelector('.canvas-live .phase')?.textContent
      expect(phase()).toBeUndefined()
      releaseRun()
      await waitFor(
        () => phase() === '准备中',
        () => node(host, id).textContent ?? '',
      )
    } finally {
      releaseRun()
      releaseRead()
    }
  })

  test('先发出的读取晚于其后发出的运行返回时不采纳，卡片不回到运行之前的状态', async () => {
    const { host, server, refs } = await mount(CARD)
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    await select(host, id)
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '生成视频'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    const send = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    await waitFor(
      () => !send.disabled,
      () => send.outerHTML,
    )
    let releaseRead!: () => void
    server.readHold = new Promise((r) => {
      releaseRead = r
    })
    try {
      // 读取在运行之前发出，内容是运行之前的画布。
      const reads = server.reads
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () => server.reads === reads + 1,
        () => String(server.reads),
      )
      server.setView({
        states: {
          [id]: { state: 'running', action: 'run', startedAt: Date.now(), stage: 'preparing' },
        },
      })
      send.click()
      const phase = () => node(host, id).querySelector('.canvas-live .phase')?.textContent
      await waitFor(
        () => phase() === '准备中',
        () => node(host, id).textContent ?? '',
      )
      releaseRead()
      await nextTurn()
      expect(phase()).toBe('准备中')
    } finally {
      releaseRead()
    }
  })

  test('开始运行时立即刷新计时，连续的状态刷新不推迟下一次计时', async () => {
    let time = Date.now()
    const date = spyOn(Date, 'now').mockImplementation(() => time)
    try {
      const { host, server, refs } = await mount(CARD)
      const store = await import('../../lib/store/index.ts')
      /*
       * 重新读取的合并等待、一秒的计时与状态刷新的间隔都由假计时器推进。每次推进后让出一轮事件循环，
       * 使读取的响应处理完毕；其后的等待在首次判断时即成立。
       */
      jest.useFakeTimers()
      const turn = () => new Promise((resolve) => setImmediate(resolve))
      time += 60_000
      const startedAt = time - 23_000
      server.setView({ states: { n2: { state: 'running', startedAt } } })
      store.setState('fileVersion', (v) => v + 1)
      jest.advanceTimersByTime(1_000)
      await turn()
      const elapsed = () => node(host, refs.$v!).querySelector('.canvas-live .time')?.textContent
      await waitFor(
        () => elapsed() === '00:23',
        () => elapsed() ?? '',
      )
      time += 4_000
      for (let i = 0; i < 7; i++) {
        jest.advanceTimersByTime(200)
        await turn()
        server.setView({ states: { n2: { state: 'running', startedAt } } })
        store.setState('fileVersion', (v) => v + 1)
      }
      expect(elapsed()).toBe('00:27')
    } finally {
      jest.useRealTimers()
      date.mockRestore()
    }
  })

  test('共享画布可见其他会话的进度，只有发起方能停止', async () => {
    const store = await import('../../lib/store/index.ts')
    const previous = store.state.activeConversation
    try {
      store.setState('activeConversation', 'cv_watch')
      const { host, server, refs } = await mount(CARD, {
        n2: { state: 'running', startedAt: Date.now(), ownerConversationId: 'cv_run' },
      })
      const button = () =>
        host.querySelector<HTMLButtonElement>('.canvas-panel [aria-label="停止"]')!
      await select(host, refs.$v!)
      expect(node(host, refs.$v!).querySelector('.canvas-live')).not.toBeNull()
      expect(button().disabled).toBe(true)
      button().click()
      expect(server.cancels).toEqual([])
      store.setState('activeConversation', 'cv_run')
      await select(host, refs.$v!)
      expect(button().disabled).toBe(false)
      button().click()
      expect(server.cancels).toEqual([refs.$v!])
    } finally {
      store.setState('activeConversation', previous)
    }
  })

  test('远端无法取消时允许暂停，提示任务保留与可能计费，不将停止永久禁用', async () => {
    const { host, server, refs } = await mount(CARD, {
      n2: { state: 'running', startedAt: Date.now() },
    })
    await select(host, refs.$v!)
    const stop = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    expect(stop.getAttribute('aria-label')).toBe('停止')
    stop.click()
    await waitFor(
      () =>
        host.querySelector('.canvas-panel output')?.textContent?.includes('已停止等待') === true,
      () => host.querySelector('.canvas-stop-notice')?.textContent ?? '',
    )
    expect(server.cancels).toEqual([refs.$v!])
    expect(stop.disabled).toBe(false)
    expect(stop.getAttribute('aria-label')).toBe('停止')
    expect(host.querySelector('.canvas-stop-notice')?.textContent).toContain('可能继续计费')
    expect(host.querySelector('.canvas-fault')).toBeNull()
    expect(node(host, refs.$v!).querySelector('.canvas-live')).not.toBeNull()
    expect(server.cancels).toHaveLength(1)
  })

  test('暂停反馈在当前任务结束后保留，新任务不沿用上次提示', async () => {
    const startedAt = Date.now() - 60_000
    const { host, server, refs } = await mount(CARD, {
      n2: { state: 'running', startedAt, phase: 'queued' },
    })
    server.cancelOutcome = 'stopped'
    await select(host, refs.$v!)
    const stop = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    stop.click()
    const notice = () => host.querySelector('.canvas-stop-notice')?.textContent ?? ''
    await waitFor(() => notice().includes('已停止等待'), notice)
    expect(notice()).toContain('远端可能继续计费')
    expect(stop.disabled).toBe(false)
    expect(stop.getAttribute('aria-describedby')).toBe(
      host.querySelector('.canvas-stop-notice')!.id,
    )
    expect(node(host, refs.$v!).querySelector('.phase')?.textContent).toBe('排队中')

    const store = await import('../../lib/store/index.ts')
    server.setView({ states: { n2: { state: 'running', startedAt, phase: 'running' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => node(host, refs.$v!).querySelector('.phase')?.textContent === '生成中',
      () => node(host, refs.$v!).textContent ?? '',
    )
    expect(stop.disabled).toBe(false)
    expect(notice()).toContain('已停止等待')

    server.setView({ states: { n2: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => host.querySelector('.canvas-panel .send-btn')?.getAttribute('aria-label') === '生成',
      () => host.querySelector('.canvas-panel')?.textContent ?? '',
    )
    expect(notice()).toContain('远端可能继续计费')

    server.setView({ states: { n2: { state: 'running', startedAt: startedAt + 60_000 } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => notice() === '',
      () => stop.outerHTML,
    )
    expect(notice()).toBe('')
    expect(host.querySelector('.canvas-panel .send-btn')?.getAttribute('aria-label')).toBe('停止')
  })

  test('结束事件先于停止响应时仍显示计费提示并解锁生成', async () => {
    const { host, server, refs } = await mount(
      [...CARD, { op: 'update', id: '$v', prompt: '镜头特写' }],
      {
        n2: { state: 'running', startedAt: Date.now() },
      },
    )
    let release = () => {}
    server.cancelHold = new Promise<void>((resolve) => {
      release = resolve
    })
    server.cancelOutcome = 'stopped'
    await select(host, refs.$v!)
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    const store = await import('../../lib/store/index.ts')
    server.setView({ states: { n2: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    try {
      await waitFor(
        () => host.querySelector('.canvas-panel .send-btn')?.getAttribute('aria-label') === '生成',
        () => host.querySelector('.canvas-panel')?.textContent ?? '',
      )
    } finally {
      release()
    }
    await waitFor(
      () =>
        host.querySelector('.canvas-stop-notice')?.textContent === '已停止等待，远端可能继续计费',
      () => host.querySelector('.canvas-stop-notice')?.textContent ?? '',
    )
    expect(host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')?.disabled).toBe(false)
  })

  test('停止请求未返回时立即显示进度并阻止重复点击', async () => {
    const { host, server, refs } = await mount(CARD, {
      n2: { state: 'running', startedAt: Date.now() },
    })
    let release = () => {}
    server.cancelHold = new Promise<void>((resolve) => {
      release = resolve
    })
    server.cancelOutcome = 'stopped'
    await select(host, refs.$v!)
    const stop = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    try {
      stop.click()
      expect(stop.disabled).toBe(true)
      expect(stop.getAttribute('aria-busy')).toBe('true')
      expect(stop.querySelector('.icon-spin')).not.toBeNull()
      expect(host.querySelector('.canvas-stop-notice')?.textContent).toBe('正在停止…')
      stop.click()
      expect(server.cancels).toHaveLength(1)
    } finally {
      release()
    }
    await waitFor(
      () => !stop.disabled,
      () => stop.outerHTML,
    )
    expect(stop.getAttribute('aria-busy')).toBe('false')
    expect(stop.querySelector('.icon-spin')).toBeNull()
  })

  test('停止失败在按钮旁显示原文并允许重试，取消成功不会误报为平台不支持', async () => {
    const { host, server, refs } = await mount(CARD, {
      n2: { state: 'running', startedAt: Date.now() },
    })
    const { ApiError } = await import('../../lib/client.ts')
    server.cancelError = new ApiError(
      502,
      '/api/canvas/cancel',
      JSON.stringify({ message: '上游连接失败' }),
    )
    await select(host, refs.$v!)
    const stop = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    const notice = () => host.querySelector('.canvas-stop-notice')?.textContent ?? ''
    stop.click()
    await waitFor(() => notice().includes('上游连接失败'), notice)
    expect(stop.disabled).toBe(false)
    expect(stop.getAttribute('aria-label')).toBe('停止')
    server.cancelError = null
    server.cancelOutcome = 'cancelled'
    stop.click()
    await waitFor(() => notice() === '已取消生成', notice)
    expect(server.cancels).toHaveLength(2)
  })

  test('上次任务的停止响应晚于新任务到达时，不覆盖新任务的按钮与提示', async () => {
    const startedAt = Date.now() - 60_000
    const { host, server, refs } = await mount(CARD, { n2: { state: 'running', startedAt } })
    let release = () => {}
    server.cancelHold = new Promise<void>((resolve) => {
      release = resolve
    })
    server.cancelOutcome = 'stopped'
    await select(host, refs.$v!)
    const stop = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    stop.click()
    const store = await import('../../lib/store/index.ts')
    server.setView({ states: { n2: { state: 'running', startedAt: startedAt + 60_000 } } })
    store.setState('fileVersion', (v) => v + 1)
    try {
      await waitFor(
        () => !stop.disabled,
        () => stop.outerHTML,
      )
    } finally {
      release()
    }
    await nextTurn()
    expect(stop.disabled).toBe(false)
    expect(host.querySelector('.canvas-stop-notice')).toBeNull()
  })

  test('版本切换保留旧任务和取回入口，不在面板堆叠任务记录', async () => {
    const { host, server, refs } = await mount(CARD)
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    const made = {
      prompt: '视频',
      provider: 'qwen',
      model: 'wan3.0-video',
      params: {},
      inputs: [],
      at: '2026-10-12T10:00:00Z',
    }
    const added = core.addVersions(server.doc(), id, [
      { id: 'old', path: 'generated/old.task.json', made },
      { id: 'new', path: 'generated/new.mp4', made: { ...made, at: '2026-10-12T11:00:00Z' } },
    ])
    if (!added.ok) throw new Error(added.error)
    const card = added.doc.nodes.find((n) => n.id === id)
    if (card?.type === 'generate') card.current = 'new'
    added.doc.runs = [
      {
        node: id,
        action: 'run',
        version: 'old',
        task: 'original-task-id',
        start: made.at,
        end: made.at,
        result: 'pending',
        message: '查询异常 HTTP 503',
      },
    ]
    server.setView({
      doc: added.doc,
      states: { [id]: { state: 'normal' } },
      tasks: {
        old: {
          taskId: 'original-task-id',
          provider: 'qwen',
          model: 'wan3.0-video',
          record: 'generated/old.task.json',
          output: 'generated/old',
        },
      },
    })
    store.setState('fileVersion', (v) => v + 1)
    await select(host, id)
    expect(host.querySelector('.canvas-task-toggle')).toBeNull()
    expect(node(host, id).querySelector('.canvas-task-notice')).toBeNull()
    const versions = () => node(host, id).querySelector<HTMLButtonElement>('.canvas-badge.version')!
    await waitFor(
      () => !!versions(),
      () => node(host, id).textContent ?? '',
    )
    versions().click()
    const old = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((b) =>
        b.textContent?.includes('待取回'),
      )!
    await waitFor(
      () => !!old(),
      () => document.body.textContent ?? '',
    )
    expect(old().dataset.tip).toContain('original-task-id')
    expect(old().dataset.tip).toContain('generated/old')
    expect(old().dataset.tip).toContain('HTTP 503')
    old().click()
    const get = () => node(host, id).querySelector<HTMLButtonElement>('.canvas-ghost')!
    await waitFor(
      () => !!get(),
      () => node(host, id).textContent ?? '',
    )
    expect(get().closest<HTMLElement>('[data-tip]')?.dataset.tip).toContain('原任务，不重新生成')
    const notice = () => node(host, id).querySelector('.canvas-task-notice')
    expect(notice()?.textContent).toContain('本次等待已结束')
    expect(notice()?.textContent).toContain('查询异常 HTTP 503')
    expect(notice()?.tagName).toBe('OUTPUT')
    get().click()
    await waitFor(
      () => server.retrievals.length === 1,
      () => JSON.stringify(server.retrievals),
    )
    expect(server.retrievals).toEqual([{ nodeId: id, version: 'old' }])
    expect(server.runs).toHaveLength(0)
    server.setView({
      states: {
        [id]: {
          state: 'running',
          action: 'retrieve',
          version: 'old',
          taskId: 'original-task-id',
          startedAt: Date.now(),
        },
      },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => node(host, id).querySelector('.phase')?.textContent === '取回中',
      () => node(host, id).textContent ?? '',
    )
    expect(notice()?.textContent).not.toContain('正在查询原任务')
    expect(notice()?.textContent).toContain('上次等待结束原因')
    expect(notice()?.textContent).toContain('查询异常 HTTP 503')
    for (const [phase, label] of [
      ['queued', '排队中'],
      ['running', '生成中'],
    ] as const) {
      server.setView({
        states: {
          [id]: {
            state: 'running',
            action: 'retrieve',
            version: 'old',
            taskId: 'original-task-id',
            startedAt: Date.now(),
            phase,
          },
        },
      })
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () => node(host, id).querySelector('.phase')?.textContent === label,
        () => node(host, id).textContent ?? '',
      )
      expect(notice()?.textContent).toContain('上次等待结束原因')
      expect(notice()?.textContent).toContain('查询异常 HTTP 503')
      expect(notice()?.textContent).not.toContain(label)
    }
    versions().click()
    // 正在取回的版本与卡片显示相同的实际阶段，其余任务记录版本标为待取回。
    const completed = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
        (b) => !/待取回|取回中|生成中/.test(b.textContent ?? ''),
      )!
    expect(
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].some((b) =>
        b.textContent?.includes('生成中'),
      ),
    ).toBe(true)
    await waitFor(
      () => !!completed(),
      () => document.body.textContent ?? '',
    )
    completed().click()
    await waitFor(
      () => !node(host, id).querySelector('.canvas-live'),
      () => node(host, id).textContent ?? '',
    )
    expect(host.querySelector<HTMLButtonElement>('.send-btn')?.disabled).toBe(false)
    expect(notice()).toBeNull()
  })

  /** 每次生成在提交之前登记引用任务记录的占位版本：生成进行中的版本在版本菜单中标为生成中，不标为待取回。 */
  test('版本菜单中正在提交的占位版本标为提交中，其他任务记录版本标为待取回', async () => {
    const { host, server, refs } = await mount(CARD)
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    const made = {
      prompt: '视频',
      provider: 'qwen',
      model: 'wan3.0-video',
      params: {},
      inputs: [],
      at: '2026-10-12T10:00:00Z',
    }
    const added = core.addVersions(server.doc(), id, [
      { id: 'old', path: 'generated/old.task.json', made },
      { id: 'now', path: 'generated/now.task.json', made: { ...made, at: '2026-10-12T11:00:00Z' } },
    ])
    if (!added.ok) throw new Error(added.error)
    server.setView({
      doc: added.doc,
      states: { [id]: { state: 'running', startedAt: Date.now(), version: 'now' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    await select(host, id)
    const versions = () => node(host, id).querySelector<HTMLButtonElement>('.canvas-badge.version')!
    await waitFor(
      () => !!versions(),
      () => node(host, id).textContent ?? '',
    )
    versions().click()
    const labels = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map(
        (b) => b.textContent ?? '',
      )
    await waitFor(
      () => labels().length === 2,
      () => document.body.textContent ?? '',
    )
    expect(labels()[0]).toContain('待取回')
    expect(labels()[1]).toContain('提交中')
    expect(labels()[1]).not.toContain('待取回')
  })

  /** 原始失败形状：等待一个任务时其他待取回版本的「取回」被禁用并提示先暂停，而暂停会向远端发出撤销。 */
  test('等待一个任务时可直接取回另一个待取回版本，不发出停止请求', async () => {
    const { host, server, refs } = await mount(CARD)
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    const made = {
      prompt: '视频',
      provider: 'qwen',
      model: 'wan3.0-video',
      params: {},
      inputs: [],
      at: '2026-10-12T10:00:00Z',
    }
    const added = core.addVersions(server.doc(), id, [
      { id: 'old', path: 'generated/old.task.json', made },
      { id: 'now', path: 'generated/now.task.json', made },
    ])
    if (!added.ok) throw new Error(added.error)
    const shown = core.applyCanvasOps(added.doc, [{ op: 'update', id, current: 'old' }])
    if (!shown.ok) throw new Error(shown.error)
    server.setView({
      doc: shown.doc,
      states: { [id]: { state: 'running', startedAt: Date.now(), version: 'now' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    const button = () =>
      [...node(host, id).querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === '取回',
      )
    await waitFor(
      () => !!button(),
      () => node(host, id).textContent ?? '',
    )
    expect(button()!.disabled).toBe(false)
    button()!.click()
    await waitFor(
      () => server.retrievals.length === 1,
      () => JSON.stringify(server.retrievals),
    )
    expect(server.retrievals).toEqual([{ nodeId: id, version: 'old' }])
    expect(server.cancels).toEqual([])
  })

  test('待取回原因来自当前版本最新记录；重新生成和取回完成后不残留旧原因', async () => {
    const { host, server, refs } = await mount(CARD)
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const id = refs.$v!
    const added = core.addVersions(server.doc(), id, [
      {
        id: 'task',
        path: 'generated/video.task.json',
        made: {
          prompt: '视频',
          provider: 'qwen',
          model: 'wan3.0-video',
          params: {},
          inputs: [],
          at: '2026-10-12T10:00:00Z',
        },
      },
    ])
    if (!added.ok) throw new Error(added.error)
    const doc = added.doc
    const record = {
      node: id,
      action: 'run' as const,
      version: 'task',
      task: 'original-task-id',
      start: '2026-10-12T10:00:00Z',
      end: '2026-10-12T10:01:00Z',
      result: 'pending' as const,
      message: '无法确认远端任务状态：not_start',
    }
    doc.runs = [
      record,
      { ...record, action: 'retrieve', message: '查询连接中断，原任务仍可取回' },
      { ...record, version: 'another-version', message: '其他版本的失败原因' },
    ]
    server.setView({ doc, states: { [id]: { state: 'pending', version: 'task' } } })
    store.setState('fileVersion', (v) => v + 1)
    const notice = () => node(host, id).querySelector('.canvas-task-notice')
    await waitFor(
      () => notice()?.textContent?.includes('查询连接中断') === true,
      () => node(host, id).textContent ?? '',
    )
    expect(notice()?.textContent).not.toContain('not_start')
    expect(notice()?.textContent).not.toContain('其他版本')

    const next = structuredClone(doc)
    next.runs = []
    server.setView({ doc: next })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => notice()?.textContent?.includes('原任务待取回') === true,
      () => notice()?.textContent ?? '',
    )
    expect(notice()?.textContent).toContain('已保留原任务，取回会继续查询结果')
    expect(notice()?.textContent).not.toContain('中断')

    for (const [phase, label] of [
      [undefined, '取回中'],
      ['queued', '排队中'],
      ['running', '生成中'],
    ] as const) {
      server.setView({
        states: {
          [id]: {
            state: 'running',
            action: 'retrieve',
            version: 'task',
            startedAt: Date.now(),
            ...(phase ? { phase } : {}),
          },
        },
      })
      store.setState('fileVersion', (v) => v + 1)
      await waitFor(
        () => node(host, id).querySelector('.phase')?.textContent === label,
        () => node(host, id).textContent ?? '',
      )
      expect(notice()).toBeNull()
      expect(node(host, id).querySelector('.with-task-notice')).toBeNull()
      expect(node(host, id).textContent).not.toContain('取回会继续查询结果')
    }

    server.setView({
      doc,
      states: { [id]: { state: 'running', action: 'run', version: 'task', startedAt: Date.now() } },
    })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !!node(host, id).querySelector('.canvas-live') && !notice(),
      () => node(host, id).textContent ?? '',
    )

    const completed = structuredClone(doc)
    const card = completed.nodes.find((n) => n.id === id)
    if (card?.type !== 'generate') throw new Error('缺少生成卡')
    card.versions[0]!.path = 'generated/video.mp4'
    server.setView({ doc: completed, states: { [id]: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !node(host, id).querySelector('.canvas-slot'),
      () => node(host, id).textContent ?? '',
    )
    expect(notice()).toBeNull()
    expect(server.runs).toHaveLength(0)
    expect(server.retrievals).toHaveLength(0)
  })

  test('两张参考图不转换为首尾帧；互斥入口禁用并说明，断开参考后恢复', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'add_file', ref: '$b', path: 'b.png' },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'connect', from: '$b', to: '$v', role: 'reference' },
    ])
    await select(host, refs.$v!)
    const bar = host.querySelector('.canvas-bar')!
    expect(bar.textContent).toContain('5 秒')
    expect(bar.textContent).not.toContain('参考')
    expect(bar.textContent).not.toContain('首尾帧')
    const button = (label: string) =>
      host.querySelector<HTMLButtonElement>(`.canvas-inputs [aria-label="${label}"]`)!
    expect(button('首帧').disabled).toBe(true)
    expect(button('尾帧').disabled).toBe(true)
    expect(button('首帧').dataset.tip).toBeTruthy()
    expect(server.doc().edges.map((e) => e.role)).toEqual(['reference', 'reference'])
    expect(server.ops).toEqual([])
    for (const remaining of [1, 0]) {
      button('断开').click()
      await waitFor(
        () => host.querySelectorAll('.canvas-input-remove').length === remaining,
        () => host.innerHTML,
      )
    }
    expect(button('首帧').disabled).toBe(false)
    button('首帧').click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick-list button'),
      () => '',
    )
    document.querySelector<HTMLButtonElement>('.canvas-pick-list button')!.click()
    await waitFor(
      () => button('添加素材').disabled,
      () => JSON.stringify(server.ops),
    )
    expect(button('添加素材').dataset.tip).toBeTruthy()
    expect(button('尾帧').disabled).toBe(false)
  })

  test.each([
    ['仅首帧', ['image_to_video'], false, ['首帧']],
    ['首尾帧', ['first_last_frame'], false, ['首帧', '尾帧']],
    ['允许单尾帧', ['image_to_video', 'first_last_frame'], true, ['首帧', '尾帧']],
    ['单尾帧约束不能替代缺少的帧操作', ['image_to_video'], true, ['首帧']],
    ['仅参考', ['reference_to_video'], false, ['添加素材']],
    ['无素材', ['text_to_video'], false, []],
  ] as const)(
    '按当前型号能力显示素材入口：%s',
    async (label, operations, lastFrameAlone, shown) => {
      const { host, refs } = await mount(
        CARD,
        {},
        { ...MODELS, media: [{ ...MODELS.media[0], label, operations, lastFrameAlone }] },
      )
      await select(host, refs.$v!)
      expect(
        [...host.querySelectorAll('.canvas-inputs button')].map((b) =>
          b.getAttribute('aria-label'),
        ),
      ).toEqual([...shown])
      expect(!!host.querySelector('.canvas-inputs')).toBe(shown.length > 0)
      expect(host.querySelector('.canvas-bar .model')?.textContent).toBe(label)
    },
  )

  test('型号允许首帧与参考图并用时，普通加号仍连接参考图，既有首帧不变', async () => {
    const { host, refs, server } = await mount(
      [
        ...CARD,
        { op: 'add_file', ref: '$b', path: 'b.png', name: '参考人物' },
        { op: 'connect', from: '$a', to: '$v', role: 'first_frame' },
      ],
      {},
      { ...MODELS, media: [{ ...MODELS.media[0], framesWithReferences: true }] },
    )
    await select(host, refs.$v!)
    const add = host.querySelector<HTMLButtonElement>('.canvas-inputs [aria-label="添加素材"]')!
    expect(add.disabled).toBe(false)
    add.click()
    const choice = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.canvas-pick-list button')].find(
        (b) => b.textContent === '参考人物',
      )
    await waitFor(
      () => !!choice(),
      () => '',
    )
    choice()!.click()
    await waitFor(
      () => host.querySelectorAll('.canvas-input-remove').length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().edges.map((e) => [e.from, e.role])).toEqual([
      [refs.$a!, 'first_frame'],
      [refs.$b!, 'reference'],
    ])
  })

  test('换至不接受素材的型号后，仅保留已填素材；原连线和引用可查看、可移除', async () => {
    const { host, refs, server } = await mount(
      [...CARD, { op: 'connect', from: '$a', to: '$v', role: 'first_frame' }],
      {},
      {
        ...MODELS,
        media: [
          ...MODELS.media,
          {
            ...MODELS.media[0],
            id: 'text-video',
            label: '纯文本视频',
            operations: ['text_to_video'],
          },
        ],
      },
    )
    await select(host, refs.$v!)
    host.querySelector<HTMLButtonElement>('[aria-label="引用素材"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick-list button'),
      () => '',
    )
    document.querySelector<HTMLButtonElement>('.canvas-pick-list button')!.click()
    await waitFor(
      () => !!host.querySelector('.canvas-prompt .canvas-chip'),
      () => host.innerHTML,
    )
    host.querySelector<HTMLButtonElement>('.canvas-bar .model')!.click()
    ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
      .find((b) => b.textContent === '纯文本视频')!
      .click()
    await waitFor(
      () => host.querySelector('.canvas-bar .model')?.textContent === '纯文本视频',
      () => host.innerHTML,
    )
    expect(host.querySelectorAll('.canvas-inputs .canvas-input')).toHaveLength(1)
    expect(host.querySelector('[aria-label="查看首帧"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="引用素材"]')).not.toBeNull()
    expect(host.querySelector('.canvas-prompt .canvas-chip')?.textContent).toBe('小满')
    expect(server.doc().edges.map((e) => e.role)).toEqual(['first_frame'])
    host.querySelector<HTMLButtonElement>('[aria-label="断开"]')!.click()
    await waitFor(
      () => !host.querySelector('.canvas-inputs'),
      () => host.innerHTML,
    )
    expect(server.doc().edges).toHaveLength(0)
  })

  test('参数合并为一个按钮：面板分节，点选即提交且不关闭；按 Esc 或再次点击按钮时关闭', async () => {
    const { host, server, refs } = await mount(CARD)
    await select(host, refs.$v!)
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')
    const panel = () => document.querySelector('.canvas-params-panel')
    await waitFor(
      () => chip()?.textContent === '自动宽高比 · 1080P · 5 秒',
      () => host.querySelector('.canvas-bar')?.textContent ?? '',
    )
    chip()!.click()
    await waitFor(
      () => !!panel(),
      () => '',
    )
    // Esc 只关闭参数面板，生成面板与选中状态保留。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await waitFor(
      () => !panel(),
      () => '',
    )
    expect(host.querySelector('.canvas-panel')).not.toBeNull()
    chip()!.click()
    await waitFor(
      () => !!panel(),
      () => '',
    )
    expect(
      [...panel()!.querySelectorAll('.canvas-params-title')].map((t) => t.textContent),
    ).toEqual(['宽高比', '分辨率', '时长'])
    const cells = (i: number) => [
      ...[...panel()!.querySelectorAll('.canvas-params-section')][i]!.querySelectorAll<HTMLElement>(
        '.canvas-seg > button',
      ),
    ]
    // 宽高比选项上绘制图形：自动为带角标的方框，比例值按比例绘制；分辨率不绘制。
    expect(cells(0).map((b) => b.textContent)).toEqual(['自动', '16:9', '9:16'])
    expect(cells(0)[0]!.querySelector('.canvas-shape-auto')).not.toBeNull()
    expect(cells(0)[1]!.querySelector<HTMLElement>('.canvas-shape')!.style.width).toBe('14px')
    expect(cells(0)[2]!.querySelector<HTMLElement>('.canvas-shape')!.style.height).toBe('14px')
    expect(cells(1).map((b) => b.textContent)).toEqual(['1080P', '720P'])
    expect(cells(1)[0]!.getAttribute('aria-checked')).toBe('true')
    expect(cells(1)[0]!.querySelector('.canvas-shape, .canvas-shape-auto')).toBeNull()
    cells(1)[1]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$v!, params: { resolution: '720P' } }])
    await waitFor(
      () => chip()?.textContent === '自动宽高比 · 720P · 5 秒',
      () => chip()?.textContent ?? '',
    )
    // 面板不关闭；再次点击按钮时关闭。
    expect(panel()).not.toBeNull()
    chip()!.click()
    await waitFor(
      () => !panel(),
      () => '',
    )
  })

  /** 渠道视频型号的时长参数，与服务端为渠道型号下发的形状相同：min 至 max 秒，第一项为默认值。 */
  const channelSeconds = (min: number, max: number) => {
    const values = Array.from({ length: max - min + 1 }, (_, i) => String(min + i))
    return {
      name: 'seconds',
      label: '时长',
      type: 'enum',
      values,
      valueLabels: Object.fromEntries(values.map((v) => [v, `${v}秒`])),
      default: values[0],
      description:
        min === max ? `固定 ${min} 秒，使用字符串 "${min}"` : `${min}–${max} 秒整数，使用字符串`,
    }
  }

  test.each([
    { id: 'video-a', min: '5', defaultSeconds: '5' },
    { id: 'video-b', min: '4', defaultSeconds: '4' },
  ])('隐藏固定参数，时长按型号规格提交：$id', async ({ id, min, defaultSeconds }) => {
    const resolution = {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: ['720p'],
      default: '720p',
      description: '固定 720p',
    }
    const catalog = {
      ...MODELS,
      media: [
        {
          provider: 'relay',
          id,
          kind: 'openai_videos',
          output: 'video',
          label: id,
          operations: ['text_to_video', 'reference_to_video', 'video_to_video'],
          isDefault: true,
          known: true,
          maxAudios: 10,
          params: [
            channelSeconds(Number(min), 30),
            {
              name: 'aspect_ratio',
              label: '画幅',
              type: 'string',
              shapes: [
                { ratio: '16:9', value: '16:9' },
                { ratio: '9:16', value: '9:16' },
                { ratio: '1:1', value: '1:1' },
              ],
              default: '16:9',
              description: '支持 16:9、9:16、1:1',
            },
            resolution,
          ],
        },
      ],
    }
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'video', prompt: '镜头缓慢推进' }],
      {},
      catalog,
    )
    await select(host, refs.$g!)
    const chip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    expect(host.querySelector('.canvas-bar .mode-chip.model')?.textContent).toContain(id)
    chip.click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => host.textContent ?? '',
    )
    const panel = document.querySelector('.canvas-params-panel')!
    const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map((b) => b.textContent)).toEqual(['−', '+', '16:9', '9:16', '1:1'])
    expect([...panel.querySelectorAll('.canvas-params-title')].map((el) => el.textContent)).toEqual(
      ['时长', '宽高比'],
    )
    expect(panel.textContent).not.toContain(resolution.default)
    expect(panel.querySelector('.canvas-param-description')).toBeNull()
    const duration = panel.querySelector<HTMLInputElement>('input[aria-label="时长"]')
    expect([duration!.min, duration!.max, duration!.step, duration!.value]).toEqual([
      min,
      '30',
      '1',
      defaultSeconds,
    ])
    for (const seconds of ['15', '30', min, '15']) {
      duration!.value = seconds
      duration!.dispatchEvent(new Event('change', { bubbles: true }))
      await waitFor(
        () => {
          const node = server.doc().nodes[0]
          return node?.type === 'generate' && (node.params.seconds ?? defaultSeconds) === seconds
        },
        () => JSON.stringify(server.ops),
      )
      expect(chip.textContent).toBe(`${seconds} 秒 · 16:9`)
    }
    buttons.find((b) => b.textContent === '9:16')!.click()
    await waitFor(
      () => {
        const node = server.doc().nodes[0]
        return node?.type === 'generate' && node.params.aspect_ratio === '9:16'
      },
      () => JSON.stringify(server.ops),
    )
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    const node = server.doc().nodes[0]
    expect(node?.type === 'generate' && node.params).toEqual({
      seconds: '15',
      aspect_ratio: '9:16',
    })
    expect(server.runs[0]?.nodeId).toBe(refs.$g!)
  })

  test.each([
    { min: '5', max: '30', portrait: '720x1280' },
    { min: '4', max: '30', portrait: '720x1280' },
    { min: '30', max: '30', portrait: '720x1280' },
  ])(
    '按尺寸给出画幅的型号隐藏固定清晰度，按型号保存时长与横竖屏：%j',
    async ({ min, max, portrait }) => {
      const id = `video-${min}`
      const size = {
        name: 'size',
        label: '尺寸',
        type: 'string',
        shapes: [
          { ratio: '16:9', tier: '720P', value: '1280x720' },
          { ratio: '9:16', tier: '720P', value: '720x1280' },
        ],
        default: '1280x720',
        description: '宽x高，可选 1280x720、720x1280',
      }
      const catalog = {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            id,
            label: id,
            params: [channelSeconds(Number(min), Number(max)), size],
          },
        ],
      }
      const { host, server, refs } = await mount(
        [
          {
            op: 'add_generate',
            ref: '$g',
            output: 'video',
            params: {},
          },
        ],
        {},
        catalog,
      )
      await select(host, refs.$g!)
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!.click()
      const input = () => document.querySelector<HTMLInputElement>('input[aria-label="时长"]')!
      if (min === max) expect(input()).toBeNull()
      else expect([input().min, input().max, input().value]).toEqual([min, max, min])
      expect(
        [...document.querySelectorAll('.canvas-params-title')].map((el) => el.textContent),
      ).toEqual(min === max ? ['宽高比'] : ['时长', '宽高比'])
      expect(document.querySelector('.canvas-params-panel')?.textContent).not.toMatch(/720P|480P/)
      expect(host.querySelector('.canvas-bar .mode-chip.model')?.textContent).toContain(id)
      const ratio = [
        ...document.querySelectorAll<HTMLButtonElement>('.canvas-params-panel button'),
      ].find((b) => b.textContent === '9:16')!
      ratio.click()
      await waitFor(
        () => {
          const node = server.doc().nodes[0]
          return node?.type === 'generate' && node.params.size === portrait
        },
        () => JSON.stringify(server.ops),
      )
      expect(document.querySelector('.canvas-param-notice')).toBeNull()
      if (min === max) {
        expect(server.doc().nodes[0]).toMatchObject({ params: { size: portrait } })
        expect(server.doc().nodes[0]).not.toHaveProperty('params.seconds')
        return
      }
      input().value = '99'
      input().dispatchEvent(new Event('change', { bubbles: true }))
      expect(input().value).toBe(max)
      await waitFor(
        () => {
          const node = server.doc().nodes[0]
          return node?.type === 'generate' && node.params.seconds === max
        },
        () => JSON.stringify(server.ops),
      )
      document
        .querySelector<HTMLButtonElement>('.canvas-stepper button[aria-label="减少"]')!
        .click()
      await waitFor(
        () => input().value === String(Number(max) - 1),
        () => JSON.stringify(server.ops),
      )
      expect(server.doc().nodes[0]).toMatchObject({
        params: { seconds: String(Number(max) - 1), size: portrait },
      })
    },
  )

  test('固定 30 秒与 720P 不显示，底栏与面板只保留可选宽高比', async () => {
    const { host, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'video' }],
      {},
      {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            params: [
              { name: 'seconds', label: '时长', type: 'enum', values: ['30'], default: '30' },
              {
                name: 'size',
                label: '尺寸',
                type: 'string',
                default: '1280x720',
                shapes: [
                  { ratio: '16:9', tier: '720P', value: '1280x720' },
                  { ratio: '9:16', tier: '720P', value: '720x1280' },
                ],
              },
            ],
          },
        ],
      },
    )
    await select(host, refs.$g!)
    const chip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    expect(chip.textContent).toBe('16:9')
    chip.click()
    expect(
      [...document.querySelectorAll('.canvas-params-title')].map((el) => el.textContent),
    ).toEqual(['宽高比'])
    expect(
      [...document.querySelectorAll('.canvas-params-panel button')].map((el) => el.textContent),
    ).toEqual(['16:9', '9:16'])
  })

  test.each([
    ['分轨', '分轨要求（可不填）'],
    ['翻配', false],
    ['仅声明链接', undefined],
  ] as const)('素材栏中添加、替换、移除源链接，不改写提示词：%s', async (label, sourcePrompt) => {
    const source = 'https://example.com/path/%E9%9F%B3%E8%BD%A8?clip=2&v=3'
    const required = sourcePrompt !== undefined
    const prompt = required ? 'https://example.com/not-a-source' : ''
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'video', prompt, params: { note: source } }],
      {},
      {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            label,
            operations: ['text_to_video'],
            maxImages: 0,
            maxVideos: 0,
            maxAudios: 0,
            params: [
              { name: 'note', type: 'string', label: '描述' },
              {
                name: 'inputUrl',
                type: 'string',
                inputUrl: true,
                label: '源链接',
                pattern: '^https://',
                sourcePrompt,
              },
            ],
          },
        ],
      },
    )
    const send = () => host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    const button = (label: string) =>
      host.querySelector<HTMLButtonElement>(`.canvas-inputs [aria-label="${label}"]`)
    await select(host, refs.$g!)
    expect(send().disabled).toBe(true)
    expect(!!host.querySelector('.canvas-prompt')).toBe(sourcePrompt !== false)
    if (typeof sourcePrompt === 'string')
      expect(host.querySelector('.canvas-prompt')?.getAttribute('data-placeholder')).toBe(
        sourcePrompt,
      )
    expect(host.querySelector('[aria-label="引用素材"]')).toBeNull()
    const chip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    chip.click()
    expect(
      [...document.querySelectorAll('.canvas-params-title')].map((el) => el.textContent),
    ).toEqual(['描述'])
    chip.click()
    const next = `${source}&take=2`
    for (const [action, before, value] of [
      ['添加素材', '', source],
      ['替换源链接', source, next],
    ] as const) {
      button(action)!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-pick input[type="url"]'),
        () => '',
      )
      const field = document.querySelector<HTMLInputElement>('.canvas-pick input[type="url"]')!
      expect(field.value).toBe(before)
      expect(
        document.querySelector(
          '.canvas-pick input[type="file"], .canvas-pick-list, .canvas-pick-upload',
        ),
      ).toBeNull()
      const confirm = document.querySelector<HTMLButtonElement>(
        '.canvas-pick button[type="submit"]',
      )!
      if (!before) {
        field.value = 'http://example.com/invalid'
        confirm.click()
        expect(field.validity.customError).toBe(true)
        expect(send().disabled).toBe(true)
        expect(server.ops).toHaveLength(0)
      }
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
      confirm.click()
      await waitFor(
        () => button('替换源链接')?.dataset.tip === value,
        () => JSON.stringify(server.ops),
      )
      expect(server.doc().nodes[0]).toMatchObject({
        prompt,
        params: { note: source, inputUrl: value },
      })
      expect(send().disabled).toBe(false)
    }
    send().click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    button('移除源链接')!.click()
    await waitFor(
      () => !!button('添加素材'),
      () => JSON.stringify(server.ops),
    )
    expect(send().disabled).toBe(true)
    expect(server.doc().nodes).toHaveLength(1)
    expect(server.doc().edges).toHaveLength(0)
    expect(server.doc().nodes[0]).toMatchObject({ prompt })
    const card = server.doc().nodes[0]!
    expect(card.type === 'generate' && card.params).toEqual({ note: source })
  })

  test('云端视频的报价与提交均使用面板档位，选择默认分辨率后仍保留该值', async () => {
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'video', prompt: '湖面', params: { seconds: 45 } }],
      {},
      {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            kind: 'qywork_videos',
            params: [
              { name: 'seconds', label: '时长', type: 'integer', min: 5, max: 45, default: 5 },
              {
                name: 'ratio',
                label: '画幅',
                type: 'enum',
                values: ['16:9', '9:16'],
                default: '16:9',
              },
              {
                name: 'resolution',
                label: '分辨率',
                type: 'enum',
                values: ['480p', '1080p'],
                default: '480p',
              },
            ],
          },
        ],
      },
    )
    await select(host, refs.$g!)
    await waitFor(
      () => server.quotes > 0,
      () => host.textContent ?? '',
    )
    const params = { seconds: 45, resolution: '480p', ratio: '16:9' }
    expect(server.quoteParams).toEqual(params)
    const chip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    expect(chip.textContent).toContain('480p')
    chip.click()
    const choice = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.canvas-params-panel button')].find(
        (b) => b.textContent === '480p',
      )
    await waitFor(
      () => !!choice(),
      () => host.textContent ?? '',
    )
    choice()!.click()
    await waitFor(
      () => server.ops.length > 0,
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().nodes[0]).toMatchObject({ params: { resolution: '480p' } })
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length > 0,
      () => JSON.stringify(server.runs),
    )
    expect(server.doc().nodes[0]).toMatchObject({ params })
  })

  test('所有参数固定时不显示参数入口，已有固定参数仍用于提交', async () => {
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$g',
          output: 'video',
          prompt: '镜头推进',
          params: { seconds: '30', resolution: '720p' },
        },
      ],
      {},
      {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            params: [
              { name: 'seconds', label: '时长', type: 'enum', values: ['30'], default: '30' },
              {
                name: 'resolution',
                label: '分辨率',
                type: 'enum',
                values: ['720p'],
                default: '720p',
              },
            ],
          },
        ],
      },
    )
    await select(host, refs.$g!)
    expect(host.querySelector('.canvas-bar .mode-chip.params')).toBeNull()
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    expect(server.doc().nodes[0]).toMatchObject({ params: { seconds: '30', resolution: '720p' } })
  })

  test('语音合成菜单只列型号，音色设计与声音克隆切换参数，已选型号仍是同一个', async () => {
    const audio = {
      ...MODELS.media[0],
      provider: '@environment',
      id: 'speech',
      output: 'audio',
      label: 'Qwen3-TTS',
      onDevice: true,
      operations: ['speech'],
      maxAudios: 1,
      params: [
        {
          name: 'mode',
          type: 'enum',
          label: '模式',
          values: ['design', 'clone'],
          valueLabels: { design: '音色设计', clone: '声音克隆' },
          default: 'design',
        },
        {
          name: 'instruct',
          type: 'string',
          label: '音色描述',
          rules: [{ when: { params: { mode: ['clone'] } }, available: false }],
        },
        {
          name: 'ref_text',
          type: 'string',
          label: '参考文本',
          rules: [{ when: { params: { mode: ['design'] } }, available: false }],
        },
      ],
    }
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$g',
          output: 'audio',
          provider: audio.provider,
          model: audio.id,
        },
      ],
      {},
      { ...MODELS, media: [audio] },
    )
    await select(host, refs.$g!)
    expect(host.querySelector('.canvas-price')?.textContent).toBe('本机运行')
    host.querySelector<HTMLButtonElement>('.mode-chip.model')!.click()
    expect(document.querySelector('.canvas-bar-menu')?.textContent).toBe('Qwen3-TTS')
    document.querySelector<HTMLButtonElement>('.canvas-bar-menu button')!.click()
    host.querySelector<HTMLButtonElement>('.mode-chip.params')!.click()
    expect(document.querySelector('[aria-label="音色描述"]')).not.toBeNull()
    expect(document.querySelector('[aria-label="参考文本"]')).toBeNull()
    const clone = [
      ...document.querySelectorAll<HTMLButtonElement>('.canvas-params-panel button'),
    ].find((b) => b.textContent === '声音克隆')!
    clone.click()
    await waitFor(
      () => !!document.querySelector('[aria-label="参考文本"]'),
      () => JSON.stringify(server.ops),
    )
    expect(document.querySelector('[aria-label="音色描述"]')).toBeNull()
    expect(server.doc().nodes[0]).toMatchObject({
      provider: audio.provider,
      model: audio.id,
      params: { mode: 'clone' },
    })
  })

  test('语速按 0.1 调整，音色展示名称且保存原始编号', async () => {
    const voices = {
      'longanhuan_v3.1': ['龙安欢', '女声 · 多语种 / 方言'],
      'Emily_v3.1': ['Emily', '女声 · 英文 · 英式女声'],
      'Eric_v3.1': ['Eric', '男声 · 英文 · 英式男声'],
      'Luca_v3.1': ['Luca', '男声 · 英文 · 英式男声'],
    }
    const params = [
      {
        name: 'voice',
        label: '音色',
        type: 'string',
        presets: Object.keys(voices),
        valueLabels: Object.fromEntries(Object.entries(voices).map(([k, [label]]) => [k, label])),
        valueDescriptions: Object.fromEntries(Object.entries(voices).map(([k, [, d]]) => [k, d])),
        default: 'longanhuan_v3.1',
        description: '3.1 系统音色，区分大小写',
      },
      {
        name: 'rate',
        label: '语速',
        type: 'number',
        min: 0.5,
        max: 2,
        default: 1,
        description: '语速倍数',
      },
    ]
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'audio' }],
      {},
      {
        ...MODELS,
        media: [{ ...MODELS.media[0], id: 'qwen-audio-3.1-tts-flash', output: 'audio', params }],
      },
    )
    await select(host, refs.$g!)
    host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!.click()
    const rate = document.querySelector<HTMLInputElement>('input[aria-label="语速"]')!
    rate.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="增加"]')!.click()
    await waitFor(
      () => rate.value === '1.1',
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().nodes[0]).toMatchObject({ params: { rate: 1.1 } })
    document.querySelector<HTMLButtonElement>('button[aria-label="音色"]')!.click()
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索音色"]')!
    search.value = '英式男声'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    const options = [...document.querySelectorAll<HTMLButtonElement>('[data-param-option]')]
    expect(options).toHaveLength(2)
    expect(options[0]?.textContent).toBe('Eric')
    expect(options[0]?.dataset.tip).toContain('Eric_v3.1')
    options[0]!.click()
    await waitFor(
      () => document.querySelector('button[aria-label="音色"]')?.textContent === 'Eric',
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().nodes[0]).toMatchObject({ params: { voice: 'Eric_v3.1', rate: 1.1 } })
    expect(document.querySelector('.canvas-param-picker')).toBeNull()
    expect(document.querySelector('.canvas-params-panel')).not.toBeNull()
  })

  test('选择 16:9、4K、最高质量、四张后，生成使用全部选择', async () => {
    const catalog = {
      ...MODELS,
      media: [
        {
          provider: 'test',
          id: 'gpt-image-2.5-sunburst',
          kind: 'openai_images',
          output: 'image',
          label: 'GPT Image 2.5 Sunburst',
          operations: ['generate', 'edit'],
          isDefault: true,
          known: true,
          params: [
            {
              name: 'size',
              label: '尺寸',
              type: 'string',
              default: 'auto',
              shapes: [
                { value: 'auto' },
                { ratio: '16:9', tier: '1K', value: '1360x768' },
                { ratio: '16:9', tier: '4K', value: '3840x2160' },
              ],
            },
            {
              name: 'quality',
              label: '生成质量',
              type: 'enum',
              default: 'auto',
              values: ['auto', 'max'],
              valueLabels: { auto: '自动', max: '最高' },
            },
            { name: 'n', label: '张数', type: 'integer', min: 1, max: 10, default: 1 },
          ],
        },
      ],
    }
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'image', prompt: '海报' }],
      {},
      catalog,
    )
    await select(host, refs.$g!)
    host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => '',
    )
    const values: [string, string, string | number][] = [
      ['16:9', 'size', '1360x768'],
      ['4K', 'size', '3840x2160'],
      ['最高', 'quality', 'max'],
      ['4', 'n', 4],
    ]
    for (const [label, key, value] of values) {
      if (key === 'n')
        document
          .querySelector<HTMLButtonElement>('button.canvas-param-trigger[aria-label="张数"]')!
          .click()
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>(
          '.canvas-params-panel button, .canvas-param-picker [data-param-option]',
        ),
      ].find((b) => b.textContent === label)!
      button.click()
      await waitFor(
        () => {
          const n = server.doc().nodes.find((n) => n.id === refs.$g)
          return (
            n?.type === 'generate' &&
            n.params[key] === value &&
            (key === 'n' || button.getAttribute('aria-checked') === 'true')
          )
        },
        () => JSON.stringify(server.ops),
      )
    }
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    const n = server.doc().nodes.find((n) => n.id === refs.$g)
    expect(n?.type === 'generate' && n.params).toEqual({ size: '3840x2160', quality: 'max', n: 4 })
    expect(server.runs[0]?.nodeId).toBe(refs.$g!)
    expect(server.runs[0]?.ops).toEqual([])
  })

  test('质量的中文选项发送原生值；更多设置默认不发送，恢复默认后清除，切换模型时保留选择', async () => {
    const catalog = {
      ...MODELS,
      media: [
        {
          provider: 'test',
          id: 'gpt-image-2.5-sunburst',
          kind: 'openai_images',
          output: 'image',
          label: 'GPT Image 2.5 Sunburst',
          operations: ['generate', 'edit'],
          isDefault: true,
          known: true,
          params: [
            {
              name: 'quality',
              label: '生成质量',
              type: 'enum',
              values: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
              valueLabels: { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' },
              default: 'auto',
            },
            {
              name: 'output_format',
              label: '输出格式',
              type: 'enum',
              values: ['png', 'jpeg', 'webp'],
              default: 'png',
              advanced: true,
            },
            {
              name: 'background',
              label: '背景',
              type: 'enum',
              values: ['transparent', 'opaque', 'auto'],
              valueLabels: { transparent: '透明', opaque: '不透明', auto: '自动' },
              default: 'auto',
              advanced: true,
            },
          ],
        },
        {
          provider: 'test',
          id: 'qwen-image-3.0',
          kind: 'dashscope_images',
          output: 'image',
          label: 'Qwen Image 3.0',
          operations: ['generate', 'edit'],
          isDefault: false,
          known: true,
          params: [
            {
              name: 'seed',
              label: '随机种子',
              type: 'integer',
              min: 0,
              max: 2147483647,
              advanced: true,
            },
            {
              name: 'negative_prompt',
              label: '排除内容',
              type: 'string',
              maxLength: 500,
              advanced: true,
            },
          ],
        },
      ],
    }
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$i', output: 'image', prompt: '猫' }],
      {},
      catalog,
    )
    await select(host, refs.$i!)
    const paramsButton = () =>
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    await waitFor(
      () => !!paramsButton(),
      () => host.textContent ?? '',
    )
    paramsButton().click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => '',
    )
    const choice = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.canvas-params-panel button')].find(
        (b) => b.textContent === text,
      )!
    const advanced = () => document.querySelector<HTMLDetailsElement>('.canvas-params-advanced')!
    const openPanel = document.querySelector<HTMLElement>('.canvas-params-panel')!
    const canvasStyle = host.querySelector<HTMLElement>('.canvas-stage')!.style.cssText
    expect(advanced().open).toBe(false)
    advanced().open = true
    expect(advanced().querySelector('summary')?.textContent).toBe('更多设置')
    const format = document.querySelector<HTMLSelectElement>('select[aria-label="输出格式"]')!
    expect(format.selectedOptions[0]!.textContent).toBe('默认（PNG）')
    expect(server.ops).toHaveLength(0)
    const background = () => document.querySelector<HTMLSelectElement>('select[aria-label="背景"]')!
    const backgroundControl = background()
    backgroundControl.focus()
    background().value = JSON.stringify('opaque')
    background().dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () =>
        (server.doc().nodes[0] as { params: Record<string, unknown> }).params.background ===
        'opaque',
      () => '',
    )
    expect(background() === backgroundControl).toBe(true)
    expect(document.activeElement === backgroundControl).toBe(true)
    expect(document.querySelector('.canvas-params-panel') === openPanel).toBe(true)
    expect(advanced().open).toBe(true)
    expect(host.querySelector<HTMLElement>('.canvas-stage')!.style.cssText).toBe(canvasStyle)
    const store = await import('../../lib/store/index.ts')
    const beforeRead = server.reads
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => server.reads > beforeRead,
      () => '',
    )
    expect(background() === backgroundControl).toBe(true)
    expect(document.activeElement === backgroundControl).toBe(true)
    expect(document.querySelector('[aria-label^="重置"]')).toBeNull()
    background().value = ''
    background().dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () =>
        (server.doc().nodes[0] as { params: Record<string, unknown> }).params.background ===
        undefined,
      () => '',
    )
    const qualityControl = choice('最高')
    qualityControl.focus()
    qualityControl.click()
    await waitFor(
      () => paramsButton().textContent?.includes('生成质量最高') === true,
      () => paramsButton().textContent ?? '',
    )
    expect(choice('最高') === qualityControl).toBe(true)
    expect(document.activeElement === qualityControl).toBe(true)
    choice('自动').click()
    await waitFor(
      () =>
        (server.doc().nodes[0] as { params: Record<string, unknown> }).params.quality === undefined,
      () => '',
    )
    choice('最高').click()
    await waitFor(
      () => paramsButton().textContent?.includes('生成质量最高') === true,
      () => paramsButton().textContent ?? '',
    )
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    const switchTo = async (label: string) => {
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-bar-menu'),
        () => '',
      )
      ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
        .find((b) => b.textContent === label)!
        .click()
      await waitFor(
        () => host.querySelector('.canvas-bar .mode-chip.model')?.textContent === label,
        () => host.textContent ?? '',
      )
    }
    await switchTo('Qwen Image 3.0')
    expect(paramsButton().textContent).not.toContain('生成质量')
    paramsButton().click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => '',
    )
    expect(document.querySelector('.canvas-params-panel')?.textContent).not.toContain('生成质量')
    document.querySelector<HTMLDetailsElement>('.canvas-params-advanced')!.open = true
    const seed = document.querySelector<HTMLInputElement>('input[aria-label="随机种子"]')!
    seed.value = '12345'
    seed.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () => (server.doc().nodes[0] as { params: Record<string, unknown> }).params.seed === 12345,
      () => '',
    )
    const negative = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="排除内容"]')!
    negative.value = '文字、水印'
    negative.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () =>
        (server.doc().nodes[0] as { params: Record<string, unknown> }).params.negative_prompt ===
        '文字、水印',
      () => '',
    )
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await switchTo('GPT Image 2.5 Sunburst')
    expect(paramsButton().textContent).toContain('生成质量最高')
    // 卡片保留全部选择；GPT 不接受随机种子与排除内容，参数按钮与发送都按 GPT 的参数过滤。
    const kept = { quality: 'max', seed: 12345, negative_prompt: '文字、水印' }
    expect((server.doc().nodes[0] as { params: Record<string, unknown> }).params).toEqual(kept)
    await switchTo('Qwen Image 3.0')
    expect(paramsButton().textContent).not.toContain('生成质量')
    expect((server.doc().nodes[0] as { params: Record<string, unknown> }).params).toEqual(kept)
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  test('同一张卡往返切换型号，隐藏的提示词在切回时恢复', async () => {
    const normal = MODELS.media[0]!
    const linked = {
      ...normal,
      id: 'link-only',
      label: '链接翻配',
      isDefault: false,
      params: [
        { name: 'source', label: '源链接', type: 'string', inputUrl: true, sourcePrompt: false },
      ],
    }
    const prompt = '镜头缓慢拉远'
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$g',
          output: 'video',
          provider: normal.provider,
          model: normal.id,
          prompt,
        },
      ],
      {},
      { ...MODELS, media: [normal, linked] },
    )
    await select(host, refs.$g!)
    for (const model of [linked, normal, linked, normal]) {
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!.click()
      const item = () =>
        [...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')].find(
          (b) => b.textContent === model.label,
        )
      await waitFor(
        () => !!item(),
        () => host.textContent ?? '',
      )
      item()!.click()
      await waitFor(
        () => host.querySelector('.canvas-bar .mode-chip.model')?.textContent === model.label,
        () => host.textContent ?? '',
      )
      expect(host.querySelector('.canvas-prompt')?.textContent).toBe(
        model === linked ? undefined : prompt,
      )
      expect(server.doc().nodes[0]).toMatchObject({ model: model.id, prompt })
    }
  })

  test('视频卡切换模型：两个模型都接受的时长与宽高比随之继承，新模型不接受的分辨率按其缺省值', async () => {
    const seedance = {
      provider: 'relay',
      id: 'seedance-2.5',
      kind: 'openai_videos',
      output: 'video',
      label: 'Seedance 2.5',
      operations: ['text_to_video', 'image_to_video', 'reference_to_video'],
      isDefault: false,
      known: true,
      params: [
        {
          name: 'ratio',
          label: '宽高比',
          type: 'enum',
          values: ['16:9', '9:16', '1:1'],
          default: '9:16',
        },
        {
          name: 'resolution',
          label: '分辨率',
          type: 'enum',
          values: ['480p', '720p'],
          default: '480p',
        },
        { name: 'duration', label: '时长', type: 'integer', min: 4, max: 12, default: 8 },
      ],
    }
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$v',
          output: 'video',
          provider: 'qwen',
          model: 'wan3.0-video',
          params: { ratio: '16:9', resolution: '720P', duration: 4 },
        },
      ],
      {},
      { ...MODELS, media: [...MODELS.media, seedance] },
    )
    await select(host, refs.$v!)
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')
    await waitFor(
      () => chip()?.textContent?.includes('720P') === true,
      () => chip()?.textContent ?? '',
    )
    host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-bar-menu'),
      () => '',
    )
    ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
      .find((b) => b.textContent === 'Seedance 2.5')!
      .click()
    await waitFor(
      () => host.querySelector('.canvas-bar .mode-chip.model')?.textContent === 'Seedance 2.5',
      () => host.textContent ?? '',
    )
    expect(chip()?.textContent).toBe('16:9 · 480p · 4 秒')
    expect((server.doc().nodes[0] as { params: Record<string, unknown> }).params).toEqual({
      ratio: '16:9',
      resolution: '720P',
      duration: 4,
    })
  })

  /**
   * 原始失败形状：一个渠道的视频模型用 `size` 取像素尺寸（1280x720），另一个用 `aspect_ratio` 取「16:9」；
   * 从前者换到后者时卡片上没有 `aspect_ratio`，新模型按缺省的 9:16 生成。
   */
  test('视频卡切换模型：表示宽高比的参数不同时按对照表换算为同一宽高比', async () => {
    const video = (id: string, label: string, param: Record<string, unknown>) => ({
      provider: 'relay',
      id,
      kind: 'openai_videos',
      output: 'video',
      label,
      operations: ['text_to_video', 'reference_to_video'],
      isDefault: false,
      known: true,
      params: [param],
    })
    const bySize = video('sd-size', 'SD Size', {
      name: 'size',
      label: '尺寸',
      type: 'string',
      default: '720x1280',
      shapes: [
        { ratio: '16:9', tier: '720P', value: '1280x720' },
        { ratio: '9:16', tier: '720P', value: '720x1280' },
      ],
    })
    const byRatio = video('hc-ratio', 'HC Ratio', {
      name: 'aspect_ratio',
      label: '画幅',
      type: 'string',
      default: '9:16',
      shapes: [
        { ratio: '9:16', value: '9:16' },
        { ratio: '16:9', value: '16:9' },
      ],
    })
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$v',
          output: 'video',
          provider: 'relay',
          model: 'sd-size',
          params: { size: '1280x720' },
        },
      ],
      {},
      { ...MODELS, media: [...MODELS.media, bySize, byRatio] },
    )
    await select(host, refs.$v!)
    const params = () => (server.doc().nodes[0] as { params: Record<string, unknown> }).params
    const switchTo = async (label: string) => {
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-bar-menu'),
        () => '',
      )
      ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
        .find((b) => b.textContent === label)!
        .click()
      await waitFor(
        () => host.querySelector('.canvas-bar .mode-chip.model')?.textContent === label,
        () => host.textContent ?? '',
      )
    }
    await switchTo('HC Ratio')
    await waitFor(
      () => params().aspect_ratio === '16:9',
      () => JSON.stringify(params()),
    )
    expect(params()).toEqual({ size: '1280x720', aspect_ratio: '16:9' })
    // 换回时同样按宽高比换算；已是同一宽高比的取值不改动。
    await switchTo('SD Size')
    expect(params()).toEqual({ size: '1280x720', aspect_ratio: '16:9' })
  })

  /**
   * 原始失败形状：一个渠道的视频模型用 `seconds` 取字符串秒数（「28」），另一个用 `duration` 取整数；
   * 换模型后卡片上只有 `seconds`，新模型按缺省时长显示和生成。
   */
  test('视频卡切换模型：表示时长的参数名或取值类型不同时写入同一秒数', async () => {
    const video = (id: string, label: string, param: Record<string, unknown>) => ({
      provider: 'relay',
      id,
      kind: 'openai_videos',
      output: 'video',
      label,
      operations: ['text_to_video', 'reference_to_video'],
      isDefault: false,
      known: true,
      params: [param],
    })
    const seconds = Array.from({ length: 27 }, (_, i) => String(i + 4))
    const bySeconds = video('sd-seconds', 'SD Seconds', {
      name: 'seconds',
      label: '时长',
      type: 'string',
      default: '5',
      values: seconds,
    })
    const byDuration = video('hc-duration', 'HC Duration', {
      name: 'duration',
      label: '时长',
      type: 'integer',
      default: 5,
      min: 4,
      max: 30,
    })
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$v',
          output: 'video',
          provider: 'relay',
          model: 'sd-seconds',
          params: { seconds: '28' },
        },
        {
          op: 'add_generate',
          ref: '$w',
          output: 'video',
          provider: 'relay',
          model: 'hc-duration',
          params: { duration: 12 },
        },
      ],
      {},
      { ...MODELS, media: [...MODELS.media, bySeconds, byDuration] },
    )
    const params = (i: number) =>
      (server.doc().nodes[i] as { params: Record<string, unknown> }).params
    const switchTo = async (label: string) => {
      host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-bar-menu'),
        () => '',
      )
      ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
        .find((b) => b.textContent === label)!
        .click()
      await waitFor(
        () => host.querySelector('.canvas-bar .mode-chip.model')?.textContent === label,
        () => host.textContent ?? '',
      )
    }
    await select(host, refs.$v!)
    await switchTo('HC Duration')
    await waitFor(
      () => params(0).duration === 28,
      () => JSON.stringify(params(0)),
    )
    expect(params(0)).toEqual({ seconds: '28', duration: 28 })
    expect(host.querySelector('.canvas-bar')?.textContent).toContain('28 秒')
    // 反方向：整数时长换到字符串取值的模型，按其取值写入同一秒数。
    await select(host, refs.$w!)
    await switchTo('SD Seconds')
    await waitFor(
      () => params(1).seconds === '12',
      () => JSON.stringify(params(1)),
    )
    expect(params(1)).toEqual({ duration: 12, seconds: '12' })
  })

  /** 原始失败形状：在其他画布用过一次的已下架型号，出现在从未用过它的画布的菜单中。 */
  test('已下架的型号：当前画布有它的生成记录时列出并标出已下架，没有时不列出；默认型号下架时新卡发送界面上显示的型号', async () => {
    const video = MODELS.media[0]!
    const gone = { ...video, provider: 'relay', id: 'sx-2.5', label: 'SX-2.5', delisted: true }
    const usedGone = {
      ...video,
      provider: 'relay',
      id: 'sd-2.5',
      label: 'SD-2.5',
      isDefault: false,
      delisted: true,
    }
    const live = { ...video, provider: 'relay', id: 'video-b', label: '视频 B', isDefault: false }
    const catalog = {
      ...MODELS,
      media: [{ ...gone, isDefault: true }, usedGone, live, { ...video, isDefault: false }],
    }
    const { host, server, refs } = await mount(
      [
        {
          op: 'add_generate',
          ref: '$old',
          output: 'video',
          provider: 'relay',
          model: 'sx-2.5',
          x: 0,
          y: 0,
        },
        { op: 'add_generate', ref: '$new', output: 'video', prompt: '镜头推进', x: 600, y: 0 },
      ],
      {},
      catalog,
    )
    // 本画布的生成记录中只有 sd-2.5；sx-2.5 只是卡片选定的型号，没有生成记录。
    const doc = server.doc()
    const old = doc.nodes.find((n) => n.id === refs.$old)!
    if (old.type !== 'generate') throw new Error('不是生成卡')
    old.versions = [
      {
        id: 'v1',
        path: 'generated/a.mp4',
        made: { prompt: 'p', provider: 'relay', model: 'sd-2.5', params: {}, inputs: [], at: 't' },
      },
    ]
    old.current = 'v1'
    server.setView({ doc })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', (v) => v + 1)
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')
    const items = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')].map(
        (b) => b.textContent ?? '',
      )

    await select(host, refs.$old!)
    await waitFor(
      () => chip()?.textContent === 'SX-2.5（已下架）',
      () => chip()?.textContent ?? '',
    )
    await waitFor(
      () =>
        node(host, refs.$old!).querySelector('.canvas-node-title .model')?.textContent ===
        'SD-2.5（已下架）',
      () => node(host, refs.$old!).textContent ?? '',
    )
    chip()!.click()
    await waitFor(
      () => items().length > 0,
      () => '',
    )
    expect(items().some((t) => t.includes('SX-2.5'))).toBe(false)
    expect(items()).toContain('SD-2.5（已下架）')
    expect(items()).toContain('视频 B')
    chip()!.click()

    await select(host, refs.$new!)
    await waitFor(
      () => chip()?.textContent === '视频 B',
      () => chip()?.textContent ?? '',
    )
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    expect(server.runs[0]?.ops).toEqual([
      { op: 'update', id: refs.$new!, provider: 'relay', model: 'video-b' },
    ])
  })

  /**
   * 原始失败形状：没有默认对话模型时，设计稿卡显示第一个可用的对话模型，发送时却不写入卡片，服务端以「没有默认的对话模型」拒绝。
   * 已下架的对话模型不作为显示的模型。
   */
  test('设计稿卡：没有默认对话模型时发送界面上显示的模型，已下架的对话模型不作为显示的模型', async () => {
    const chat = (id: string, label: string, delisted?: true) => ({
      id,
      label,
      effortLevels: [],
      effort: null,
      currency: 'USD',
      vision: null,
      video: false,
      known: true,
      ...(delisted ? { delisted } : {}),
    })
    const catalog = {
      ...MODELS,
      providers: [
        { name: 'relay', models: [chat('chat-old', '旧模型', true), chat('chat-b', '对话 B')] },
      ],
    }
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$a', output: 'art', prompt: '首页', x: 0, y: 0 }],
      {},
      catalog,
    )
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')
    await select(host, refs.$a!)
    await waitFor(
      () => chip()?.textContent === '对话 B',
      () => chip()?.textContent ?? '',
    )
    host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    expect(server.runs[0]?.ops).toEqual([
      { op: 'update', id: refs.$a!, provider: 'relay', model: 'chat-b' },
    ])
  })

  test('时长加减：到达下限后再减为「自动」，不经过下限以下的值；从「自动」增加时回到下限', async () => {
    const { host, server, refs } = await mount(CARD)
    await select(host, refs.$v!)
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')
    await waitFor(
      () => !!chip(),
      () => '',
    )
    chip()!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-stepper'),
      () => '',
    )
    const shown = () => {
      const input = document.querySelector<HTMLInputElement>('.canvas-stepper > input')!
      return input.value ? `${input.value} 秒` : input.placeholder
    }
    const press = async (label: '减少' | '增加', expected: string) => {
      document
        .querySelector<HTMLButtonElement>(`.canvas-stepper button[aria-label="${label}"]`)!
        .click()
      await waitFor(
        () => shown() === expected,
        () => `${shown()} ≠ ${expected}`,
      )
    }
    for (const n of [4, 3, 2]) await press('减少', `${n} 秒`)
    await press('减少', '自动')
    await press('增加', '2 秒')
    const durations = server.ops.map((ops) => {
      const op = ops[0]
      return op?.op === 'update' ? op.params?.duration : undefined
    })
    expect(durations).toEqual([4, 3, 2, -1, 2])
  })

  test('尺寸按对照表拆分为宽高比与分辨率两节；没有取值时宽高比为自动、分辨率不选中；张数只显示数字', async () => {
    const { host, server, refs } = await mount([{ op: 'add_generate', ref: '$i', output: 'image' }])
    await select(host, refs.$i!)
    const chip = () => host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')
    await waitFor(
      () => chip()?.textContent === '自动宽高比 · 1 张',
      () => host.querySelector('.canvas-bar')?.textContent ?? '',
    )
    chip()!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => '',
    )
    const panel = document.querySelector('.canvas-params-panel')!
    expect([...panel.querySelectorAll('.canvas-params-title')].map((t) => t.textContent)).toEqual([
      '宽高比',
      '分辨率',
      '张数',
    ])
    const cells = (i: number) => [
      ...[...panel.querySelectorAll('.canvas-params-section')][i]!.querySelectorAll<HTMLElement>(
        '.canvas-seg > button',
      ),
    ]
    const checked = (i: number) =>
      cells(i)
        .filter((b) => b.getAttribute('aria-checked') === 'true')
        .map((b) => b.textContent)
    expect(cells(0).map((b) => b.textContent)).toEqual(['自动', '16:9', '1:1'])
    expect(cells(1).map((b) => b.textContent)).toEqual(['1K', '2K'])
    expect(cells(2).map((b) => b.textContent)).toEqual(['1', '2', '3', '4'])
    expect(checked(0)).toEqual(['自动'])
    expect(checked(1)).toEqual([])
    expect(panel.querySelector('input')).toBeNull()

    // 从「自动」选择档位：接口不接受档位简写，取该档位的 1:1。
    cells(1)[1]!.click()
    await waitFor(
      () => chip()?.textContent === '1:1 · 2K · 1 张',
      () => chip()?.textContent ?? '',
    )
    // 切换宽高比时保留档位；再选择自动即不发送尺寸。
    cells(0)[1]!.click()
    await waitFor(
      () => chip()?.textContent === '16:9 · 2K · 1 张',
      () => chip()?.textContent ?? '',
    )
    cells(0)[0]!.click()
    await waitFor(
      () => server.ops.length === 3,
      () => '',
    )
    // 尚无结果的卡片：框随所选宽高比改变形状、短边不变；1:1 与缺省框比例相同，不改变；重新选择自动时恢复缺省比例。
    expect(server.ops.map((ops) => ops[0])).toEqual([
      { op: 'update', id: refs.$i!, params: { size: '2048*2048' } },
      { op: 'update', id: refs.$i!, params: { size: '2720*1536' }, w: 300, h: 169 },
      { op: 'update', id: refs.$i!, params: {}, w: 169, h: 169 },
    ])
  })

  test.each(['image', 'video', 'art'] as const)(
    '没有引用连线时 @ 列表为空且没有上传入口：%s',
    async (output) => {
      const { host, server, refs } = await mount([
        ...FILES,
        { op: 'add_generate', ref: '$i', output },
      ])
      await select(host, refs.$i!)
      ;[...host.querySelectorAll<HTMLButtonElement>('.canvas-bar button')]
        .find((b) => b.textContent === '@')!
        .click()
      await waitFor(
        () => !!document.querySelector('.canvas-pick input[type="search"]'),
        () => '',
      )
      expect(document.querySelectorAll('.canvas-pick-list > button').length).toBe(0)
      expect(document.querySelector('.canvas-pick-upload')).toBeNull()
      expect(document.querySelector('.canvas-pick input[type="file"]')).toBeNull()
      const input = document.querySelector<HTMLInputElement>('.canvas-pick input[type="search"]')!
      // 文件搜索的防抖由假计时器推进，推进后让出一轮事件循环使搜索结果处理完毕，确认搜索不会引入工作区文件。
      jest.useFakeTimers()
      try {
        input.value = '小'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        jest.advanceTimersByTime(1_000)
        await new Promise((resolve) => setImmediate(resolve))
        expect(document.querySelectorAll('.canvas-pick-list > button').length).toBe(0)
        expect(server.ops).toEqual([])
      } finally {
        jest.useRealTimers()
      }
    },
  )

  test('有首帧时 @ 只列出已连接的帧，不提供文件与上传；从尾帧空位打开时提供', async () => {
    const { host, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'first_frame' },
    ])
    await select(host, refs.$v!)
    ;[...host.querySelectorAll<HTMLButtonElement>('.canvas-bar button')]
      .find((b) => b.textContent === '@')!
      .click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick'),
      () => '',
    )
    expect(
      [...document.querySelectorAll('.canvas-pick-list > button')].map((b) => b.textContent),
    ).toEqual(['小满'])
    expect(document.querySelector('.canvas-pick-upload')).toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await waitFor(
      () => !document.querySelector('.canvas-pick'),
      () => '',
    )
    host.querySelector<HTMLButtonElement>('.canvas-inputs button[aria-label="尾帧"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick-upload'),
      () => document.body.innerHTML.slice(-300),
    )
  })

  /**
   * `@` 只列出已连接到当前卡片的节点：未连接的文本卡不出现在列表中（原始失败形状：画布上的全部文本卡都列出，未连接的显示为空方块）。
   */
  test('@ 只列出已连接的整篇卡与摘录卡，未连接的文本卡不列出；选中即写入引用；点击标签显示摘录的文字', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((url: string) =>
      String(url).includes(encodeURIComponent('制作脚本.md'))
        ? Promise.resolve(new Response('## 1-1 修车铺\n推门。\n\n## 1-2 入梦\n握手。\n'))
        : original(url)) as unknown as typeof fetch
    try {
      const { host, server, refs } = await mount([
        { op: 'add_file', ref: '$t', path: '制作脚本.md', name: '制作脚本', x: 0, y: 0 },
        {
          op: 'add_file',
          ref: '$e',
          path: '制作脚本.md',
          name: '1-2 段',
          excerpt: { after: '## 1-2 入梦', start: '握手', end: '。' },
          x: 0,
          y: 200,
        },
        { op: 'add_file', ref: '$u', path: '其他.md', name: '其他文本', x: 0, y: 400 },
        { op: 'add_generate', ref: '$v', output: 'video', x: 300, y: 0 },
        { op: 'connect', from: '$t', to: '$v', role: 'text' },
        { op: 'connect', from: '$e', to: '$v', role: 'text' },
      ])
      await select(host, refs.$v!)
      ;[...host.querySelectorAll<HTMLButtonElement>('.canvas-bar button')]
        .find((b) => b.textContent === '@')!
        .click()
      const choices = () => [
        ...document.querySelectorAll<HTMLButtonElement>('.canvas-pick-list > button'),
      ]
      await waitFor(
        () => choices().length === 2,
        () => document.body.innerHTML.slice(-300),
      )
      expect(choices().map((b) => b.querySelector('.truncate')?.textContent)).toEqual([
        '制作脚本',
        '1-2 段',
      ])
      // 文本卡没有画面：显示文件类型图标，不显示空的缩略图框。
      expect(choices().every((b) => b.querySelector('.canvas-pick-file .file-type-icon'))).toBe(
        true,
      )
      expect(choices().some((b) => b.querySelector('.canvas-menu-thumb'))).toBe(false)
      choices()[1]!.click()
      await waitFor(
        () => server.ops.length === 1,
        () => '',
      )
      // 连线时已在提示词末尾写入两张卡的引用；选中后在光标处再写入一次摘录卡的引用，连线不变。
      const update = server.ops[0]?.[0] as { op: string; id: string; prompt: string }
      expect(update.op).toBe('update')
      expect(update.id).toBe(refs.$v!)
      expect(update.prompt.trimEnd().endsWith(`@[${refs.$e!}]`)).toBe(true)
      expect(server.doc().edges.map((e) => [e.from, e.to, e.role])).toEqual([
        [refs.$t!, refs.$v!, 'text'],
        [refs.$e!, refs.$v!, 'text'],
      ])
      const tag = () =>
        host.querySelector<HTMLElement>(`.canvas-prompt .canvas-chip.text[data-node="${refs.$e!}"]`)
      await waitFor(
        () => tag()?.textContent === '1-2 段',
        () => host.querySelector('.canvas-prompt')?.innerHTML ?? '',
      )
      tag()!.click()
      await waitFor(
        () => host.querySelector('.canvas-text-preview')?.textContent === '握手。',
        () => host.querySelector('.canvas-text-preview')?.textContent ?? '',
      )
    } finally {
      globalThis.fetch = original
    }
  })

  test('所选模型改写手写编号时，提示词下方列出改写，点击文本标签显示改写后发送的文字', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((url: string) =>
      String(url).includes(encodeURIComponent('制作脚本.md'))
        ? Promise.resolve(new Response('## 1-2 入梦\n@图片1用于阿七，参照图片1的阿七握手。\n'))
        : original(url)) as unknown as typeof fetch
    try {
      const { host, server, refs } = await mount([
        {
          op: 'add_file',
          ref: '$e',
          path: '制作脚本.md',
          name: '1-2 段',
          excerpt: { after: '## 1-2 入梦', start: '@图片1', end: '握手。' },
          x: 0,
          y: 0,
        },
        { op: 'add_generate', ref: '$v', output: 'video', prompt: '@[$e] ', x: 300, y: 0 },
      ])
      server.setView({
        relabels: { [refs.$v!]: ['@图片1→@Image1', '图片1→Image1'] },
        mentions: { [refs.$v!]: { image: '@Image{n}' } },
      })
      const store = await import('../../lib/store/index.ts')
      store.setState('fileVersion', (v) => v + 1)
      await select(host, refs.$v!)
      const notice = () => host.querySelector('.canvas-relabel-notice')?.textContent ?? ''
      await waitFor(() => notice() === '发送时改写：@图片1→@Image1、图片1→Image1', notice)
      const tag = () => host.querySelector<HTMLElement>('.canvas-prompt .canvas-chip.text')
      await waitFor(
        () => !!tag(),
        () => host.querySelector('.canvas-prompt')?.innerHTML ?? '',
      )
      tag()!.click()
      const preview = () => host.querySelector('.canvas-text-preview')?.textContent ?? ''
      await waitFor(() => preview() === '@Image1用于阿七，参照Image1的阿七握手。', preview)
    } finally {
      globalThis.fetch = original
    }
  })

  test('从素材栏选择已在画布上的工作区文件：连接现有节点', async () => {
    const { host, server, refs } = await mount([
      { op: 'add_file', ref: '$f', path: '角色/小满.png', x: 0, y: 0 },
      { op: 'add_generate', ref: '$i', output: 'image', x: 300, y: 0 },
    ])
    await select(host, refs.$i!)
    host.querySelector<HTMLButtonElement>('.canvas-inputs button[aria-label="添加素材"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick input[type="search"]'),
      () => '',
    )
    const input = document.querySelector<HTMLInputElement>('.canvas-pick input[type="search"]')!
    input.value = '角色'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const file = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.canvas-pick-list > button')].find(
        (b) => b.dataset.tip === '角色/小满.png',
      )
    await waitFor(
      () => !!file(),
      () => document.querySelector('.canvas-pick')!.innerHTML,
    )
    file()!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'connect', from: refs.$f!, to: refs.$i!, role: 'reference' },
    ])
  })

  test('从素材栏的「+」上传：上传到该卡片旁边并连接为参考', async () => {
    const { host, server, refs } = await mount(CARD)
    await select(host, refs.$v!)
    host.querySelector<HTMLButtonElement>('.canvas-inputs button[aria-label="添加素材"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick input[type="file"]'),
      () => '',
    )
    const upload = document.querySelector<HTMLInputElement>('.canvas-pick input[type="file"]')!
    Object.defineProperty(upload, 'files', {
      configurable: true,
      value: [new File(['a'], '参考.png')],
    })
    upload.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () => server.uploads.length === 1,
      () => '',
    )
    expect(server.uploads[0]!.get('name')).toBe('参考.png')
    expect(server.uploads[0]!.has('x')).toBe(true)
    const added = server
      .doc()
      .nodes.find((n) => n.type === 'file' && n.path === 'uploads/参考.png')!
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'connect', from: added.id, to: refs.$v!, role: 'reference' },
    ])
  })

  test.each(['素材缩略图', '提示词内容'])('添加图片保留已有%s，不重建或重置视口', async (part) => {
    const { host, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'update', id: '$v', prompt: '人物保持一致，继续向前走。' },
    ])
    await select(host, refs.$v!)
    const panel = host.querySelector('.canvas-panel')!
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    const before =
      part === '素材缩略图'
        ? panel.querySelector('.canvas-input .canvas-bitmap')
        : editor.firstChild
    expect(before).not.toBeNull()
    const position = offset(host)
    const scale = zoom(host)
    editor.scrollTop = 42
    host.querySelector<HTMLButtonElement>('.canvas-inputs button[aria-label="添加素材"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick input[type="file"]'),
      () => '',
    )
    const upload = document.querySelector<HTMLInputElement>('.canvas-pick input[type="file"]')!
    Object.defineProperty(upload, 'files', { value: [new File(['a'], '参考.png')] })
    upload.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () => panel.querySelectorAll('.canvas-input-remove').length === 2,
      () => panel.innerHTML,
    )
    expect(host.querySelector('.canvas-panel') === panel).toBe(true)
    const after =
      part === '素材缩略图'
        ? panel.querySelector('.canvas-input .canvas-bitmap')
        : editor.firstChild
    expect(after === before).toBe(true)
    expect(editor.scrollTop).toBe(42)
    expect(offset(host)).toEqual(position)
    expect(zoom(host)).toBe(scale)
    expect(host.querySelector('.suspended')).toBeNull()
  })

  test.each(['按钮', '键盘'])('@ 只列出当前卡片已引用的素材，选择后保存标签：%s', async (entry) => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'add_file', ref: '$b', path: 'b.png', name: '其他卡片素材' },
      { op: 'add_file', ref: '$c', path: 'c.png', name: '未引用素材' },
      { op: 'add_generate', ref: '$other', output: 'video' },
      { op: 'connect', from: '$b', to: '$other', role: 'reference' },
    ])
    await select(host, refs.$v!)
    const edges = structuredClone(server.doc().edges)
    if (entry === '按钮') {
      host.querySelector<HTMLButtonElement>('button[aria-label="引用素材"]')!.click()
    } else {
      host
        .querySelector<HTMLElement>('.canvas-prompt')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true, cancelable: true }))
    }
    await waitFor(
      () => !!document.querySelector('.canvas-pick'),
      () => '',
    )
    const choices = () => [
      ...document.querySelectorAll<HTMLButtonElement>('.canvas-pick-list button'),
    ]
    expect(choices().map((b) => b.textContent)).toEqual(['小满'])
    expect(document.querySelector('.canvas-pick-upload')).toBeNull()
    const search = document.querySelector<HTMLInputElement>('.canvas-pick input[type="search"]')!
    search.value = '其他'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(choices()).toHaveLength(0)
    search.value = '小满'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(choices().map((b) => b.textContent)).toEqual(['小满'])
    choices()[0]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$v!, prompt: `@[${refs.$a!}] ` }])
    expect(server.doc().edges).toEqual(edges)
    await waitFor(
      () => host.querySelectorAll('.canvas-inputs .canvas-input i').length === 1,
      () => '',
    )
  })

  test('提示词标签原位更新名称和图片路径，外部修改提示词仍正常同步', async () => {
    const { host, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const store = await import('../../lib/store/index.ts')
    const change = async (ops: CanvasOp[]) => {
      await store.client.api('/api/canvas/ops', { method: 'POST', body: JSON.stringify({ ops }) })
      store.setState('fileVersion', (v) => v + 1)
    }
    await select(host, refs.$v!)
    await change([{ op: 'update', id: refs.$v!, prompt: `@[${refs.$a!}] 向前走` }])
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    await waitFor(
      () => !!editor.querySelector('.canvas-chip'),
      () => editor.innerHTML,
    )
    const tag = editor.querySelector<HTMLElement>('.canvas-chip')!
    const text = editor.lastChild
    await waitFor(
      () => !tag.querySelector('canvas'),
      () => tag.innerHTML,
    )
    await waitFor(
      () => host.querySelectorAll('.canvas-bitmap-failed').length === 2,
      () => '',
    )
    const before = fetched.length

    await change([{ op: 'update', id: refs.$a!, name: '角色新名称' }])
    await waitFor(
      () => tag.textContent === '角色新名称',
      () => editor.innerHTML,
    )
    expect(editor.firstChild === tag).toBe(true)
    expect(editor.lastChild === text).toBe(true)
    expect(fetched.slice(before)).toEqual([])

    await change([{ op: 'update', id: refs.$a!, path: '新图片.png' }])
    await waitFor(
      // 卡片按显示尺寸取缩小的版本：地址为直链加宽度。
      () =>
        fetched
          .slice(before)
          .some((u) => new URL(u).searchParams.get('path') === '新图片.png' && u.includes('&w=')),
      () => fetched.slice(before).join('\n'),
    )
    expect(editor.firstChild === tag).toBe(true)
    await change([{ op: 'update', id: refs.$v!, prompt: '新的提示词' }])
    await waitFor(
      () => editor.textContent === '新的提示词',
      () => editor.innerHTML,
    )
  })

  test('首尾帧互换后素材按新连线更新，断开当前首帧', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'add_file', ref: '$b', path: 'b.png' },
      { op: 'connect', from: '$a', to: '$v', role: 'first_frame' },
      { op: 'connect', from: '$b', to: '$v', role: 'last_frame' },
    ])
    await select(host, refs.$v!)
    const first = host.querySelector('.canvas-input')!
    host.querySelector<HTMLButtonElement>('button[aria-label="互换首尾帧"]')!.click()
    await waitFor(
      () => server.doc().edges.find((e) => e.from === refs.$b)?.role === 'first_frame',
      () => JSON.stringify(server.doc().edges),
    )
    await nextTurn()
    expect(host.querySelector('.canvas-input') === first).toBe(true)
    first.querySelector<HTMLButtonElement>('button[aria-label="断开"]')!.click()
    await waitFor(
      () => server.doc().edges.length === 1,
      () => JSON.stringify(server.doc().edges),
    )
    expect(server.doc().edges[0]?.from).toBe(refs.$a!)
    expect(server.doc().edges[0]?.role).toBe('last_frame')
  })

  test('@ 列表随引用连线更新，断开后移除素材', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    await select(host, refs.$v!)
    host.querySelector<HTMLButtonElement>('button[aria-label="引用素材"]')!.click()
    await waitFor(
      () => document.querySelectorAll('.canvas-pick-list > button').length === 1,
      () => document.body.innerHTML.slice(-500),
    )
    server.setView({ doc: { ...server.doc(), edges: [] } })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => document.querySelectorAll('.canvas-pick-list > button').length === 0,
      () => document.querySelector('.canvas-pick')?.innerHTML ?? '',
    )
    expect(document.querySelector('.canvas-pick')).not.toBeNull()
    expect(server.ops).toEqual([])
  })

  test('在一张卡片上输入后直接选中另一张卡片：提示词提交给原卡片，新卡片的面板为空', async () => {
    const { host, server, refs } = await mount([
      { op: 'add_generate', ref: '$g1', output: 'image', x: 0, y: 0 },
      { op: 'add_generate', ref: '$g2', output: 'image', x: 400, y: 0 },
    ])
    await select(host, refs.$g1!)
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '一只猫'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    await select(host, refs.$g2!)
    // 浏览器在移除有焦点的元素之后触发失焦事件，测试环境手动补发该事件。
    editor.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$g1!, prompt: '一只猫' }])
    expect(host.querySelector('.canvas-prompt')!.textContent).toBe('')
  })

  test('输入后点击空白处取消选中：面板卸载之后的失焦仍提交该卡片的提示词', async () => {
    const { host, server, refs } = await mount(CARD)
    await select(host, refs.$v!)
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '雨夜'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    pointer(host.querySelector('.canvas-stage')!, 'pointerdown', 900, 650)
    await waitFor(
      () => !host.querySelector('.canvas-panel'),
      () => '',
    )
    editor.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$v!, prompt: '雨夜' }])
  })

  test('发送：在同一次请求中先提交编辑中的提示词，再运行', async () => {
    const { host, server, refs } = await mount(CARD)
    await select(host, refs.$v!)
    const editor = host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '雨夜校门口'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    const send = host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!
    await waitFor(
      () => !send.disabled,
      () => '',
    )
    send.click()
    await waitFor(
      () => server.runs.length === 1,
      () => '',
    )
    expect(server.runs[0]).toEqual({
      nodeId: refs.$v!,
      ops: [{ op: 'update', id: refs.$v!, prompt: '雨夜校门口' }],
    })
  })

  test('可以推算花费时显示本次金额', async () => {
    const { host, server, refs } = await mount(CARD)
    server.quote = { cost: 3, currency: 'CNY' }
    await select(host, refs.$v!)
    await waitFor(
      () => !!host.querySelector('.canvas-price'),
      () => '',
    )
    expect(host.querySelector('.canvas-price')!.textContent).toBe('¥3.00')
    const stage = host.querySelector<HTMLElement>('.canvas-stage')!
    stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 30, bubbles: true }))
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 60, ctrlKey: true, bubbles: true }))
    await new Promise((r) => setTimeout(r, 350))
    expect(server.quotes).toBe(1)
    expect(host.querySelector('.canvas-price')?.textContent).toBe('¥3.00')
  })

  test('Token 用量未知时显示计价方式与全局单价提示，不显示虚构金额', async () => {
    const { host, server, refs } = await mount(CARD)
    server.quote = { cost: null, currency: 'CNY', tokenRates: { input: 1.5, output: 12 } }
    await select(host, refs.$v!)
    await waitFor(
      () => !!host.querySelector('.canvas-price'),
      () => '',
    )
    const price = host.querySelector<HTMLElement>('.canvas-price')!
    expect(price.textContent).toBe('按 Token 计费')
    expect(price.dataset.tip).toBe('输入 ¥1.50 / 百万 Token；输出 ¥12.00 / 百万 Token')
    expect(price.hasAttribute('title')).toBe(false)
  })

  test.each([
    ['支持首帧', ['image_to_video', 'reference_to_video'], 'first_frame'],
    ['仅支持参考', ['reference_to_video'], 'reference'],
  ] as const)('从图片输出端「+」创建视频卡：%s', async (label, operations, role) => {
    const { host, server, refs } = await mount(
      FILES,
      {},
      { ...MODELS, media: [{ ...MODELS.media[0], label, operations }] },
    )
    node(host, refs.$a!).querySelector<HTMLButtonElement>('.canvas-port.out')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-menu'),
      () => '',
    )
    ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')]
      .find((b) => b.textContent?.includes('视频生成'))!
      .click()
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]).toEqual([
      { op: 'add_generate', ref: '$n', output: 'video', beside: refs.$a! },
      { op: 'connect', from: refs.$a!, to: '$n', role },
    ])
  })

  test('仅接受源链接的翻配型号不作为本地视频的后续视频生成入口', async () => {
    const { host, refs, server } = await mount(
      [{ op: 'add_file', ref: '$v', path: 'clip.mp4' }],
      {},
      {
        ...MODELS,
        media: [
          {
            ...MODELS.media[0],
            label: '翻配',
            operations: ['text_to_video'],
            maxImages: 0,
            maxVideos: 0,
            maxAudios: 0,
            params: [
              {
                name: 'inputUrl',
                type: 'string',
                label: '源链接',
                inputUrl: true,
                sourcePrompt: false,
              },
            ],
          },
        ],
      },
    )
    node(host, refs.$v!).querySelector<HTMLButtonElement>('.canvas-port.out')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-menu button'),
      () => '',
    )
    expect([...document.querySelectorAll('.canvas-menu button')].map((b) => b.textContent)).toEqual(
      ['Art 生成', '文本生成'],
    )
    expect(server.ops).toEqual([])
  })

  test('有多个版本时用角标切换当前版本；失败原文显示在空位中', async () => {
    const core = await import('@qywork/core')
    const made = {
      prompt: 'p',
      provider: 'qwen',
      model: 'wan3.0-video',
      params: {},
      inputs: [],
      at: '2026-09-29T10:00:00Z',
    }
    const { host, server, refs } = await mount(CARD)
    const withVersions = core.addVersions(server.doc(), refs.$v!, [
      { id: 'v1', path: 'generated/1.mp4', made },
      { id: 'v2', path: 'generated/2.mp4', made },
    ])
    if (!withVersions.ok) throw new Error(withVersions.error)
    server.setView({ doc: withVersions.doc, states: { [refs.$v!]: { state: 'normal' } } })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', 1)
    await waitFor(
      () => !!host.querySelector('.canvas-badge.version'),
      () => host.innerHTML.slice(0, 600),
    )
    host.querySelector<HTMLButtonElement>('.canvas-badge.version')!.click()
    await waitFor(
      () => document.querySelectorAll('.canvas-menu button').length === 2,
      () => document.body.innerHTML.slice(-800),
    )
    document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')[1]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => `ops=${JSON.stringify(server.ops)}`,
    )
    expect(server.ops[0]).toEqual([{ op: 'update', id: refs.$v!, current: 'v2' }])

    server.setView({ doc: core.emptyCanvas(), states: {} })
    const fresh = core.applyCanvasOps(
      core.emptyCanvas(),
      [{ op: 'add_generate', output: 'image' }],
      () => 'g1',
    )
    if (!fresh.ok) throw new Error(fresh.error)
    server.setView({
      doc: fresh.doc,
      states: { g1: { state: 'failed', message: '内容审核未通过' } },
    })
    store.setState('fileVersion', 2)
    await waitFor(
      () => host.textContent?.includes('内容审核未通过') === true,
      () => `final=${host.innerHTML.slice(0, 400)}`,
    )
    server.setView({
      doc: fresh.doc,
      states: { g1: { state: 'unknown', message: '连接被断开；远端结果未知' } },
    })
    store.setState('fileVersion', 3)
    await waitFor(
      () => host.textContent?.includes('远端结果未知') === true,
      () => host.innerHTML.slice(0, 400),
    )
    expect(host.textContent).not.toContain('内容审核未通过')
  })

  test('一次返回四张图片可逐版切换，部分返回与再次失败的详情在生成面板中折叠', async () => {
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const { host, server, refs } = await mount([
      { op: 'add_generate', ref: '$g', output: 'image', prompt: '海报', params: { n: 4 } },
    ])
    const id = refs.$g!
    const made = {
      prompt: '海报',
      provider: 'qwen',
      model: 'qwen-image-3.0',
      params: { n: 4 },
      inputs: [],
      at: '2026-10-02T12:00:00Z',
    }
    const r = core.addVersions(
      server.doc(),
      id,
      [1, 2, 3, 4].map((i) => ({ id: `v${i}`, path: `generated/${i}.png`, made })),
    )
    if (!r.ok) throw new Error(r.error)
    server.setView({ doc: r.doc, states: { [id]: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !!host.querySelector('.canvas-badge.version'),
      () => host.textContent ?? '',
    )
    await select(host, id)
    host.querySelector<HTMLButtonElement>('.canvas-badge.version')!.click()
    await waitFor(
      () => document.querySelectorAll('.canvas-menu button').length === 4,
      () => document.body.textContent ?? '',
    )
    document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')[3]!.click()
    await waitFor(
      () => host.querySelector('.canvas-badge.version')?.textContent?.includes('4 / 4') === true,
      () => host.textContent ?? '',
    )
    const updated = server.doc().nodes.find((n) => n.id === id)
    expect(updated?.type === 'generate' && updated.current).toBe('v4')

    const partial = structuredClone(r.doc)
    const card = partial.nodes.find((n) => n.id === id)!
    if (card.type !== 'generate') throw new Error('不是生成节点')
    card.versions = [card.versions[0]!]
    card.versions[0]!.warning = '请求 4 张，实际返回 1 张'
    server.setView({ doc: partial })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () =>
        host
          .querySelector('.canvas-result-notice')
          ?.textContent?.includes('请求 4 张，实际返回 1 张') === true,
      () => host.textContent ?? '',
    )
    const panel = host.querySelector<HTMLElement>('.canvas-panel')!
    const editor = panel.querySelector<HTMLElement>('.canvas-prompt')!
    const notice = () => panel.querySelector<HTMLDetailsElement>('details.canvas-result-notice')
    expect(node(host, id).querySelector('.canvas-media-notice')).toBeNull()
    expect(notice()?.open).toBe(false)
    expect(editor.textContent).toBe('海报')
    expect(host.querySelector('.canvas-badge.version')).toBeNull()

    server.setView({
      states: { [id]: { state: 'failed', message: 'HTTP 400：rejected by the safety system' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    const failure = () => node(host, id).querySelector<HTMLDetailsElement>('.canvas-retry-failure')
    await waitFor(
      () => failure()?.querySelector('summary')?.textContent === '本次生成失败',
      () => host.textContent ?? '',
    )
    expect(node(host, id).querySelector('.canvas-media-notice')).toBeNull()
    expect(node(host, id).querySelector('.canvas-bitmap')).not.toBeNull()
    expect(notice()).toBeNull()
    expect(failure()?.textContent).toContain('HTTP 400')
    expect(editor.textContent).toBe('海报')
    panel.querySelector<HTMLButtonElement>('.send-btn')!.click()
    await waitFor(
      () => server.runs.length === 1,
      () => JSON.stringify(server.runs),
    )
    expect(server.runs[0]?.ops).toEqual([])
  })

  test('再次生成失败后仍可播放原视频，查看或收起失败原因不重建播放器', async () => {
    const { addVersions } = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const { host, server, refs } = await mount(CARD)
    const id = refs.$v!
    const result = addVersions(server.doc(), id, [
      {
        id: 'v1',
        path: 'generated/1.mp4',
        made: {
          prompt: '回头',
          provider: 'qwen',
          model: 'wan3.0-video',
          params: {},
          inputs: [],
          at: '2026-09-29T10:00:00Z',
        },
      },
    ])
    if (!result.ok) throw new Error(result.error)
    server.setView({
      doc: result.doc,
      states: { [id]: { state: 'failed', message: '远端任务失败' } },
    })
    store.setState('fileVersion', (v) => v + 1)
    const card = node(host, id)
    await waitFor(
      () => !!card.querySelector('.canvas-bitmap'),
      () => card.innerHTML,
    )
    expect(card.querySelector('details.canvas-retry-failure')?.hasAttribute('open')).toBe(false)
    await select(host, id)
    const video = card.querySelector('video')!
    expect(video.hasAttribute('src')).toBe(false)
    expect(host.querySelector('.canvas-panel')?.textContent).not.toContain('本次生成失败')
    const details = card.querySelector<HTMLDetailsElement>(
      '.canvas-generate-body > details.canvas-retry-failure',
    )!
    expect(details.open).toBe(false)
    const summary = details.querySelector('summary')!
    summary.click()
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('远端任务失败')
    summary.click()
    expect(details.open).toBe(false)
    expect(card.querySelector('video')).toBe(video)
    const play = spyOn(video, 'play').mockResolvedValue(undefined)
    try {
      card.querySelector<HTMLButtonElement>('[aria-label="播放"]')!.click()
      expect(video.src).toContain('1.mp4')
      expect(play).toHaveBeenCalledTimes(1)
    } finally {
      play.mockRestore()
    }
    server.setView({ states: { [id]: { state: 'normal' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !card.querySelector('.canvas-retry-failure'),
      () => host.textContent ?? '',
    )
    expect(card.querySelector('video')).toBe(video)
    expect(server.runs).toHaveLength(0)
  })

  test('选中工具条只保留视频的取帧：已有结果的生成卡不显示「生成参数」「打开」', async () => {
    const core = await import('@qywork/core')
    const { host, server, refs } = await mount(CARD)
    const withVersion = core.addVersions(server.doc(), refs.$v!, [
      {
        id: 'v1',
        path: 'generated/1.mp4',
        made: {
          prompt: '回头',
          provider: 'qwen',
          model: 'wan3.0-video',
          params: {},
          inputs: [],
          at: '2026-09-29T10:00:00Z',
        },
      },
    ])
    if (!withVersion.ok) throw new Error(withVersion.error)
    server.setView({ doc: withVersion.doc, states: { [refs.$v!]: { state: 'normal' } } })
    const store = await import('../../lib/store/index.ts')
    store.setState('fileVersion', 1)
    await waitFor(
      () => !!node(host, refs.$v!).querySelector('.canvas-bitmap'),
      () => node(host, refs.$v!).innerHTML,
    )
    const tools = () => [...host.querySelectorAll('.canvas-tools button')].map((b) => b.textContent)
    pointer(node(host, refs.$v!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => tools().length > 0,
      () => host.innerHTML.slice(0, 300),
    )
    expect(tools()).toEqual(['取帧'])
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => tools().length === 0,
      () => JSON.stringify(tools()),
    )
  })
})

describe('画布：导航与选择的快捷键', () => {
  const stageOf = (host: HTMLElement) => host.querySelector<HTMLElement>('.canvas-stage')!
  const pan = (host: HTMLElement) => String(offset(host).x)
  const spaceKey = (target: EventTarget, type: 'keydown' | 'keyup', repeat = false) => {
    const event = new KeyboardEvent(type, {
      key: ' ',
      code: 'Space',
      bubbles: true,
      cancelable: true,
      repeat,
    })
    target.dispatchEvent(event)
    return event
  }

  test('按钮仍持有焦点时，空格平移拦截首次按下、长按重复与松开按键的默认操作', async () => {
    const { host, server } = await mount(FILES)
    const button = document.createElement('button')
    button.textContent = '最大化'
    document.body.append(button)
    button.focus()
    const before = Number.parseFloat(pan(host))
    const scale = zoom(host)
    expect(spaceKey(button, 'keydown').defaultPrevented).toBe(true)
    pointer(stageOf(host), 'pointerdown', 100, 100)
    pointer(stageOf(host), 'pointermove', 160, 130)
    for (let i = 0; i < 3; i += 1) {
      expect(spaceKey(button, 'keydown', true).defaultPrevented).toBe(true)
    }
    pointer(stageOf(host), 'pointerup', 160, 130)
    expect(spaceKey(button, 'keyup').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(button)
    expect(Number.parseFloat(pan(host)) - before).toBe(60)
    expect(zoom(host)).toBe(scale)
    expect(stageOf(host).classList.contains('panning')).toBe(false)
    expect(server.ops).toEqual([])
  })

  test('输入控件中空格的按下、重复与松开不被画布拦截', async () => {
    const { host } = await mount(FILES)
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    for (const input of [
      document.createElement('input'),
      document.createElement('textarea'),
      document.createElement('select'),
      editor,
    ]) {
      host.append(input)
      input.focus()
      expect(spaceKey(input, 'keydown').defaultPrevented).toBe(false)
      expect(spaceKey(input, 'keydown', true).defaultPrevented).toBe(false)
      expect(spaceKey(input, 'keyup').defaultPrevented).toBe(false)
      expect(stageOf(host).classList.contains('panning')).toBe(false)
    }
  })

  test('长按空格时窗口失焦会退出平移，恢复焦点后的左键拖动仍为框选', async () => {
    const { host } = await mount(FILES)
    spaceKey(window, 'keydown')
    expect(stageOf(host).classList.contains('panning')).toBe(true)
    window.dispatchEvent(new Event('blur'))
    expect(stageOf(host).classList.contains('panning')).toBe(false)
    const before = pan(host)
    pointer(stageOf(host), 'pointerdown', 100, 100)
    pointer(stageOf(host), 'pointermove', 160, 130)
    pointer(stageOf(host), 'pointerup', 160, 130)
    expect(pan(host)).toBe(before)
    expect(spaceKey(window, 'keyup').defaultPrevented).toBe(false)
  })

  test('左键拖动空白处为框选，不平移', async () => {
    const { host, refs } = await mount(FILES)
    const before = pan(host)
    pointer(stageOf(host), 'pointerdown', -5000, -5000)
    pointer(stageOf(host), 'pointermove', 5000, 5000)
    pointer(stageOf(host), 'pointerup', 5000, 5000)
    expect(pan(host)).toBe(before)
    expect(node(host, refs.$a!).classList.contains('selected')).toBe(true)
    expect(node(host, refs.$b!).classList.contains('selected')).toBe(true)
  })

  test('中键拖动与按住 Space 时左键拖动均为平移，不改变选区', async () => {
    const { host, refs } = await mount(FILES)
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stageOf(host), 'pointerup', 10, 10)
    const before = pan(host)
    pointer(stageOf(host), 'pointerdown', 100, 100, { button: 1 })
    pointer(stageOf(host), 'pointermove', 160, 100, { button: 1 })
    pointer(stageOf(host), 'pointerup', 160, 100, { button: 1 })
    const afterMiddle = pan(host)
    expect(afterMiddle).not.toBe(before)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }))
    pointer(node(host, refs.$b!), 'pointerdown', 100, 100)
    pointer(stageOf(host), 'pointermove', 160, 130)
    pointer(stageOf(host), 'pointerup', 160, 130)
    window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }))
    expect(pan(host)).not.toBe(afterMiddle)
    expect(node(host, refs.$a!).classList.contains('selected')).toBe(true)
    expect(node(host, refs.$b!).classList.contains('selected')).toBe(false)
  })

  test('平移后网格点与画布原点对齐，网格层覆盖画布区', async () => {
    const { host } = await mount(FILES)
    pointer(stageOf(host), 'pointerdown', 100, 100, { button: 1 })
    pointer(stageOf(host), 'pointermove', 137, 113, { button: 1 })
    pointer(stageOf(host), 'pointerup', 137, 113, { button: 1 })
    const grid = host.querySelector<HTMLElement>('.canvas-grid')!
    const g = Number.parseFloat(grid.style.backgroundSize)
    const m = /translate\(([^,]+)px, ([^)]+)px\)/.exec(grid.style.transform)!
    const { x, y } = offset(host)
    for (const [shift, origin] of [
      [Number(m[1]), x],
      [Number(m[2]), y],
    ] as const) {
      expect(shift).toBeLessThanOrEqual(0)
      expect(shift).toBeGreaterThanOrEqual(-g)
      // 网格点位于 shift + k × 点距；位移取整到像素，与原点相差不超过半个像素。
      const r = (((origin - shift) % g) + g) % g
      expect(Math.min(r, g - r)).toBeLessThanOrEqual(0.5)
    }
    expect(grid.style.width).toBe(`calc(100% + ${g}px)`)
  })

  test('Ctrl+A 全选；Shift+2 缩放到选中', async () => {
    const { host, refs } = await mount(FILES)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    await waitFor(
      () => node(host, refs.$b!).classList.contains('selected'),
      () => '',
    )
    expect(node(host, refs.$a!).classList.contains('selected')).toBe(true)
    // 只选中一张并缩放到选中：该节点占满视野，缩放比例大于全选时。
    const all = zoom(host)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stageOf(host), 'pointerup', 10, 10)
    resize(stageOf(host), 800, 600)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '@', code: 'Digit2', shiftKey: true }))
    await waitFor(
      () => zoom(host) !== all,
      () => String(zoom(host)),
    )
  })
})

describe('画布：右键菜单', () => {
  let restoreDesktop: (() => void) | undefined
  afterEach(() => {
    restoreDesktop?.()
    restoreDesktop = undefined
  })

  const desktop = async (root: string, reveal: (path: string) => Promise<void>) => {
    const store = await import('../../lib/store/index.ts')
    const g = globalThis as Record<string, unknown>
    const previous = g.__TAURI_INTERNALS__
    const workspace = store.workspace()
    // 挂载完成后才启用菜单所用的桌面桥接，不占用外壳拖放测试的常驻事件订阅。
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: (cmd: string, args: { path: string }) => {
        if (cmd !== 'reveal_file') throw new Error(`未预期命令：${cmd}`)
        return reveal(args.path)
      },
    }
    store.setWorkspace({ id: 'ws_canvas_reveal', root, name: '画布项目' })
    restoreDesktop = () => {
      g.__TAURI_INTERNALS__ = previous
      store.setWorkspace(workspace)
    }
  }

  const stageOf = (host: HTMLElement) => host.querySelector<HTMLElement>('.canvas-stage')!
  const menu = () => document.querySelector('.canvas-context-menu')
  const items = () =>
    [...document.querySelectorAll<HTMLButtonElement>('.canvas-context-menu > button')].map(
      (b) => b.querySelector('span')!.textContent,
    )
  const choose = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.canvas-context-menu > button')]
      .find((b) => b.querySelector('span')!.textContent === label)!
      .click()
  const rightClick = (host: HTMLElement, el: Element, x: number, y: number) => {
    pointer(el, 'pointerdown', x, y, { button: 2 })
    pointer(stageOf(host), 'pointerup', x, y, { button: 2 })
  }

  test.each([
    ['C:\\素材 项目', 'C:\\素材 项目\\generated\\视频 2.mp4'],
    ['\\\\server\\共享 项目', '\\\\server\\共享 项目\\generated\\视频 2.mp4'],
    ['/tmp/素材 项目', '/tmp/素材 项目/generated/视频 2.mp4'],
  ])('桌面菜单在重命名前定位当前版本文件：%s', async (root, expected) => {
    const paths: string[] = []
    const { host, server, refs } = await mount(CARD)
    await desktop(root, async (path) => {
      paths.push(path)
    })
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const made = {
      prompt: '视频',
      provider: 'qwen',
      model: 'wan3.0-video',
      params: {},
      inputs: [],
      at: '2026-10-02T16:00:00Z',
    }
    const r = core.addVersions(server.doc(), refs.$v!, [
      { id: 'v1', path: 'generated/视频 1.mp4', made },
      { id: 'v2', path: 'generated/视频 2.mp4', made },
    ])
    if (!r.ok) throw new Error(r.error)
    const card = r.doc.nodes.find((n) => n.id === refs.$v)!
    if (card.type !== 'generate') throw new Error('不是生成节点')
    card.current = 'v2'
    server.setView({ doc: r.doc })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => !!node(host, refs.$v!).querySelector('.canvas-badge.version'),
      () => '',
    )
    rightClick(host, node(host, refs.$v!), 10, 10)
    await waitFor(
      () => items().includes('在资源管理器中显示'),
      () => JSON.stringify(items()),
    )
    expect(items().indexOf('在资源管理器中显示')).toBe(items().indexOf('重命名') - 1)
    choose('在资源管理器中显示')
    await waitFor(
      () => paths.length === 1,
      () => '',
    )
    expect(paths).toEqual([expected])
    expect(server.ops).toEqual([])
    expect(menu()).toBeNull()
  })

  test('素材文件可定位，桌面命令失败时显示原因', async () => {
    const paths: string[] = []
    const { host, refs } = await mount([{ op: 'add_file', ref: '$a', path: '素材 图片.png' }])
    await desktop('C:\\项目', async (path) => {
      paths.push(path)
      throw '文件不存在：C:\\项目\\素材 图片.png'
    })
    rightClick(host, node(host, refs.$a!), 10, 10)
    await waitFor(
      () => items().includes('在资源管理器中显示'),
      () => JSON.stringify(items()),
    )
    choose('在资源管理器中显示')
    await waitFor(
      () => host.querySelector('.canvas-fault')?.textContent?.includes('文件不存在') === true,
      () => host.textContent ?? '',
    )
    expect(paths).toEqual(['C:\\项目\\素材 图片.png'])
  })

  test('没有产物或只有任务记录时不提供文件定位', async () => {
    const { host, server, refs } = await mount(CARD)
    await desktop('C:\\项目', async () => {
      throw new Error('不应调用')
    })
    rightClick(host, node(host, refs.$v!), 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    expect(items()).not.toContain('在资源管理器中显示')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    const core = await import('@qywork/core')
    const store = await import('../../lib/store/index.ts')
    const r = core.addVersions(server.doc(), refs.$v!, [
      {
        id: 'pending',
        path: 'generated/video.task.json',
        made: {
          prompt: '视频',
          provider: 'qwen',
          model: 'wan3.0-video',
          params: {},
          inputs: [],
          at: '2026-10-02T16:00:00Z',
        },
      },
    ])
    if (!r.ok) throw new Error(r.error)
    server.setView({ doc: r.doc, states: { [refs.$v!]: { state: 'pending', version: 'pending' } } })
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => node(host, refs.$v!).textContent?.includes('取回') === true,
      () => '',
    )
    rightClick(host, node(host, refs.$v!), 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    expect(items()).not.toContain('在资源管理器中显示')
  })

  test('已填写提示词的生成卡右键菜单中没有「运行」：付费生成只从面板的发送按钮发起，该处标有价格', async () => {
    const { host, refs } = await mount([
      { op: 'add_generate', ref: '$v', output: 'video', prompt: '街口回头', x: 0, y: 0 },
    ])
    rightClick(host, node(host, refs.$v!), 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    expect(items()).toContain('复制')
    expect(items()).not.toContain('运行')
  })

  test('在节点上右键：先选中该节点，菜单包含复制、剪切、创建副本、重命名、删除；删除即移除该节点', async () => {
    const { host, server, refs } = await mount(FILES)
    rightClick(host, node(host, refs.$b!), 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    expect(node(host, refs.$b!).classList.contains('selected')).toBe(true)
    for (const label of ['复制', '剪切', '创建副本', '重命名', '删除'])
      expect(items()).toContain(label)
    expect(items()).not.toContain('在资源管理器中显示')
    expect(menu()!.textContent).toContain('Delete')
    choose('删除')
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([{ op: 'remove', id: refs.$b! }])
    expect(menu()).toBeNull()
  })

  test('右键拖动只平移，不弹出菜单，不改变选区', async () => {
    const { host, refs } = await mount(FILES)
    const before = offset(host).x
    pointer(node(host, refs.$a!), 'pointerdown', 100, 100, { button: 2 })
    pointer(stageOf(host), 'pointermove', 180, 100, { button: 2 })
    pointer(stageOf(host), 'pointerup', 180, 100, { button: 2 })
    expect(offset(host).x).not.toBe(before)
    expect(menu()).toBeNull()
    expect(node(host, refs.$a!).classList.contains('selected')).toBe(false)
  })

  test('在空白处右键：新建的生成卡放在右键点击的位置；复制节点后菜单提供粘贴，粘贴到该位置', async () => {
    const { host, server, refs } = await mount(FILES)
    rightClick(host, stageOf(host), 700, 500)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    for (const label of ['图像生成', '视频生成', '音频生成', '从设备上传', '全选']) {
      expect(items()).toContain(label)
    }
    const z = zoom(host)
    const { x: px, y: py } = offset(host)
    choose('图像生成')
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    const near = (server.ops[0]![0] as { near: { x: number; y: number } }).near
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_generate', output: 'image' })
    expect(near.x).toBeCloseTo((700 - px) / z, 3)
    expect(near.y).toBeCloseTo((500 - py) / z, 3)
    // 新卡片在响应体到达之后才被选中；等待其被选中后再继续，避免覆盖之后右键操作的选区。
    await waitFor(
      () => {
        const sel = host.querySelector('.canvas-node.selected')
        return !!sel && sel !== node(host, refs.$a!) && sel !== node(host, refs.$b!)
      },
      () => '',
    )

    rightClick(host, node(host, refs.$a!), 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    choose('复制')
    rightClick(host, stageOf(host), 900, 500)
    await waitFor(
      () => items().includes('粘贴'),
      () => JSON.stringify(items()),
    )
    choose('粘贴')
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]![0]).toMatchObject({ op: 'add_file', path: 'a.png' })
  })

  test('在连线上右键：断开该连线', async () => {
    const { host, server } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    rightClick(host, host.querySelector('.canvas-edge-hit')!, 10, 10)
    await waitFor(
      () => !!menu(),
      () => '',
    )
    expect(items()).toEqual(['断开'])
    choose('断开')
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().edges).toHaveLength(0)
  })
})

/**
 * 原始失败形状：整页刷新后画布按全部节点重新适配视口，选中与未提交的提示词丢失。
 * 刷新以「卸载、`flushSession`、以同一份文档重新挂载」模拟：挂载时只能从记录取得刷新前的状态。
 */
describe('画布：刷新后恢复', () => {
  const reload = async () => {
    dispose?.()
    dispose = undefined
    restore?.()
    restore = undefined
    document.body.replaceChildren()
    const { flushSession } = await import('../../lib/session.ts')
    flushSession()
  }
  const viewport = (host: HTMLElement) => [zoom(host), offset(host).x, offset(host).y]

  test('同一画布切换会话：分别恢复选区和视口，不重建节点、不重复读取或生成', async () => {
    const store = await import('../../lib/store/index.ts')
    const previous = store.state.activeConversation
    store.setState('activeConversation', 'cv_canvas_a')
    try {
      const { host, server, refs } = await mount(FILES)
      const stage = host.querySelector<HTMLElement>('.canvas-stage')!
      resize(stage, 1000, 700)
      const a = node(host, refs.$a!),
        b = node(host, refs.$b!)
      const select = (target: HTMLElement) => {
        pointer(target, 'pointerdown', 10, 10)
        pointer(stage, 'pointerup', 10, 10)
      }
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, deltaY: 80, bubbles: true }))
      select(a)
      const first = viewport(host)
      const reads = server.reads
      store.setState('activeConversation', 'cv_canvas_b')
      expect(a.classList.contains('selected')).toBe(false)
      expect(viewport(host)).not.toEqual(first)
      select(b)
      const second = viewport(host)
      for (let i = 0; i < 30; i++) {
        store.setState('activeConversation', 'cv_canvas_a')
        expect(viewport(host)).toEqual(first)
        expect(a.classList.contains('selected')).toBe(true)
        expect(b.classList.contains('selected')).toBe(false)
        store.setState('activeConversation', 'cv_canvas_b')
        expect(viewport(host)).toEqual(second)
        expect(b.classList.contains('selected')).toBe(true)
      }
      await nextTurn()
      expect(node(host, refs.$a!)).toBe(a)
      expect(server.reads).toBe(reads)
      expect(server.runs).toEqual([])
      expect(server.ops).toEqual([])
    } finally {
      store.setState('activeConversation', previous)
    }
  })

  test('左下角的缩放比例可直接编辑，回车后以视口中心缩放，刷新后保留', async () => {
    const { host, server } = await mount(FILES)
    resize(host.querySelector<HTMLElement>('.canvas-stage')!, 1000, 700)
    const before = offset(host)
    const scale = zoom(host)
    const input = host.querySelector<HTMLInputElement>('.canvas-dock input.zoom')!
    expect(input).not.toBeNull()
    input.focus()
    input.click()
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])
    expect(zoom(host)).toBe(scale)
    input.value = '75'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(input.value).toBe('75%')
    expect(zoom(host)).toBe(0.75)
    expect(offset(host).x).toBeCloseTo(500 - ((500 - before.x) * 0.75) / scale)
    expect(offset(host).y).toBeCloseTo(350 - ((350 - before.y) * 0.75) / scale)
    expect(server.ops).toEqual([])
    const view = viewport(host)
    await reload()
    const second = await mount(FILES)
    resize(second.host.querySelector<HTMLElement>('.canvas-stage')!, 1000, 700)
    expect(viewport(second.host)).toEqual(view)
    expect(second.host.querySelector<HTMLInputElement>('.canvas-dock input.zoom')!.value).toBe(
      '75%',
    )
  })

  test('缩放比例失焦时应用，取消或无效输入不改变视口，双击适应窗口', async () => {
    const { host } = await mount(FILES)
    resize(host.querySelector<HTMLElement>('.canvas-stage')!, 800, 600)
    const fit = viewport(host)
    const input = host.querySelector<HTMLInputElement>('.canvas-dock input.zoom')!
    const edit = (text: string) => {
      input.focus()
      input.value = text
      input.blur()
    }
    edit('125%')
    expect(zoom(host)).toBe(1.25)
    input.focus()
    input.value = '50'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(input.value).toBe('125%')
    for (const text of ['', '40abc']) {
      edit(text)
      expect(input.value).toBe('125%')
      expect(zoom(host)).toBe(1.25)
    }
    edit('5')
    expect(input.value).toBe('10%')
    edit('400')
    expect(input.value).toBe('300%')
    input.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await waitFor(
      () => zoom(host) === fit[0],
      () => input.value,
    )
    expect(viewport(host)).toEqual(fit)
  })

  test('视口与选中的节点按刷新前恢复，不重新适配', async () => {
    const first = await mount(CARD)
    resize(first.host.querySelector<HTMLElement>('.canvas-stage')!, 1000, 700)
    const stage = first.host.querySelector<HTMLElement>('.canvas-stage')!
    stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, deltaY: 80, bubbles: true }))
    pointer(node(first.host, first.refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointerup', 10, 10)
    const before = viewport(first.host)
    await reload()

    const second = await mount(CARD)
    resize(second.host.querySelector<HTMLElement>('.canvas-stage')!, 1000, 700)
    expect(viewport(second.host)).toEqual(before)
    expect(node(second.host, second.refs.$a!).classList.contains('selected')).toBe(true)
  })

  test('同一张生成卡的未提交草稿只在编辑它的会话恢复', async () => {
    const store = await import('../../lib/store/index.ts')
    const previous = store.state.activeConversation
    store.setState('activeConversation', 'cv_editor_a')
    try {
      const { host, refs, server } = await mount(CARD)
      const select = () => {
        pointer(node(host, refs.$v!), 'pointerdown', 10, 10)
        pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
      }
      const editor = () => host.querySelector<HTMLElement>('.canvas-prompt')!
      const write = (text: string) => {
        editor().textContent = text
        editor().dispatchEvent(new Event('input', { bubbles: true }))
      }
      select()
      await waitFor(
        () => !!editor(),
        () => '生成面板未打开',
      )
      const initial = editor().textContent
      write('时间有纹')
      store.setState('activeConversation', 'cv_editor_b')
      select()
      expect(editor().textContent).toBe(initial)
      write('一寸日影')
      store.setState('activeConversation', 'cv_editor_a')
      expect(editor().textContent).toBe('时间有纹')
      store.setState('activeConversation', 'cv_editor_b')
      expect(editor().textContent).toBe('一寸日影')
      expect(server.ops).toEqual([])
      expect(server.runs).toEqual([])
    } finally {
      store.setState('activeConversation', previous)
    }
  })

  test('未提交的提示词草稿按刷新前恢复；提示词已被修改时丢弃草稿', async () => {
    const select = async (host: HTMLElement, id: string) => {
      pointer(node(host, id), 'pointerdown', 10, 10)
      pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
      await waitFor(
        () => !!host.querySelector('.canvas-panel'),
        () => host.innerHTML.slice(0, 200),
      )
    }
    const first = await mount(CARD)
    await select(first.host, first.refs.$v!)
    const editor = first.host.querySelector<HTMLElement>('.canvas-prompt')!
    editor.textContent = '雨夜'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    await reload()

    const second = await mount(CARD)
    await waitFor(
      () => !!second.host.querySelector('.canvas-panel'),
      () => second.host.innerHTML.slice(0, 200),
    )
    expect(second.host.querySelector('.canvas-prompt')!.textContent).toBe('雨夜')
    expect(second.server.ops).toEqual([])
    // 恢复的草稿未提交、编辑框没有焦点；此后画布重新读取一次（提示词未变化）不得清除草稿。
    const store = await import('../../lib/store/index.ts')
    const reads = second.server.reads
    store.setState('fileVersion', (v) => v + 1)
    await waitFor(
      () => second.server.reads > reads,
      () => '',
    )
    await nextTurn()
    expect(second.host.querySelector('.canvas-prompt')!.textContent).toBe('雨夜')
    await reload()

    const third = await mount([...CARD, { op: 'update', id: '$v', prompt: '晴天' }])
    await waitFor(
      () => !!third.host.querySelector('.canvas-panel'),
      () => third.host.innerHTML.slice(0, 200),
    )
    expect(third.host.querySelector('.canvas-prompt')!.textContent).toBe('晴天')
  })
})

describe('画布：撤销与重做', () => {
  const key = (k: string, extra: KeyboardEventInit = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, ctrlKey: true, ...extra }))
  const dragA = (host: HTMLElement, id: string) => {
    const stage = host.querySelector('.canvas-stage')!
    pointer(node(host, id), 'pointerdown', 10, 10)
    pointer(stage, 'pointermove', 110, 60)
    pointer(stage, 'pointerup', 110, 60)
  }

  test('共享画布的撤销与重做只属于发起会话，延后的编辑回执不能串入另一会话', async () => {
    const store = await import('../../lib/store/index.ts')
    const previous = store.state.activeConversation
    const pending = Promise.withResolvers<void>()
    try {
      store.setState('activeConversation', 'cv_a')
      const { host, server, refs } = await mount(FILES)
      const disabled = (name: string) =>
        host.querySelector<HTMLButtonElement>(`.canvas-dock [aria-label="${name}"]`)!.disabled
      server.hold = pending.promise
      dragA(host, refs.$a!)
      store.setState('activeConversation', 'cv_b')
      pending.resolve()
      await nextTurn()
      expect(disabled('撤销')).toBe(true)
      key('z')
      await nextTurn()
      expect(server.restores).toEqual([])
      store.setState('activeConversation', 'cv_a')
      expect(disabled('撤销')).toBe(false)
      key('z')
      await nextTurn()
      store.setState('activeConversation', 'cv_b')
      expect(disabled('重做')).toBe(true)
      key('z', { shiftKey: true })
      await nextTurn()
      expect(server.restores).toHaveLength(1)
      store.setState('activeConversation', 'cv_a')
      key('z', { shiftKey: true })
      await nextTurn()
      expect(server.restores).toHaveLength(2)
    } finally {
      pending.resolve()
      store.setState('activeConversation', previous)
    }
  })

  test('已收到编辑响应时不重复读取同一版本，其他版本和素材变化仍会刷新', async () => {
    const store = await import('../../lib/store/index.ts')
    const { host, server, refs } = await mount(FILES)
    const before = server.reads
    const notify = (seq: number, revision: string) =>
      store.applyEvent({
        seq,
        at: 0,
        event: {
          type: 'file.changed',
          changes: [],
          runId: null,
          canvas: { path: 'board.canvas.json', revision },
        },
      })
    dragA(host, refs.$a!)
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    await nextTurn()
    notify(1, 'd1')
    await new Promise((r) => setTimeout(r, 210))
    expect(server.reads).toBe(before)
    notify(2, 'd2')
    await waitFor(
      () => server.reads === before + 1,
      () => String(server.reads),
    )
    key('z')
    await waitFor(
      () => server.restores.length === 1,
      () => String(server.restores.length),
    )
    store.applyEvent({ seq: 3, at: 0, event: { type: 'file.changed', runId: null, changes: [] } })
    notify(4, 'd0')
    await waitFor(
      () => server.reads === before + 2,
      () => String(server.reads),
    )
  })

  test('Ctrl+Z 撤销移动，Ctrl+Shift+Z 重做', async () => {
    const { host, server, refs } = await mount(FILES)
    const x0 = server.doc().nodes[0]!.x
    dragA(host, refs.$a!)
    await waitFor(
      () => server.doc().nodes[0]!.x !== x0,
      () => '',
    )
    const moved = server.doc().nodes[0]!.x
    key('z')
    await waitFor(
      () => server.doc().nodes[0]!.x === x0,
      () => JSON.stringify(server.restores),
    )
    expect(server.restores).toEqual([{ from: 'd1', to: 'd0' }])
    key('z', { shiftKey: true })
    await waitFor(
      () => server.doc().nodes[0]!.x === moved,
      () => JSON.stringify(server.restores),
    )
    expect(server.restores[1]).toEqual({ from: 'd0', to: 'd1' })
  })

  test('工具条的撤销与重做：没有可撤销的步骤时禁用，移动后可撤销，撤销后可重做', async () => {
    const { host, server, refs } = await mount(FILES)
    const undo = () => host.querySelector<HTMLButtonElement>('.canvas-dock [aria-label="撤销"]')!
    const redo = () => host.querySelector<HTMLButtonElement>('.canvas-dock [aria-label="重做"]')!
    expect([undo().disabled, redo().disabled]).toEqual([true, true])
    dragA(host, refs.$a!)
    await waitFor(
      () => !undo().disabled,
      () => '',
    )
    undo().click()
    await waitFor(
      () => server.restores.length === 1 && !redo().disabled,
      () => JSON.stringify(server.restores),
    )
    expect([undo().disabled, redo().disabled]).toEqual([true, false])
  })

  test('文件在期间被其他位置修改：撤销被拒绝并显示原因，撤销栈清空', async () => {
    const { host, server, refs } = await mount(FILES)
    dragA(host, refs.$a!)
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    server.setView({ doc: server.doc() })
    key('z')
    await waitFor(
      () => host.querySelector('.canvas-fault')?.textContent?.includes('无法撤销') === true,
      () => host.querySelector('.canvas-fault')?.textContent ?? '',
    )
    key('z')
    await nextTurn()
    expect(server.restores).toHaveLength(1)
  })
})

describe('画布：复制、剪切、粘贴', () => {
  /** happy-dom 的 ClipboardEvent 不含 clipboardData：此处手动附加一个只含 files 的对象。 */
  function paste(files: File[] = []) {
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', { value: { files } })
    document.body.dispatchEvent(ev)
  }
  const key = (k: string, extra: KeyboardEventInit = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, ctrlKey: true, ...extra }))

  test('Ctrl+C 后粘贴：添加副本并选中副本，原节点不变', async () => {
    const { host, server, refs } = await mount(FILES)
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    key('c')
    key('v')
    paste()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toHaveLength(1)
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_file', path: 'a.png', name: '小满 副本' })
    const copy = server.doc().nodes.at(-1)!
    await waitFor(
      () => !!host.querySelector(`[data-node="${copy.id}"].selected`),
      () => '',
    )
    expect(node(host, refs.$a!).classList.contains('selected')).toBe(false)
    expect(server.doc().nodes).toHaveLength(3)
  })

  test('Ctrl+D 创建副本并保留输入连线；Ctrl+X 剪切', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    pointer(node(host, refs.$v!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    key('d')
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]!.map((o) => o.op)).toEqual(['add_generate', 'connect'])
    expect(server.ops[0]![1]).toMatchObject({ from: refs.$a!, role: 'reference' })
    const copy = server.doc().nodes.at(-1)!
    await waitFor(
      () => !!host.querySelector(`[data-node="${copy.id}"].selected`),
      () => '',
    )
    key('x')
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]).toEqual([{ op: 'remove', id: copy.id }])
  })

  test('系统剪贴板中有图片时粘贴即上传', async () => {
    const { server } = await mount(FILES)
    paste([new File(['x'], '截图.png', { type: 'image/png' })])
    await waitFor(
      () => server.uploads.length === 1,
      () => '',
    )
    expect(server.uploads[0]!.get('name')).toBe('截图.png')
  })
})

describe('画布：连线', () => {
  /** 在元素上按下，再在目标元素上松开。happy-dom 不进行布局，elementFromPoint 直接替换为返回松开处的元素。 */
  async function dragLink(host: HTMLElement, from: HTMLElement, onto: Element | null) {
    const stage = host.querySelector('.canvas-stage')!
    const original = document.elementFromPoint
    document.elementFromPoint = () => onto
    try {
      pointer(from, 'pointerdown', 10, 10)
      pointer(stage, 'pointermove', 120, 40)
      pointer(stage, 'pointerup', 120, 40)
    } finally {
      document.elementFromPoint = original
    }
  }

  test('从图片的输出连接点拖到视频卡上：连接为参考图', async () => {
    const { host, server, refs } = await mount(CARD)
    const port = node(host, refs.$a!).querySelector<HTMLElement>('.canvas-port.out')!
    await dragLink(host, port, node(host, refs.$v!))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'connect', from: refs.$a!, to: refs.$v!, role: 'reference' },
    ])
  })

  /** 原始失败形状：文本卡没有输出连接点，界面上无法把文本接到图片生成，只能由 Agent 连线。 */
  test('文本卡与文本生成卡有输出连接点：拖到生成卡上以 text 连接，点击后可新建任一类别的卡片', async () => {
    const { host, server, refs } = await mount([
      { op: 'add_file', ref: '$md', path: '大纲.md', x: 0, y: 0 },
      { op: 'add_generate', ref: '$t', output: 'text', x: 0, y: 300 },
      { op: 'add_generate', ref: '$p', output: 'image', x: 400, y: 0 },
    ])
    const port = (id: string) => node(host, id).querySelector<HTMLElement>('.canvas-port.out')!
    await dragLink(host, port(refs.$t!), node(host, refs.$p!))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([{ op: 'connect', from: refs.$t!, to: refs.$p!, role: 'text' }])

    port(refs.$md!).click()
    await waitFor(
      () => !!document.querySelector('.canvas-menu'),
      () => '',
    )
    const items = [...document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')]
    expect(items.map((b) => b.textContent)).toEqual([
      '图像生成',
      '视频生成',
      '音频生成',
      'Art 生成',
      '文本生成',
    ])
    items.find((b) => b.textContent === '文本生成')!.click()
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]).toEqual([
      { op: 'add_generate', ref: '$n', output: 'text', beside: refs.$md! },
      { op: 'connect', from: refs.$md!, to: '$n', role: 'text' },
    ])
  })

  /** 原始失败形状：Art 卡只接受图片，视频无法连接到 Art 卡。 */
  test('视频的输出连接点：拖到 Art 卡上连接为参考视频，点击后可新建视频生成、Art 与文本生成卡', async () => {
    const { host, server, refs } = await mount([
      { op: 'add_file', ref: '$m', path: '走位.mp4', x: 0, y: 0 },
      { op: 'add_generate', ref: '$art', output: 'art', x: 400, y: 0 },
    ])
    const port = node(host, refs.$m!).querySelector<HTMLElement>('.canvas-port.out')!
    await dragLink(host, port, node(host, refs.$art!))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'connect', from: refs.$m!, to: refs.$art!, role: 'video' },
    ])
    port.click()
    await waitFor(
      () => !!document.querySelector('.canvas-menu'),
      () => '',
    )
    const items = [...document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')]
    expect(items.map((b) => b.textContent)).toEqual(['视频生成', 'Art 生成', '文本生成'])
    items.find((b) => b.textContent === '文本生成')!.click()
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]).toEqual([
      { op: 'add_generate', ref: '$n', output: 'text', beside: refs.$m! },
      { op: 'connect', from: refs.$m!, to: '$n', role: 'video' },
    ])
  })

  test('在无法连接的目标（文件节点、已连接的卡片）上松开时不发送请求', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'add_file', ref: '$b', path: 'b.png', x: 0, y: 300 },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const port = node(host, refs.$a!).querySelector<HTMLElement>('.canvas-port.out')!
    await dragLink(host, port, node(host, refs.$b!))
    await dragLink(host, port, node(host, refs.$v!))
    await nextTurn()
    expect(server.ops).toEqual([])
  })

  /**
   * 原始失败形状：落点靠近源节点时，新卡片以落点为中心放置、与源节点相交后被移到其下方，
   * 位置与落点无关；菜单的右边沿对齐落点，向左展开。
   */
  test('拖到空白处松开：菜单从落点向右展开，新卡片的输入端位于落点并完成连接', async () => {
    const { host, server, refs } = await mount(CARD)
    const z = zoom(host)
    const { x: px, y: py } = offset(host)
    // happy-dom 不进行布局：为落点锚点与菜单提供尺寸，菜单的定位才能区分向左与向右展开。
    const rect = spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('canvas-drop-anchor')) {
        return { left: 500, right: 500, top: 300, bottom: 300, width: 0, height: 0 } as DOMRect
      }
      if (this.classList.contains('canvas-menu')) {
        return { left: 0, right: 160, top: 0, bottom: 40, width: 160, height: 40 } as DOMRect
      }
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect
    })
    try {
      const port = node(host, refs.$a!).querySelector<HTMLElement>('.canvas-port.out')!
      await dragLink(host, port, host.querySelector('.canvas-stage'))
      await waitFor(
        () => !!document.querySelector('.canvas-menu'),
        () => '',
      )
      expect(document.querySelector<HTMLElement>('.canvas-menu')!.style.left).toBe('500px')
    } finally {
      rect.mockRestore()
    }
    ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')]
      .find((b) => b.textContent === '图像生成')!
      .click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_generate', output: 'image' })
    expect(server.ops[0]![1]).toMatchObject({ op: 'connect', from: refs.$a!, role: 'reference' })
    const added = server.doc().nodes.find((n) => n.id !== refs.$a && n.id !== refs.$v)!
    expect(added.x).toBe(Math.round((120 - px) / z))
    expect(Math.abs(added.y + added.h / 2 - (40 - py) / z)).toBeLessThanOrEqual(1)
  })

  test('点击连线将其选中，按 Delete 删除', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const hit = host.querySelector<SVGPathElement>('.canvas-edge-hit')!
    pointer(hit as unknown as HTMLElement, 'pointerdown', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-edges path.selected'),
      () => host.querySelector('.canvas-edges')!.innerHTML,
    )
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    const edge = server.doc().edges.length
    expect(server.ops[0]![0]).toMatchObject({ op: 'remove' })
    expect(edge).toBe(0)
    expect(refs.$v).toBeDefined()
  })

  test('连线仅选中后出现剪刀：悬停不出现，改选节点后隐藏，单击剪刀断开连线', async () => {
    const { host, server, refs } = await mount([
      ...CARD,
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    const stage = host.querySelector('.canvas-stage')!
    const cut = () => host.querySelector<HTMLButtonElement>('.canvas-edge-cut')
    expect(cut()).toBeNull()
    const hit = () => host.querySelector<SVGPathElement>('.canvas-edge-hit')!
    pointer(hit(), 'pointermove', 10, 10)
    expect(cut()).toBeNull()
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10)
    pointer(stage, 'pointerup', 10, 10)
    pointer(hit(), 'pointermove', 10, 10)
    expect(cut()).toBeNull()
    pointer(hit(), 'pointerdown', 10, 10)
    await waitFor(
      () => !!cut(),
      () => '',
    )
    pointer(cut()!, 'pointermove', 12, 12)
    expect(cut()).not.toBeNull()
    pointer(stage, 'pointermove', 500, 500)
    expect(cut()).not.toBeNull()
    pointer(node(host, refs.$v!), 'pointerdown', 10, 10)
    pointer(stage, 'pointerup', 10, 10)
    await waitFor(
      () => !cut(),
      () => '',
    )
    pointer(hit(), 'pointermove', 10, 10)
    expect(cut()).toBeNull()
    pointer(hit(), 'pointerdown', 10, 10)
    await waitFor(
      () => !!cut(),
      () => '',
    )
    cut()!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'remove' })
    expect(server.doc().edges).toHaveLength(0)
  })

  test('未配置模型的类别：卡片显示「未配置模型」，模型按钮打开模型库，发送键禁用', async () => {
    const { host, refs } = await mount([{ op: 'add_generate', ref: '$s', output: 'audio' }])
    const store = await import('../../lib/store/index.ts')
    pointer(node(host, refs.$s!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-panel'),
      () => '',
    )
    const chip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!
    expect(chip.textContent).toBe('未配置模型')
    expect(host.querySelector<HTMLButtonElement>('.canvas-panel .send-btn')!.disabled).toBe(true)
    chip.click()
    await waitFor(
      () => !!document.querySelector('.canvas-bar-menu'),
      () => '',
    )
    document.querySelector<HTMLButtonElement>('.canvas-bar-menu button')!.click()
    expect(store.settingsPage()).toBe('models')
    store.closeSettings()
  })

  test.each([
    ['next', 3],
    ['flash', 0],
  ] as const)('音频卡按模型能力开放参考素材入口：%s', async (suffix, maxAudios) => {
    const catalog = {
      ...MODELS,
      media: [
        {
          provider: 'qwen',
          id: `qwen-audio-3.1-tts-${suffix}`,
          kind: 'dashscope_speech',
          output: 'audio',
          label: suffix,
          operations: ['speech'],
          isDefault: true,
          known: true,
          maxAudios,
          params: [],
        },
      ],
    }
    const { host, refs, server } = await mount(
      [
        { op: 'add_file', ref: '$voice', path: 'voice.opus' },
        { op: 'add_file', ref: '$unused', path: 'unused.opus' },
        { op: 'add_file', ref: '$image', path: 'photo.png' },
        { op: 'add_generate', ref: '$audio', output: 'audio' },
      ],
      {},
      catalog,
    )
    pointer(node(host, refs.$audio!), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-panel'),
      () => '',
    )
    const add = host.querySelector<HTMLButtonElement>(
      '.canvas-inputs button[aria-label="添加素材"]',
    )
    expect(Boolean(add)).toBe(maxAudios > 0)
    expect(Boolean(host.querySelector('button[aria-label="引用素材"]'))).toBe(maxAudios > 0)
    if (!add) return
    add.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick input[type="file"]'),
      () => '',
    )
    expect(
      document.querySelector<HTMLInputElement>('.canvas-pick input[type="file"]')!.accept,
    ).toBe('audio/*')
    const choices = [...document.querySelectorAll<HTMLButtonElement>('.canvas-pick-list > button')]
    expect(choices.some((b) => b.textContent?.includes('photo'))).toBe(false)
    const voice = choices.find((b) => b.textContent?.includes('voice'))!
    expect(voice).toBeDefined()
    voice.click()
    await waitFor(
      () => server.doc().edges.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.doc().edges[0]).toMatchObject({
      from: refs.$voice,
      to: refs.$audio,
      role: 'audio',
    })
    host.querySelector<HTMLButtonElement>('button[aria-label="引用素材"]')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-pick'),
      () => '',
    )
    expect(
      [...document.querySelectorAll('.canvas-pick-list > button')].map(
        (b) => b.querySelector('.truncate')?.textContent,
      ),
    ).toEqual(['voice'])
    expect(document.querySelector('.canvas-pick-upload')).toBeNull()
  })
})

describe('画布：左侧工具条', () => {
  const rail = (host: HTMLElement) => [
    ...host.querySelectorAll<HTMLButtonElement>('.canvas-rail > button'),
  ]
  const labels = (host: HTMLElement) => rail(host).map((b) => b.textContent)

  test('列出全部生成类别，包括未配置模型的类别；点击一项在视野中央添加一张卡片', async () => {
    const { host, server } = await mount(FILES)
    expect(labels(host)).toEqual([
      '图像生成',
      '视频生成',
      '音频生成',
      'Art 生成',
      '文本生成',
      '时间线',
      '从工作区选择',
      '从设备上传',
    ])
    rail(host)[1]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_generate', output: 'video' })
  })

  test('从工作区选择：打开后无需输入即列出可添加到画布的文件；连续选择时第二个放在第一个右侧', async () => {
    const { host, server } = await mount(FILES)
    rail(host)
      .find((b) => b.textContent === '从工作区选择')!
      .click()
    const hits = () => [...host.querySelectorAll<HTMLButtonElement>('.canvas-picker-list > button')]
    await waitFor(
      () => hits().length === 2,
      () => host.querySelector('.canvas-picker')!.innerHTML,
    )
    expect(hits().map((b) => b.querySelector('.truncate')!.textContent)).toEqual([
      '角色/小满.png',
      '镜头/雨夜.mp4',
    ])
    hits()[0]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_file', path: '角色/小满.png' })
    expect(server.ops[0]![0]).toHaveProperty('near')
    hits()[1]!.click()
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    const first = server.doc().nodes.find((n) => n.type === 'file' && n.path === '角色/小满.png')!
    expect(server.ops[1]![0]).toMatchObject({
      op: 'add_file',
      path: '镜头/雨夜.mp4',
      beside: first.id,
    })
  })

  test('搜索失败时列表中显示一行原因', async () => {
    const { host } = await mount(FILES)
    rail(host)
      .find((b) => b.textContent === '从工作区选择')!
      .click()
    await waitFor(
      () => !!host.querySelector('.canvas-picker input'),
      () => '',
    )
    const input = host.querySelector<HTMLInputElement>('.canvas-picker input')!
    input.value = '坏'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await waitFor(
      () =>
        host.querySelector('.canvas-picker-error')?.textContent?.includes('磁盘读不了') === true,
      () => host.querySelector('.canvas-picker')!.innerHTML,
    )
  })

  test('从设备上传：逐个上传，第一个放在视野中央，第二个放在第一个右侧', async () => {
    const { host, server } = await mount(FILES)
    const input = host.querySelector<HTMLInputElement>('.canvas-rail input[type="file"]')!
    const files = [new File(['a'], '小满.png'), new File(['b'], '雨夜.mp4')]
    Object.defineProperty(input, 'files', { configurable: true, value: files })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(
      () => server.uploads.length === 2,
      () => String(server.uploads.length),
    )
    expect(server.uploads[0]!.get('name')).toBe('小满.png')
    expect(server.uploads[0]!.get('path')).toBe('board.canvas.json')
    expect(server.uploads[0]!.has('x') && server.uploads[0]!.has('y')).toBe(true)
    const first = server
      .doc()
      .nodes.find((n) => n.type === 'file' && n.path === 'uploads/小满.png')!
    expect(server.uploads[1]!.get('beside')).toBe(first.id)
  })
})

describe('画布：纯函数与标签页', () => {
  test('解码宽度按填满框所需计算：横图放入偏竖的框时按高度换算，竖图放入偏横的框时取框宽', async () => {
    const { coverWidth } = await import('./Bitmap.tsx')
    expect(coverWidth({ w: 256, h: 256 }, { w: 1536, h: 1024 })).toBe(384)
    expect(coverWidth({ w: 256, h: 171 }, { w: 1536, h: 1024 })).toBe(257)
    expect(coverWidth({ w: 256, h: 144 }, { w: 1024, h: 1536 })).toBe(256)
  })

  test('参数取值决定的宽高比：对照表取对应项，比例取值取其本身，自动返回 auto，无关参数返回 null', async () => {
    const { ratioOf } = await import('@qywork/core')
    const size: Parameters<typeof ratioOf>[0] = {
      name: 'size',
      label: '尺寸',
      type: 'string',
      shapes: [
        { tier: '2K', value: '2K' },
        { ratio: '16:9', tier: '2K', value: '2720x1536' },
      ],
    }
    const ratio: Parameters<typeof ratioOf>[0] = {
      name: 'ratio',
      label: '宽高比',
      type: 'enum',
      values: ['adaptive', '16:9', '9:16'],
    }
    const resolution: Parameters<typeof ratioOf>[0] = {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: ['1080P', '720P'],
    }
    expect(ratioOf(size, '2720x1536')).toBe('16:9')
    expect(ratioOf(size, '2K')).toBe('auto')
    expect(ratioOf(size, '800x600')).toBeNull()
    expect(ratioOf(ratio, '9:16')).toBe('9:16')
    expect(ratioOf(ratio, 'adaptive')).toBe('auto')
    expect(ratioOf(resolution, '720P')).toBeNull()
  })

  test('解码档位：2 的幂，不小于 256、不大于 4096', async () => {
    const { tierOf } = await import('./Bitmap.tsx')
    expect(tierOf(40)).toBe(256)
    expect(tierOf(257)).toBe(512)
    expect(tierOf(1024)).toBe(1024)
    expect(tierOf(9000)).toBe(4096)
  })

  test('参数取值的界面文字：自动选择与布尔值替换为对应文字，时长带单位，选项上只显示取值', async () => {
    const { cellText, paramText, valueText } = await import('./GeneratePanel.tsx')
    expect(valueText('adaptive')).toBe('自动')
    expect(valueText('auto')).toBe('自动')
    expect(valueText('16:9')).toBe('16:9')
    const duration = { name: 'duration', label: '时长', type: 'integer', auto: -1 } as const
    expect(paramText(duration, -1)).toBe('自动')
    expect(paramText(duration, 5)).toBe('5 秒')
    expect(cellText(duration, 5)).toBe('5')
    expect(cellText(duration, -1)).toBe('自动')
    const lastFrame = { name: 'return_last_frame', label: '返回尾帧', type: 'boolean' } as const
    expect(paramText(lastFrame, true)).toBe('开')
  })

  test('参数按钮上的文字：只显示取值，自动与开关补充参数名，各参数用「 · 」连接，关闭的开关不显示', async () => {
    const { chipText, paramsText } = await import('./GeneratePanel.tsx')
    const size = { name: 'size', label: '尺寸', type: 'string' } as const
    const n = { name: 'n', label: '张数', type: 'integer' } as const
    const duration = { name: 'duration', label: '时长', type: 'integer', auto: -1 } as const
    const lastFrame = { name: 'return_last_frame', label: '返回尾帧', type: 'boolean' } as const
    expect(chipText(size, 'auto')).toBe('自动尺寸')
    expect(chipText(size, undefined)).toBe('自动尺寸')
    expect(chipText(size, '1024x1024')).toBe('1024x1024')
    expect(chipText(n, 2)).toBe('2 张')
    expect(chipText(duration, -1)).toBe('自动时长')
    const values: Record<string, unknown> = { size: 'auto', n: 2, return_last_frame: false }
    expect(paramsText([size, n, lastFrame], (p) => values[p.name])).toBe('自动尺寸 · 2 张')
    values.return_last_frame = true
    expect(paramsText([duration, lastFrame], (p) => values[p.name])).toBe('自动时长 · 返回尾帧开')
  })

  test('带对照表的尺寸：固定档位不进入摘要，可变档位正常显示', async () => {
    const { chipText } = await import('./GeneratePanel.tsx')
    const size: Parameters<typeof chipText>[0] = {
      name: 'size',
      label: '尺寸',
      type: 'string',
      shapes: [
        { tier: '2K', value: '2K' },
        { ratio: '16:9', tier: '2K', value: '2720x1536' },
        { ratio: '1:1', value: '1024x1024' },
      ],
    }
    expect(chipText(size, '2K')).toBe('自动宽高比')
    expect(chipText(size, '2720x1536')).toBe('16:9')
    expect(chipText(size, '1024x1024')).toBe('1:1')
    expect(chipText(size, '800x600')).toBe('800x600')
    size.shapes = [...size.shapes!, { ratio: '16:9', tier: '4K', value: '5440x3072' }]
    expect(chipText(size, '2720x1536')).toBe('16:9 · 2K')
  })

  test('比例与像素尺寸绘制成的框：长边 14，短边按比例；其余取值不绘制', async () => {
    const { shapeOf } = await import('./GeneratePanel.tsx')
    expect(shapeOf('16:9')).toEqual({ w: 14, h: 8 })
    expect(shapeOf('21:9')).toEqual({ w: 14, h: 6 })
    expect(shapeOf('1024x1536')).toEqual({ w: 9, h: 14 })
    expect(shapeOf('1:1')).toEqual({ w: 14, h: 14 })
    expect(shapeOf('adaptive')).toBeNull()
    expect(shapeOf('2K')).toBeNull()
    expect(shapeOf(undefined)).toBeNull()
  })

  test('提示词与编辑框互相转换：引用写回 @[id]，保留换行', async () => {
    const { promptOfEditor, promptParts } = await import('./prompt.ts')
    expect(promptParts('@[n1] 走出 @[n2]\n下雨')).toEqual([
      { id: 'n1' },
      { text: ' 走出 ' },
      { id: 'n2' },
      { text: '\n下雨' },
    ])
    const root = document.createElement('div')
    const chip = document.createElement('span')
    chip.dataset.node = 'n1'
    chip.textContent = '小满'
    root.append(chip, ' 走出', document.createElement('br'), '下雨')
    expect(promptOfEditor(root)).toBe('@[n1] 走出\n下雨')
  })

  /**
   * 原始失败形状：页面引用的视频无法在沙箱中播放。视频不内嵌为 data URL（截图库每帧按 src 重新载入），
   * 换成占位地址并随页面交给引导页，由引导页在沙箱中生成 Blob 地址。
   */
  test('设计稿页面引用的图片内嵌为 data URL、视频换成占位地址随页面提供；不存在的与网络地址保持原样', async () => {
    const { loadArtPage } = await import('./art.ts')
    const original = globalThis.fetch
    const asked: string[] = []
    const files: Record<string, [Uint8Array<ArrayBuffer>, string]> = {
      '角色/小满.png': [new Uint8Array([1, 2, 3]), 'image/png'],
      '镜头/走位.mp4': [new Uint8Array([4, 5]), 'video/mp4'],
    }
    globalThis.fetch = ((url: string) => {
      const path = new URL(String(url), 'http://localhost/').searchParams.get('path') ?? ''
      asked.push(path)
      const file = files[path]
      return Promise.resolve(
        file
          ? new Response(file[0], { headers: { 'content-type': file[1] } })
          : new Response('', { status: 404 }),
      )
    }) as unknown as typeof fetch
    try {
      const page = 'http://localhost/api/files/raw?path=%E4%BD%9C%E5%93%81%2Fp.html'
      const html =
        '<img src="../角色/小满.png"><div style="background:url(\'../缺失.png\')"></div>' +
        '<img src="https://x.test/a.png"><video src="../镜头/走位.mp4" autoplay muted></video>'
      const out = await loadArtPage(html, page)
      expect(out.html).toContain('<img src="data:image/png;base64,AQID">')
      expect(out.html).toContain("url('../缺失.png')")
      expect(out.html).toContain('src="https://x.test/a.png"')
      expect(asked).toEqual(['角色/小满.png', '缺失.png', '镜头/走位.mp4'])
      expect(out.media).toHaveLength(1)
      const video = out.media[0]!
      expect(out.html).toContain(`<video src="${video.token}" autoplay muted>`)
      expect(new Uint8Array(await video.blob.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
    } finally {
      globalThis.fetch = original
    }
  })

  test('取帧的时刻：终点取 duration - 1/30 秒，其余不变', async () => {
    const { frameTime } = await import('./frame.ts')
    expect(frameTime(0, 5)).toBe(0)
    expect(frameTime(5, 5)).toBeCloseTo(5 - 1 / 30, 6)
    expect(frameTime(1.6, 5)).toBe(1.6)
  })

  test('同一张画布打开两次只有一个标签页', async () => {
    const store = await import('../../lib/store/index.ts')
    store.setWorkspace({ id: 'ws_canvas', root: 'C:/w', name: 'w' })
    store.openCanvasTab('分镜/第一集.canvas.json', '第一集')
    store.openCanvasTab('分镜/第一集.canvas.json', '第一集')
    expect(store.panelTabs().filter((t) => t.kind === 'canvas')).toEqual([
      expect.objectContaining({ path: '分镜/第一集.canvas.json', title: '第一集' }),
    ])
    expect(store.canvasTitle('分镜/第一集.canvas.json')).toBe('第一集')
    store.setWorkspace(null)
  })
})

describe('画布：时间线', () => {
  /** happy-dom 不解码视频：任何 `<video>` 设置地址后即报告时长 `seconds`。 */
  function fakeDurations(seconds: number, opened?: HTMLVideoElement[]): () => void {
    const proto = HTMLVideoElement.prototype
    const src = Object.getOwnPropertyDescriptor(proto, 'src')
    const duration = Object.getOwnPropertyDescriptor(proto, 'duration')
    Object.defineProperty(proto, 'duration', { configurable: true, get: () => seconds })
    Object.defineProperty(proto, 'src', {
      configurable: true,
      get(this: HTMLVideoElement) {
        return this.getAttribute('src') ?? ''
      },
      set(this: HTMLVideoElement, value: string) {
        this.setAttribute('src', value)
        opened?.push(this)
        setTimeout(() => this.dispatchEvent(new Event('loadedmetadata')))
      },
    })
    return () => {
      if (src) Object.defineProperty(proto, 'src', src)
      else delete (proto as unknown as Record<string, unknown>).src
      if (duration) Object.defineProperty(proto, 'duration', duration)
      else delete (proto as unknown as Record<string, unknown>).duration
    }
  }

  const TIMELINE: CanvasOp[] = [
    {
      op: 'add_timeline',
      ref: '$t',
      x: 0,
      y: 0,
      clips: [
        { path: 'a.mp4', in: 0, out: 2 },
        { path: 'b.mp4', in: 1, out: 4 },
      ],
    },
    { op: 'add_file', ref: '$v', path: 'clip.mp4', x: 0, y: 500 },
  ]

  test('触屏静态预览读取缩小的图片与时长，不创建视频解码器', async () => {
    const { previewFrame } = await import('./frame.ts')
    const opened: HTMLVideoElement[] = []
    const restoreVideo = fakeDurations(6, opened)
    const coarse = spyOn(globalThis, 'matchMedia').mockReturnValue({
      matches: true,
    } as MediaQueryList)
    const request = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob(['jpeg']), { headers: { 'x-video-duration': '6.25' } }),
    )
    const decode = globalThis.createImageBitmap
    const close = jest.fn()
    globalThis.createImageBitmap = async () => ({ width: 256, height: 144, close }) as ImageBitmap
    try {
      const frame = await previewFrame('http://localhost/api/files/raw?path=clip.mp4&v=5', 0.1, 256)
      const query = new URL(String(request.mock.calls[0]![0])).searchParams
      expect(Object.fromEntries(query)).toEqual({
        path: 'clip.mp4',
        v: '5',
        frame: '0.1',
        w: '256',
      })
      expect(opened).toHaveLength(0)
      expect(frame.duration).toBe(6.25)
      frame.release()
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.createImageBitmap = decode
      request.mockRestore()
      coarse.mockRestore()
      restoreVideo()
    }
  })

  test('从第零秒预览时复用封面片段，播放头仍定位在第零秒', async () => {
    const { seekPreview } = await import('./frame.ts')
    const opened: HTMLVideoElement[] = []
    const restoreVideo = fakeDurations(6, opened)
    const ac = new AbortController()
    try {
      const pending = seekPreview('http://localhost/api/files/raw?path=clip.mp4&v=5', 0, ac.signal)
      const video = opened[0]!
      expect(new URL(video.src).searchParams.get('frame')).toBe('0.1')
      video.currentTime = 2
      await nextTurn()
      expect(video.currentTime).toBe(0)
      ac.abort()
      await expect(pending).rejects.toHaveProperty('name', 'AbortError')
      expect(video.hasAttribute('src')).toBe(false)
    } finally {
      ac.abort()
      restoreVideo()
    }
  })

  test('时间线移入视口只取预览帧，定位只加载当前段，播放时再预载下一段', async () => {
    const store = await import('../../lib/store/index.ts')
    const { writeSession } = await import('../../lib/session.ts')
    const key = `qywork.canvas:${store.workspace()?.id ?? ''}:${store.state.activeConversation ?? ''}:board.canvas.json`
    writeSession(`${key}.z`, 1)
    const start = fetched.length
    const opened: HTMLVideoElement[] = []
    const restoreVideo = fakeDurations(6, opened)
    const context = spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
      type: string,
    ) => (type === '2d' ? {} : null)) as unknown as HTMLCanvasElement['getContext'])
    try {
      const { host, refs } = await mount([
        {
          op: 'add_timeline',
          ref: '$t',
          x: 3000,
          y: 0,
          clips: [
            { path: 'one.mp4', in: 1, out: 4 },
            { path: 'two.mp4', in: 0, out: 3 },
          ],
        },
        FILES[0]!,
      ])
      const stage = host.querySelector<HTMLElement>('.canvas-stage')!
      resize(stage, 800, 600)
      const tl = node(host, refs.$t!)
      const sources = () =>
        [...tl.querySelectorAll<HTMLVideoElement>('video[src]')].map((v) => v.src)
      const frames = () => opened.map((video) => new URL(video.src).searchParams.get('frame'))
      await waitFor(
        () => fetched.length > start,
        () => '等待可见图片',
      )
      expect(frames()).toEqual([])
      expect(sources()).toEqual([])
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 3000, bubbles: true }))
      await waitFor(
        () => opened.length === 3,
        () => JSON.stringify(frames()),
      )
      expect(frames().sort()).toEqual(['0.1', '1', '1.1'])
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: -3000, bubbles: true }))
      await nextTurn()
      expect(opened.every((v) => !v.hasAttribute('src'))).toBe(true)
      expect(tl.querySelector('.missing')).toBeNull()
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 3000, bubbles: true }))
      expect(sources()).toEqual([])
      const { sessionOf } = await import('./timeline.ts')
      const session = sessionOf(refs.$t!)!
      session.seek(0.5)
      expect(sources()).toHaveLength(1)
      expect(sources()[0]).toContain('one.mp4')
      const active = tl.querySelector<HTMLVideoElement>('video[src]')!
      expect(active.currentTime).toBe(1.5)
      active.play = () => Promise.resolve()
      session.toggle()
      expect(sources()[1]).toContain('two.mp4')
      session.pause()
      const urls = sources()
      const assignments = opened.length
      session.sync(urls, [{ path: 'one.mp4', in: 1, out: 3 }], false)
      expect(sources()).toEqual([urls[0]!])
      expect(opened.length).toBe(assignments)
      session.sync([], [], false)
      expect(sources()).toEqual([])
    } finally {
      context.mockRestore()
      restoreVideo()
    }
  })

  test('左侧工具条新建时间线：发送 add_timeline 并选中该时间线；空轨道只有「添加视频」', async () => {
    const { host, server } = await mount(FILES)
    ;[...host.querySelectorAll<HTMLButtonElement>('.canvas-rail > button')]
      .find((b) => b.textContent === '时间线')!
      .click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]![0]).toMatchObject({ op: 'add_timeline' })
    const id = server.doc().nodes.at(-1)!.id
    await waitFor(
      () => !!host.querySelector(`[data-node="${id}"].selected .canvas-tl-empty`),
      () => host.innerHTML.slice(0, 300),
    )
    expect(host.querySelector(`[data-node="${id}"] .canvas-tl-empty`)!.textContent).toBe('添加视频')
    expect(host.querySelector(`[data-node="${id}"] .canvas-tl-view`)).toBeNull()
  })

  test('从文件树把视频拖到时间线上：完整插入轨道；拖入图片时报告错误，不发送操作', async () => {
    const restoreVideo = fakeDurations(5)
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const drop = (path: string) => treeDrop(host, node(host, refs.$t!), path)
      await drop('镜头/雨夜.mp4')
      await waitFor(
        () => server.ops.length === 1,
        () => JSON.stringify(server.ops),
      )
      expect(server.ops[0]).toEqual([
        {
          op: 'update',
          id: refs.$t!,
          clips: [
            { path: 'a.mp4', in: 0, out: 2 },
            { path: 'b.mp4', in: 1, out: 4 },
            { path: '镜头/雨夜.mp4', in: 0, out: 5 },
          ],
        },
      ])
      await drop('角色/小满.png')
      await waitFor(
        () => host.querySelector('.canvas-fault')?.textContent === '只有视频可以加入时间线',
        () => host.querySelector('.canvas-fault')?.textContent ?? '',
      )
      expect(server.ops).toHaveLength(1)
    } finally {
      restoreVideo()
    }
  })

  /** 原始失败形状：视频时长读取失败时报为「只有视频可以加入时间线」，与原因不符。 */
  test('拖入的视频无法读取时长时写明文件名，不发送操作', async () => {
    const restoreVideo = fakeDurations(0)
    try {
      const { host, server, refs } = await mount(TIMELINE)
      await treeDrop(host, node(host, refs.$t!), '镜头/损坏.mp4')
      await waitFor(
        () => host.querySelector('.canvas-fault')?.textContent === '无法读取视频时长：损坏.mp4',
        () => host.querySelector('.canvas-fault')?.textContent ?? '',
      )
      expect(server.ops).toEqual([])
    } finally {
      restoreVideo()
    }
  })

  /** 原始失败形状：片段无法解码时点击播放立即停止，没有任何提示。 */
  test('时间线片段无法播放时时间读数改为失败说明，再次播放时清除', async () => {
    const restoreVideo = fakeDurations(5)
    try {
      const { host, refs } = await mount(TIMELINE)
      const tl = node(host, refs.$t!)
      await waitFor(
        () => !!tl.querySelector('.canvas-tl-screen video'),
        () => tl.innerHTML.slice(0, 300),
      )
      const readout = () => tl.querySelector('.canvas-tl-play > span')!.textContent
      const videos = [...tl.querySelectorAll<HTMLVideoElement>('.canvas-tl-screen video')]
      for (const v of videos) {
        v.play = () =>
          Promise.reject(
            Object.assign(new Error('NotSupportedError'), { name: 'NotSupportedError' }),
          )
      }
      tl.querySelector<HTMLButtonElement>('.canvas-tl-play button')!.click()
      await waitFor(
        () => readout() === '无法播放，请重试',
        () => readout() ?? '',
      )
      expect(tl.querySelector('.canvas-tl-play button[aria-label="播放"]')).not.toBeNull()
      for (const v of videos) v.play = () => Promise.resolve()
      tl.querySelector<HTMLButtonElement>('.canvas-tl-play button')!.click()
      await waitFor(
        () => readout() !== '无法播放，请重试',
        () => readout() ?? '',
      )
    } finally {
      restoreVideo()
    }
  })

  test('从系统把视频拖到时间线上：先上传到 uploads/（放在时间线右侧），再完整插入轨道', async () => {
    const restoreVideo = fakeDurations(3)
    const original = document.elementsFromPoint
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const tl = node(host, refs.$t!)
      document.elementsFromPoint = () => [tl]
      const ev = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperties(ev, {
        dataTransfer: {
          value: {
            types: ['Files'],
            getData: () => '',
            files: [new File([new Uint8Array([1])], '雨夜.mp4', { type: 'video/mp4' })],
          },
        },
        clientX: { value: 100 },
        clientY: { value: 100 },
      })
      tl.dispatchEvent(ev)
      await waitFor(
        () => server.ops.length === 1,
        () => JSON.stringify(server.ops),
      )
      expect(server.uploads[0]!.get('beside')).toBe(refs.$t!)
      expect(server.ops[0]![0]).toMatchObject({
        op: 'update',
        id: refs.$t!,
        clips: [
          { path: 'a.mp4', in: 0, out: 2 },
          { path: 'b.mp4', in: 1, out: 4 },
          { path: 'uploads/雨夜.mp4', in: 0, out: 3 },
        ],
      })
    } finally {
      document.elementsFromPoint = original
      restoreVideo()
    }
  })

  test('从片段推导连线：画布上被片段引用的视频各有一条连线连到时间线；断开连线即删除引用该视频的片段', async () => {
    const { host, server, refs } = await mount([
      ...TIMELINE,
      { op: 'add_file', ref: '$a', path: 'a.mp4', x: 0, y: 900 },
    ])
    const line = `clip:${refs.$t!}:${refs.$a!}`
    await waitFor(
      () => !!host.querySelector(`.canvas-edge-hit[data-edge="${line}"]`),
      () => host.querySelector('.canvas-edges')!.innerHTML.slice(0, 300),
    )
    expect(host.querySelector(`[data-edge="clip:${refs.$t!}:${refs.$v!}"]`)).toBeNull()
    const hit = host.querySelector<SVGPathElement>(`.canvas-edge-hit[data-edge="${line}"]`)!
    pointer(hit as unknown as HTMLElement, 'pointerdown', 10, 10)
    await waitFor(
      () => !!host.querySelector('.canvas-edges path.selected'),
      () => host.querySelector('.canvas-edges')!.innerHTML.slice(0, 300),
    )
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'update', id: refs.$t!, clips: [{ path: 'b.mp4', in: 1, out: 4 }] },
    ])
    await waitFor(
      () => !host.querySelector(`[data-edge="${line}"]`),
      () => host.querySelector('.canvas-edges')!.innerHTML.slice(0, 300),
    )
  })

  test('从视频节点的连接点拖线到时间线上：落在轨道外时完整插入到末尾', async () => {
    const restoreVideo = fakeDurations(5)
    const point = document.elementFromPoint
    const points = document.elementsFromPoint
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const stage = host.querySelector('.canvas-stage')!
      document.elementFromPoint = () => node(host, refs.$t!)
      document.elementsFromPoint = () => [node(host, refs.$t!)]
      pointer(node(host, refs.$v!).querySelector('.canvas-port.out')!, 'pointerdown', 10, 10)
      pointer(stage, 'pointermove', 120, 40)
      await waitFor(
        () => node(host, refs.$t!).classList.contains('link-target'),
        () => node(host, refs.$t!).className,
      )
      pointer(stage, 'pointerup', 120, 40)
      await waitFor(
        () => server.ops.length === 1,
        () => JSON.stringify(server.ops),
      )
      expect(server.ops[0]).toEqual([
        {
          op: 'update',
          id: refs.$t!,
          clips: [
            { path: 'a.mp4', in: 0, out: 2 },
            { path: 'b.mp4', in: 1, out: 4 },
            { path: 'clip.mp4', in: 0, out: 5 },
          ],
        },
      ])
    } finally {
      document.elementFromPoint = point
      document.elementsFromPoint = points
      restoreVideo()
    }
  })

  test('视频被原地改写后，加入时间线时按新文件读取时长', async () => {
    let restoreVideo = fakeDurations(5)
    const point = document.elementFromPoint
    const points = document.elementsFromPoint
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const store = await import('../../lib/store/index.ts')
      const stage = host.querySelector('.canvas-stage')!
      document.elementFromPoint = () => node(host, refs.$t!)
      document.elementsFromPoint = () => [node(host, refs.$t!)]
      const reload = async (revision: string) => {
        const reads = server.reads
        server.setView({ revisions: { 'clip.mp4': revision } })
        store.setState('fileVersion', (v) => v + 1)
        await waitFor(
          () => server.reads > reads,
          () => `reads=${server.reads}`,
        )
        await new Promise((r) => setTimeout(r, 0))
      }
      const link = async (count: number) => {
        pointer(node(host, refs.$v!).querySelector('.canvas-port.out')!, 'pointerdown', 10, 10)
        pointer(stage, 'pointermove', 120, 40)
        await waitFor(
          () => node(host, refs.$t!).classList.contains('link-target'),
          () => node(host, refs.$t!).className,
        )
        pointer(stage, 'pointerup', 120, 40)
        await waitFor(
          () => server.ops.length === count,
          () => JSON.stringify(server.ops),
        )
        const op = server.ops[count - 1]![0] as Extract<CanvasOp, { op: 'update' }>
        return op.clips!.at(-1)
      }
      await reload('1000')
      expect(await link(1)).toEqual({ path: 'clip.mp4', in: 0, out: 5 })

      restoreVideo()
      restoreVideo = fakeDurations(3)
      await reload('2000')
      expect(await link(2)).toEqual({ path: 'clip.mp4', in: 0, out: 3 })
    } finally {
      document.elementFromPoint = point
      document.elementsFromPoint = points
      restoreVideo()
    }
  })

  test('在片段上右键：菜单作用于该片段，创建副本插入其后，删除即移除该片段', async () => {
    const { host, server, refs } = await mount(TIMELINE)
    const clipAt = (i: number) => node(host, refs.$t!).querySelectorAll('.canvas-tl-clip')[i]!
    const menuFor = async (i: number) => {
      clipAt(i).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await waitFor(
        () => !!document.querySelector('.canvas-context-menu'),
        () => document.body.innerHTML.slice(-300),
      )
      return [...document.querySelectorAll<HTMLButtonElement>('.canvas-context-menu button')]
    }
    const items = await menuFor(1)
    expect(items.map((b) => b.querySelector('span')!.textContent)).toContain('创建副本')
    items.find((b) => b.textContent?.startsWith('创建副本'))!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      {
        op: 'update',
        id: refs.$t!,
        clips: [
          { path: 'a.mp4', in: 0, out: 2 },
          { path: 'b.mp4', in: 1, out: 4 },
          { path: 'b.mp4', in: 1, out: 4 },
        ],
      },
    ])
    await waitFor(
      () => node(host, refs.$t!).querySelectorAll('.canvas-tl-clip').length === 3,
      () => '',
    )
    ;(await menuFor(0)).find((b) => b.textContent?.startsWith('删除'))!.click()
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]).toEqual([
      {
        op: 'update',
        id: refs.$t!,
        clips: [
          { path: 'b.mp4', in: 1, out: 4 },
          { path: 'b.mp4', in: 1, out: 4 },
        ],
      },
    ])
  })

  test('Delete：轨道上选中片段时删除该片段而不删除节点；未选中片段时删除节点', async () => {
    const { host, server, refs } = await mount(TIMELINE)
    const { sessionOf } = await import('./timeline.ts')
    const tl = node(host, refs.$t!)
    pointer(tl.querySelector('.canvas-tl-bar')!, 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    await waitFor(
      () => tl.classList.contains('selected'),
      () => tl.className,
    )
    sessionOf(refs.$t!)!.select(1)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      { op: 'update', id: refs.$t!, clips: [{ path: 'a.mp4', in: 0, out: 2 }] },
    ])
    expect(sessionOf(refs.$t!)!.selected()).toBeNull()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await waitFor(
      () => server.ops.length === 2,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[1]).toEqual([{ op: 'remove', id: refs.$t! }])
  })

  test('分割在播放头处把片段一分为二；播放头不在片段内时按钮不可用', async () => {
    const { host, server, refs } = await mount(TIMELINE)
    const { sessionOf } = await import('./timeline.ts')
    const split = node(host, refs.$t!).querySelector<HTMLButtonElement>(
      'button[aria-label="分割"]',
    )!
    sessionOf(refs.$t!)!.seek(0)
    await waitFor(
      () => split.disabled,
      () => String(split.disabled),
    )
    sessionOf(refs.$t!)!.seek(3)
    await waitFor(
      () => !split.disabled,
      () => String(split.disabled),
    )
    split.click()
    await waitFor(
      () => server.ops.length === 1,
      () => JSON.stringify(server.ops),
    )
    expect(server.ops[0]).toEqual([
      {
        op: 'update',
        id: refs.$t!,
        clips: [
          { path: 'a.mp4', in: 0, out: 2 },
          { path: 'b.mp4', in: 1, out: 2 },
          { path: 'b.mp4', in: 2, out: 4 },
        ],
      },
    ])
  })

  test('安卓只在本地页面已确认编解码能力时开放普通和全屏成片导出', async () => {
    const { capabilitiesFor } = await import('../../lib/devices/page.test-helper.ts')
    const store = await import('../../lib/store/index.ts')
    const capabilities = store.state.capabilities
    try {
      store.setState({ capabilities: capabilitiesFor('android') })
      const { host, refs } = await mount(TIMELINE)
      const tl = node(host, refs.$t!)
      expect(tl.querySelector('.canvas-tl-export')).toBeNull()
      store.setState('capabilities', 'features', 'timelineExport', true)
      expect(tl.querySelector('.canvas-tl-export')).not.toBeNull()
      store.setState('capabilities', 'features', 'timelineExport', false)
      tl.querySelector<HTMLButtonElement>('.canvas-tl-full-btn')!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-tl-layer .canvas-tl.full'),
        () => tl.innerHTML,
      )
      expect(document.querySelector('.canvas-tl-layer .canvas-tl-export')).toBeNull()
      expect(document.querySelector('.canvas-tl-layer [aria-label="分割"]')).not.toBeNull()
      store.setState('capabilities', 'features', 'timelineExport', true)
      expect(document.querySelector('.canvas-tl-layer .canvas-tl-export')).not.toBeNull()
      store.setState({ capabilities: capabilitiesFor('linux') })
      expect(document.querySelector('.canvas-tl-layer .canvas-tl-export')).not.toBeNull()
    } finally {
      store.setState({ capabilities })
    }
  })

  test('全屏编辑覆盖应用，预览移入全屏；全屏中 Delete 不删除节点，Esc 退出且预览回到节点', async () => {
    const { host, server, refs } = await mount(TIMELINE)
    const tl = node(host, refs.$t!)
    pointer(tl.querySelector('.canvas-tl-bar')!, 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
    tl.querySelector<HTMLButtonElement>('.canvas-tl-full-btn')!.click()
    await waitFor(
      () => !!document.querySelector('.canvas-tl-layer .canvas-tl.full .canvas-tl-screen'),
      () => document.body.innerHTML.slice(-300),
    )
    expect(tl.querySelector('.canvas-tl-screen')).toBeNull()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await nextTurn()
    expect(server.ops).toHaveLength(0)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await waitFor(
      () => !document.querySelector('.canvas-tl-layer') && !!tl.querySelector('.canvas-tl-screen'),
      () => document.body.innerHTML.slice(-300),
    )
  })

  test('手动和模型请求向同一编码器交付原声、顺序及裁剪区间，换项目后不提交迟到的成片', async () => {
    const renderer = await import('./render.ts')
    const store = await import('../../lib/store/index.ts')
    const initial = store.workspace()
    const clips: unknown[] = []
    const render = spyOn(renderer, 'renderTimeline').mockImplementation(
      async (source, muted, _progress, _signal, write) => {
        clips.push({ muted, source: source.map(({ name, in: start, out }) => [name, start, out]) })
        if (clips.length === 3)
          store.setWorkspace({ id: 'ws_other', root: 'C:/other', name: '其他项目' })
        await write(new Uint8Array(8), 0)
      },
    )
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const button = node(host, refs.$t!).querySelector<HTMLButtonElement>('.canvas-tl-export')!
      for (const requested of [false, true, false]) {
        const before = server.exports.length
        if (requested) store.setExportRequests([{ path: 'board.canvas.json', nodeId: refs.$t! }])
        else button.click()
        await waitFor(
          () => server.exports.length > before && button.getAttribute('aria-label') === '导出',
          () => JSON.stringify(server.exports),
        )
      }
      expect(clips).toEqual(
        Array(3).fill({
          muted: false,
          source: [
            ['a.mp4', 0, 2],
            ['b.mp4', 1, 4],
          ],
        }),
      )
      expect(server.exports).toEqual([
        'start',
        'write',
        'finish',
        'start',
        'write',
        'finish',
        'start',
        'abort',
      ])
    } finally {
      render.mockRestore()
      store.setWorkspace(initial)
    }
  })

  test('导出已取消时编码器的迟到成功不能提交，手动和模型请求都释放本次会话', async () => {
    const renderer = await import('./render.ts')
    const render = spyOn(renderer, 'renderTimeline').mockImplementation(
      async (_clips, _muted, progress, signal) => {
        progress(0.5)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      },
    )
    try {
      const store = await import('../../lib/store/index.ts')
      const { host, server, refs } = await mount(TIMELINE)
      const button = node(host, refs.$t!).querySelector<HTMLButtonElement>('.canvas-tl-export')!
      for (const requested of [false, true]) {
        if (requested) store.setExportRequests([{ path: 'board.canvas.json', nodeId: refs.$t! }])
        else button.click()
        await waitFor(
          () => button.textContent === '50%',
          () => button.outerHTML,
        )
        button.click()
        await waitFor(
          () => button.getAttribute('aria-label') === '导出',
          () => button.outerHTML,
        )
      }
      expect(server.exports).toEqual(['start', 'abort', 'start', 'abort'])
    } finally {
      render.mockRestore()
    }
  })

  test('导出失败：显示原因，通知服务端放弃本次导出，按钮恢复为可再次导出，不保留进度', async () => {
    // 本用例验证导出失败后的界面与上传清理，不依赖编解码库的加载耗时和网络重试。
    const renderer = await import('./render.ts')
    const render = spyOn(renderer, 'renderTimeline').mockRejectedValue(new Error('视频解码失败'))
    try {
      const { host, server, refs } = await mount(TIMELINE)
      const button = node(host, refs.$t!).querySelector<HTMLButtonElement>('.canvas-tl-export')!
      for (let attempt = 1; attempt <= 2; attempt++) {
        button.click()
        await waitFor(
          () => host.querySelector('.canvas-fault')?.textContent === '视频解码失败',
          () => host.querySelector('.canvas-fault')?.textContent ?? button.outerHTML,
        )
        await waitFor(
          () => button.getAttribute('aria-label') === '导出',
          () => button.outerHTML,
        )
        expect(button.textContent).toBe('')
        expect(button.disabled).toBe(false)
        await waitFor(
          () => server.exports.length === attempt * 2,
          () => JSON.stringify(server.exports),
        )
        expect(server.exports).toEqual(
          Array.from({ length: attempt }, () => ['start', 'abort']).flat(),
        )
      }
    } finally {
      render.mockRestore()
    }
  })

  /**
   * 原始失败形状：大模型请求导出时每个打开该项目的界面都开始导出，由先开始的界面认领；
   * 其余界面得到 409，显示「该时间线正在由另一个界面导出」且不再消失，而导出已在另一个界面完成。
   */
  test('请求已由另一个界面认领：本界面不显示错误；用户点击导出时照常显示', async () => {
    const store = await import('../../lib/store/index.ts')
    const { host, server, refs } = await mount(TIMELINE)
    server.exportClaimed = true
    store.setExportRequests([{ path: 'board.canvas.json', nodeId: refs.$t! }])
    await waitFor(
      () => server.exports.includes('start'),
      () => JSON.stringify(server.exports),
    )
    await nextTurn()
    expect(host.querySelector('.canvas-fault')).toBeNull()

    node(host, refs.$t!).querySelector<HTMLButtonElement>('.canvas-tl-export')!.click()
    await waitFor(
      () => host.querySelector('.canvas-fault')?.textContent === '该时间线正在由另一个界面导出',
      () => host.querySelector('.canvas-fault')?.textContent ?? '',
    )
  })

  test('后台会话的时间线继续导出，不切换前台会话的文件或选区', async () => {
    const store = await import('../../lib/store/index.ts')
    const old = store.workspace(),
      previous = store.state.activeConversation
    try {
      store.setWorkspace({ id: 'ws_export', root: 'C:/w', name: '测试项目' })
      store.setState('activeConversation', 'cv_front')
      store.setSidePanel('files')
      store.setOpenFile('前台.md')
      const { server, refs } = await mount(TIMELINE)
      server.exportClaimed = true
      store.applyEvent({
        at: Date.now(),
        seq: 1,
        event: {
          type: 'canvas.export',
          workspaceId: 'ws_export',
          ownerConversationId: 'cv_back',
          path: 'board.canvas.json',
          nodeId: refs.$t!,
        },
      })
      await waitFor(
        () => server.exports.includes('start'),
        () => JSON.stringify(server.exports),
      )
      await nextTurn()
      expect(store.sidePanel()).toBe('files')
      expect(store.openFile()).toBe('前台.md')
      expect(store.panelTabs()).toEqual([])
      expect(store.exportRequests()).toEqual([])
      expect(server.exports).toEqual(['start'])
    } finally {
      store.setWorkspace(old)
      store.setState('activeConversation', previous)
    }
  })

  /** 大模型停止了它请求的导出：服务端结束导出会话，界面的下一次写入得到 404。这是停止，不是本界面的错误。 */
  test('请求的导出被停止：写入被拒绝时不显示错误；用户点击导出时照常显示', async () => {
    const renderer = await import('./render.ts')
    const render = spyOn(renderer, 'renderTimeline').mockImplementation(
      async (_clips, _muted, _progress, _signal, write) => {
        await write(new Uint8Array(8), 0)
      },
    )
    try {
      const store = await import('../../lib/store/index.ts')
      const { host, server, refs } = await mount(TIMELINE)
      server.exportGone = true
      store.setExportRequests([{ path: 'board.canvas.json', nodeId: refs.$t! }])
      await waitFor(
        () => server.exports.includes('abort'),
        () => JSON.stringify(server.exports),
      )
      await nextTurn()
      expect(host.querySelector('.canvas-fault')).toBeNull()

      node(host, refs.$t!).querySelector<HTMLButtonElement>('.canvas-tl-export')!.click()
      await waitFor(
        () =>
          host.querySelector('.canvas-fault')?.textContent === '本次导出已结束或超时，请重新导出',
        () => host.querySelector('.canvas-fault')?.textContent ?? '',
      )
    } finally {
      render.mockRestore()
    }
  })
})

describe('画布：Art', () => {
  const PAGE =
    '<!doctype html><html><head><meta name="viewport" content="width=720, height=1280"></head><body>页</body></html>'
  const CATALOG = {
    ...MODELS,
    providers: [
      {
        name: 'relay',
        models: [
          { id: 'opus', label: 'Opus', known: true },
          { id: 'sonnet', label: 'Sonnet', known: true },
        ],
      },
    ],
    active: { provider: 'relay', model: 'sonnet' },
  }

  /** 页面文件返回 HTML，其余文件照常获取失败。 */
  const servePages = () => {
    const original = globalThis.fetch
    globalThis.fetch = ((url: string) =>
      String(url).includes('.html')
        ? Promise.resolve(new Response(PAGE))
        : original(url)) as unknown as typeof fetch
    return () => {
      globalThis.fetch = original
    }
  }
  const choose = (host: HTMLElement, id: string) => {
    pointer(node(host, id), 'pointerdown', 10, 10)
    pointer(host.querySelector('.canvas-stage')!, 'pointerup', 10, 10)
  }

  test('未单独选中时显示封面；单独选中时运行沙箱中的实时页面，按 viewport 尺寸缩放到节点框；工具条为截图与录制', async () => {
    const back = servePages()
    try {
      const { host, refs } = await mount([
        { op: 'add_file', ref: '$p', path: 'generated/白模.html', x: 0, y: 0, w: 169, h: 300 },
        { op: 'add_file', ref: '$a', path: 'a.png', x: 400, y: 0 },
      ])
      const art = node(host, refs.$p!)
      const frame = () => art.querySelector<HTMLIFrameElement>('iframe.canvas-art-frame')
      expect(art.querySelector('canvas.canvas-bitmap')).not.toBeNull()
      expect(frame()).toBeNull()
      choose(host, refs.$p!)
      await waitFor(
        () => !!frame(),
        () => art.innerHTML,
      )
      const store = await import('../../lib/store/index.ts')
      expect(frame()!.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame()!.src).toBe(`${store.client.base}/art/host`)
      expect([frame()!.width, frame()!.height]).toEqual(['720', '1280'])
      expect(frame()!.style.transform).toBe(`scale(${169 / 720}, ${300 / 1280})`)

      const tools = () => [...host.querySelectorAll<HTMLButtonElement>('.canvas-tools button')]
      expect(tools().map((b) => b.textContent)).toEqual(['截图', '录制'])
      const { capabilitiesFor } = await import('../../lib/devices/page.test-helper.ts')
      const capabilities = store.state.capabilities
      try {
        store.setState({ capabilities: capabilitiesFor('android') })
        store.setState('capabilities', 'features', 'timelineExport', true)
        expect(tools().map((b) => b.textContent)).toEqual(['截图'])
      } finally {
        store.setState({ capabilities })
      }
      tools()[1]!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-menu'),
        () => '',
      )
      expect(
        [...document.querySelectorAll('.canvas-menu button')].map((b) => b.textContent),
      ).toEqual(['5 秒', '10 秒'])

      // 选中其他节点：实时页面关闭，回到封面。
      choose(host, refs.$a!)
      await waitFor(
        () => !frame() && !!art.querySelector('canvas.canvas-bitmap'),
        () => art.innerHTML,
      )
    } finally {
      back()
    }
  })

  test('Art 卡的模型菜单列出对话模型，缺省为当前默认模型；尺寸按宽高比选择，空卡的框随之改变形状', async () => {
    const { host, server, refs } = await mount(
      [{ op: 'add_generate', ref: '$g', output: 'art', x: 0, y: 0 }],
      {},
      CATALOG,
    )
    choose(host, refs.$g!)
    await waitFor(
      () => !!host.querySelector('.canvas-panel'),
      () => host.innerHTML.slice(0, 200),
    )
    expect(host.querySelector('.canvas-prompt')!.getAttribute('data-placeholder')).toBe(
      '描述页面或场景，输入 @ 引用参考图',
    )
    const modelChip = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.model')!
    expect(modelChip.textContent).toBe('Sonnet')
    const params = host.querySelector<HTMLButtonElement>('.canvas-bar .mode-chip.params')!
    expect(params.textContent).toBe('16:9')
    // 按 token 计价，不估算花费。
    expect(host.querySelector('.canvas-price')).toBeNull()

    modelChip.click()
    await waitFor(
      () => !!document.querySelector('.canvas-bar-menu'),
      () => '',
    )
    const items = [...document.querySelectorAll<HTMLButtonElement>('.canvas-bar-menu button')]
    expect(items.map((b) => b.textContent)).toEqual(['Opus', 'Sonnet'])
    items[0]!.click()
    await waitFor(
      () => server.ops.length === 1,
      () => '',
    )
    expect(server.ops[0]!.at(-1)).toEqual({
      op: 'update',
      id: refs.$g!,
      provider: 'relay',
      model: 'opus',
    })

    params.click()
    await waitFor(
      () => !!document.querySelector('.canvas-params-panel'),
      () => '',
    )
    const ratios = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.canvas-params-section .canvas-seg > button',
      ),
    ]
    expect(ratios.map((b) => b.textContent)).toEqual(['16:9', '9:16', '1:1', '4:3', '3:4'])
    ratios[1]!.click()
    await waitFor(
      () => server.ops.length === 2,
      () => '',
    )
    expect(server.ops[1]).toEqual([
      { op: 'update', id: refs.$g!, params: { size: '720x1280' }, w: 169, h: 300 },
    ])
  })

  test('注入：运行时与 importmap 位于 head 最前、页面自己的模块脚本之前；运行时源码可单独解析', async () => {
    const { prepareArt } = await import('./art.ts')
    const html = prepareArt(
      '<!doctype html><html><head><title>t</title><script type="module">import "three"</script></head></html>',
      { lib: 'http://127.0.0.1:7/art/lib/', manual: true },
    )
    const head = html.slice(html.indexOf('<head>') + '<head>'.length)
    expect(head.startsWith('<script>(')).toBe(true)
    const runtime = /^<script>([\s\S]*?)<\/script>/.exec(head)![1]!
    expect(runtime.endsWith('({"lib":"http://127.0.0.1:7/art/lib/","manual":true})')).toBe(true)
    expect(() => new Function(runtime)).not.toThrow()
    const map = /<script type="importmap">(.*?)<\/script>/.exec(html)![1]!
    expect(JSON.parse(map)).toEqual({
      imports: {
        three: 'http://127.0.0.1:7/art/lib/three.module.js',
        'three/addons/': 'http://127.0.0.1:7/art/lib/addons/',
      },
    })
    expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('type="module"'))
  })

  test('从图片新建 Art 卡：图片作为参考图连入；Art 节点没有「从此节点生成」', async () => {
    const back = servePages()
    try {
      const { host, server, refs } = await mount([
        ...FILES,
        { op: 'add_file', ref: '$p', path: 'generated/白模.html', x: 0, y: 400 },
      ])
      expect(node(host, refs.$p!).querySelector('.canvas-port.out')).toBeNull()
      node(host, refs.$a!).querySelector<HTMLButtonElement>('.canvas-port.out')!.click()
      await waitFor(
        () => !!document.querySelector('.canvas-menu'),
        () => '',
      )
      ;[...document.querySelectorAll<HTMLButtonElement>('.canvas-menu button')]
        .find((b) => b.textContent?.includes('Art 生成'))!
        .click()
      await waitFor(
        () => server.ops.length === 1,
        () => '',
      )
      expect(server.ops[0]).toEqual([
        { op: 'add_generate', ref: '$n', output: 'art', beside: refs.$a! },
        { op: 'connect', from: refs.$a!, to: '$n', role: 'reference' },
      ])
    } finally {
      back()
    }
  })
})

describe('画布：触屏长按', () => {
  test('长按节点弹出右键菜单，节点不移动；松开后不再提交移动', async () => {
    const { host, server, refs } = await mount(FILES)
    const stage = host.querySelector('.canvas-stage')!
    const touch = { pointerType: 'touch' }
    pointer(node(host, refs.$a!), 'pointerdown', 10, 10, touch)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(document.querySelector('.canvas-menu, [role="menu"]')).not.toBeNull()
    pointer(stage, 'pointerup', 10, 10, touch)
    await nextTurn()
    expect(server.ops).toEqual([])
  })
})
