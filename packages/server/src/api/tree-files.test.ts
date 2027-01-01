/** 通过 HTTP 派发器访问两份同名项目。只替代系统授权服务，保留 treeFs 的路径解析和文件交接。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Attachment, toPosixPath, type Workspace } from '@qywork/core'
import { buildDocx, p, r } from '@qywork/ooxml/docx/test-helper'
import { createConversation, removeWorkspace, Store, upsertWorkspace } from '@qywork/store'
import { treeFs } from '@qywork/tools'
import { remoteBrowserUrl } from '../cloud/remote-browser.ts'
import { handleCommand } from '../commands.ts'
import { attachmentsDirOf } from './attachments.ts'
import { documentCodePoints } from './font-subset.ts'
import { type ApiDeps, handleApi } from './index.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const home = process.env.QYWORK_HOME!
const socket = process.env.QYWORK_HOST_SOCKET
const originalFetch = globalThis.fetch
const id = 'a'.repeat(64)
const otherId = 'b'.repeat(64)
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
let store: Store
let a: Workspace
let b: Workspace
let dir: string
let original: string
let other: string
let transfer: string
let remote: boolean
let revoked: boolean
let duplicate: boolean
let beforeRead: ((abs: string, offset: number) => Promise<void>) | undefined
const reads: { offset: number; length: number }[] = []

async function entry(abs: string) {
  const info = await stat(abs)
  return {
    name: basename(abs),
    kind: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    mtimeMs: info.mtimeMs,
  }
}

/** SAF 的测试替身仅接受相对名称。根目录以外的文件与私有根都不能借该入口访问。 */
async function host(url: unknown, init?: RequestInit) {
  expect(url).toBe('http://host/tree')
  const req = JSON.parse(String(init?.body))
  const error = (code: string) => Response.json({ code, message: code }, { status: 403 })
  const root = req.id === id ? original : req.id === otherId ? other : null
  if (!root || (req.id === id && revoked)) return error('EACCES')
  function locate(path: string) {
    if (
      !root ||
      !path ||
      /[\\:\0]/.test(path) ||
      path.split('/').some((n) => !n || n === '.' || n === '..')
    )
      throw new Error(`宿主路径无效：${path}`)
    return join(root, path)
  }
  const abs = req.path === '' && ['stat', 'list'].includes(req.op) ? root : locate(req.path)
  try {
    if (req.op === 'stat') return Response.json(await entry(abs))
    if (req.op === 'list') {
      const list = await Promise.all((await readdir(abs)).map((name) => entry(join(abs, name))))
      if (duplicate && list[0]) list.push(list[0])
      return Response.json(list)
    }
    if (req.op === 'mkdir') await mkdir(abs)
    else if (req.op === 'rename') {
      const to = locate(req.to)
      if (existsSync(to)) return error('EEXIST')
      await rename(abs, to)
    } else if (req.op === 'delete') await rm(abs, { recursive: true })
    else {
      expect(req.file).toMatch(/^[a-f0-9-]{36}$/)
      const file = join(transfer, req.file)
      if (req.op === 'read') {
        await beforeRead?.(abs, req.offset ?? 0)
        const bytes = await readFile(abs)
        const offset = req.offset ?? 0
        const length = req.length ?? bytes.length
        reads.push({ offset, length })
        await writeFile(file, bytes.subarray(offset, offset + length), { flag: 'wx' })
      } else if (req.op === 'write') {
        expect(req.expected).toBeUndefined()
        await writeFile(abs, await readFile(file), { flag: 'wx' })
      } else throw new Error(`未处理的操作：${req.op}`)
    }
    return Response.json({})
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (!code) throw e
    return error(code)
  }
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'panel-tree-')))
  original = join(dir, '甲', '项目')
  other = join(dir, '乙', '项目')
  await mkdir(original, { recursive: true })
  await mkdir(other, { recursive: true })
  store = new Store({ path: ':memory:' })
  Object.defineProperty(process, 'platform', { value: 'android' })
  process.env.QYWORK_HOME = join(dir, 'private')
  process.env.QYWORK_HOST_SOCKET = join(dir, 'socket')
  transfer = join(process.env.QYWORK_HOME, 'tree-transfer')
  globalThis.fetch = host as typeof fetch
  remote = false
  revoked = false
  duplicate = false
  beforeRead = undefined
  reads.length = 0
  a = upsertWorkspace(store, treeFs.root(id), '项目')
  b = upsertWorkspace(store, treeFs.root(otherId), '项目')
  await mkdir(a.rootPath, { recursive: true })
  await writeFile(join(a.rootPath, '同名.txt'), '私有内容')
  await writeFile(join(original, '同名.txt'), '甲')
  await writeFile(join(other, '同名.txt'), '乙')
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.defineProperty(process, 'platform', platform)
  process.env.QYWORK_HOME = home
  if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
  else process.env.QYWORK_HOST_SOCKET = socket
  store.close()
  expect(await readdir(a.rootPath)).toEqual(['同名.txt'])
  expect(await readFile(join(a.rootPath, '同名.txt'), 'utf8')).toBe('私有内容')
  if (existsSync(transfer)) expect(await readdir(transfer)).toEqual([])
})

