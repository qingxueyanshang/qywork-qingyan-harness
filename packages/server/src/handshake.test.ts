/**
 * 握手时客户端的同步位置。
 *
 * 覆盖范围：`handshake.ts` 的补发分支、`hello.ok` 携带的服务端时钟与发送缓冲超过上限时的关闭
 * （后者经由真实的 WebSocket 连接；令牌校验由 `e2e.test.ts` 经由真实连接覆盖），
 * 以及 `api/host.ts` 的运行环境依赖表（`probeEnvironment`）：该表同时供环境接口与安装路由使用，
 * 分别计算必然产生偏差。
 *
 * 本测试锁定一条用户可见的链路：**sidecar 重启之后，必须告知重连的客户端
 * 重新获取全量**。不告知时界面会一直停留在断线时刻：该轮持续显示执行中，
 * 而账本中它在新进程启动时已被 `recoverStaleRuns` 判定为中断。
 */

import { describe, expect, test } from 'bun:test'
import { connect, type Socket } from 'node:net'
import type { AgentEvent, ConversationId, HelloFrame, HelloOkFrame } from '@qywork/core'
import { createConversation, createRun, finishRun, Store, upsertWorkspace } from '@qywork/store'
import type { CommandShell } from '@qywork/tools'
import type { ServerWebSocket } from 'bun'
import { probeEnvironment, resolveBashRow } from './api/host.ts'
import { EventBus } from './bus.ts'
import type { SocketData } from './deps.ts'
import { handleHello } from './handshake.ts'
import { resolveWinget } from './host-env/managers.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

const c1 = 'cv_one' as ConversationId
const delta = (s: string): AgentEvent =>
  ({ type: 'text.delta', runId: 'run_x', stepId: 'st_x', delta: s }) as AgentEvent

/** 最小的假 socket：只需要 `data` / `send` / `close`。 */
function fakeSocket() {
  const sent: string[] = []
  const ws = {
    data: { id: 'sk_1', authed: false, origin: 'desktop' } as SocketData,
    send: (s: string) => sent.push(s),
    close: () => {},
  } as unknown as ServerWebSocket<SocketData>
  return {
    ws,
    sent,
    ok: () => JSON.parse(sent[0]!) as HelloOkFrame,
    backlog: () => sent.slice(1).map((s) => JSON.parse(s) as { seq: number }),
  }
}

function helloDeps(
  bus: EventBus,
  runs = new RunManager(null as never, bus, new SubagentRegistry()),
  unsubscribers = new Map<string, () => void>(),
): Parameters<typeof handleHello>[2] {
  return {
    bus,
    verify: (candidate) => candidate === 'tk',
    unsubscribers,
    config: { active: { provider: 'p', model: 'm' }, providers: {} },
    runs,
    busyCanvas: () => [],
    browser: () => ({
      connected: false,
      runtimeSupported: false,
    }),
    desktop: () => ({
      connected: false,
      workerReady: false,
      authorized: false,
      missing: [],
    }),
    announceGit: () => {},
    announceDesktopTarget: () => {},
    announceBrowserTabs: () => {},
    panelTabs: () => [],
  }
}

test('重连只向新连接发送页签快照，补发不再先关闭后打开同一页', () => {
  const bus = new EventBus()
  const sock = fakeSocket()
  const opened = {
    id: 'canvas-a',
    kind: 'canvas' as const,
    title: '甲',
    path: 'a',
    workspaceId: 'w',
    conversationId: c1,
  }
  bus.publish(delta('a'), c1)
  bus.publish({
    type: 'panel.tabs',
    closed: { id: opened.id, workspaceId: 'w', conversationId: c1 },
  })
  bus.publish({ type: 'panel.tabs', opened })
  bus.publish(delta('b'), c1)
  handleHello(
    sock.ws,
    {
      type: 'hello',
      token: 'tk',
      origin: 'mobile',
      resume: { streamId: bus.streamId, lastSeq: 1 },
    },
    { ...helloDeps(bus), panelTabs: () => [opened] },
  )
  expect(sock.ok()).toMatchObject({ panelTabs: [opened], resync: false })
  expect(sock.backlog().map((f) => f.seq)).toEqual([4])
  expect(bus.currentSeq).toBe(4)
})

function shake(
  bus: EventBus,
  frame: Partial<Omit<HelloFrame, 'type' | 'token'>>,
  runs = new RunManager(null as never, bus, new SubagentRegistry()),
) {
  const sock = fakeSocket()
  handleHello(
    sock.ws,
    { type: 'hello', token: 'tk', origin: 'desktop', ...frame },
    helloDeps(bus, runs),
  )
  return sock
}

