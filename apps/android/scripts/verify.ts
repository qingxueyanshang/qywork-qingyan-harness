#!/usr/bin/env bun
/**
 * 在联调模拟器上核对测试包的宿主能力：启动、页面标记、文件选择、另存为、链接下载、外部导航、后台停止与恢复。
 *
 *   bun run apps/android/scripts/verify.ts [APK 路径]
 *
 * 页面经 WebView 调试协议驱动，系统选择器经 uiautomator 操作。会停止并重新启动测试包，不清除其数据。
 */

import { join } from 'node:path'
import { device } from './emulator.ts'
import { HOME } from './toolchain.ts'

const PACKAGE = 'dev.qywork.android.lab'
const ACTIVITY = `${PACKAGE}/dev.qywork.android.MainActivity`
const DOWNLOADS = '/sdcard/Download'
/** 本次运行的标识，写入全部设备文件名：文件名不与已有文件重复，清理时只涉及本次创建的文件。 */
const RUN = crypto.randomUUID().slice(0, 8)
const UI_DUMP = `/data/local/tmp/qy-verify-${RUN}.xml`
/** 本次运行可能创建的设备文件，按完整路径登记，结束时逐个删除。不要改为通配删除：下载目录中有用户的文件。 */
const created = new Set<string>([UI_DUMP])

/** 登记下载目录中的一个文件，返回文件名。 */
function owned(label: string, extension: string): string {
  const name = `qy-verify-${RUN}-${label}.${extension}`
  created.add(`${DOWNLOADS}/${name}`)
  return name
}

const SAMPLE = owned('样本', 'txt')
const SAVED = owned('保存', 'bin')
const CANCELLED = owned('取消', 'bin')
const ABORTED = owned('中止', 'bin')
const LINKED = owned('链接', 'txt')
const DEVTOOLS_PORT = 19333
const SERVE_PORT = 19334

let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failed++
  process.stdout.write(
    `${ok ? '通过' : '失败'}  ${name}${ok || detail === '' ? '' : `：${detail}`}\n`,
  )
}

const shell = (command: string) => device('shell', command)

