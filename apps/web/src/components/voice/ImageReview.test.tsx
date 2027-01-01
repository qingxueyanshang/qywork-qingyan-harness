/** 画面裁剪与遮蔽的边界，取消、传输授权、迟到的导出结果。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => GlobalRegistrator.register())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('反向选区不包含外部像素，遮蔽覆盖边缘，空选区无效', async () => {
  const { region } = await import('./ImageReview.tsx')
  const start = { x: 10.6, y: 20.1 },
    end = { x: 0.1, y: 5.9 }
  expect(region(start, end, false)).toEqual({ x: 1, y: 6, w: 9, h: 14 })
  expect(region(start, end, true)).toEqual({ x: 0, y: 5, w: 11, h: 16 })
  expect(region(start, start, false)).toBeNull()
})

test('截图仍在解码时退后台，返回后不恢复旧预览', async () => {
  const { render, delegateEvents } = await import('solid-js/web')
  const { ImageReview } = await import('./ImageReview.tsx')
  delegateEvents(['click', 'change'])
  const host = document.createElement('div')
  document.body.append(host)
  const previous = globalThis.createImageBitmap
  const decoded = Promise.withResolvers<ImageBitmap>()
  let released = false
  Object.assign(globalThis, { createImageBitmap: () => decoded.promise })
  const dispose = render(
    () => (
      <ImageReview
        target="原会话"
        source={undefined}
        call={false}
        screen={() => {}}
        accept={() => {
          throw Error('没有确认')
        }}
        cancel={() => dispose()}
      />
    ),
    host,
  )
  try {
    const input = document.querySelector('dialog input')!
    Object.defineProperty(input, 'files', { value: [new File(['pixels'], '截图.png')] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Reflect.deleteProperty(document, 'hidden')
    decoded.resolve({
      width: 30,
      height: 20,
      close: () => {
        released = true
      },
    } as ImageBitmap)
    await Bun.sleep(0)
    expect(document.querySelector('dialog') === null).toBe(true)
    expect(released).toBe(true)
  } finally {
    Reflect.deleteProperty(document, 'hidden')
    dispose()
    host.remove()
    Object.assign(globalThis, { createImageBitmap: previous })
  }
})

test('本地预览没有上传，取消后即使编码完成也不交付，确认时只交付单幅图片', async () => {
  const { render, delegateEvents } = await import('solid-js/web')
  const { ImageReview } = await import('./ImageReview.tsx')
  delegateEvents(['click'])
  const original = {
    decode: globalThis.createImageBitmap,
    context: HTMLCanvasElement.prototype.getContext,
    blob: HTMLCanvasElement.prototype.toBlob,
  }
  const replies: File[] = []
  const encoded: BlobCallback[] = []
  let closed = 0
  Object.assign(globalThis, {
    createImageBitmap: async () => ({ width: 40, height: 30, close: () => closed++ }),
  })
  Object.assign(HTMLCanvasElement.prototype, {
    getContext: () => ({ drawImage: () => {}, fillRect: () => {}, clearRect: () => {} }),
    toBlob: (callback: BlobCallback) => encoded.push(callback),
  })
  try {
    for (const cancel of [true, false]) {
      const host = document.createElement('div')
      document.body.append(host)
      const dispose = render(
        () => (
          <ImageReview
            target="本机 · 甲 · 指定模型"
            call={true}
            source={new Blob(['pixels'])}
            cancel={() => dispose()}
            screen={() => {}}
            accept={(file) => replies.push(file)}
          />
        ),
        host,
      )
      const action = (text: string) =>
        [...document.querySelectorAll('dialog button')].find((b) => b.textContent === text) as
          | HTMLButtonElement
          | undefined
      await until(() => !!action('上传供下句使用'), '本地确认')
      expect(document.querySelector('dialog')?.textContent).toContain('本机 · 甲 · 指定模型')
      expect(replies).toEqual([])
      action('上传供下句使用')!.click()
      action('上传至草稿')!.click()
      expect(encoded.length).toBe(1)
      if (cancel) action('取消')!.click()
      encoded.shift()!(new Blob(['approved']))
      if (!cancel) dispose()
      expect(replies.length).toBe(cancel ? 0 : 1)
      host.remove()
    }
    expect(closed).toBe(2)
    expect(replies[0]?.type).toBe('image/png')
  } finally {
    Object.assign(globalThis, { createImageBitmap: original.decode })
    Object.assign(HTMLCanvasElement.prototype, {
      getContext: original.context,
      toBlob: original.blob,
    })
  }
})
