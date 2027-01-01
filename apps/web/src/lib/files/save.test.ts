/** 覆盖控制端另存为：选择后读取原工作区，完整才提交，取消和中断均保留原件。 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const A = { id: 'ws_a', root: '/target', name: 'A' }
const product = { path: '成果/同名 文件.zip', name: '同名 文件.zip', size: 4, mtime: 1234 }
const globals = globalThis as Record<string, unknown>
let save: typeof import('./save.ts')
let store: typeof import('../store/index.ts')
const requests: string[] = []
const responseBytes = new Uint8Array([1, 0, 255, 4])
// DOM 环境把 Web 写入流替换为 Node 的 Writable，无法与 fetch 响应的 pipeTo 配合。
const webStreams = { WritableStream, TransformStream, Response, AbortController, AbortSignal }

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  Object.assign(globalThis, webStreams)
  sessionStorage.setItem(
    'qywork.target',
    JSON.stringify({ deviceId: 'phone', platform: 'android', name: '手机' }),
  )
  store = await import('../store/index.ts')
  save = await import('./save.ts')
})
beforeEach(() => {
  store.setWorkspace(A)
  store.client.raw = async (path) => {
    requests.push(path)
    return new Response(responseBytes)
  }
})
afterEach(() => {
  delete globals.__TAURI_INTERNALS__
  Reflect.deleteProperty(window, 'showSaveFilePicker')
  Reflect.deleteProperty(window, '__QYWORK_SAVE_FILE__')
  requests.length = 0
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function sink() {
  const bytes: number[] = []
  const result: string[] = []
  const stream = new WritableStream<Uint8Array>({
    write(chunk) {
      bytes.push(...chunk)
    },
    close() {
      result.push('saved')
    },
    abort() {
      result.push('aborted')
    },
  })
  return { bytes, result, stream }
}

test('网页取消不读取；系统选择位置期间切换项目仍取原项目原件', async () => {
  Reflect.set(window, 'showSaveFilePicker', async () => {
    throw new DOMException('取消', 'AbortError')
  })
  await save.saveProduct(product)
  expect(requests).toEqual([])
  const out = sink()
  Reflect.set(window, 'showSaveFilePicker', async (options: unknown) => {
    expect(options).toEqual({ suggestedName: product.name })
    store.setWorkspace({ ...A, id: 'ws_b' })
    return { createWritable: async () => out.stream }
  })
  await save.saveProduct(product)
  const url = new URL(requests[0]!, location.href)
  expect(url.pathname).toBe('/api/files/raw')
  expect(url.searchParams.get('ws')).toBe(A.id)
  expect(url.searchParams.get('path')).toBe(product.path)
  expect(url.searchParams.get('v')).toBe('1234')
  expect(url.searchParams.get('download')).toBe('1')
  expect(out.bytes).toEqual([...responseBytes])
  expect(out.result).toEqual(['saved'])
})

test('保存窗口未返回时离开设备页面，迟到的位置回执不再读取或提交', async () => {
  const out = sink()
  const pick = Promise.withResolvers<typeof out.stream>()
  Reflect.set(window, '__QYWORK_SAVE_FILE__', () => pick.promise)
  const pending = save.saveAttachment(product, 'cv_a')
  window.dispatchEvent(new Event('pagehide'))
  pick.resolve(out.stream)
  await pending
  expect(requests).toEqual([])
  expect(out.result).toEqual(['aborted'])
})

test('安卓保存桥只接收建议名与字节，取消不请求，响应截断不提交', async () => {
  Reflect.set(window, '__QYWORK_SAVE_FILE__', async () => null)
  await save.saveAttachment(product, 'cv_a')
  expect(requests).toEqual([])
  for (const size of [4, 5]) {
    const out = sink()
    Reflect.set(window, '__QYWORK_SAVE_FILE__', async (name: string) => {
      expect(name).toBe(product.name)
      return out.stream
    })
    const saving = save.saveAttachment({ ...product, size }, 'cv_a')
    if (size === 4) await saving
    else await expect(saving).rejects.toThrow('大小不符')
    expect(out.result).toEqual([size === 4 ? 'saved' : 'aborted'])
    const url = new URL(requests.at(-1)!, location.href)
    expect(url.pathname).toBe('/api/attachments/raw')
    expect(url.searchParams.get('ws')).toBe(A.id)
    expect(url.searchParams.get('conversation')).toBe('cv_a')
    expect(url.searchParams.get('download')).toBe('1')
  }
})

test('桌面保存经二进制 IPC 分段写入；确认长度后才提交，超长时释放临时文件', async () => {
  const events: string[] = []
  globals.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: unknown) => {
      events.push(cmd)
      if (cmd === 'begin_file_save') {
        expect(args).toEqual({ fileName: product.name })
        return 0x10203
      }
      if (cmd === 'write_file_chunk')
        expect(Array.from(args as Uint8Array)).toEqual([3, 2, 1, 0, ...responseBytes])
      if (cmd === 'finish_file_save') expect(args).toEqual({ rid: 0x10203, size: 4 })
    },
  }
  expect(save.canSaveHere()).toBe(true)
  await save.saveProduct(product)
  await expect(save.saveProduct({ ...product, size: 3 })).rejects.toThrow('文件大小已变化')
  expect(events).toEqual([
    'begin_file_save',
    'write_file_chunk',
    'finish_file_save',
    'begin_file_save',
    'plugin:resources|close',
  ])
})
