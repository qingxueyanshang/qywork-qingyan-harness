/** 覆盖图片预览的刷新位置、资源切换、加载失败恢复、缩放快捷键与按显示尺寸取缩小的版本；实际布局由浏览器检查。 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let dispose: (() => void) | undefined
let measure: (width: number, height: number) => void
let originalObserver: typeof ResizeObserver

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
  originalObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      measure = (width, height) => {
        callback(
          [{ contentRect: { width, height } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        )
      }
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
})

afterEach(async () => {
  dispose?.()
  document.body.replaceChildren()
  // 缩放模式与阅读位置在挂载之间保留（刷新恢复），每条用例从未记录的状态开始。
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  sessionStorage.clear()
})

afterAll(async () => {
  globalThis.ResizeObserver = originalObserver
  await GlobalRegistrator.unregister()
})

async function mount(
  pixels: { w: number; h: number } | null = null,
  readRemote?: (path: string, signal: AbortSignal) => Promise<Response>,
) {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { default: FileImageView } = await import('./FileImageView.tsx')
  const { PreviewToolsContext } = await import('./preview/tools.ts')
  type Render = import('./preview/tools.ts').ToolsRender
  const [preview, setPreview] = createSignal({ src: '/long.png?v=1', path: 'long.png' })
  // 与文件页相同：视图提供的控件渲染在标题行中。
  const [tools, setTools] = createSignal<Render | null>(null)
  const slot = {
    show: (r: Render) => setTools(() => r),
    hide: (r: Render) => {
      if (tools() === r) setTools(null)
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <PreviewToolsContext.Provider value={slot}>
        <span class="preview-tools">{tools()?.()}</span>
        <FileImageView
          src={preview().src}
          path={preview().path}
          pixels={pixels}
          readRemote={readRemote}
        />
      </PreviewToolsContext.Provider>
    ),
    host,
  )
  measure(800, 600)
  const image = host.querySelector('img')!
  const load = (width: number, height: number) => {
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: width },
      naturalHeight: { configurable: true, value: height },
    })
    image.dispatchEvent(new Event('load'))
  }
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === label)!
  return { host, setPreview, image, load, button }
}

test('同一资源的预览结果刷新时保留缩放与长图阅读位置，仅在切换图片时重置', async () => {
  const { host, setPreview, image, load, button } = await mount()
  load(1000, 10000)
  button('适应宽度').click()
  const viewport = host.querySelector<HTMLElement>('.image-preview-viewport')!
  viewport.scrollTop = 3000
  const width = image.style.width
  setPreview({ src: '/long.png?v=1', path: 'long.png' })
  expect(button('适应宽度').getAttribute('aria-pressed')).toBe('true')
  expect(image.style.width).toBe(width)
  expect(viewport.scrollTop).toBe(3000)

  setPreview({ src: '/portrait.png?v=1', path: 'portrait.png' })
  expect(button('适应窗口').getAttribute('aria-pressed')).toBe('true')
  expect(viewport.scrollTop).toBe(0)
  expect(button('适应窗口').disabled).toBe(true)
  load(1080, 1920)
  expect(button('适应窗口').disabled).toBe(false)
  expect(image.style.visibility).toBe('visible')
})

/** 原始失败形状：整页刷新后图片回到「适应窗口」与顶部。刷新以 `flushSession` 后重新挂载模拟。 */
test('刷新后同一张图片恢复缩放模式与阅读位置', async () => {
  const { flushSession } = await import('../lib/session.ts')
  const first = await mount()
  first.load(1000, 10000)
  first.button('适应宽度').click()
  const before = first.host.querySelector<HTMLElement>('.image-preview-viewport')!
  before.scrollTop = 3000
  before.dispatchEvent(new Event('scroll'))
  dispose?.()
  document.body.replaceChildren()
  flushSession()

  const second = await mount()
  expect(second.button('适应宽度').getAttribute('aria-pressed')).toBe('true')
  second.load(1000, 10000)
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(second.host.querySelector<HTMLElement>('.image-preview-viewport')!.scrollTop).toBe(3000)
})