async function call(path: string, init?: RequestInit) {
  const url = new URL(path, 'http://localhost')
  const response = await handleApi(url, new Request(url.href, init), {
    store,
    remoteClient: remote,
  } as ApiDeps)
  if (!response) throw new Error(`未处理：${path}`)
  return response
}

function get(op: string, path: string, extra = '', ws = a.id, range?: string) {
  const params = new URLSearchParams({ ws, path })
  return call(`/api/files/${op}?${params}${extra}`, range ? { headers: { range } } : {})
}

function change(
  op: string,
  path: string,
  fields: { kind?: string; name?: string } = {},
  ws = a.id,
) {
  return call(`/api/files/${op}?ws=${ws}`, {
    method: 'POST',
    body: JSON.stringify({ path, ...fields }),
  })
}

for (const mode of ['安卓本机', '电脑或网页远程']) {
  test(`${mode}：项目原件和同名上传件可以一起发送与下载，不接受其他项目、会话或失效授权`, async () => {
    remote = mode !== '安卓本机'
    const conversation = (ws: Workspace) =>
      createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' }).id
    const cid = conversation(a)
    const another = conversation(a)
    const foreign = conversation(b)
    const path = '头像.png'
    const absolute = toPosixPath(join(a.rootPath, path))
    await writeFile(join(original, path), png)
    await writeFile(join(other, path), '乙')
    const thumbnail = (path: string, conversation = cid, download = false) =>
      call(
        `/api/attachments/raw?${new URLSearchParams({ ws: a.id, conversation, path, download: download ? '1' : '0' })}`,
      )
    const send = async (attachments: Attachment[]) => {
      const queue: unknown[] = []
      const replies: unknown[] = []
      await handleCommand(
        {
          type: 'message.send',
          content: '文件',
          clientRequestId: 'request',
          conversationId: cid,
          attachments,
        },
        {
          store,
          ws: {
            data: { authed: true, remoteClient: remote },
            send: (raw: string) => replies.push(JSON.parse(raw)),
          },
          runs: {
            hasMessage: () => false,
            hasRun: () => true,
            enqueue: (_cid: string, item: unknown) => queue.push(item),
          },
        } as never,
      )
      return { queue, replies }
    }
    const local: Attachment = { path, name: path, size: 0, type: 'image', mime: 'image/png' }
    const receipt = await call(`/api/attachments?ws=${a.id}&conversation=${cid}&size=6`, {
      method: 'POST',
      body: '上传',
      headers: { 'x-attachment-name': encodeURIComponent(path), 'content-type': 'image/png' },
    })
    expect(receipt.status).toBe(200)
    const { attachment: upload } = (await receipt.json()) as { attachment: Attachment }
    const sent = await send([local, upload])
    expect(sent.replies).toEqual([])
    expect(sent.queue).toMatchObject([
      { attachments: [{ ...local, path: absolute, size: png.length }, upload] },
    ])
    expect(await readdir(attachmentsDirOf(cid))).toEqual([basename(upload.path)])
    expect(await readdir(original)).toContain(path)
    const image = await thumbnail(path)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
    const file = await thumbnail(absolute, cid, true)
    expect(file.headers.get('x-attachment-size')).toBe(String(png.length))
    expect(file.headers.get('content-disposition')).toBe('attachment')
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png)
    expect(await (await thumbnail(upload.path, cid, true)).text()).toBe('上传')
    expect((await thumbnail(path, foreign)).status).toBe(404)
    expect((await thumbnail(upload.path, another)).status).toBe(404)
    expect((await send([{ ...local, size: 1 }])).queue).toEqual([])
    for (const invalid of [
      toPosixPath(join(b.rootPath, path)),
      toPosixPath(join(original, path)),
      `目录/../${path}`,
      '../另一个项目.png',
    ]) {
      expect((await thumbnail(invalid)).ok).toBe(false)
      expect((await send([{ ...local, path: invalid }])).queue).toEqual([])
    }
    await writeFile(join(original, path), '最新')
    expect(await (await thumbnail(absolute, cid, true)).text()).toBe('最新')
    revoked = true
    expect((await thumbnail(path)).ok).toBe(false)
    expect((await thumbnail(absolute, cid, true)).ok).toBe(false)
    const denied = await send([upload, local])
    expect(denied.queue).toEqual([])
    expect(denied.replies).toMatchObject([{ type: 'command.rejected', reason: 'invalid_payload' }])
  })

  test(`${mode}：创建多级目录、改名与删除作用于原件，同名不覆盖`, async () => {
    remote = mode !== '安卓本机'
    const path = '资料/封面/图%20一.png'
    expect(await (await change('create', path, { kind: 'file' })).json()).toMatchObject({
      node: { kind: 'file', path, size: 0 },
    })
    expect(await readFile(join(original, path), 'utf8')).toBe('')
    expect((await change('create', '资料/附加', { kind: 'dir' })).status).toBe(200)
    expect((await stat(join(original, '资料/附加'))).isDirectory()).toBe(true)
    await writeFile(join(original, path), png)
    await writeFile(join(original, '资料/封面/图二.png'), '已有')
    expect((await change('create', path, { kind: 'file' })).status).toBe(409)
    expect((await change('create', '资料', { kind: 'dir' })).status).toBe(409)
    expect((await change('rename', path, { name: '图二.png' })).status).toBe(409)
    expect(await readFile(join(original, '资料/封面/图二.png'), 'utf8')).toBe('已有')
    expect(await (await change('rename', path, { name: '图三.png' })).json()).toMatchObject({
      node: { kind: 'file', path: '资料/封面/图三.png', size: png.length },
    })
    expect(existsSync(join(original, path))).toBe(false)
    expect(await readFile(join(original, '资料/封面/图三.png'))).toEqual(png)
    expect((await change('rename', '资料/封面', { name: '新版' })).status).toBe(200)
    expect((await change('delete', '资料/新版/图三.png')).status).toBe(200)
    expect(await readdir(join(original, '资料/新版'))).toEqual(['图二.png'])
    expect((await change('delete', '资料/新版/图三.png')).status).toBe(404)
    expect((await change('delete', '资料')).status).toBe(200)
    expect(await readdir(original)).toEqual(['同名.txt'])
    expect((await change('delete', '同名.txt', {}, b.id)).status).toBe(200)
    expect(await readdir(other)).toEqual([])
    expect(await readFile(join(original, '同名.txt'), 'utf8')).toBe('甲')
  })

  test(`${mode}：不能修改根目录、越界、混淆字面路径或向撤权目录写入`, async () => {
    remote = mode !== '安卓本机'
    const outside = toPosixPath(join(b.rootPath, '同名.txt'))
    for (const op of ['create', 'rename', 'delete']) {
      for (const path of [
        '.',
        '目录/..',
        'a/../同名.txt',
        outside,
        '../secret',
        '同名.txt/.',
        '同名.txt/',
        '子\\目录',
      ]) {
        expect([
          op,
          path,
          (await change(op, path, { name: '新名称', kind: 'file' })).status,
        ]).toEqual([op, path, 422])
      }
    }
    for (const name of ['../新名称', 'a/b', 'a\\b', '.', '..', 'a\0b']) {
      expect((await change('rename', '同名.txt', { name })).status).toBe(422)
    }
    expect((await change('delete', ' 同名.txt')).status).toBe(404)
    expect((await change('create', '同名.txt/文件', { kind: 'file' })).status).toBe(422)
    if (remote) expect((await change('rename', '同名.txt', { name: 'id_rsa' })).status).toBe(403)
    revoked = true
    expect((await change('create', '新文件', { kind: 'file' })).status).toBe(403)
    expect((await change('rename', '同名.txt', { name: '新名称' })).status).toBe(403)
    expect((await change('delete', '同名.txt')).status).toBe(403)
    expect(await readdir(original)).toEqual(['同名.txt'])
    expect(await readFile(join(original, '同名.txt'), 'utf8')).toBe('甲')
    expect(await readFile(join(other, '同名.txt'), 'utf8')).toBe('乙')
  })

  test(`${mode}：树、搜索、预览与下载跟随原件变化，按项目隔离同名文件`, async () => {
    remote = mode !== '安卓本机'
    const name = '说明%20书.txt'
    const path = `子目录/${name}`
    await mkdir(join(original, '子目录'))
    await writeFile(join(original, path), '真的原件')
    const file = { name, path, kind: 'file', size: 12 }
    expect(await (await get('tree', '')).json()).toMatchObject({
      nodes: [
        { name: '子目录', children: [file] },
        { name: '同名.txt', size: 3 },
      ],
    })
    expect(await (await get('tree', '子目录')).json()).toMatchObject({ nodes: [file] })
    expect(await (await get('find', '', '&q=%2520')).json()).toMatchObject({
      matches: [file],
      truncated: false,
    })
    expect(await (await get('preview', path)).json()).toMatchObject({ path, content: '真的原件' })
    const absolute = toPosixPath(join(a.rootPath, '同名.txt'))
    const result = await (await get('preview', absolute)).json()
    expect(result).toMatchObject({ path: '同名.txt', content: '甲' })
    expect(result).not.toHaveProperty('root')
    expect(await (await get('raw', '同名.txt')).text()).toBe('甲')
    expect(await (await get('raw', '同名.txt', '', b.id)).text()).toBe('乙')
    await writeFile(join(original, path), '已在系统中修改')
    const changed = await get('raw', path, '&v=1')
    expect(changed.headers.get('cache-control')).toBe('no-store')
    expect(await changed.text()).toBe('已在系统中修改')
    await rm(join(original, path))
    expect((await get('raw', path)).status).toBe(404)
    expect(await (await get('find', '', '&q=%2520')).json()).toMatchObject({ matches: [] })
  })

  test(`${mode}：当前项目不可越界，撤权不读私有同名文件，重复名称不任选其一`, async () => {
    remote = mode !== '安卓本机'
    const outside = toPosixPath(join(b.rootPath, '同名.txt'))
    for (const op of ['tree', 'preview', 'raw']) {
      for (const path of [
        '../同名.txt',
        'a/../同名.txt',
        outside,
        toPosixPath(join(other, '同名.txt')),
      ]) {
        expect((await get(op, path)).status).toBe(422)
      }
    }
    expect((await get('tree', '', `&ws=${b.id}`)).status).toBe(404)
    expect((await call('/api/files/tree')).status).toBe(404)
    duplicate = true
    expect((await get('tree', '')).status).toBe(409)
    expect((await get('find', '', '&q=txt')).status).toBe(409)
    duplicate = false
    revoked = true
    for (const op of ['tree', 'find', 'preview', 'raw']) {
      expect((await get(op, '同名.txt', '&q=txt')).status).toBe(403)
    }
    expect(await (await get('raw', '同名.txt', '', b.id)).text()).toBe('乙')
  })
}