/**
 * 运行中的会话必须**在握手中报告**。
 *
 * 原始失败形状：sidecar 被终止后重连，客户端持有的忙闲状态仍是断线前的状态：相应的轮次
 * 早已执行完毕，左栏对应的行却一直显示运行中。缺口无法补发（resync）时事件路径无法恢复，
 * 该快照是唯一的纠正机会。
 */
describe('握手报告当前运行中的会话', () => {
  test('安卓允许浏览广场但不允许宿主执行，桌面操作能力不随客户端来源改变', () => {
    const platform = process.platform
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      expect(shake(new EventBus(), {}).ok().capabilities).toMatchObject({
        hostTools: false,
        features: {
          fullAccess: false,
          shell: false,
          desktop: false,
          square: true,
          extensions: false,
          mcpHttp: true,
          mcpStdio: false,
          gitRead: true,
          git: false,
          mobileOffice: true,
          office: false,
          browser: false,
        },
      })
      Object.defineProperty(process, 'platform', { value: 'win32' })
      const desktop = shake(new EventBus(), { origin: 'mobile' }).ok().capabilities
      expect(desktop).not.toHaveProperty('hostTools')
      expect(desktop.features).toMatchObject({ fullAccess: true, shell: true, square: true })
    } finally {
      Object.defineProperty(process, 'platform', { value: platform })
    }
  })

  test('隔离 Python 只出现在自检成功的安卓本机移动握手，不允许远程自报本机', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      for (const [remoteClient, origin, python, expected] of [
        [false, 'mobile', true, true],
        [true, 'mobile', true, false],
        [false, 'cli', true, false],
        [false, 'mobile', false, false],
      ] as const) {
        const sock = fakeSocket()
        sock.ws.data.remoteClient = remoteClient
        handleHello(
          sock.ws,
          { type: 'hello', origin, token: 'tk' },
          { ...helloDeps(new EventBus()), mobilePython: python },
        )
        expect(sock.ok().capabilities?.features).toMatchObject({
          mobilePython: expected,
          fullAccess: false,
          shell: false,
          mcpStdio: false,
          extensions: false,
        })
      }
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  test('安卓本机任务监控重连恢复画布；其他连接不接收画布快照', () => {
    const platform = process.platform
    const task = { workspaceId: 'w', runId: 'r', path: 'a.canvas.json', nodeId: 'n' }
    const open = (remoteClient: boolean, origin: 'desktop' | 'cli') => {
      const sock = fakeSocket()
      sock.ws.data.remoteClient = remoteClient
      handleHello(
        sock.ws,
        { type: 'hello', token: 'tk', origin, subscribe: [], canvas: null },
        {
          ...helloDeps(new EventBus()),
          busyCanvas: () => [task],
        },
      )
      return sock.ok()
    }
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      expect(open(false, 'cli').busyCanvas).toEqual([task])
      expect(open(true, 'cli')).not.toHaveProperty('busyCanvas')
      expect(open(false, 'desktop')).not.toHaveProperty('busyCanvas')
      Object.defineProperty(process, 'platform', { value: 'win32' })
      expect(open(false, 'cli')).not.toHaveProperty('busyCanvas')
    } finally {
      Object.defineProperty(process, 'platform', { value: platform })
    }
  })

  test('报告的是 RunManager 持有的状态，不是账本', () => {
    const bus = new EventBus()
    const runs = new RunManager(null as never, bus, new SubagentRegistry())
    runs.reserve(c1, new AbortController(), 'request', '当前用户输入')
    expect(shake(bus, {}, runs).ok().busyConversations).toEqual([c1])
    expect(shake(bus, {}, runs).ok().busyPrompts).toEqual({ [c1]: '当前用户输入' })
    runs.updatePrompt(c1, '已注入的跟进消息')
    expect(shake(bus, {}, runs).ok().busyPrompts).toEqual({ [c1]: '已注入的跟进消息' })
  })

  test('退订会话后可补发主会话终态；缺口过大只恢复断线前运行且已结束的主会话', () => {
    const store = new Store({ path: ':memory:' })
    try {
      const bus = new EventBus()
      const runs = new RunManager(store, bus, new SubagentRegistry())
      const workspaceId = upsertWorkspace(store, '/test', 'test').id
      const spec = { workspaceId, provider: 'test', model: 'test' }
      const parent = createConversation(store, { ...spec, title: '审核' }).id
      const child = createConversation(store, { ...spec, parentConversationId: parent }).id
      const busy = createConversation(store, spec).id
      const other = createConversation(store, spec).id
      const stopped = createConversation(store, spec).id
      const busyConversations = [parent, child, busy, stopped]
      for (const id of [...busyConversations, other]) runs.reserve(id, new AbortController())
      const resume = { streamId: bus.streamId, lastSeq: bus.currentSeq, busyConversations }
      for (const conversationId of [parent, child, stopped, other]) {
        const run = createRun(store, {
          ...spec,
          conversationId,
          clientRequestId: 'request',
          userMessageId: null,
          messageIdUpperBound: null,
          contextSnapshot: [],
        })
        finishRun(
          store,
          run.id,
          conversationId === stopped
            ? { status: 'interrupted', stopReason: 'user_interrupt' }
            : { status: 'done', stopReason: 'awaiting_user' },
        )
        runs.release(conversationId, 'latest')
      }
      const result = { title: '审核', outcome: 'awaiting_user' } as const
      const replay = shake(bus, { resume, subscribe: [] }, runs)
      expect(replay.ok().settledConversations).toBeUndefined()
      expect(replay.backlog()[0]).toMatchObject({
        event: { type: 'conversation.busy', conversationId: parent, busy: false, result },
      })
      expect(replay.backlog()[1]).not.toHaveProperty('event.result')
      const resync = shake(bus, { resume: { ...resume, streamId: 'previous' } }, runs)
      expect(resync.ok().busyConversations).toEqual([busy])
      expect(resync.ok().settledConversations).toEqual([{ conversationId: parent, result }])
      expect(resync.backlog()).toEqual([])
      // 准备阶段失败时不能报告上一次等待用户的结果。
      runs.reserve(parent, new AbortController())
      runs.release(parent, 'rejected')
      expect(shake(bus, { resume }, runs).backlog().at(-1)).toMatchObject({
        event: { conversationId: parent, result: { outcome: 'failed' } },
      })
    } finally {
      store.close()
    }
  })

  test('没有运行中的会话时为空表，而不是缺少该字段', () => {
    const bus = new EventBus()
    expect(shake(bus, {}).ok().busyConversations).toEqual([])
  })
})