test('加载失败时显示错误并禁用缩放，切换到有效图片后恢复', async () => {
  const { host, setPreview, image, load, button } = await mount()
  image.dispatchEvent(new Event('error'))
  expect(host.textContent).toContain('无法加载图片')
  expect(button('适应窗口').disabled).toBe(true)
  setPreview({ src: '/valid.png?v=1', path: 'valid.png' })
  load(120, 80)
  expect(host.textContent).not.toContain('无法加载图片')
  expect(button('适应窗口').disabled).toBe(false)
  expect(image.style.width).toBe('120px')
  expect(image.style.height).toBe('80px')
})

test('远程图片只读一次，缩放时保留可用预览，迟到的原图不能替换其他文件', async () => {
  const { until } = await import('@qywork/core/until.test-helper')
  const pending: { path: string; signal: AbortSignal; finish: (res: Response) => void }[] = []
  const native = HTMLImageElement.prototype.decode
  HTMLImageElement.prototype.decode = async function () {
    expect(this.src).toStartWith('blob:')
    Object.defineProperty(this, 'naturalWidth', { value: 1024 })
  }
  try {
    const { image, setPreview, button, host } = await mount(
      { w: 4000, h: 2000 },
      (path, signal) => new Promise((finish) => pending.push({ path, signal, finish })),
    )
    expect(image.hasAttribute('src')).toBe(false)
    expect(pending[0]?.path).toMatch(/^\/long.png\?v=1&w=\d+$/)
    pending[0]!.finish(new Response('first'))
    await until(() => image.src.startsWith('blob:'), '显示远程图片')
    const first = image.src
    expect(pending).toHaveLength(1)
    button('100%').click()
    expect(pending[1]?.path).toBe('/long.png?v=1')
    expect(image.src).toBe(first)
    setPreview({ src: '/next.png?v=2', path: 'next.png' })
    expect(pending[1]?.signal.aborted).toBe(true)
    pending[2]!.finish(new Response('next'))
    await until(() => image.src !== first, '显示下一张图')
    const next = image.src
    pending[1]!.finish(new Response('old'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(image.src).toBe(next)
    setPreview({ src: '/missing.png?v=3', path: 'missing.png' })
    pending[3]!.finish(new Response(null, { status: 404 }))
    await until(() => !!host.querySelector('.preview-note'), '读取失败结束等待')
  } finally {
    HTMLImageElement.prototype.decode = native
  }
})

test('解码完成时直接显示原图尺寸，已取消的解码失败不覆盖当前图片', async () => {
  const pending: { image: HTMLImageElement; done: () => void; fail: () => void }[] = []
  const native = HTMLImageElement.prototype.decode
  HTMLImageElement.prototype.decode = function () {
    return new Promise<void>((done, fail) => pending.push({ image: this, done, fail }))
  }
  try {
    const { host, image, setPreview } = await mount()
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull()
    setPreview({ path: 'current.png', src: '/current.png' })
    const second = pending[1]!
    Object.defineProperties(second.image, {
      naturalWidth: { value: 400 },
      naturalHeight: { value: 300 },
    })
    second.done()
    pending[0]!.fail()
    await Promise.resolve()
    expect(host.querySelector('[role="progressbar"]')).toBeNull()
    expect(host.querySelector('.preview-note')).toBeNull()
    expect(image.style.width).toBe('400px')
    setPreview({ path: 'broken.png', src: '/broken.png' })
    pending[2]!.fail()
    await Promise.resolve()
    expect(host.querySelector('[role="progressbar"]')).toBeNull()
    expect(host.querySelector('.preview-note')?.textContent).toBe('无法加载图片')
  } finally {
    HTMLImageElement.prototype.decode = native
  }
})

/** 原始失败形状：图片只能用按钮缩放，Ctrl+滚轮与 Ctrl+加减号没有反应。 */
test('Ctrl+滚轮缩放图片，未按 Ctrl 的滚轮不缩放', async () => {
  const { host, load } = await mount()
  load(1000, 500)
  const viewport = host.querySelector<HTMLElement>('.image-preview-viewport')!
  const ratio = () => host.querySelector('output')!.textContent
  expect(ratio()).toBe('80%')

  const plain = new WheelEvent('wheel', { deltaY: -100, cancelable: true })
  viewport.dispatchEvent(plain)
  expect(plain.defaultPrevented).toBe(false)
  expect(ratio()).toBe('80%')

  const zoomed = new WheelEvent('wheel', { deltaY: -100, cancelable: true })
  // 测试环境的 WheelEvent 不读取初始化参数中的 ctrlKey，在事件上直接定义。
  Object.defineProperty(zoomed, 'ctrlKey', { value: true })
  viewport.dispatchEvent(zoomed)
  expect(zoomed.defaultPrevented).toBe(true)
  // 一格约 100 像素，放大 e^0.15 倍。
  expect(ratio()).toBe('93%')
})

test('Ctrl+加减号缩放图片，Ctrl+0 回到适应窗口；焦点在输入框中或图片隐藏时不响应', async () => {
  const { host, load, button } = await mount()
  load(1000, 500)
  const viewport = host.querySelector<HTMLElement>('.image-preview-viewport')!
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 800 })
  const ratio = () => host.querySelector('output')!.textContent
  const press = (key: string, target: EventTarget = document.body) => {
    const event = new KeyboardEvent('keydown', {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  expect(press('=')).toBe(true)
  expect(ratio()).toBe('100%')
  expect(press('-')).toBe(true)
  expect(ratio()).toBe('80%')
  press('+')
  expect(button('适应窗口').getAttribute('aria-pressed')).toBe('false')
  expect(press('0')).toBe(true)
  expect(button('适应窗口').getAttribute('aria-pressed')).toBe('true')

  const input = document.createElement('input')
  document.body.append(input)
  expect(press('=', input)).toBe(false)
  expect(ratio()).toBe('80%')

  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 0 })
  expect(press('=')).toBe(false)
  expect(ratio()).toBe('80%')
})

/** 原始失败形状：记录按带修改时间的地址匹配，图片被改写后缩放回到适应窗口、滚动回到顶部。 */
test('图片被改写后按路径保留缩放与阅读位置', async () => {
  const { host, setPreview, load, button } = await mount()
  load(1000, 10000)
  button('适应宽度').click()
  const viewport = host.querySelector<HTMLElement>('.image-preview-viewport')!
  viewport.scrollTop = 3000
  viewport.dispatchEvent(new Event('scroll'))

  setPreview({ src: '/long.png?v=2', path: 'long.png' })
  expect(button('适应宽度').getAttribute('aria-pressed')).toBe('true')
  load(1000, 10000)
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(viewport.scrollTop).toBe(3000)
})

test('桌面端直接加载本机原图，不等待服务端生成缩图', async () => {
  const shell = globalThis as Record<string, unknown>
  const saved = shell.__TAURI_INTERNALS__
  shell.__TAURI_INTERNALS__ = { metadata: { currentWebview: { label: 'main' } } }
  try {
    const { image } = await mount({ w: 4761, h: 6735 })
    expect(image.getAttribute('src')).toBe('/long.png?v=1')
  } finally {
    shell.__TAURI_INTERNALS__ = saved
  }
})

/**
 * 原始失败形状：远程访问时打开 9.8 MB 的图片，按原图传输，差网络下 32 秒才显示。
 * 给出原图宽高时先取按窗口宽度缩小的版本；放大到 100% 时另取原图，解码完成后替换；缩放比例按原图宽高计算。
 */
test('给出原图宽高时先取缩小的版本，放大超过该版本时换为原图，比例按原图计算', async () => {
  const { image, load, button } = await mount({ w: 4000, h: 2000 })
  const first = new URL(image.getAttribute('src')!, location.href)
  expect(first.searchParams.get('w')).toBe(
    String(Math.max(512, 2 ** Math.ceil(Math.log2(innerWidth)))),
  )
  load(1024, 512)
  button('100%').click()
  expect(image.style.width).toBe('4000px')
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(new URL(image.getAttribute('src')!, location.href).searchParams.has('w')).toBe(false)
})
