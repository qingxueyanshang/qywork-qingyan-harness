#!/usr/bin/env bun
/**
 * 在联调模拟器上核对文件夹授权：系统选择器、取消、重启后识别、原文件读写与改名、覆盖校验、重名、撤权与解除授权。
 *
 *   bun run apps/android/test/tree.ts             构建测试包并核对
 *   bun run apps/android/test/tree.ts --reuse     使用上次构建的测试包
 *   bun run apps/android/test/tree.ts --reboot    另外重新启动模拟器，核对授权仍然有效
 *
 * 须先运行过 `scripts/build.ts`（提供随包的运行时）并启动模拟器。测试包构建到 `.tmp/android/build/`，不写入交付目录。
 *
 * 授权由真实的系统选择器取得。协议请求经测试包中的转发发出（`tree-proxy.js`），结果以 adb 直接读取共享存储核对。
 * 只在共享存储的 `Documents` 中新建并删除本次运行的文件夹，不清除测试包的数据，但会清除测试包已有的全部文件夹授权。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { device, SERIAL } from '../scripts/emulator.ts'
import { adb, env, gradle, HOME, PROJECT, run } from '../scripts/toolchain.ts'

const PACKAGE = 'dev.qywork.android.lab'
const ACTIVITY = `${PACKAGE}/dev.qywork.android.MainActivity`
const RUNNER = `${PACKAGE}.test/androidx.test.runner.AndroidJUnitRunner`
const APKS = join(HOME, 'build/app/outputs/apk')
const RUN = crypto.randomUUID().slice(0, 8)
const NAME = `qy-tree-${RUN}`
const DOCUMENTS = '/sdcard/Documents'
const ROOT = `${DOCUMENTS}/${NAME}`
const UI_DUMP = `/data/local/tmp/qy-tree-${RUN}.xml`
const PROXY_SCRIPT = `/data/local/tmp/qy-tree-${RUN}.js`
const FILLER = `/data/local/tmp/qy-tree-${RUN}.fill`
const DEVTOOLS_PORT = 19337
const PROXY_PORT = 19338
const KEY = crypto.randomUUID()
const MiB = 1024 * 1024

let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failed++
  const reason = ok || detail === '' ? '' : `：${JSON.stringify(detail)}`
  process.stdout.write(`${ok ? '通过' : '失败'}  ${name}${reason}\n`)
}

const shell = async (command: string) => (await device('shell', command)).replaceAll('\r', '')
const sha256 = (data: string | Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex')

async function until<T>(
  name: string,
  probe: () => Promise<T | null | undefined | false>,
  ms = 30_000,
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await probe().catch(() => null)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${name}`)
    await Bun.sleep(250)
  }
}

// ── 页面与系统界面 ──

interface EvaluateReply {
  id: number
  result: { result: { value?: unknown }; exceptionDetails?: { exception?: unknown } }
}

/** WebView 主页面的调试连接。 */
class Page {
  private sequence = 0
  private readonly pending = new Map<number, (reply: EvaluateReply) => void>()
  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as EvaluateReply
      this.pending.get(message.id)?.(message)
      this.pending.delete(message.id)
    }
  }

  /** 重新启动测试包并连接页面。 */
  static async start(): Promise<Page> {
    await shell(`am start -W -S -n ${ACTIVITY}`)
    const url = await until('页面调试端口', async () => {
      const pid = (await shell(`pidof ${PACKAGE}`)).trim()
      const target = `localabstract:webview_devtools_remote_${pid}`
      await device('forward', `tcp:${DEVTOOLS_PORT}`, target)
      const res = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json`)
      const pages = (await res.json()) as { url: string; webSocketDebuggerUrl: string }[]
      return pages.find((page) => page.url.startsWith('http://127.0.0.1:'))?.webSocketDebuggerUrl
    })
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    const page = new Page(socket)
    await until('界面加载', () =>
      page.run<boolean>(
        `document.querySelector('#root')?.childElementCount > 0 && location.hash === '' && typeof __QYWORK_PICK_TREE__ === 'function'`,
      ),
    )
    return page
  }

  async run<T>(expression: string): Promise<T> {
    const id = ++this.sequence
    const reply = new Promise<EvaluateReply>((resolve, reject) => {
      this.pending.set(id, resolve)
      setTimeout(() => reject(new Error('页面没有答复')), 30_000)
    })
    const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true }
    this.socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params }))
    const { result } = await reply
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails.exception))
    return result.result.value as T
  }

  close(): void {
    this.socket.close()
  }
}

const focus = () => shell('dumpsys window | grep mCurrentFocus')
const PICKER = /documentsui/i

/** 路径栏中的上级文件夹标为不可用，但可以点击，查找时以 `disabled` 包含在内。 */
async function locate(pattern: RegExp, disabled = false): Promise<[number, number] | null> {
  await shell(`uiautomator dump ${UI_DUMP}`)
  const tree = await shell(`cat ${UI_DUMP}`)
  for (const [node] of tree.matchAll(/<node [^>]*>/g)) {
    if (!pattern.test(node) || (!disabled && node.includes('enabled="false"'))) continue
    const box = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node)?.slice(1).map(Number)
    // 位于屏幕之外的控件上下边界颠倒。
    if (box && box[3]! > box[1]!) return [(box[0]! + box[2]!) / 2, (box[1]! + box[3]!) / 2]
  }
  return null
}

async function tap(name: string, pattern: RegExp, disabled = false): Promise<void> {
  const [x, y] = await until(name, () => locate(pattern, disabled))
  await shell(`input tap ${Math.round(x)} ${Math.round(y)}`)
}

const titled = (text: string) => new RegExp(`text="${text}"[^>]*resource-id="android:id/title"`)
const CRUMB = (text: string) => new RegExp(`text="${text}"[^>]*breadcrumb_text"`)
const CONFIRM = /resource-id="android:id\/button1"/

interface Picked {
  value?: { id: string; name: string } | null
  error?: string
}

const openPicker = async (page: Page) => {
  await page.run(`void (globalThis.__pick = __QYWORK_PICK_TREE__().then(
    (value) => ({ value }), (error) => ({ error: error instanceof Error ? error.message : '不是 Error' })))`)
  await until('系统选择器', async () => PICKER.test(await focus()))
}
const picked = (page: Page) => page.run<Picked>('globalThis.__pick')

/** 在选择器中进入 `Documents`。选择器从上次的位置打开，先回到存储的根。 */
async function enterDocuments(): Promise<void> {
  const model = (await shell('getprop ro.product.model')).trim()
  await tap('存储的根', CRUMB(model), true)
  await until('回到存储的根', () => locate(CRUMB(model)))
  await tap('Documents', titled('Documents'))
  await until('进入 Documents', () => locate(CRUMB('Documents')))
}

async function allow(): Promise<void> {
  await tap('使用此文件夹', /text="USE THIS FOLDER"/)
  await tap('允许访问', /text="ALLOW"/)
}

async function choose(page: Page, name: string): Promise<Picked> {
  await openPicker(page)
  await enterDocuments()
  await tap(name, titled(name))
  await until(`进入 ${name}`, () => locate(CRUMB(name)))
  await allow()
  return picked(page)
}

// ── 协议 ──

interface Entry {
  name: string
  kind: 'file' | 'dir'
  size: number
  mtimeMs: number
}
type Reply<T> = T & { status: number; code?: string; message?: string }

const proxy = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${PROXY_PORT}${path}`, {
    ...init,
    headers: { 'x-key': KEY },
    signal: AbortSignal.timeout(120_000),
  })

/** 在测试包的进程中启动转发，返回结束它的函数。 */
async function startProxy(): Promise<() => Promise<string>> {
  const args = `-e class dev.qywork.android.TreeDeviceTest#serveTreeProxy -e treeProxy ${PROXY_SCRIPT}`
  const command = `am instrument -w ${args} -e treePort ${PROXY_PORT} -e treeKey ${KEY} ${RUNNER}`
  const child = Bun.spawn([adb, '-s', SERIAL, 'shell', command], { env, stdout: 'pipe' })
  const output = new Response(child.stdout).text()
  await device('forward', `tcp:${PROXY_PORT}`, `tcp:${PROXY_PORT}`)
  await Promise.race([
    until('转发就绪', async () => (await proxy('/file/none')).status === 404),
    output.then((text) => Promise.reject(new Error(`转发没有启动：${text}`))),
  ])
  return async () => {
    await proxy('/stop', { method: 'POST' })
    return output
  }
}

let tree = ''

async function request(op: string, path: string, fields: object = {}) {
  const body = JSON.stringify({ id: tree, op, path, ...fields })
  const res = await proxy('/tree', { method: 'POST', body })
  return { status: res.status, value: (await res.json()) as unknown }
}
async function call<T = object>(op: string, path: string, fields: object = {}): Promise<Reply<T>> {
  const { status, value } = await request(op, path, fields)
  return { ...(value as T), status }
}
async function list(path: string): Promise<Entry[]> {
  const { value } = await request('list', path)
  if (!Array.isArray(value)) throw new Error(`列出失败：${JSON.stringify(value)}`)
  return value
}
const names = async (path: string) => (await list(path)).map((entry) => entry.name).sort()

async function read(path: string, range: object = {}): Promise<Reply<{ data?: Buffer }>> {
  const file = crypto.randomUUID()
  const reply = await call('read', path, { file, ...range })
  const res = await proxy(`/file/${file}`)
  if (reply.status !== 200) return { ...reply, ...(res.ok ? { data: Buffer.alloc(0) } : {}) }
  const data = Buffer.from(await res.arrayBuffer())
  await proxy(`/file/${file}`, { method: 'DELETE' })
  return { ...reply, data }
}

async function write(path: string, content: string | Uint8Array, expected?: string) {
  const file = crypto.randomUUID()
  await proxy(`/file/${file}`, { method: 'PUT', body: content as RequestInit['body'] })
  const reply = await call('write', path, { file, expected })
  await proxy(`/file/${file}`, { method: 'DELETE' })
  return reply
}

// ── 共享存储中的实际内容，不经过被核对的实现 ──

const content = (path: string) => shell(`cat '${ROOT}/${path}'`)
const digest = async (path: string) => (await shell(`sha256sum '${ROOT}/${path}'`)).slice(0, 64)
const inode = async (path: string) => (await shell(`stat -c %i '${ROOT}/${path}'`)).trim()
const files = async (path = '') =>
  (await shell(`ls -A '${ROOT}/${path}'`)).split('\n').filter(Boolean).sort()

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ── 核对 ──

async function picking(page: Page): Promise<void> {
  const frame = await page.run<string[]>(`new Promise((done) => {
    const frame = document.createElement('iframe'); frame.hidden = true
    frame.onload = () => {
      frame.contentWindow.__qyworkHost?.postMessage(JSON.stringify({ id: 1, method: 'tree.pick' }))
      setTimeout(() => done([typeof __QYWORK_PICK_TREE__, typeof frame.contentWindow.__QYWORK_PICK_TREE__]), 1500) }
    frame.src = location.origin + '/'; document.body.append(frame) })`)
  check(
    '只有主页面能打开选择器',
    same(frame, ['function', 'undefined']) && !PICKER.test(await focus()),
    frame,
  )

  await openPicker(page)
  const second = await page.run<string>(`__QYWORK_PICK_TREE__().then(() => '', (e) => e.message)`)
  check('同时只能打开一个选择器', second.includes('已有打开的文件选择窗口'), second)
  while (PICKER.test(await focus())) {
    await shell('input keyevent BACK')
    await Bun.sleep(800)
  }
  check('取消返回 null', same(await picked(page), { value: null }))

  const first = await choose(page, NAME)
  const address = `content://com.android.externalstorage.documents/tree/primary%3ADocuments%2F${NAME}`
  check('选择后返回标识与名称', same(first, { value: { id: sha256(address), name: NAME } }), first)
  tree = first.value?.id ?? ''
  check('重复选择得到相同的标识', same(await choose(page, NAME), first))
}

async function reading(sample: Buffer): Promise<void> {
  const root = await call<Entry>('stat', '')
  check('应用重新启动后仍可识别', root.status === 200 && root.name === NAME, root)
  check('根文件夹的类型', root.kind === 'dir', root)

  const entries = await list('')
  const [size, seconds] = (await shell(`stat -c '%s %Y' '${ROOT}/大文件.bin'`))
    .split(' ')
    .map(Number)
  const big = entries.find((entry) => entry.name === '大文件.bin')
  check('列出全部条目', same(entries.map((e) => e.name).sort(), await files()), entries)
  check(
    '大小与修改时间',
    big?.kind === 'file' && big.size === size && Math.floor(big.mtimeMs / 1000) === seconds,
    big,
  )

  check('读取整个文件', sha256((await read('大文件.bin')).data!) === sha256(sample))
  const part = await read('大文件.bin', { offset: 3 * MiB + 5, length: 200_001 })
  check('读取一段', part.data!.equals(sample.subarray(3 * MiB + 5, 3 * MiB + 5 + 200_001)))
  const tail = await read('大文件.bin', { offset: sample.length - 3, length: 100 })
  check('读取到结尾为止', tail.data!.equals(sample.subarray(-3)))
  const beyond = await read('大文件.bin', { offset: sample.length + 10 })
  check('超出结尾为空', beyond.status === 200 && beyond.data!.length === 0, beyond)
  check('读取空文件', (await read('empty')).data!.length === 0)
  check(
    '读取子文件夹中的文件',
    (await read('子 目录/内层/说明.md')).data!.toString() === '原始说明\n',
  )

  const missing = await read('没有.txt')
  check('文件不存在', missing.code === 'ENOENT' && missing.data === undefined, missing)
  check('上级是文件', (await call('stat', 'note.txt/x')).code === 'ENOTDIR')
  check('不能当作文件读取文件夹', (await read('子 目录')).code === 'EISDIR')
  check('不能列出文件', (await call('list', 'note.txt')).code === 'ENOTDIR')
  check('名称按字面匹配', (await call('stat', 'NOTE.txt')).code === 'ENOENT')
  for (const path of ['../', '..', '子 目录/../note.txt', '/note.txt', 'a\\b'])
    check(`拒绝路径 ${path}`, (await call('stat', path)).code === 'EINVAL')
}

async function writing(): Promise<void> {
  for (const name of ['新 文件.md', '.json', 'LICENSE', 'a.tar.gz', '图.PNG', '子 目录/深.ts']) {
    const reply = await write(name, `内容 ${name}`)
    check(`新建 ${name}`, reply.status === 200 && (await content(name)) === `内容 ${name}`, reply)
  }
  const before = await files()
  check('不覆盖已有文件', (await write('note.txt', 'x')).code === 'EEXIST')
  check('与文件夹重名', (await write('子 目录', 'x')).code === 'EEXIST')
  check('仅大小写不同按重名处理', (await write('NOTE.txt', 'x')).code === 'EEXIST')
  check('不支持的名称', (await write('a:b?.txt', 'x')).code === 'EINVAL')
  check('上级不存在', (await write('没有/x.txt', 'x')).code === 'ENOENT')
  check('不能写入根', (await write('', 'x')).code === 'EINVAL')
  check('失败的新建不留下文件', same(await files(), before), await files())
  check('已有文件未改变', (await content('note.txt')) === 'first\n')

  const id = await inode('note.txt')
  const long = '较长的内容\n'.repeat(5000)
  const grown = await write('note.txt', long, sha256('first\n'))
  check(
    '覆盖为较长内容',
    grown.status === 200 && (await digest('note.txt')) === sha256(long),
    grown,
  )
  const shrunk = await write('note.txt', '短', sha256(long))
  check('覆盖为较短内容', shrunk.status === 200 && (await content('note.txt')) === '短', shrunk)
  check('覆盖后仍是原文件', (await inode('note.txt')) === id)
  await shell(`echo 其他应用的修改 > '${ROOT}/note.txt'`)
  const stale = await write('note.txt', '覆盖', sha256('短'))
  check(
    '原文件被修改后拒绝覆盖',
    stale.code === 'ESTALE' && (await content('note.txt')) === '其他应用的修改\n',
    stale,
  )
  check('覆盖不存在的文件', (await write('没有.txt', 'x', sha256(''))).code === 'ENOENT')
  check('覆盖文件夹', (await write('子 目录', 'x', sha256(''))).code === 'EISDIR')

  const rivals = await Promise.all(Array.from({ length: 8 }, (_, i) => write('同名.txt', `${i}`)))
  check(
    '同时新建只有一个成功',
    rivals.filter((r) => r.status === 200).length === 1 &&
      rivals.filter((r) => r.code === 'EEXIST').length === 7 &&
      (await files()).filter((name) => name.startsWith('同名')).length === 1,
    rivals,
  )
  const current = sha256(await content('同名.txt'))
  const edits = await Promise.all(
    Array.from({ length: 8 }, (_, i) => write('同名.txt', `修改 ${i}`, current)),
  )
  check(
    '同时覆盖只有一个成功',
    edits.filter((r) => r.status === 200).length === 1 &&
      edits.filter((r) => r.code === 'ESTALE').length === 7,
    edits,
  )
}

async function transfers(): Promise<void> {
  const directory = `/data/data/${PACKAGE}/files/qywork/tree-transfer`
  const inPackage = (command: string) => shell(`run-as ${PACKAGE} sh -c '${command}'`)
  const victim = crypto.randomUUID()
  const link = crypto.randomUUID()
  await proxy(`/file/${victim}`, { method: 'PUT', body: '私有内容' })
  await inPackage(`ln -s ${directory}/${victim} ${directory}/${link}`)
  const through = await call('write', '经链接.txt', { file: link })
  check('不经符号链接读取交接文件', through.code === 'EINVAL', through)
  const onto = await call('read', 'note.txt', { file: link })
  const over = await call('read', 'note.txt', { file: victim })
  const kept = await (await proxy(`/file/${victim}`)).text()
  check('不覆盖已有的交接文件', onto.code === 'EINVAL' && over.code === 'EINVAL', [onto, over])
  check('已有的交接文件未改变', kept === '私有内容', kept)
  const absent = await call('write', '无内容.txt', { file: crypto.randomUUID() })
  check('缺少交接文件不报告为原文件不存在', absent.code === 'EINVAL', absent)
  await inPackage(`rm ${directory}/${link} ${directory}/${victim}`)
  const left = (await inPackage(`ls -A ${directory}`)).trim()
  check('交接目录没有遗留', left === '', left)
}

async function organizing(): Promise<void> {
  check('新建文件夹', (await call('mkdir', '整理')).status === 200)
  check('重复新建文件夹', (await call('mkdir', '整理')).code === 'EEXIST')
  check('文件夹的上级不存在', (await call('mkdir', '没有/内层')).code === 'ENOENT')
  check('文件夹的上级是文件', (await call('mkdir', 'note.txt/内层')).code === 'ENOTDIR')

  const move = (from: string, to: string) => call('rename', from, { to })
  await shell(
    `cd '${ROOT}/整理' && echo a > a.txt && echo b > b.txt && mkdir 甲 乙 && echo c > 甲/c.txt`,
  )
  check('改名并更换扩展名', (await move('整理/a.txt', '整理/a.md')).status === 200)
  check('改名后内容不变', (await content('整理/a.md')) === 'a\n')
  const cased = await move('整理/a.md', '整理/A.md')
  check('只改大小写', cased.status === 200 && (await files('整理')).includes('A.md'), cased)
  check('改名不覆盖', (await move('整理/A.md', '整理/b.txt')).code === 'EEXIST')
  check('改为不支持的名称', (await move('整理/A.md', '整理/a:b')).code === 'EINVAL')
  const kept = await files('整理')
  check('失败的改名保留原名称', same(kept, ['A.md', 'b.txt', '乙', '甲'].sort()), kept)

  check('移动', (await move('整理/甲/c.txt', '整理/乙/c.txt')).status === 200)
  check('移动并改名', (await move('整理/乙/c.txt', '整理/甲/d.txt')).status === 200)
  await shell(`echo 占用 > '${ROOT}/整理/甲/e.txt'`)
  const swapped = await move('整理/甲/d.txt', '整理/乙/e.txt')
  check(
    '来源中有目标名称时移动并改名',
    swapped.status === 200 &&
      (await content('整理/乙/e.txt')) === 'c\n' &&
      (await content('整理/甲/e.txt')) === '占用\n',
    swapped,
  )
  check('移动不覆盖', (await move('整理/甲/e.txt', '整理/乙/e.txt')).code === 'EEXIST')
  check('移动到不存在的文件夹', (await move('整理/A.md', '整理/丙/a')).code === 'ENOENT')
  check('不能移入自身', (await move('整理', '整理/甲/整理')).code === 'EINVAL')
  check('移动整个文件夹', (await move('整理/乙', '整理/甲/丁')).status === 200)
  check('文件夹内容随之移动', (await content('整理/甲/丁/e.txt')) === 'c\n')

  check('删除文件', (await call('delete', '整理/b.txt')).status === 200)
  check('删除不存在的文件', (await call('delete', '整理/b.txt')).code === 'ENOENT')
  check('删除文件夹及其内容', (await call('delete', '整理')).status === 200)
  check(
    '只删除指定的内容',
    !(await files()).includes('整理') && (await files()).includes('note.txt'),
  )
  check('不能删除根', (await call('delete', '')).code === 'EINVAL')
}

async function limits(): Promise<void> {
  const large = Buffer.alloc(64 * MiB, 'QyWork')
  let at = performance.now()
  check('写入 64 MiB', (await write('大.bin', large)).status === 200)
  const written = performance.now() - at
  check('64 MiB 内容一致', (await digest('大.bin')) === sha256(large))
  at = performance.now()
  check('读取 64 MiB', sha256((await read('大.bin')).data!) === sha256(large))
  const loaded = performance.now() - at

  await shell(
    `mkdir -p '${ROOT}/多/1/2/3/4/5' && cd '${ROOT}/多' && for i in $(seq 1 2000); do : > f$i.txt; done; echo x > 1/2/3/4/5/x`,
  )
  at = performance.now()
  check('列出 2000 个文件', (await list('多')).length === 2001)
  const listed = performance.now() - at
  at = performance.now()
  check('读取深层条目', (await call('stat', '多/1/2/3/4/5/x')).status === 200)
  const deep = performance.now() - at
  at = performance.now()
  await call('stat', 'note.txt')
  const shallow = performance.now() - at
  const ms = (value: number) => `${Math.round(value)} ms`
  process.stdout.write(
    `耗时  写 64 MiB ${ms(written)}，读 64 MiB ${ms(loaded)}，列出 2000 个文件 ${ms(listed)}，经过该文件夹的 7 级路径 ${ms(deep)}，根下的文件 ${ms(shallow)}\n`,
  )

  // 剩余空间不足：新建不留下文件，覆盖不改变原文件
  const file = crypto.randomUUID()
  await proxy(`/file/${file}`, { method: 'PUT', body: large })
  const available = Number((await shell('df -k /data | tail -1')).trim().split(/\s+/)[3]) * 1024
  await shell(`fallocate -l ${available - 24 * MiB} ${FILLER}`)
  const note = await content('note.txt')
  const fresh = await call('write', '放不下.bin', { file })
  const over = await call('write', 'note.txt', { file, expected: sha256(note) })
  await shell(`rm -f ${FILLER}`)
  await proxy(`/file/${file}`, { method: 'DELETE' })
  check(
    '空间不足时说明原因',
    same([fresh.message, over.message], ['存储空间不足', '存储空间不足']),
    [fresh, over],
  )
  check('空间不足时不留下文件', !(await files()).some((name) => name.startsWith('放不下')))
  check('空间不足时原文件不变', (await content('note.txt')) === note)

  await shell(`mv '${ROOT}' '${ROOT}-移走'`)
  const gone = await call('stat', '')
  await shell(`mv '${ROOT}-移走' '${ROOT}'`)
  check('原文件夹被移走', gone.code === 'ENOENT', gone)
  check('原文件夹放回后恢复', (await call('stat', '')).status === 200)
}

async function scrollTo(name: string, pattern: RegExp): Promise<void> {
  await until(name, async () => {
    if (await locate(pattern)) return true
    await shell('input swipe 540 1700 540 700 300')
    return false
  })
  await Bun.sleep(1000)
}

/** 系统记录的本应用长期授权数。 */
const grants = async () =>
  (await shell('dumpsys activity permissions')).match(
    new RegExp(`targetPkg=${PACKAGE}\\n[^\\n]*persisted=0x3`, 'g'),
  )?.length ?? 0

/** 在系统设置中清除本应用的文件夹访问权限。 */
async function revoke(): Promise<void> {
  await shell(
    `am start -W -S -a android.settings.APPLICATION_DETAILS_SETTINGS -d package:${PACKAGE}`,
  )
  const storage = /text="Storage[^"]*"/
  await scrollTo('存储设置', storage)
  await tap('存储设置', storage)
  const clear = /text="Clear access"/i
  await scrollTo('清除访问权限', clear)
  await tap('清除访问权限', clear)
  await until('系统移除授权', async () => (await grants()) === 0)
}

/** 本应用写入系统日志的内容中不得出现文件夹的地址与名称。 */
async function logs(pid: string): Promise<void> {
  const text = await shell(`logcat -d --pid=${pid} -s QyWork:V`)
  check(
    '日志不含文件夹的地址与名称',
    text.includes('QyWork') &&
      !/content:|externalstorage|primary/.test(text) &&
      !text.includes(NAME),
  )
}
const pidOf = async () => (await shell(`pidof ${PACKAGE}`)).trim()

async function main(): Promise<void> {
  const reuse = process.argv.includes('--reuse')
  const runtime = join(HOME, 'runtime')
  if (!existsSync(join(runtime, 'assets/sidecar.zip')))
    throw new Error('缺少随包的运行时，请先运行 apps/android/scripts/build.ts')
  if (!reuse)
    await run([
      ...[gradle, '-q', '-p', PROJECT, '--project-cache-dir', join(HOME, 'project-cache')],
      ...['--console=plain', `-Pqywork.runtime=${runtime}`],
      ...[':app:assembleDebug', ':app:assembleDebugAndroidTest'],
    ])
  await device('install', '-r', join(APKS, 'debug/app-x86_64-debug.apk'))
  await device('install', '-r', join(APKS, 'androidTest/debug/app-debug-androidTest.apk'))
  await shell(`pm grant ${PACKAGE} android.permission.POST_NOTIFICATIONS`)
  await device('push', join(import.meta.dir, 'tree-proxy.js'), PROXY_SCRIPT)

  const sample = Buffer.from(new Uint8Array(5 * MiB + 11).map((_, i) => (i * 31) % 251))
  const local = join(HOME, 'tree-sample.bin')
  await Bun.write(local, sample)
  await shell(`mkdir -p '${ROOT}/子 目录/内层'`)
  await device('push', local, `${ROOT}/大文件.bin`)
  await shell(
    `cd '${ROOT}' && echo first > note.txt && : > empty && echo 1 > .隐藏 && echo 原始说明 > '子 目录/内层/说明.md'`,
  )

  let page = await Page.start()
  await picking(page)
  await logs(await pidOf())
  page.close()

  let stop = await startProxy()
  await reading(sample)
  await writing()
  await transfers()
  await organizing()
  await limits()
  await logs(await pidOf())

  check('系统记录了长期授权', (await grants()) > 0)
  await revoke()
  const revoked = await call('stat', '')
  check('在系统设置中撤销后拒绝访问', revoked.code === 'EACCES', revoked)
  check('撤销后仍可解除授权', (await call('release', '')).status === 200)
  const session = await stop()
  check('转发正常结束', session.includes('OK (1 test)'), session)

  page = await Page.start()
  const again = await choose(page, NAME)
  check('重新选择后恢复为同一标识', again.value?.id === tree, again)
  await openPicker(page)
  await enterDocuments()
  await tap('新建文件夹', /content-desc="New folder"/)
  await until('文件夹名称', () => locate(/class="android\.widget\.EditText"/))
  await shell(`input text ${NAME}-new`)
  await tap('确定', CONFIRM)
  await until('进入新文件夹', () => locate(CRUMB(`${NAME}-new`)))
  await allow()
  const created = await picked(page)
  check('可以选择刚新建的文件夹', created.value?.name === `${NAME}-new`, created)
  page.close()

  if (process.argv.includes('--reboot')) {
    // 系统延迟保存长期授权，授权后立即重新启动会丢失。
    await Bun.sleep(15_000)
    await device('reboot')
    await Bun.sleep(10_000)
    const booted = async () => (await shell('getprop sys.boot_completed')).trim() === '1'
    await until('模拟器重新启动', booted, 180_000)
    await until('共享存储就绪', async () => (await shell(`ls ${DOCUMENTS}`)).includes(NAME), 60_000)
  }
  stop = await startProxy()
  const label = process.argv.includes('--reboot') ? '手机重新启动后' : '再次授权后'
  check(
    `${label}读取原文件`,
    (await read('子 目录/内层/说明.md')).data?.toString() === '原始说明\n',
  )
  const kept = await files()
  check('解除授权', (await call('release', '')).status === 200)
  check('解除后拒绝访问', (await call('list', '')).code === 'EACCES')
  check('解除授权不删除原文件', same(await files(), kept))
  tree = created.value?.id ?? ''
  check('其他文件夹的授权不受影响', same(await names(''), []))
  await call('release', '')
  await stop()
  if (failed > 0) throw new Error(`${failed} 项未通过`)
}

try {
  await main()
  process.stdout.write('全部通过\n')
} catch (error) {
  process.stdout.write(`中止：${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 1
} finally {
  await proxy('/stop', { method: 'POST' }).catch(() => {})
  // 只删除本次运行新建的条目，按完整路径逐个指定。
  await shell(
    `rm -rf '${ROOT}' '${ROOT}-移走' '${ROOT}-new' && rm -f ${UI_DUMP} ${PROXY_SCRIPT} ${FILLER}`,
  ).catch(() => '')
}
process.exit()
