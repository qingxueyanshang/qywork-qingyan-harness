#!/usr/bin/env bun
/**
 * 在联调模拟器上核对应用内更新：自动与手动检查、下载与续传、校验、系统许可、任务运行中等待、取消、覆盖安装与数据保留。
 *
 *   bun run apps/android/test/update.ts            构建两个版本的测试宿主并核对
 *   bun run apps/android/test/update.ts --reuse    使用上次构建的测试宿主
 *   bun run apps/android/test/update.ts --web <测试目录>    使用同版本构建与签名网页包
 *
 * 须先运行 `scripts/build.ts`（提供随包的运行时）与 `scripts/emulator.ts start`。
 *
 * 测试宿主在 `.tmp/android/update/` 的工程副本中构建，包名为 `dev.qywork.android.update`，不影响正式包与测试包的数据；
 * 版本取根 `VERSION` 与其下一个修订号，写入副本，不修改仓库。安装包、清单与模型均由本脚本在本机提供，云端地址同样指向本脚本，不访问官网。
 */

import { existsSync } from 'node:fs'
import { cp, mkdir, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { apkName, releaseVersion } from '../scripts/apk.ts'
import { device } from '../scripts/emulator.ts'
import {
  type Abi,
  buildTool,
  env,
  gradle,
  HOME,
  java,
  keytool,
  PROJECT,
  ROOT,
  run,
  sha256,
} from '../scripts/toolchain.ts'

const web = process.argv.includes('--web') ? process.argv[process.argv.indexOf('--web') + 1] : null
if (web === undefined || web?.startsWith('--')) throw new Error('请指定测试目录')
const suffix = web ? 'patchtest' : 'update'
const PACKAGE = `dev.qywork.android.${suffix}`
const product = await releaseVersion()
const baseCode = 100001
const testBuild = (version: string) => (version === product ? baseCode : baseCode + 1)
const previewToken = 'c'.repeat(64)
const hostVersion = (version: string) => (web ? product : version)
const ACTIVITY = `${PACKAGE}/dev.qywork.android.MainActivity`
const WORK = join(HOME, suffix)
const ABI: Abi = 'x86_64'
const SERVER_PORT = 18126
const ORIGIN = `http://127.0.0.1:${SERVER_PORT}`
const DEVTOOLS_PORT = 19335
const SERVE_PORT = 19336
const UI_DUMP = `/data/local/tmp/qy-update-${crypto.randomUUID().slice(0, 8)}.xml`
const SCREENSHOTS = join(WORK, 'screenshots')

let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failed++
  const reason = ok || detail === '' ? '' : `：${JSON.stringify(detail)}`
  process.stdout.write(`${ok ? '通过' : '失败'}  ${name}${reason}\n`)
}

const shell = (command: string) => device('shell', command)

async function until<T>(
  name: string,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 60_000,
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await (async () => probe())().catch(() => null)
    if (value) return value
    if (Date.now() > deadline) {
      const state = await device('get-state').catch(() => '')
      throw new Error(state.trim() === 'device' ? `等待超时：${name}` : `模拟器已断开：${name}`)
    }
    await Bun.sleep(250)
  }
}

// ── 测试宿主 ──

const hostApk = (version: string, abi: Abi = ABI) =>
  join(WORK, version, '.tmp/android/build/app/outputs/apk/debug', `app-${abi}-debug.apk`)

async function buildHost(version: string, channel = 'preview'): Promise<void> {
  const root = join(WORK, channel === 'stable' ? 'cross-channel' : version)
  await rm(root, { recursive: true, force: true })
  const project = join(root, 'apps/android')
  await mkdir(project, { recursive: true })
  for (const name of ['app', 'build.gradle.kts', 'settings.gradle.kts', 'gradle.properties'])
    await cp(join(PROJECT, name), join(project, name), { recursive: true })
  await Bun.write(join(root, 'VERSION'), `${hostVersion(version)}\n`)
  const script = join(project, 'app/build.gradle.kts')
  const source = await Bun.file(script).text()
  const renamed = source.replace(
    'applicationIdSuffix = ".lab"',
    `applicationIdSuffix = ".${suffix}"`,
  )
  if (renamed === source) throw new Error('未能改写测试宿主的包名')
  await Bun.write(script, renamed)
  await run([
    ...[gradle, '-q', '-p', project, '--project-cache-dir', join(root, 'cache')],
    `-Pqywork.build=${testBuild(version)}`,
    ...(web ? [`-Pqywork.channel=${channel}`] : []),
    ...['--console=plain', `-Pqywork.runtime=${join(HOME, 'runtime')}`, ':app:assembleDebug'],
  ])
}