describe('断线重连的位置', () => {
  test('同一条流、缺口在窗口内：逐条补发，不 resync', () => {
    const bus = new EventBus()
    bus.publish(delta('a'), c1)
    bus.publish(delta('b'), c1)

    const sock = shake(bus, { resume: { streamId: bus.streamId, lastSeq: 1 } })
    expect(sock.ok().resync).toBe(false)
    expect(sock.backlog().map((f) => f.seq)).toEqual([2])
  })

  /**
   * **原始失败形状**：重启后 `seq` 从 0 重新计数，按 `lastSeq >= seq` 判定即得到
   * 「已是最新」，因此 resync 为假、补发零条，客户端不会重新获取，该轮的终态
   * 永远无法到达界面。
   */
  test('服务端已重启（流已更换）：必须 resync，而不是判定为已是最新', () => {
    const before = new EventBus()
    for (let i = 0; i < 800; i++) before.publish(delta(String(i)), c1)

    const after = new EventBus()
    const sock = shake(after, { resume: { streamId: before.streamId, lastSeq: 800 } })
    expect(sock.ok().resync).toBe(true)
    expect(sock.backlog()).toEqual([])
  })

  test('首次连接不带位置：不 resync，也不补发', () => {
    const bus = new EventBus()
    bus.publish(delta('a'), c1)
    const sock = shake(bus, {})
    expect(sock.ok().resync).toBe(false)
    expect(sock.backlog()).toEqual([])
  })

  test('hello.ok 报告本进程当前流的身份，客户端据此判断是否重新获取', () => {
    const bus = new EventBus()
    expect(shake(bus, {}).ok().streamId).toBe(bus.streamId)
  })

  // 客户端据此得出本机与服务端的时差，把服务端时刻换算为本机时刻后再计时。
  test('hello.ok 报告发出时服务端的时钟', () => {
    const before = Date.now()
    const serverTime = shake(new EventBus(), {}).ok().serverTime
    expect(serverTime).toBeGreaterThanOrEqual(before)
    expect(serverTime).toBeLessThanOrEqual(Date.now())
  })
})

/** 让出事件循环一次，使本进程中的客户端有机会读取已到达的数据。 */
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

async function until(ok: () => boolean): Promise<void> {
  while (!ok()) await yieldLoop()
}