test('安卓本机切换至私有项目后，缺失或重复项目号的请求不能写入最近项目', async () => {
  const root = join(dir, 'private', 'workspaces', '项目')
  await mkdir(root, { recursive: true })
  const current = upsertWorkspace(store, root, '项目')
  removeWorkspace(store, a.id)
  removeWorkspace(store, b.id)
  for (const query of ['', `?ws=${current.id}&ws=${a.id}`]) {
    const response = await call(`/api/files/create${query}`, {
      method: 'POST',
      body: JSON.stringify({ path: '错误归属.txt', kind: 'file' }),
    })
    expect(response.status).toBe(404)
  }
  expect(await readdir(root)).toEqual([])
  expect((await change('create', '私有.txt', { kind: 'file' }, current.id)).status).toBe(200)
  expect(await readdir(root)).toEqual(['私有.txt'])
  expect((await get('raw', '同名.txt')).status).toBe(404)
  expect(await readFile(join(original, '同名.txt'), 'utf8')).toBe('甲')
})

test('远程原件不能用登记路径打开私有文件，凭证不能下载', async () => {
  remote = true
  await mkdir(join(original, '.agents'))
  await writeFile(join(original, '.agents', 'mcp.json'), '配置')
  expect((await get('raw', '.agents/mcp.json')).status).toBe(403)
  expect(await remoteBrowserUrl(a.rootPath, pathToFileURL(join(a.rootPath, '同名.txt')).href)).toBe(
    false,
  )
})