/** 以另一份证书重新签名，用于核对签名校验。 */
async function resign(source: string): Promise<string> {
  const store = join(WORK, 'other.p12')
  const target = join(WORK, 'other-signer.apk')
  if (!existsSync(store))
    await run([
      ...[keytool, '-genkeypair', '-keystore', store, '-storetype', 'PKCS12'],
      ...['-storepass', 'other-signer', '-alias', 'other', '-keyalg', 'RSA', '-keysize', '2048'],
      ...['-validity', '10000', '-dname', 'CN=Other Signer'],
    ])
  await run([
    ...[java, '-jar', buildTool('lib/apksigner.jar'), 'sign', '--ks', store],
    ...['--ks-pass', 'pass:other-signer', '--out', target, source],
  ])
  return target
}

// ── 清单、安装包与模型 ──

interface Transfer {
  /** 首次请求发送到该字节数后断开连接。 */
  cut?: number
  bytesPerSecond?: number
  content?: Buffer
}

type Answer = (res: ServerResponse, range: string | null) => Promise<void>

const received: { path: string; range: string | null }[] = []
const routes = new Map<string, Answer>()
const FEED = '/download/updates/preview/android'
const MANIFEST = web ? `${FEED}/latest.json` : '/download/android/latest.json'
let unauthorized = 0
const manifests = () => received.filter((r) => r.path === MANIFEST).length
const packages = () => received.filter((r) => r.path.endsWith('.apk'))

/** 暂停模型的答复，使任务保持运行。 */
let releaseModel = (): void => {}
let modelHeld: Promise<void> = Promise.resolve()
function holdModel(): void {
  modelHeld = new Promise((done) => {
    releaseModel = done
  })
}

function sendModelReply(res: ServerResponse): void {
  const events = [
    { type: 'response.created', response: { id: 'resp' } },
    { type: 'response.output_text.delta', delta: '已完成' },
    {
      type: 'response.completed',
      response: {
        id: 'resp',
        status: 'completed',
        usage: { input_tokens: 30, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
      },
    },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
}

const server = createServer(async (req, res) => {
  const path = req.url ?? ''
  if (path.startsWith('/v1/')) {
    for await (const _ of req);
    await modelHeld
    return sendModelReply(res)
  }
  if (path === '/frame') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(
      `<script>parent.postMessage({ host: typeof __qyworkHost, update: typeof __QYWORK_APP_UPDATE__ }, '*')</script>`,
    )
  }
  if (
    web &&
    path.startsWith('/download/') &&
    (!path.startsWith(`${FEED}/`) || req.headers.authorization !== `Bearer ${previewToken}`)
  ) {
    unauthorized++
    res.writeHead(403).end()
    return
  }
  const range = req.headers.range ?? null
  received.push({ path, range })
  const answer = routes.get(path)
  if (answer) return answer(res, range)
  res.writeHead(404).end()
})

function file(path: string, transfer: Transfer = {}): Answer {
  return async (res, range) => {
    const bytes = transfer.content ?? Buffer.from(await Bun.file(path).arrayBuffer())
    const start = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0)
    const end = transfer.cut && start === 0 ? transfer.cut : bytes.length
    let closed = false
    const gone = new Promise<void>((done) =>
      res.once('close', () => {
        closed = true
        done()
      }),
    )
    const last = bytes.length - 1
    res.writeHead(start > 0 ? 206 : 200, {
      'content-length': bytes.length - start,
      ...(start > 0 ? { 'content-range': `bytes ${start}-${last}/${bytes.length}` } : {}),
    })
    const chunk = 256 * 1024
    for (let at = start; at < end && !closed; at += chunk) {
      const part = bytes.subarray(at, Math.min(at + chunk, end))
      await Promise.race([gone, new Promise<void>((done) => res.write(part, () => done()))])
      if (transfer.bytesPerSecond) await Bun.sleep((chunk / transfer.bytesPerSecond) * 1000)
    }
    if (end < bytes.length) res.destroy()
    else res.end()
  }
}

interface Published {
  entry?: object
  manifest?: object
  build?: number
  transfer?: Transfer
}

/** 发布一个版本。`apk` 是该版本地址上实际提供的文件，清单中的哈希与长度缺省取自它。 */
async function publish(version: string, apk: string, options: Published = {}): Promise<void> {
  const build = options.build ?? testBuild(version)
  const base = web ? `${FEED}/${build}` : `/download/v${version}`
  const path = `${base}/${apkName(hostVersion(version), ABI, 'release')}`
  const entry = {
    url: ORIGIN + path,
    sha256: await sha256(apk),
    bytes: Bun.file(apk).size,
    ...options.entry,
  }
  const body = JSON.stringify({
    version: hostVersion(version),
    versionCode: build,
    ...(web ? { channel: 'preview', build, kind: 'patch' } : {}),
    notes: `${version} 测试说明`,
    packages: { [ABI]: entry },
    ...options.manifest,
  })
  routes.clear()
  routes.set(MANIFEST, async (res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(body)
  })
  routes.set(path, file(apk, options.transfer))
}