/** 与 `server.ts` 相同的连接装配：消息交给 `handleHello`，关闭时退订。`closes` 记录服务端观察到的关闭码。 */
function wsServer(bus: EventBus) {
  const unsubscribers = new Map<string, () => void>()
  const closes: number[] = []
  const server = Bun.serve<SocketData>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const data: SocketData = {
        id: crypto.randomUUID(),
        authed: false,
        origin: 'desktop',
        native: null,
        view: null,
        openedAt: Date.now(),
      }
      return srv.upgrade(req, { data })
        ? undefined
        : new Response('upgrade failed', { status: 400 })
    },
    websocket: {
      message(ws, raw) {
        handleHello(
          ws,
          JSON.parse(String(raw)) as HelloFrame,
          helloDeps(bus, undefined, unsubscribers),
        )
      },
      close(ws, code) {
        closes.push(code)
        unsubscribers.get(ws.data.id)?.()
        unsubscribers.delete(ws.data.id)
      },
    },
  })
  return { server, closes }
}

/** 客户端发往服务端的帧必须加掩码。 */
function maskedText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
  const head =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([head, mask, payload.map((b, i) => b ^ mask[i % 4]!)])
}

/**
 * 原始 TCP 实现的 WebSocket 客户端：可以停止读取，从而在服务端积压发送缓冲。
 * 只实现本测试需要的部分：升级、发送 hello、解析服务端的未掩码文本帧并记录事件的 seq。
 */
