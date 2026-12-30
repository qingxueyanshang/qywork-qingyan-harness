/** 覆盖附件上传、原件与缩略图、远程及安卓 message.send 的来源校验和拒绝回执。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Attachment, type ConversationId, toPosixPath } from '@qywork/core'
import { createConversation, Store, upsertWorkspace } from '@qywork/store'
import { handleCommand } from '../commands.ts'
import { attachmentsDirOf, handleAttachmentsApi } from './attachments.ts'
import type { ApiRequestDeps } from './types.ts'

let store: Store
let d: ApiRequestDeps
let id: ConversationId
let other: ConversationId
let outside: string
const native = process.platform
beforeEach(async () => {
  store = new Store({ path: ':memory:' })
  const root = await mkdtemp(join(tmpdir(), 'attachment-'))
  outside = join(root, 'outside')
  const workspaceRoot = join(root, 'project')
  await mkdir(workspaceRoot)
  await mkdir(outside)
  await writeFile(join(outside, 'same.png'), 'secret')
  await writeFile(join(workspaceRoot, 'same.png'), 'ours')
  const workspaceId = upsertWorkspace(store, workspaceRoot, 'A').id
  id = createConversation(store, { workspaceId, provider: 'p', model: 'm' }).id
  other = createConversation(store, { workspaceId, provider: 'p', model: 'm' }).id
  d = { store, workspaceRoot, workspaceId, remoteClient: true } as unknown as ApiRequestDeps
})
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: native })
  store.close()
})

async function call(path: string, init: RequestInit = {}) {
  const url = new URL(`http://localhost/api/attachments${path}`)
  const response = await handleAttachmentsApi(url, new Request(url.href, init), d)
  if (!response) throw new Error('未处理请求')
  return response
}
function post(
  body: NonNullable<RequestInit['body']>,
  size: number,
  signal?: AbortSignal,
  name = '同名.png',
) {
  return call(`?ws=${d.workspaceId}&conversation=${id}&size=${size}`, {
    method: 'POST',
    body,
    headers: { 'x-attachment-name': encodeURIComponent(name) },
    ...(signal ? { signal } : {}),
  })
}
function raw(path: string, conversation = id, download = false) {
  return call(
    `/raw?ws=${d.workspaceId}&conversation=${conversation}&path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`,
  )
}
const digest = (input: Uint8Array) => createHash('sha256').update(input).digest('hex')

for (const name of ['同名.png', '同名.pdf', '原图.png']) {
  test(`${name} 不同内容分别完整往返，缩略图限制不影响保存原件`, async () => {
    const originals = new Map<string, string>()
    for (let index = 0; index < 2; index++) {
      const bytes = new Uint8Array(name === '原图.png' ? 16 * 1024 * 1024 + 7 : 10)
      bytes[0] = index
      bytes[bytes.length - 1] = 255
      const res = await post(bytes, bytes.length, undefined, name)
      expect(res.status).toBe(200)
      const { attachment: a } = (await res.json()) as { attachment: Attachment }
      expect(a.name).toBe(name)
      expect(a.size).toBe(bytes.length)
      expect(originals.has(a.path)).toBe(false)
      originals.set(a.path, digest(bytes))
      if (name === '原图.png') expect((await raw(a.path)).status).toBe(413)
    }
    for (const [path, expected] of originals) {
      expect(digest(await readFile(path))).toBe(expected)
      const file = await raw(path, id, true)
      expect(file.headers.get('content-disposition')).toBe('attachment')
      const saved = new Uint8Array(await file.arrayBuffer())
      expect(file.headers.get('x-attachment-size')).toBe(String(saved.length))
      expect(digest(saved)).toBe(expected)
    }
  }, 30_000)
}

test('空文件、截断、断流、空间不足与取消都不提交部分字节；再次上传可成功', async () => {
  expect((await post('', 0)).status).toBe(422)
  expect((await post('123', 5)).status).toBe(422)
  for (const code of ['ENOSPC', 'ECONNRESET', 'abort']) {
    const controller = new AbortController()
    let source!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        source = c
        c.enqueue(new Uint8Array(123))
      },
    })
    const response = post(stream, 500, controller.signal)
    const until = Date.now() + 2000
    while (!(await readdir(attachmentsDirOf(id))).length && Date.now() < until) await Bun.sleep(2)
    expect((await readdir(attachmentsDirOf(id)))[0]).toEndWith('.part')
    if (code === 'abort') controller.abort()
    else source.error(Object.assign(new Error(code), { code }))
    expect((await response).status).toBe(code === 'abort' ? 400 : code === 'ENOSPC' ? 507 : 500)
    expect(await readdir(attachmentsDirOf(id))).toEqual([])
  }
  expect((await post('complete', 8)).status).toBe(200)
  expect(await readdir(attachmentsDirOf(id))).toHaveLength(1)
})

async function send(attachments: unknown) {
  const replies: unknown[] = []
  const queue: unknown[] = []
  await handleCommand(
    {
      type: 'message.send',
      conversationId: id,
      clientRequestId: 'request',
      content: '正文',
      attachments,
    } as never,
    {
      store,
      ws: {
        data: { authed: true, remoteClient: d.remoteClient, origin: 'desktop' },
        send: (raw: string) => replies.push(JSON.parse(raw)),
      },
      runs: {
        hasMessage: () => false,
        hasRun: () => true,
        enqueue: (_id: string, item: unknown) => queue.push(item),
      },
    } as never,
  )
  return { replies, queue }
}

for (const mode of ['远程', '安卓本机']) {
  test(`${mode}仅接受项目内文件与当前会话已提交附件，拒绝缺失、跨项目、跨会话、链接越界及部分文件`, async () => {
    await symlink(outside, join(d.workspaceRoot, 'link'), 'junction')
    await mkdir(join(d.workspaceRoot, '.agents'))
    await writeFile(join(d.workspaceRoot, '.agents', 'mcp.json'), 'keys')
    const ws = upsertWorkspace(store, outside, 'B')
    const foreign = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' }).id
    if (mode === '安卓本机') {
      d.remoteClient = false
      Object.defineProperty(process, 'platform', { value: 'android' })
    }
    expect((await call(`?conversation=${id}&size=1`, { method: 'POST', body: 'x' })).ok).toBe(false)
    expect(
      (
        await call(`?conversation=${foreign}&ws=${d.workspaceId}&size=1`, {
          method: 'POST',
          body: 'x',
        })
      ).status,
    ).toBe(404)
    expect((await call(`/raw?ws=${d.workspaceId}&path=same.png`)).ok).toBe(false)
    const { attachment } = (await (await post('ours', 4)).json()) as { attachment: Attachment }
    expect(await (await raw(attachment.path)).text()).toBe('ours')
    const thumbnail = `/raw?ws=${d.workspaceId}&path=${encodeURIComponent(attachment.path)}`
    expect(await (await call(thumbnail)).text()).toBe('ours')
    expect((await call(`${thumbnail}&download=1`)).ok).toBe(false)
    expect((await call(thumbnail.replace(id, foreign))).ok).toBe(false)
    expect((await raw(attachment.path, other)).status).toBe(404)
    expect((await raw('same.png', foreign)).status).toBe(404)
    const tree = { ...attachment, name: 'same.png', path: 'same.png', size: 0 }
    const allowed = await send([attachment, tree])
    expect(allowed.replies).toEqual([])
    expect(allowed.queue).toMatchObject([
      {
        attachments: [
          attachment,
          { ...tree, path: toPosixPath(join(d.workspaceRoot, 'same.png')), size: 4 },
        ],
      },
    ])
    expect(await (await raw('same.png')).text()).toBe('ours')
    await mkdir(attachmentsDirOf(other))
    const alien = join(attachmentsDirOf(other), 'same.png')
    const pending = join(attachmentsDirOf(id), '.pending.part')
    await writeFile(alien, 'evil')
    await writeFile(pending, 'evil')
    for (const path of [
      'link/same.png',
      '../outside/same.png',
      '.agents/mcp.json',
      join(outside, 'same.png'),
      'missing.png',
      alien,
      pending,
    ]) {
      const normalized = toPosixPath(path)
      expect((await raw(normalized)).ok).toBe(false)
      expect((await raw(normalized, id, true)).ok).toBe(false)
      const type = normalized.endsWith('.png') ? 'image' : 'file'
      const result = await send([attachment, { ...attachment, type, path: normalized }])
      expect(result.queue).toEqual([])
      expect(result.replies).toMatchObject([
        {
          type: 'command.rejected',
          command: 'message.send',
          reason: 'invalid_payload',
          clientRequestId: 'request',
        },
      ])
    }
    for (const files of [[{ ...attachment, size: 0 }], [null], { length: 1 }])
      expect((await send(files)).queue).toEqual([])
  })
}

test('会话目录被替换为外部目录联接时不能借用它提交、下载或写入', async () => {
  await mkdir(join(attachmentsDirOf(id), '..'), { recursive: true })
  await symlink(outside, attachmentsDirOf(id), 'junction')
  const path = toPosixPath(join(attachmentsDirOf(id), 'same.png'))
  expect((await post('data', 4)).ok).toBe(false)
  expect((await raw(path)).ok).toBe(false)
  expect(
    (await send([{ path, size: 6, type: 'image', name: 'same.png', mime: 'image/png' }])).queue,
  ).toEqual([])
  expect(await readdir(outside)).toEqual(['same.png'])
})
