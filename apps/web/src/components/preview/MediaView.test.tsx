/** 覆盖 MediaView 的首帧显示、读取失败、切换与挂起期间的撤销。 */
import { afterAll, afterEach, beforeAll, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(() => GlobalRegistrator.unregister())
afterEach(() => jest.restoreAllMocks())

async function setup() {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { MediaView } = await import('./MediaView.tsx')
  const { HoldSwitch } = await import('../HoldSwitch.tsx')
  const host = document.createElement('div')
  const media: HTMLMediaElement[] = []
  const create = document.createElement.bind(document)
  spyOn(document, 'createElement').mockImplementation(
    (tag: string, options?: ElementCreationOptions) => {
      const element = create(tag, options)
      if (element instanceof HTMLMediaElement) media.push(element)
      return element
    },
  )
  return { createSignal, render, MediaView, HoldSwitch, host, media }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('有首帧前只显示加载条，成功后显示已加载的播放器，切换与卸载时释放媒体', async () => {
  const { createSignal, render, MediaView, host, media } = await setup()
  const [src, setSrc] = createSignal('a.mp4')
  const dispose = render(() => <MediaView kind="video" src={src()} />, host)
  try {
    const a = media[0]!
    expect(a.ownerDocument).toBe(document)
    expect(a.preload).toBe('auto')
    a.dispatchEvent(new Event('loadedmetadata'))
    expect(host.firstElementChild?.className).toBe('preview-loading')
    expect(host.querySelector('video')).toBeNull()
    a.dispatchEvent(new Event('loadeddata'))
    expect(host.querySelector('.preview-video video')).toBe(a)
    expect(host.querySelector('.preview-loading')).toBeNull()
    setSrc('b.mp4')
    expect(a.hasAttribute('src')).toBe(false)
    a.dispatchEvent(new Event('error'))
    expect(host.firstElementChild?.className).toBe('preview-loading')
    expect(host.querySelector('video')).toBeNull()
    const b = media[1]!
    b.dispatchEvent(new Event('error'))
    expect(host.textContent).toBe('无法播放此文件')
    setSrc('c.mp4')
    media[2]!.dispatchEvent(new Event('loadeddata'))
    expect(host.querySelector<HTMLMediaElement>('video')).toBe(media[2]!)
  } finally {
    dispose()
  }
  expect(media.every((el) => !el.hasAttribute('src'))).toBe(true)
})

test('首帧已解码但预览仍挂起时不把播放器移入模板，显示时挂载同一元素', async () => {
  const { createSignal, render, MediaView, HoldSwitch, host, media } = await setup()
  const { suspendUntil } = await import('../../lib/resource.ts')
  const [key, setKey] = createSignal('text')
  const [ready, setReady] = createSignal(false)
  let body!: HTMLDivElement
  const Preview = () => {
    suspendUntil(ready, null)
    return (
      <div ref={body}>
        <MediaView kind="video" src="clip.mp4" />
      </div>
    )
  }
  document.body.append(host)
  const dispose = render(
    () => <HoldSwitch key={key()}>{(k) => (k === 'text' ? <p>文字</p> : <Preview />)}</HoldSwitch>,
    host,
  )
  try {
    await flush()
    setKey('video')
    const player = media[0]!
    player.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(host.textContent).toBe('文字')
    expect(body.querySelector('video')).toBeNull()
    setReady(true)
    await flush()
    expect(host.querySelector<HTMLMediaElement>('.preview-video video')).toBe(player)
    expect(player.isConnected).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

test('从画布切换到文件页时，内层预览先就绪也要等文件页显示后再插入播放器', async () => {
  const { createSignal, render, MediaView, HoldSwitch, host, media } = await setup()
  const { suspendUntil } = await import('../../lib/resource.ts')
  const [page, setPage] = createSignal('canvas')
  const [treeReady, setTreeReady] = createSignal(false)
  let pane!: HTMLDivElement
  const Files = () => {
    suspendUntil(treeReady, null)
    return (
      <div ref={pane}>
        <HoldSwitch key="clip.mp4">{(path) => <MediaView kind="video" src={path} />}</HoldSwitch>
      </div>
    )
  }
  document.body.append(host)
  const dispose = render(
    () => (
      <HoldSwitch key={page()}>{(key) => (key === 'canvas' ? <p>画布</p> : <Files />)}</HoldSwitch>
    ),
    host,
  )
  try {
    await flush()
    setPage('files')
    await flush()
    const video = media[0]!
    expect(video.src).toContain('clip.mp4')
    video.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(host.textContent).toBe('画布')
    expect(pane.querySelector('.preview-video')).not.toBeNull()
    expect(pane.querySelector('video')).toBeNull()
    setTreeReady(true)
    await flush()
    expect(host.querySelector('.preview-video video')).toBe(video)
    expect(media).toHaveLength(1)
  } finally {
    dispose()
    host.remove()
  }
})

test.each([
  [1, '媒体加载已中止'],
  [2, '媒体加载发生网络错误'],
  [3, '媒体解码失败'],
  [4, '播放器无法使用此媒体源'],
] as const)('按 MediaError 代码 %i 显示失败原因', async (code, reason) => {
  const { render, MediaView, host, media } = await setup()
  const dispose = render(() => <MediaView kind="video" src="clip.mp4" />, host)
  try {
    Object.defineProperty(media[0], 'error', { value: { code } })
    media[0]!.dispatchEvent(new Event('error'))
    expect(host.firstElementChild?.className).toBe('preview-note')
    expect(host.textContent).toBe(reason)
  } finally {
    dispose()
  }
})

test('尚未显示的分栏可加载媒体；取消、失败与音频就绪均不阻塞切换', async () => {
  const { createSignal, render, MediaView, HoldSwitch, host, media } = await setup()
  const [key, setKey] = createSignal('note')
  const dispose = render(
    () => (
      <HoldSwitch key={key()}>
        {(k) => (k === 'note' ? <p>文字</p> : <MediaView kind="audio" src={k} />)}
      </HoldSwitch>
    ),
    host,
  )
  try {
    await flush()
    setKey('cancel.wav')
    await flush()
    expect(host.textContent).toBe('文字')
    const cancelled = media[0]!
    expect(cancelled.isConnected).toBe(false)
    expect(cancelled.src).toContain('cancel.wav')
    setKey('bad.wav')
    expect(cancelled.hasAttribute('src')).toBe(false)
    cancelled.dispatchEvent(new Event('loadeddata'))
    media[1]!.dispatchEvent(new Event('error'))
    await flush()
    expect(host.textContent).toBe('无法播放此文件')
    setKey('valid.wav')
    await flush()
    expect(host.querySelector('audio')).toBeNull()
    media[2]!.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(host.querySelector('audio.preview-audio')).toBe(media[2]!)
    expect(host.querySelector('.preview-note')).toBeNull()
  } finally {
    dispose()
  }
})