async function rawClient(port: number, subscribe: ConversationId[]) {
  const socket: Socket = connect(port, '127.0.0.1')
  const seqs: number[] = []
  const ready = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  let pending = Buffer.alloc(0)
  let upgraded = false
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    if (!upgraded) {
      const end = pending.indexOf('\r\n\r\n')
      if (end < 0) return
      upgraded = true
      pending = pending.subarray(end + 4)
      socket.write(
        maskedText(JSON.stringify({ type: 'hello', token: 'tk', origin: 'desktop', subscribe })),
      )
    }
    for (;;) {
      if (pending.length < 2) return
      let length = pending[1]! & 0x7f
      let offset = 2
      if (length === 126) {
        if (pending.length < 4) return
        length = pending.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (pending.length < 10) return
        length = Number(pending.readBigUInt64BE(2))
        offset = 10
      }
      if (pending.length < offset + length) return
      const opcode = pending[0]! & 0x0f
      const payload = pending.subarray(offset, offset + length)
      pending = pending.subarray(offset + length)
      if (opcode !== 1) continue
      const msg = JSON.parse(payload.toString('utf8')) as { type?: string; seq?: number }
      if (msg.type === 'hello.ok') ready.resolve()
      else if (typeof msg.seq === 'number') seqs.push(msg.seq)
    }
  })
  socket.on('close', () => ended.resolve())
  socket.on('error', () => ended.resolve())
  socket.once('connect', () => {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')
    socket.write(
      `GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    )
  })
  await ready.promise
  return { socket, seqs, ended: ended.promise }
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

/**
 * 发送缓冲超过上限时 `ws.send` 返回 0，该帧被丢弃。
 *
 * 原始失败形状：客户端暂停读取期间，缓冲超过上限之后的帧被逐条丢弃，连接保持打开；被丢弃的帧可能是
 * `run.finished`，客户端不检测 seq 的缺口，界面一直显示运行中。
 */
describe('发送缓冲超过上限', () => {
  const big = 'x'.repeat(256 * 1024)

  test('客户端停止读取时服务端关闭连接，已送达的帧是连续的前缀', async () => {
    const bus = new EventBus()
    const { server, closes } = wsServer(bus)
    try {
      const client = await rawClient(server.port!, [c1])
      client.socket.pause()
      // 上限为 64 MiB，是发送缓冲上限（16 MiB）的四倍：连接始终不关闭时循环到此为止。
      let published = 0
      while (closes.length === 0 && published < 256) {
        bus.publish(delta(big), c1)
        published++
        await yieldLoop()
      }
      expect(closes).toEqual([1013])
      expect(bus.subscriberCount()).toBe(0)

      client.socket.resume()
      await client.ended
      expect(client.seqs.length).toBeLessThan(published)
      expect(client.seqs).toEqual(range(client.seqs.length))
    } finally {
      await server.stop(true)
    }
  }, 30_000)

  test('正常读取的客户端累计收到超过上限的数据也不被关闭，帧连续送达', async () => {
    const bus = new EventBus()
    const { server, closes } = wsServer(bus)
    try {
      const client = await rawClient(server.port!, [c1])
      // 96 × 256 KiB = 24 MiB，超过发送缓冲上限；每帧送达后再发下一帧，缓冲不积压。
      for (let i = 1; i <= 96; i++) {
        bus.publish(delta(big), c1)
        await until(() => client.seqs.length === i)
      }
      expect(closes).toEqual([])
      expect(bus.subscriberCount()).toBe(1)
      expect(client.seqs).toEqual(range(96))
      client.socket.destroy()
    } finally {
      await server.stop(true)
    }
  }, 30_000)
})

describe('运行环境', () => {
  const probe = () =>
    probeEnvironment({ config: { active: { provider: 'p', model: 'm' }, providers: {} } })

  /**
   * 验收标准是「设置页的对应部分能据此渲染」：
   * 有路径时显示路径，没有时显示缺失的影响，`canInstall` 决定是否显示按钮。
   */
  test('逐条报告路径、缺失影响与能否一键安装', () => {
    const env = probe()
    // 表中每一条都对应代码中一处真实的 spawn；内置浏览器一行只在 macOS 与 Linux 上列出。
    expect(env.map((d) => d.id)).toEqual([
      'bash',
      'git',
      'ripgrep',
      'node',
      'python',
      'office-libs',
      'video-decoder',
      ...((process.arch === 'x64' && ['win32', 'linux'].includes(process.platform)) ||
      (process.arch === 'arm64' && process.platform === 'darwin')
        ? ['speech']
        : []),
      ...(process.platform === 'win32' ? [] : ['browser']),
    ])
    for (const d of env) {
      expect(d.label.length).toBeGreaterThan(0)
      // 未安装时「缺失影响」必填：仅显示「未安装」无法告诉用户是否需要处理。
      if (d.path === null) expect(d.hint.length).toBeGreaterThan(0)
      // 已安装时无需安装：按钮不应出现在已安装的行上。
      else expect(d.canInstall).toBe(false)
    }
    // bash 不在此列：缺少 bash 时命令语法改为 PowerShell，两种 shell 都缺失时
    // 才影响功能，而本机已安装（下一条用例锁定该前提）。
    expect(env.filter((d) => d.required).map((d) => d.id)).toEqual(['git'])
  })

  test('本机已安装 Git，因此 bash 与 git 都能报告路径', () => {
    // 本用例锁定探测确实执行，而不是恒返回 null 也能使上一条用例通过。
    const env = probe()
    const bash = env.find((d) => d.id === 'bash')
    expect(bash?.path?.toLowerCase()).toContain('bash')
    expect(env.find((d) => d.id === 'git')?.path).not.toBeNull()
  })

  /**
   * bash 行的三种情形。**通过注入测试**：本机已安装 Git Bash，只可能命中第一种，
   * 而需要验证的失败形状（没有 bash、有 PowerShell）在开发机上无法复现。
   */
  describe('bash 行按机器环境归入哪一种情形', () => {
    const noBash = {
      path: null,
      reason: '未找到 Git for Windows 自带的 bash。安装 Git for Windows。',
    }
    const shell = (path: string): CommandShell => ({ path, argv: [path], hint: '' })

    test('有 bash：报告其路径，无需后续操作', () => {
      const row = resolveBashRow({
        bash: () => ({ path: '/usr/bin/bash', reason: '' }),
        shell: () => shell('/usr/bin/bash'),
      })
      expect(row).toEqual({ path: '/usr/bin/bash', required: false, hint: '' })
    })

    /**
     * **原始失败形状**：只有 PowerShell 的机器上，模型有 `run_command`，
     * 设置页却报告必需依赖缺失，用户因此安装一个并不需要的依赖。
     */
    test('没有 bash 但有 PowerShell：不报告为必需，只说明命令改由 PowerShell 执行', () => {
      const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      const row = resolveBashRow({ bash: () => noBash, shell: () => shell(ps) })
      expect(row.required).toBe(false)
      expect(row.hint).toBe('命令当前由 PowerShell 执行，安装后改用 bash。')
    })

    test('三种都不存在：属于必需依赖缺失，后续操作按 bash 情形说明', () => {
      const row = resolveBashRow({ bash: () => noBash, shell: () => null })
      expect(row.required).toBe(true)
      expect(row.hint).toContain('安装 Git for Windows')
    })
  })

  test('winget 探测与 Windows 对应用执行别名的解析一致', () => {
    if (process.platform !== 'win32') return
    const executable = resolveWinget()
    if (executable === null) return
    expect(
      Bun.spawnSync(['cmd.exe', '/d', '/c', executable, '--version'], {
        stdout: 'ignore',
        stderr: 'ignore',
      }).exitCode,
    ).toBe(0)
  })
})