test('下载按字节范围读取，完整下载按段交接，所有请求均释放临时文件', async () => {
  remote = true
  const size = 4 * 1024 * 1024 + 31
  const bytes = Buffer.alloc(size, 4)
  bytes[size - 1] = 99
  await writeFile(join(original, '影片.mp4'), bytes)
  const range = (value: string) => get('raw', '影片.mp4', '', a.id, value)
  const part = await range('bytes=-10')
  expect(part.status).toBe(206)
  expect(part.headers.get('content-range')).toBe(`bytes ${size - 10}-${size - 1}/${size}`)
  expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(-10))
  expect((await range(`bytes=${size}-`)).status).toBe(416)
  expect(reads).toEqual([{ offset: size - 10, length: 10 }])
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      return (
        (await handleApi(new URL(req.url), req, { store, remoteClient: true } as ApiDeps)) ??
        new Response(null, { status: 404 })
      )
    },
  })
  try {
    const full = await originalFetch(new URL(`/api/files/raw?ws=${a.id}&path=影片.mp4`, server.url))
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true)
  } finally {
    await server.stop(true)
  }
  expect(reads.slice(1)).toEqual([
    { offset: 0, length: size - 31 },
    { offset: size - 31, length: 31 },
  ])
}, 30_000)

for (const from of ['原件', '会话中的原件引用']) {
  test(`${from}分段交接期间发生等长外部修改，不拼接两份内容`, async () => {
    remote = true
    const path = '版本.mp4'
    const size = 4 * 1024 * 1024 + 3
    const cid = createConversation(store, { workspaceId: a.id, provider: 'p', model: 'm' }).id
    await writeFile(join(original, path), Buffer.alloc(size, 1))
    beforeRead = async (abs, offset) => {
      if (!offset) return
      await writeFile(abs, Buffer.alloc(size, 2))
      await utimes(abs, 1, 1)
    }
    const response =
      from === '原件'
        ? await get('raw', path)
        : await call(`/api/attachments/raw?ws=${a.id}&conversation=${cid}&path=${path}&download=1`)
    await expect(response.arrayBuffer().then((bytes) => bytes.byteLength)).rejects.toThrow()
    expect(reads.map((r) => r.offset)).toEqual([0, size - 3])
    expect((await readFile(join(original, path))).every((b) => b === 2)).toBe(true)
  })
}