async function until<T>(
  name: string,
  probe: () => Promise<T | null | undefined | false>,
  ms = 60_000,
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await probe().catch(() => null)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${name}`)
    await Bun.sleep(300)
  }
}

interface Endpoint {
  port: number
  token: string
}

const endpoint = async (): Promise<Endpoint> =>
  JSON.parse(await device('shell', 'run-as', PACKAGE, 'cat', 'files/lab/endpoint.json'))

async function healthy(): Promise<boolean> {
  const { port } = await endpoint()
  await device('forward', `tcp:${SERVE_PORT}`, `tcp:${port}`)
  const res = await fetch(`http://127.0.0.1:${SERVE_PORT}/api/health`, {
    signal: AbortSignal.timeout(3000),
  })
  return res.ok
}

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

  static async open(): Promise<Page> {
    const url = await until('页面调试端口', async () => {
      const pid = (await shell(`pidof ${PACKAGE}`)).trim()
      await device(
        'forward',
        `tcp:${DEVTOOLS_PORT}`,
        `localabstract:webview_devtools_remote_${pid}`,
      )
      const pages = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json`).then((res) => res.json())
      return pages.find((page: { url: string }) => page.url.startsWith('http://127.0.0.1:'))
        ?.webSocketDebuggerUrl as string
    })
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    return new Page(socket)
  }

  /** 在页面中求值并等待结果。带用户手势，文件选择与新窗口要求手势。 */
  async run<T>(expression: string): Promise<T> {
    const id = ++this.sequence
    const reply = new Promise<EvaluateReply>((resolve) => this.pending.set(id, resolve))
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

/** 当前界面上匹配的控件中心。 */
async function locate(pattern: RegExp): Promise<[number, number] | null> {
  await shell(`uiautomator dump ${UI_DUMP}`)
  const tree = await shell(`cat ${UI_DUMP}`)
  for (const [node] of tree.matchAll(/<node [^>]*>/g)) {
    if (!pattern.test(node)) continue
    const box = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node)?.slice(1).map(Number)
    if (box) return [(box[0]! + box[2]!) / 2, (box[1]! + box[3]!) / 2]
  }
  return null
}

async function tap(name: string, pattern: RegExp): Promise<void> {
  const [x, y] = await until(name, () => locate(pattern))
  await shell(`input tap ${Math.round(x)} ${Math.round(y)}`)
}

const SAVE_BUTTON = /resource-id="android:id\/button1"/
const focus = () => shell('dumpsys window | grep mCurrentFocus')

async function main(): Promise<void> {
  const apk = process.argv[2]
  if (apk) await device('install', '-r', apk)
  const sample = `核对 ${crypto.randomUUID()}\n`.repeat(4000)
  const local = join(HOME, 'verify-sample.txt')
  await Bun.write(local, sample)
  await device('push', local, `${DOWNLOADS}/${SAMPLE}`)
  await shell(
    `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${DOWNLOADS}/${SAMPLE}`,
  )

  await shell(`am start -W -S -n ${ACTIVITY}`)
  await until('本机服务', healthy)
  let page = await Page.open()
  // 文档提交到宿主脚本注入之间存在间隔，等待界面自身的内容出现后再核对。
  const loaded = `location.origin.startsWith('http') && document.readyState === 'complete' && location.hash === ''`
  await until('界面加载', () => page.run<boolean>(loaded))

  const marks = await page.run<{ flag: boolean; query: string; hash: string; save: string }>(`({
    flag: globalThis.__QYWORK_ANDROID__ === true, query: location.search, hash: location.hash,
    save: typeof globalThis.__QYWORK_SAVE_FILE__ })`)
  check(
    '页面标记',
    marks.flag && marks.query === '?android=1' && marks.save === 'function',
    JSON.stringify(marks),
  )
  check('令牌已从地址清除', marks.hash === '', marks.hash)
  const { port } = await endpoint()
  const denied = await fetch(`http://127.0.0.1:${SERVE_PORT}/api/workspaces`)
  check('未带令牌的请求被拒绝', denied.status === 401, denied.status)

  // 文件选择
  await page.run(`(() => {
    const input = document.createElement('input'); input.type = 'file'; input.multiple = true
    globalThis.__picked = new Promise((done) => { input.onchange = async () =>
      done(await Promise.all([...input.files].map(async (f) => ({ name: f.name, text: await f.text() })))) })
    input.click() })()`)
  await tap('选择文件', new RegExp(`text="${SAMPLE.replaceAll('.', '\\.')}"`))
  const picked = await page.run<{ name: string; text: string }[]>('globalThis.__picked')
  check('文件选择', picked.length === 1 && picked[0]!.name === SAMPLE && picked[0]!.text === sample)

  // 另存为：写入、取消、中止
  const open = (name: string) =>
    page.run(`void (globalThis.__save = globalThis.__QYWORK_SAVE_FILE__(${JSON.stringify(name)}))`)
  await open(SAVED)
  await tap('保存按钮', SAVE_BUTTON)
  await page.run(`(async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => (i * 31) % 251)
    await new Blob([bytes]).stream().pipeTo(await globalThis.__save) })()`)
  const expected = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => (i * 31) % 251)
  const digest = new Bun.CryptoHasher('sha256').update(expected).digest('hex')
  const saved = await shell(`sha256sum ${DOWNLOADS}/${SAVED}`)
  check('另存为内容一致', saved.startsWith(digest), saved)

  await open(CANCELLED)
  await until('选择器', async () => /documentsui/i.test(await focus()))
  await until('保存按钮', () => locate(SAVE_BUTTON))
  while (/documentsui/i.test(await focus()))
    await shell('input keyevent BACK').then(() => Bun.sleep(800))
  check('取消返回 null', (await page.run('globalThis.__save')) === null)

  await open(ABORTED)
  await tap('保存按钮', SAVE_BUTTON)
  await page.run(`(async () => { const w = (await globalThis.__save).getWriter()
    await w.write(new Uint8Array(1000)); await w.abort() })()`)
  check('中止后不留文件', !(await shell(`ls ${DOWNLOADS}`)).includes(ABORTED))

  // 页面现有的下载写法：未加入文档的链接，点击后立即撤销地址
  await page.run(`(() => { const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob(['链接下载'])); a.download = ${JSON.stringify(LINKED)}
    a.click(); URL.revokeObjectURL(a.href) })()`)
  await tap('保存按钮', SAVE_BUTTON)
  const linked = await until(
    '链接下载',
    async () => (await shell(`cat ${DOWNLOADS}/${LINKED}`)) || null,
    10_000,
  )
  check('链接下载', linked === '链接下载', linked)

  // 导航边界
  await page.run(`location.assign('http://127.0.0.1:${port}/api/health')`)
  await Bun.sleep(1500)
  check('不离开界面入口', (await page.run<string>('location.pathname')) === '/')
  await page.run(`void window.open('https://example.com/')`)
  await until('外部浏览器', async () => !(await focus()).includes(PACKAGE), 20_000)
  check('外部链接交给系统', true)
  await shell(`am start -W -n ${ACTIVITY}`)

  // 退到后台后停止，回到前台后在原接入点恢复，页面不重新加载
  await page.run('void (globalThis.__alive = true)')
  const before = await endpoint()
  await shell('input keyevent HOME')
  await Bun.sleep(5000)
  check('短时切换不停止服务', await healthy().catch(() => false))
  await until('空闲后停止服务', async () => !(await healthy().catch(() => false)), 90_000)
  check('空闲后停止服务', true)
  await shell(`am start -W -n ${ACTIVITY}`)
  await until('恢复服务', healthy)
  page.close()
  page = await Page.open()
  const after = await endpoint()
  check('原接入点恢复', before.port === after.port && before.token === after.token)
  check('页面状态保留', (await page.run('globalThis.__alive')) === true)
  page.close()

  if (failed > 0) throw new Error(`${failed} 项未通过`)
}

try {
  await main()
} finally {
  for (const path of created) await device('shell', 'rm', '-f', path)
}