// ── 设备 ──

interface Endpoint {
  port: number
  token: string
}

const inPackage = (command: string) => shell(`run-as ${PACKAGE} sh -c '${command}'`)
const endpoint = async (): Promise<Endpoint> =>
  JSON.parse(await inPackage('cat files/lab/endpoint.json'))
const pidOf = async () => (await shell(`pidof ${PACKAGE} || true`)).trim()
const downloads = async () =>
  (await inPackage('ls cache/updates 2>/dev/null || true')).trim().split(/\s+/).filter(Boolean)
const installedVersion = async () =>
  /versionName=(\S+)/.exec(await shell(`dumpsys package ${PACKAGE}`))?.[1]
const installedBuild = async () =>
  Number(/versionCode=(\d+)/.exec(await shell(`dumpsys package ${PACKAGE}`))?.[1])
const focus = () => shell('dumpsys window | grep mCurrentFocus')

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const { port, token } = await endpoint()
  await device('forward', `tcp:${SERVE_PORT}`, `tcp:${port}`)
  const res = await fetch(`http://127.0.0.1:${SERVE_PORT}${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} ${res.status} ${text.slice(0, 200)}`)
  return JSON.parse(text) as T
}

interface Snapshot {
  mode: string
  currentVersion: string
  currentBuild: number
  channel: string
  revision: number
  availableRevision: number | null
  kind: string | null
  build: number | null
  stage: string
  version: string | null
  notes: string
  progress: number | null
  error: string | null
  retry: string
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
      const target = `localabstract:webview_devtools_remote_${await pidOf()}`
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
        `document.readyState === 'complete' && location.hash === '' && typeof __QYWORK_APP_UPDATE__ === 'function'`,
      ),
    )
    return page
  }

  async run<T>(expression: string): Promise<T> {
    const id = ++this.sequence
    const reply = new Promise<EvaluateReply>((resolve, reject) => {
      this.pending.set(id, resolve)
      setTimeout(() => reject(new Error('页面没有答复')), 15_000)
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

let page!: Page

/** 重新启动测试宿主并连接页面。 */
async function restart(): Promise<void> {
  page?.close()
  await shell(`am start -W -S -n ${ACTIVITY} --es updates ${ORIGIN} --es cloud ${ORIGIN}`)
  await until('本机服务', () => api('/api/health'))
  page = await Page.open()
}

const act = (action: string) =>
  page.run<Snapshot>(`globalThis.__QYWORK_APP_UPDATE__(${JSON.stringify(action)})`)

const BUSY = ['checking', 'downloading', 'waiting', 'installing']
const stage = (name: string, ms = 60_000) =>
  until(
    `更新状态 ${name}`,
    async () => {
      const value = await act('status')
      return value.stage === name && value
    },
    ms,
  )

/** 执行一个操作并等待它结束。 */
async function perform(action: string): Promise<Snapshot> {
  await act(action)
  return until(
    `${action} 结束`,
    async () => {
      const value = await act('status')
      return !BUSY.includes(value.stage) && value
    },
    120_000,
  )
}

async function setPreferences(autoCheck: boolean, autoDownload: boolean): Promise<void> {
  const { config, version } = await api<{ config: object; version: string }>('/api/config')
  await api('/api/config', {
    method: 'PUT',
    body: { config: { ...config, updates: { autoCheck, autoDownload } }, baseVersion: version },
  })
}

async function screenshot(name: string): Promise<void> {
  const remote = `/data/local/tmp/qy-update-${name}.png`
  await shell(`screencap -p ${remote}`)
  await device('pull', remote, join(SCREENSHOTS, `${name}.png`))
  await shell(`rm -f ${remote}`)
}

/** 当前界面上匹配的控件。 */
async function locate(pattern: RegExp): Promise<{ x: number; y: number; node: string } | null> {
  await shell(`uiautomator dump ${UI_DUMP}`)
  const tree = await shell(`cat ${UI_DUMP}`)
  for (const [node] of tree.matchAll(/<node [^>]*>/g)) {
    if (!pattern.test(node)) continue
    const box = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node)?.slice(1).map(Number)
    if (box) return { x: (box[0]! + box[2]!) / 2, y: (box[1]! + box[3]!) / 2, node }
  }
  return null
}

async function tap(name: string, pattern: RegExp): Promise<void> {
  const { x, y } = await until(name, () => locate(pattern))
  await shell(`input tap ${Math.round(x)} ${Math.round(y)}`)
}

const INSTALLER = /packageinstaller/i
const SETTINGS = /com\.android\.settings/i
const CONFIRM = /resource-id="android:id\/button1"/
const DECLINE = /resource-id="android:id\/button2"/
/** 许可页面上只有一个可勾选的控件。 */
const ALLOW = /checkable="true"/

const shown = (name: string, pattern: RegExp) =>
  until(name, async () => pattern.test(await focus()))

// ── 任务 ──

/** 发送一条消息。返回服务端是否开始执行，被拒绝时为 false。 */
async function send(conversation: string, content: string): Promise<boolean> {
  const { port, token } = await endpoint()
  await device('forward', `tcp:${SERVE_PORT}`, `tcp:${port}`)
  const socket = new WebSocket(`ws://127.0.0.1:${SERVE_PORT}/stream?origin=desktop`)
  const requestId = crypto.randomUUID()
  try {
    return await new Promise<boolean>((resolve, reject) => {
      setTimeout(() => reject(new Error('发送没有答复')), 20_000)
      socket.onerror = () => reject(new Error('连接失败'))
      socket.onopen = () =>
        socket.send(
          JSON.stringify({ type: 'hello', token, origin: 'desktop', subscribe: [conversation] }),
        )
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(String(data))
        if (message.type === 'hello.ok')
          socket.send(
            JSON.stringify({
              type: 'message.send',
              clientRequestId: requestId,
              conversationId: conversation,
              content,
            }),
          )
        if (message.type === 'command.rejected') resolve(false)
        if (message.event?.type === 'run.started') resolve(true)
      }
    })
  } finally {
    socket.close()
  }
}

/** 会话历史。只去除 `live.seq`：它是服务进程内的事件编号，重启后从头计数。 */
const history = async (conversation: string, workspace: string) => {
  const { live, ...saved } = await api<{ live: { seq: number } }>(
    `/api/conversations/${conversation}/history?ws=${workspace}`,
  )
  const { seq: _, ...state } = live
  return JSON.stringify({ ...saved, live: state })
}

// ── 核对 ──

async function rejections(next: string): Promise<void> {
  const good = hostApk(next)
  const [major, minor, patch] = next.split('.').map(Number) as [number, number, number]
  const later = `${major}.${minor}.${patch + 1}`
  const altered = Buffer.from(await Bun.file(good).arrayBuffer())
  altered[altered.length >> 1]! ^= 0xff
  const cases: [name: string, reason: string, prepare: () => Promise<void>][] = [
    [
      '其他来源的下载地址',
      '下载地址不符',
      () => publish(next, good, { entry: { url: `https://example.com/${next}.apk` } }),
    ],
    ['构建号无效的清单', '构建号无效', () => publish(next, good, { manifest: { versionCode: 0 } })],
    [
      '缺少本机架构的清单',
      '缺少 x86_64 安装包',
      () => publish(next, good, { manifest: { packages: {} } }),
    ],
    [
      '内容被改动的安装包',
      '内容与清单不符',
      () => publish(next, good, { transfer: { content: altered } }),
    ],
    [
      '长度不符的安装包',
      '长度与清单不符',
      () => publish(next, good, { entry: { bytes: Bun.file(good).size + 1 } }),
    ],
    [
      '其他证书签名的安装包',
      '签名与当前安装的应用不同',
      async () => publish(next, await resign(good)),
    ],
    [
      '其他应用的安装包',
      '包名不符',
      async () =>
        publish(next, join(ROOT, 'generated/android', apkName(await releaseVersion(), ABI, 'lab'))),
    ],
    ['其他架构的安装包', '架构与本机不符', () => publish(next, hostApk(next, 'arm64-v8a'))],
    [
      '版本与清单不符的安装包',
      '版本与清单不符',
      () => publish(later, good, { build: baseCode + 2 }),
    ],
  ]
  if (web) {
    cases.push([
      '同签名跨通道安装包',
      '更新通道不符',
      () => publish(next, hostApk('cross-channel')),
    ])
    cases.push([
      '跨通道清单',
      '更新通道不符',
      () => publish(next, good, { manifest: { channel: 'stable' } }),
    ])
  }
  for (const [name, reason, prepare] of cases) {
    await prepare()
    let result = await perform('check')
    if (result.stage === 'available') result = await perform('download')
    const left = await downloads()
    check(
      `拒绝${name}`,
      result.stage === 'error' && !!result.error?.includes(reason) && left.length === 0,
      { stage: result.stage, error: result.error, left },
    )
  }

  await publish(next, good)
  routes.set(MANIFEST, async (res) => {
    res.writeHead(302, { location: `${ORIGIN}/elsewhere` }).end()
  })
  const redirected = await perform('check')
  check(
    '不跟随清单的跳转',
    redirected.stage === 'error' && !received.some((r) => r.path === '/elsewhere'),
    redirected,
  )
}

async function verifyModule(
  root: string,
  conversation: string,
  workspace: string,
  next: string,
): Promise<void> {
  const build = testBuild(next)
  const dir = join(root, 'preview', 'android', String(build), '1')
  const manifest = await Bun.file(join(dir, 'latest.json')).json()
  const zip = join(dir, 'web.zip')
  const base = `${FEED}/web/${product}/${build}`
  const publishWeb = (changes: object = {}) => {
    routes.set(`${base}/latest.json`, async (res) => {
      res.writeHead(200).end(JSON.stringify({ ...manifest, ...changes }))
    })
    routes.set(`${base}/1/web.zip`, file(zip))
  }
  await publish(next, hostApk(next))
  for (const [reason, changes] of Object.entries({
    误签: { signature: 'AA==' },
    不同平台: { os: 'windows' },
    不同通道: { channel: 'stable' },
    不同构建: { build: build - 1 },
    修订号被改写: { revision: 2 },
  })) {
    publishWeb(changes)
    const state = await perform('check')
    check(`拒绝界面补丁：${reason}`, state.stage === 'error' && state.revision === 0, state)
  }
  publishWeb()
  const offer = await perform('check')
  check(
    '仅提供当前构建的界面补丁',
    offer.kind === 'web' &&
      offer.availableRevision === 1 &&
      offer.build === null &&
      offer.stage === 'available',
    offer,
  )
  const ready = await perform('download')
  check(
    '签名界面包已下载',
    ready.stage === 'ready' &&
      ready.kind === 'web' &&
      (await downloads()).some((name) => name.endsWith('.zip')),
    ready,
  )
  const port = (await endpoint()).port
  const pid = await pidOf()
  const before = await page.run<number>('performance.timeOrigin')
  await page.run(
    `(() => { const editor = document.querySelector('textarea.composer-input'); editor.value = '未发送的草稿'; editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: editor.value })) })()`,
  )
  holdModel()
  check('界面补丁应用前任务开始', await send(conversation, '等待界面补丁'))
  const requested = await act('install')
  check('界面补丁等待任务结束', requested.stage === 'waiting', requested)
  await Bun.sleep(1800)
  const waiting = await act('status')
  check(
    '任务运行时不重启、不打开安装窗口',
    waiting.stage === 'waiting' && (await pidOf()) === pid && !INSTALLER.test(await focus()),
    waiting,
  )
  releaseModel()
  await until('界面补丁启用', async () => {
    const state = await act('status')
    return state.stage === 'latest' && state.revision === 1
  })
  await until('原 WebView 刷新完成', async () =>
    page.run<boolean>(
      `document.readyState==='complete' && document.querySelector('#root')?.childElementCount > 0 && performance.timeOrigin !== ${before}`,
    ),
  )
  const entry = await page.run<string>(`document.querySelector('script[type=module][src]')?.src`)
  const count = Number((await inPackage('find no_backup/web/static-* -type f | wc -l')).trim())
  const main = new URL(entry).pathname.slice(1)
  if (!/^assets\/[\w.-]+\.js$/.test(main)) throw new Error('界面脚本路径无效')
  const deployed = (await inPackage(`sha256sum no_backup/web/static-*/${main}`)).split(/\s/)[0]
  const served = await page.run<string>(
    `(async () => { const bytes = await (await fetch(${JSON.stringify(entry)}, { cache: 'no-store' })).arrayBuffer(); return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), b=>b.toString(16).padStart(2,'0')).join('') })()`,
  )
  check(`界面资源生效：${count} 个文件，${entry}`, count > 0 && served === deployed && !!deployed)
  check(
    '不经系统安装器，不改变应用进程、安装号或端口',
    (await pidOf()) === pid &&
      (await installedBuild()) === build &&
      (await endpoint()).port === port &&
      !INSTALLER.test(await focus()),
  )
  await until('原会话输入框就绪', async () =>
    page.run(`!!document.querySelector('textarea.composer-input')`),
  )
  check(
    '未发送的草稿保留',
    await page.run<boolean>(
      `JSON.parse(sessionStorage.getItem('qywork.drafts'))?.['${conversation}']?.text === '未发送的草稿' && document.querySelector('textarea.composer-input').value === '未发送的草稿'`,
    ),
  )
  check(
    '任务正常完成且仍可执行',
    (await history(conversation, workspace)).includes('等待界面补丁') &&
      (await send(conversation, '界面补丁后的任务')),
  )
  await until(
    '补丁后答复',
    async () => (await history(conversation, workspace)).split('已完成').length > 6,
  )
  const same = await perform('check')
  check('同修订号不重复安装', same.stage === 'latest' && same.revision === 1, same)
  await screenshot('web')
  await restart()
  const cold = await act('status')
  check(
    '应用重新启动后继续使用已验证的界面包',
    cold.revision === 1 &&
      (await page.run(`document.querySelector('script[type=module][src]')?.src`)) === entry,
    cold,
  )
  check(
    '内测清单、安装包与界面包均在指定通道读取并携带凭据',
    unauthorized === 0 && received.some((r) => r.path.endsWith('web.zip')),
  )
}

async function main(): Promise<void> {
  const base = product
  const [major, minor, patch] = base.split('.').map(Number) as [number, number, number]
  const next = `${major}.${minor}.${patch + 1}`
  if (!existsSync(join(HOME, 'runtime/assets/sidecar.zip')))
    throw new Error('缺少随包的运行时，请先运行 apps/android/scripts/build.ts')
  if ((await device('emu', 'avd', 'name')).split(/[\r\n]/)[0] !== 'QyWork')
    throw new Error('仅允许使用 QyWork 联调模拟器')
  if (web) {
    env.QYWORK_WEB_PUBLIC_KEY = (await Bun.file(join(web, 'pub.txt')).text()).trim()
    env.QYWORK_PREVIEW_TOKEN = previewToken
  } else {
    const { generateKeyPairSync } = await import('node:crypto')
    env.QYWORK_WEB_PUBLIC_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64')
  }
  await mkdir(SCREENSHOTS, { recursive: true })
  if (!process.argv.includes('--reuse')) {
    for (const version of [base, next]) await buildHost(version)
    if (web) await buildHost(next, 'stable')
  }

  // 只卸载本脚本专用的包。
  await device('uninstall', PACKAGE).catch(() => '')
  await device('install', hostApk(base))
  await shell(`pm grant ${PACKAGE} android.permission.POST_NOTIFICATIONS`)
  await device('reverse', `tcp:${SERVER_PORT}`, `tcp:${SERVER_PORT}`)
  await new Promise<void>((done) => server.listen(SERVER_PORT, '127.0.0.1', done))

  // 自动检查与降级
  await publish(base, hostApk(base))
  await restart()
  await until('启动后的清单请求', () => manifests() > 0)
  const first = await stage('latest')
  check('启动后自动检查', first.currentVersion === base && first.mode === 'installed', first)
  await setPreferences(false, false)
  await publish('0.0.1', hostApk(base))
  const older = await perform('check')
  check('不提供更低的版本', older.stage === 'latest' && packages().length === 0, older)

  // 数据样本
  const { config, version } = await api<{ config: Record<string, unknown>; version: string }>(
    '/api/config',
  )
  await api('/api/config', {
    method: 'PUT',
    body: {
      config: {
        ...config,
        active: { provider: 'fixture', model: 'lab' },
        providers: {
          ...(config.providers as object),
          fixture: {
            kind: 'openai_responses',
            baseUrl: `${ORIGIN}/v1`,
            apiKey: 'fixture',
            models: { lab: {} },
          },
        },
        catalog: { 'lab|openai_responses': { base: 'gpt-6.3-astra' } },
      },
      baseVersion: version,
    },
  })
  const { workspace } = await api<{ workspace: { id: string } }>('/api/workspaces', {
    method: 'POST',
    body: { name: '更新核对' },
  })
  const { conversation } = await api<{ conversation: { id: string } }>(
    `/api/conversations?ws=${workspace.id}`,
    { method: 'POST', body: { title: '升级前的会话' } },
  )
  check('升级前任务可以执行', await send(conversation.id, '升级前的消息'))
  await until('升级前的答复', async () =>
    (await history(conversation.id, workspace.id)).includes('已完成'),
  )
  await page.run(`localStorage.setItem('qywork.update-test', '升级前的本地记录')`)

  if (web) {
    await publish(next, hostApk(next))
    const candidate = await perform('check')
    check(
      '同版本仅提示更高构建',
      candidate.kind === 'patch' &&
        candidate.currentVersion === base &&
        candidate.version === base &&
        candidate.channel === 'preview' &&
        candidate.currentBuild === baseCode &&
        candidate.build === baseCode + 1,
      candidate,
    )
  }
  await rejections(next)

  // 桥只对本机主页面开放
  await publish(next, hostApk(next))
  const requestsBefore = received.length
  const frame = await page.run<{ host: string; update: string }>(`new Promise((done) => {
    addEventListener('message', (event) => event.data?.host && done(event.data))
    const frame = document.createElement('iframe'); frame.src = '${ORIGIN}/frame'; frame.hidden = true
    document.body.append(frame); setTimeout(() => done({ host: '未加载', update: '' }), 8000) })`)
  check(
    '其他来源的页面没有宿主接口',
    frame.host === 'undefined' && frame.update === 'undefined',
    frame,
  )
  await page.run(`new Promise((done) => {
    const frame = document.createElement('iframe'); frame.hidden = true
    frame.onload = () => {
      frame.contentWindow.__qyworkHost?.postMessage(JSON.stringify({ id: 1, method: 'update', action: 'check' }))
      setTimeout(done, 1500) }
    frame.src = location.origin + '/'; document.body.append(frame) })`)
  check(
    '子框架不能操作更新',
    received.slice(requestsBefore).every((r) => r.path !== MANIFEST),
  )

  // 下载：中断续传、取消、应用终止后继续
  const total = Bun.file(hostApk(next)).size
  received.length = 0
  await publish(next, hostApk(next), { transfer: { bytesPerSecond: 8 * 1024 * 1024 } })
  await perform('check')
  await act('download')
  const partial = await until('下载进度', async () => {
    const value = await act('status')
    return value.stage === 'downloading' && (value.progress ?? 0) > 10 && value
  })
  check('显示下载进度', partial.progress! < 100, partial.progress)
  await act('cancel')
  const cancelled = await stage('available')
  check('取消后可以重新下载', cancelled.error === null, cancelled)
  await publish(next, hostApk(next), { transfer: { cut: total >> 1 } })
  const resumed = await perform('download')
  check('从断点继续下载', resumed.stage === 'ready' && !!packages().at(-1)?.range, {
    stage: resumed.stage,
    error: resumed.error,
    requests: packages(),
  })
  await shell(`run-as ${PACKAGE} rm -r cache/updates`)
  received.length = 0
  const recovered = await perform('download')
  check(
    '连接中断后自动重试',
    recovered.stage === 'ready' &&
      packages()
        .map((r) => r.range === null)
        .join() === 'true,false',
    { stage: recovered.stage, error: recovered.error, requests: packages() },
  )
  received.length = 0
  await restart()
  await Bun.sleep(3000)
  check('关闭自动检查后启动时不检查', manifests() === 0, received)
  const kept = await perform('check')
  check('重新启动后沿用已下载的安装包', kept.stage === 'ready' && packages().length === 0, kept)

  await shell(`run-as ${PACKAGE} rm -r cache/updates`)
  await setPreferences(true, true)
  await restart()
  const automatic = await stage('ready', 90_000)
  check('按偏好自动下载，不自动安装', !INSTALLER.test(await focus()), automatic)
  await setPreferences(false, false)

  // 系统许可
  await act('install')
  await shown('系统的安装许可设置', SETTINGS)
  await until('许可开关', () => locate(ALLOW))
  await screenshot('permission')
  await shell('input keyevent BACK')
  const denied = await stage('error')
  check(
    '未允许时说明原因',
    !!denied.error?.includes('未允许') && denied.retry === 'install',
    denied,
  )

  // 任务运行中等待，可取消
  holdModel()
  check('任务开始运行', await send(conversation.id, '运行中的任务'))
  const before = await pidOf()
  await act('install')
  await shown('系统的安装许可设置', SETTINGS)
  await tap('允许安装', ALLOW)
  await Bun.sleep(1000)
  if ((await pidOf()) === before) await shell('input keyevent BACK')
  check('允许后应用仍在运行', (await pidOf()) === before)
  await shown('返回应用', new RegExp(PACKAGE.replaceAll('.', '\\.')))
  await stage('waiting')
  await Bun.sleep(5000)
  const waiting = await act('status')
  check('任务运行中不安装', waiting.stage === 'waiting' && !INSTALLER.test(await focus()), waiting)
  await act('cancel')
  check('可以取消等待', (await stage('ready')).error === null)

  // 设置界面
  await page.run(`document.querySelector('[aria-label="系统设置"]').click()`)
  const label = () =>
    page.run<string | null>(
      `document.querySelector('.app-update-action')?.textContent.trim() ?? null`,
    )
  /** 界面每秒读取一次状态，按钮可用后再点击。 */
  const pressInstall = async () => {
    await until('安装按钮可用', async () => (await label()) === '安装更新')
    await page.run(`document.querySelector('.app-update-action').click()`)
  }
  await until('更新设置', async () => (await label()) === '安装更新')
  await page.run(
    `document.querySelector('.app-update-section').scrollIntoView({ block: 'center' })`,
  )
  await Bun.sleep(800)
  await screenshot('settings')
  check('设置中可以安装', true)

  // 退到后台期间不弹出，返回后由用户决定；取消后恢复接收任务
  await pressInstall()
  await stage('waiting')
  await shell('input keyevent HOME')
  releaseModel()
  await Bun.sleep(5000)
  check('在后台时不弹出安装窗口', !INSTALLER.test(await focus()), await focus())
  await shell(`am start -n ${ACTIVITY}`)
  await shown('安装确认', INSTALLER)
  await until('确认按钮', () => locate(CONFIRM))
  await screenshot('confirm')
  check('等待确认期间不接受新任务', !(await send(conversation.id, '不应执行的消息')))
  // 从桌面返回时系统清除确认窗口而不给出结果
  await shell('input keyevent HOME')
  await Bun.sleep(1500)
  await shell(`am start -n ${ACTIVITY}`)
  const dismissed = await stage('ready', 30_000)
  check('确认窗口被清除后可以重新安装', dismissed.error === null, dismissed)
  await pressInstall()
  await shown('再次打开安装确认', INSTALLER)
  await tap('取消安装', DECLINE)
  const declined = await stage('ready')
  check(
    '取消安装后保留安装包',
    declined.error === null && (await installedVersion()) === base,
    declined,
  )
  check('取消安装后恢复接收任务', await send(conversation.id, '取消后的消息'))
  await until('取消后的答复', async () => {
    const text = await history(conversation.id, workspace.id)
    return text.includes('取消后的消息') && text.split('已完成').length > 3
  })

  // 覆盖安装与数据保留
  const saved = await history(conversation.id, workspace.id)
  const { port } = await endpoint()
  const identity = await shell(`dumpsys package ${PACKAGE} | grep -E "firstInstallTime|userId="`)
  await pressInstall()
  await shown('安装确认', INSTALLER)
  await tap('确认安装', CONFIRM)
  await until('新版本安装完成', async () => (await installedBuild()) === testBuild(next), 120_000)
  check('覆盖安装为新版本', true)
  await Bun.sleep(3000)
  check('安装后应用不自动打开', (await pidOf()) === '')
  await restart()
  const updated = await perform('check')
  check(
    '新版本运行并清除安装包',
    updated.currentVersion === hostVersion(next) &&
      updated.currentBuild === testBuild(next) &&
      updated.stage === 'latest' &&
      (await downloads()).length === 0,
    updated,
  )
  const restored = await history(conversation.id, workspace.id)
  await Bun.write(join(WORK, 'history-before.json'), saved)
  await Bun.write(join(WORK, 'history-after.json'), restored)
  check('会话与消息保留', restored === saved, '见 .tmp/android/update/history-*.json')
  check('服务端口保留', (await endpoint()).port === port)
  check(
    '界面的本地记录保留',
    (await page.run(`localStorage.getItem('qywork.update-test')`)) === '升级前的本地记录',
  )
  const kept2 = await api<{ config: { updates: object; providers: object } }>('/api/config')
  check(
    '设置保留',
    JSON.stringify(kept2.config.updates) === '{"autoCheck":false,"autoDownload":false}' &&
      'fixture' in kept2.config.providers,
    kept2.config.updates,
  )
  check(
    '安装记录延续',
    (await shell(`dumpsys package ${PACKAGE} | grep -E "firstInstallTime|userId="`)) === identity,
  )
  check('升级后任务可以执行', await send(conversation.id, '升级后的消息'))
  await until(
    '升级后任务结束',
    async () => (await history(conversation.id, workspace.id)).split('已完成').length > 4,
  )
  await publish(base, hostApk(base))
  const rollback = await perform('check')
  check('升级后不退回旧版本', rollback.stage === 'latest', rollback)
  await screenshot('updated')
  if (web) await verifyModule(web, conversation.id, workspace.id, next)
  if (failed > 0) throw new Error(`${failed} 项未通过`)
}

try {
  await main()
  process.stdout.write('全部通过\n')
} catch (error) {
  await screenshot('failure').catch(() => {})
  process.stdout.write(`中止：${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 1
} finally {
  releaseModel()
  page?.close()
  server.close()
  await device('reverse', '--remove', `tcp:${SERVER_PORT}`).catch(() => '')
  await shell(`rm -f ${UI_DUMP}`).catch(() => '')
}
process.exit()