test('原件在分段传输中撤权或取消时停止交接，不按成功的空文件处理', async () => {
  const path = '影片.mp4'
  await writeFile(join(original, path), Buffer.alloc(4 * 1024 * 1024 + 1, 1))
  const controller = new AbortController()
  const stream = await call(`/api/files/raw?ws=${a.id}&path=${path}`, { signal: controller.signal })
  controller.abort()
  await expect(stream.arrayBuffer()).rejects.toThrow()
  const file = await get('raw', path)
  revoked = true
  await expect(file.arrayBuffer()).rejects.toThrow()
}, 30_000)

test('图片尺寸与缩略图、Office 字形和归档成员都来自原目录', async () => {
  remote = true
  await writeFile(join(original, '图.png'), png)
  const doc = buildDocx({ body: p(r('鹊')) })
  await writeFile(join(original, '文档.docx'), doc)
  await writeFile(join(original, '归档.zip'), doc)
  expect(await (await get('preview', '图.png')).json()).toMatchObject({ pixels: { w: 1, h: 1 } })
  expect(Buffer.from(await (await get('raw', '图.png', '&w=10')).arrayBuffer())).toEqual(png)
  expect(await (await get('find', '', '&office=docx')).json()).toMatchObject({
    matches: [{ path: '文档.docx' }],
  })
  expect(await (await get('preview', '文档.docx')).json()).toMatchObject({
    office: 'docx',
    size: doc.length,
  })
  expect(
    (await documentCodePoints(join(a.rootPath, '文档.docx'), '1'))?.has('鹊'.codePointAt(0)!),
  ).toBe(true)
  const zip = (await (await get('preview', '归档.zip')).json()) as { entries: string[] }
  expect(zip.entries).toContain('word/document.xml')
}, 30_000)
