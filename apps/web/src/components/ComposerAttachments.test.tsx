/** 覆盖远程输入框的选择器、系统路径与项目树来源、延迟回执、取消、刷新、重试和消息提交。 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { type Attachment, attachmentTypeOf, mimeOf } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

const A = { id: 'ws_a', root: '/phone/work', name: '同名' }
const B = { id: 'ws_b', root: '/phone/b', name: '同名' }
const globals = globalThis as Record<string, unknown>
const handlers = new Map<string, (e: unknown) => void>()
const opened: string[] = []
let dispose = () => {}
let store: typeof import('../lib/store/index.ts')
const uploads: {
  query: URLSearchParams
  file: File
  signal: AbortSignal
  reply: (size?: number) => void
  fail: () => void
}[] = []
const sent: { clientRequestId: string; conversationId: string; attachments: Attachment[] }[] = []

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  sessionStorage.setItem(
    'qywork.target',
    JSON.stringify({ deviceId: 'phone', name: '手机', platform: 'android' }),
  )
  const callbacks: ((e: unknown) => void)[] = []
  globals.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    transformCallback: (cb: (e: unknown) => void) => callbacks.push(cb) - 1,
    invoke: async (cmd: string, args: { event: string; handler: number; path: string }) => {
      if (cmd === 'plugin:event|listen') handlers.set(args.event, callbacks[args.handler]!)
      if (cmd === 'pick_files') opened.push('原生选择器')
      if (cmd === 'open_dropped_file') {
        opened.push(args.path)
        return [1, 3]
      }
      if (cmd === 'read_dropped_file') return new Uint8Array([1, 2, 255]).buffer
    },
  }
  store = await import('../lib/store/index.ts')
  store.client.send = (cmd) => {
    if (cmd.type === 'message.send') sent.push(cmd as never)
    return true
  }
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models')
      return {
        providers: [{ name: 'test', models: [{ id: 'test' }] }],
        library: [],
        active: { provider: 'test', model: 'test' },
      } as T
    if (!path.startsWith('/api/attachments?')) return {} as T
    const query = new URL(path, location.href).searchParams
    const file = init!.body as File
    const name = decodeURIComponent(new Headers(init!.headers).get('x-attachment-name')!)
    return new Promise<T>((resolve, reject) => {
      uploads.push({
        query,
        file,
        signal: init!.signal!,
        fail: () => reject(new Error('连接已断开')),
        reply: (size = file.size) =>
          resolve({
            attachment: {
              name,
              size,
              type: attachmentTypeOf(name),
              mime: mimeOf(name),
              path: `/phone/attachments/${query.get('conversation')}/file-${name}`,
            },
          } as T),
      })
    })
  }
  await (await import('../lib/store/settings.ts')).reloadModelCatalog()
})
afterEach(async () => {
  dispose()
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  sessionStorage.clear()
  document.body.replaceChildren()
  opened.length = uploads.length = sent.length = 0
})
afterAll(async () => {
  delete globals.__TAURI_INTERNALS__
  await GlobalRegistrator.unregister()
})

async function mount() {
  const { render } = await import('solid-js/web')
  const { Composer } = await import('./Composer.tsx')
  store.setWorkspace(A)
  store.setState({
    activeConversation: 'cv_a',
    conversations: [{ id: 'cv_a', provider: 'test', model: 'test' }] as never,
    busyConversations: [],
    followUps: [],
  })
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Composer empty={false} />, host)
  host.querySelector<HTMLElement>('.composer-wrap')!.getBoundingClientRect = () =>
    ({ left: 0, right: 500, top: 0, bottom: 200 }) as DOMRect
  const textarea = host.querySelector('textarea')!
  const enter = () =>
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
  const paste = (...files: File[]) => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files } })
    textarea.dispatchEvent(event)
  }
  return { host, textarea, enter, paste }
}

test('系统拖放上传实际字节，项目树拖放只引用执行端路径，上传完成前不能提交正文', async () => {
  const { host, textarea, enter } = await mount()
  const source = 'C:\\private\\同名.txt'
  handlers.get('tauri://drag-drop')!({ payload: { paths: [source], position: { x: 30, y: 30 } } })
  await until(() => uploads.length === 1, '系统拖放已上传')
  const first = uploads[0]!
  expect(Array.from(new Uint8Array(await first.file.arrayBuffer()))).toEqual([1, 2, 255])
  expect(first.file.name).toBe('同名.txt')
  expect(first.query.get('size')).toBe('3')
  expect(first.query.toString()).not.toContain('private')
  store.dropFile('同名.txt', { x: 10, y: 10 })
  expect(opened).toEqual([source])
  textarea.value = '请读取'
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  enter()
  expect(sent).toEqual([])
  expect(host.querySelector<HTMLButtonElement>('.send-btn')!.disabled).toBe(true)
  first.reply()
  await until(() => !host.querySelector('.busy'), '收到上传回执')
  enter()
  expect(sent).toHaveLength(1)
  expect(sent[0]?.attachments.map((a) => a.path)).toEqual([
    '/phone/work/同名.txt',
    '/phone/attachments/cv_a/file-同名.txt',
  ])
  expect(JSON.stringify(sent)).not.toContain('private')
})

test('上传状态独立于长名称，图片与文件的提示均使用原名，提交保留实际路径', async () => {
  const { host, paste, enter } = await mount()
  const image = `Screenshot_${'0123456789'.repeat(8)}.png`
  const file = `${'验收记录'.repeat(12)}.pdf`
  paste(new File(['image'], image), new File(['document'], file))
  const busy = Array.from(host.querySelectorAll<HTMLElement>('.attach-chip.busy'))
  expect(busy.map((el) => el.dataset.tip)).toEqual([image, file])
  expect(busy.map((el) => el.querySelector('.attach-status')?.textContent)).toEqual([
    '上传中 2',
    '上传中 2',
  ])
  uploads[0]!.reply()
  await until(() => uploads.length === 2, '图片上传完成')
  expect(host.querySelector('.attach-image')?.getAttribute('data-tip')).toBe(image)
  expect(host.querySelector('.attach-status')?.textContent).toBe('上传中 1')
  uploads[1]!.reply()
  await until(() => !host.querySelector('.busy'), '文件上传完成')
  expect(host.querySelector('.attach-chip.file')?.getAttribute('data-tip')).toBe(file)
  enter()
  expect(sent[0]?.attachments.map(({ name, path }) => [name, path])).toEqual(
    [image, file].map((name) => [name, `/phone/attachments/cv_a/file-${name}`]),
  )
})

test('选择窗口与同批后续文件固定原项目，失败或错误回执时只在原草稿重试', async () => {
  const { host, enter } = await mount()
  host.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!.click()
  expect(opened).toEqual([])
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!
  store.setWorkspace(B)
  store.setState('activeConversation', 'cv_b')
  Object.defineProperty(input, 'files', {
    value: [new File(['A'], 'a.txt'), new File(['B'], 'b.txt')],
  })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  uploads[0]!.fail()
  await until(() => uploads.length === 2, '同批另一文件已提交')
  uploads[1]!.reply()
  await Bun.sleep(0)
  expect(host.querySelector('.attach-row')).toBeNull()
  store.setWorkspace(A)
  store.setState('activeConversation', 'cv_a')
  expect(host.textContent).toContain('重试')
  enter()
  expect(sent).toEqual([])
  const retry = () => host.querySelector<HTMLButtonElement>('.attach-chip.busy button')!.click()
  retry()
  uploads[2]!.reply(999)
  await until(() => !!host.textContent?.includes('重试'), '回执大小错误')
  expect(sent).toEqual([])
  retry()
  uploads[3]!.reply()
  await until(() => !host.querySelector('.busy'), '原文件重试成功')
  expect(
    uploads.every((u) => u.query.get('ws') === 'ws_a' && u.query.get('conversation') === 'cv_a'),
  ).toBe(true)
  expect(uploads[3]!.file).toBe(uploads[0]!.file)
  enter()
  expect(sent[0]?.attachments).toHaveLength(2)
})

test('取消不接受迟到回执，刷新只保留名称与归属，重新选择后才可发送', async () => {
  const first = await mount()
  first.paste(new File(['secret'], '取消.txt'))
  first.host.querySelector<HTMLButtonElement>('[aria-label="取消上传 取消.txt"]')!.click()
  expect(uploads[0]!.signal.aborted).toBe(true)
  uploads[0]!.reply()
  await Bun.sleep(0)
  expect(first.host.querySelector('.attach-row')).toBeNull()
  first.paste(new File(['secret'], '继续.txt'))
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  expect(sessionStorage.getItem('@phone/qywork.attachmentUploads')).not.toContain('secret')
  dispose()
  const second = await mount()
  expect(second.host.textContent).toContain('重新选择')
  const input = second.host.querySelector<HTMLInputElement>('.busy input')!
  Object.defineProperty(input, 'files', { value: [new File(['ok'], '继续.txt')] })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  uploads[2]!.reply()
  await until(() => !second.host.querySelector('.busy'), '重新选择后上传成功')
  second.enter()
  expect(sent[0]?.attachments.map((a) => a.name)).toEqual(['继续.txt'])
})

test('页面退出后忽略迟到的上传回执，不继续交付同批后续文件', async () => {
  const { host, paste } = await mount()
  paste(new File(['甲'], '批号.txt'), new File(['乙'], '批号.txt'))
  window.dispatchEvent(new Event('pagehide'))
  uploads[0]!.reply()
  await Bun.sleep(0)
  expect(uploads).toHaveLength(1)
  expect(uploads[0]!.signal.aborted).toBe(true)
  expect(host.querySelector('.attach-chip.file')).toBeNull()
})

test('已发送后收到拒绝回执，只在原会话恢复文字和已提交附件，重试无需再次上传', async () => {
  const { host, textarea, enter, paste } = await mount()
  textarea.value = '请核对文件'
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  paste(new File(['data'], '回执.txt'))
  uploads[0]!.reply()
  await until(() => !host.querySelector('.busy'), '上传已确认')
  enter()
  expect(sent).toHaveLength(1)
  store.setState('activeConversation', 'cv_b')
  store.applyRejected({
    type: 'command.rejected',
    command: 'message.send',
    reason: 'invalid_payload',
    clientRequestId: sent[0]!.clientRequestId,
    message: '拒绝测试',
  })
  expect(host.querySelector('.attach-row')).toBeNull()
  store.setState('activeConversation', 'cv_a')
  expect(textarea.value).toBe('请核对文件')
  expect(host.querySelector('[aria-label="移除 回执.txt"]')).not.toBeNull()
  enter()
  expect(sent[1]?.attachments).toEqual(sent[0]!.attachments)
  expect(uploads).toHaveLength(1)
})
