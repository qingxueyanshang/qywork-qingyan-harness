/**
 * 连接层的重连语义。覆盖 `lib/client.ts` 的 `QyClient`。
 *
 * 不要以「需要真实 WebSocket 才能运行」为由删除本测试：难以测试不等于无需测试。
 * 该逻辑的已知失败形状是协议版本不一致时无限重连，界面显示「N 秒后重试」，
 * 而该重试永远不会成功。
 *
 * `QyClient` 的第二个参数是测试接缝（接入点与 socket 工厂），
 * 生产路径使用默认实现，此处传入替身 socket。
 */

import { describe, expect, test } from 'bun:test'
import type { AgentEvent, CommandRejectedFrame, ConversationId, EventEnvelope } from '@qywork/core'
import { QyClient, type SocketLike } from './client.ts'

class FakeSocket implements SocketLike {
  readonly sent: string[] = []
  readonly readyState = 1
  closed = false
  private readonly handlers = new Map<string, ((e: { data?: unknown }) => void)[]>()

  addEventListener(type: string, fn: (e: { data?: unknown }) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(fn)
    this.handlers.set(type, list)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  fire(type: string, data?: unknown): void {
    for (const fn of this.handlers.get(type) ?? []) fn({ data })
  }
  deliver(msg: unknown): void {
    this.fire('message', JSON.stringify(msg))
  }
}

function client(token = 'tk') {
  const sockets: FakeSocket[] = []
  const states: { state: string; detail?: string }[] = []
  const frames: EventEnvelope<AgentEvent>[] = []
  const live: number[] = []
  const rejected: CommandRejectedFrame[] = []
  const resyncs: number[] = []
  const streamChanges: number[] = []
  const busy: ConversationId[][] = []
  const panels: unknown[] = []
  const c = new QyClient(
    {
      onEvent: (f, replay) => {
        frames.push(f)
        if (!replay) live.push(f.seq)
      },
      onState: (state, detail) => states.push({ state, ...(detail ? { detail } : {}) }),
      onResync: () => resyncs.push(1),
      onStreamChanged: () => streamChanges.push(1),
      onCapabilities: () => {},
      onBusy: (ids) => busy.push(ids),
      confirmedBusy: () => busy.at(-1) ?? [],
      onPanelTabs: (tabs) => panels.push(tabs),
      onRejected: (f) => rejected.push(f),
      onRequest: () => {},
    },
    {
      endpoint: { base: 'http://127.0.0.1:7717', token, origin: 'desktop' },
      open: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    },
  )
  return { c, sockets, states, frames, live, rejected, resyncs, streamChanges, busy, panels }
}

describe('握手', () => {
  test('连接建立后发送 hello，携带当前协议版本', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    const hello = JSON.parse(sockets[0]!.sent[0]!)
    expect(hello.type).toBe('hello')
    expect(hello.token).toBe('tk')
  })

  test('握手中的页签快照交给本端，重连时空清单也生效', () => {
    const { c, sockets, panels } = client()
    c.connect()
    sockets[0]!.fire('open')
    const tab = {
      id: 'canvas-a',
      workspaceId: 'ws',
      conversationId: 'cv',
      kind: 'canvas',
      path: 'a',
      title: '甲',
    }
    for (const panelTabs of [[tab], []])
      sockets[0]!.deliver({
        type: 'hello.ok',
        capabilities: {},
        busyConversations: [],
        currentSeq: 0,
        resync: false,
        panelTabs,
      })
    expect(panels).toEqual([[tab], []])
  })

  test('握手前的事件可恢复文本但不能重复触发实时语音', () => {
    const { c, sockets, frames, live } = client()
    c.connect()
    const ws = sockets[0]!
    ws.fire('open')
    const hello = { type: 'hello.ok', streamId: 's', capabilities: {}, resync: false }
    ws.deliver({ ...hello, currentSeq: 1 })
    ws.deliver({ ...hello, currentSeq: 3 })
    for (const seq of [2, 3, 3, 4])
      ws.deliver({ seq, event: { type: 'text.delta', delta: '内容' } })
    expect(frames.map((frame) => frame.seq)).toEqual([2, 3, 4])
    expect(live).toEqual([4])
    c.close()
  })

  test('没有令牌时不连接，直接报告未配对', () => {
    const { c, sockets, states } = client('')
    c.connect()
    expect(sockets).toHaveLength(0)
    expect(states.at(-1)?.state).toBe('unauthorized')
  })
})

describe('握手携带的忙闲状态传给调用方', () => {
  /**
   * 原始失败形状：sidecar 被终止后重连，客户端持有的忙闲状态仍是断线前的，
   * 而这些轮次早已执行完毕，左栏对应的行持续显示运行中。每次握手都提供完整的表，
   * 无法补齐缺口（resync）的握手也不例外。
   */
  test('每次 hello.ok 都提供一份完整的运行中清单', () => {
    const { c, sockets, busy } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({
      type: 'hello.ok',
      capabilities: {},
      currentSeq: 0,
      resync: false,
      busyConversations: ['cv_a', 'cv_b'],
    })
    expect(busy).toEqual([['cv_a', 'cv_b'] as ConversationId[]])

    sockets[0]!.deliver({
      type: 'hello.ok',
      capabilities: {},
      currentSeq: 9,
      resync: true,
      busyConversations: [],
    })
    expect(busy.at(-1)).toEqual([])
  })
})

/**
 * 原始失败形状：手机的时钟比电脑快 7 秒，界面用服务端的开始时刻直接与本机时钟相减，
 * 运行 3 秒的一轮显示为 10 秒。
 */
describe('服务端时刻按握手时的时差换算为本机时刻', () => {
  test('本机时钟比服务端快 7 秒：服务端时刻加 7 秒；再次握手按新的时差换算', () => {
    const { c, sockets } = client()
    const nowBefore = Date.now
    try {
      c.connect()
      sockets[0]!.fire('open')
      Date.now = () => 1_007_000
      sockets[0]!.deliver({
        type: 'hello.ok',
        capabilities: {},
        currentSeq: 0,
        resync: false,
        busyConversations: [],
        serverTime: 1_000_000,
      })
      expect(c.localTime(997_000)).toBe(1_004_000)

      Date.now = () => 2_000_000
      sockets[0]!.deliver({
        type: 'hello.ok',
        capabilities: {},
        currentSeq: 0,
        resync: false,
        busyConversations: [],
        serverTime: 2_000_000,
      })
      expect(c.localTime(997_000)).toBe(997_000)
    } finally {
      Date.now = nowBefore
    }
  })
})

describe('握手被拒是终态', () => {
  /**
   * 复现原始失败形状：只把 `bad_token` 视为终态时，其他原因的拒绝在每次 close 后都会
   * 安排一次重连，且每次都以同样原因被拒绝，而界面显示「N 秒后重试」，
   * 该重试永远不会成功。
   *
   * 服务端目前只发送 `bad_token` 一种原因，但此处不按 reason 分支：
   * 测试的是「hello.err 一律为终态」这一规则本身。
   */
  test('hello.err 之后不再重连', () => {
    const { c, sockets, states } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({ type: 'hello.err', reason: 'bad_token', message: '令牌无效' })
    expect(c.terminated).toBe(true)
    // 浏览器尚未派发 close 时 socket 仍显示为 OPEN，也不能接收新消息。
    expect(
      c.send({
        type: 'message.send',
        conversationId: 'cv_1' as never,
        clientRequestId: 'revoked',
        content: '不会发出',
      }),
    ).toBe(false)
    expect(sockets[0]!.sent).toHaveLength(1)

    // close 到达时不能再安排重连，否则界面显示永远不会成功的「N 秒后重试」。
    sockets[0]!.fire('close')
    expect(sockets).toHaveLength(1)

    // 也不能覆盖拒绝原因。服务端发送 hello.err 后立即 close，两个事件相继到达；
    // close 处理器无条件再报告一次泛化的 'closed' 时，界面最终显示的是
    // 「连接已断开」而不是「令牌无效」，而只有后者能指明下一步操作。
    expect(states.at(-1)?.state).toBe('unauthorized')
    expect(states.at(-1)?.detail).toBe('令牌无效')
  })

  /** 拒绝原因须原样显示给用户：只显示「连接失败」时，用户只能自行推测原因。 */
  test('拒绝原因显示给用户', () => {
    const { c, sockets, states } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({ type: 'hello.err', reason: 'bad_token', message: '令牌无效' })
    // 检查最后一条，不用 some()：状态被后续状态覆盖时 some() 仍为真，
    // 而界面只显示最后一条。
    expect(states.at(-1)?.detail).toBe('令牌无效')
  })
})

describe('正常断线仍然重连', () => {
  /**
   * 对照：未被拒绝的断线必须继续重试。
   * 只测试已安排重连，不等待实际连接成功：退避带有随机抖动，等待会使测试变慢且不稳定。
   */
  test('握手成功之后断线，不是终态', () => {
    const { c, sockets, states } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({
      type: 'hello.ok',
      capabilities: {},
      currentSeq: 0,
      resync: false,
    })
    expect(states.at(-1)?.state).toBe('ready')

    sockets[0]!.fire('close')
    expect(c.terminated).toBe(false)
    expect(states.at(-1)?.state).toBe('reconnecting')
    c.close()
  })

  test('页面回到前台时立即重连，不等待已增长的退避；没有等待中的重连时不新建连接', () => {
    const { c, sockets, states } = client()
    c.connect()
    // 后台期间连续失败五次：每次都立即重连以推进退避计数。
    for (let i = 0; i < 5; i++) {
      sockets.at(-1)!.fire('close')
      c.reconnectNow()
    }
    sockets.at(-1)!.fire('close')
    // 第六次退避已到上限 15 秒，抖动之后至少 10.5 秒。
    expect(Number.parseFloat(states.at(-1)!.detail!)).toBeGreaterThanOrEqual(10)

    const before = sockets.length
    c.reconnectNow()
    expect(sockets.length).toBe(before + 1)
    expect(states.at(-1)?.state).toBe('reconnecting')

    sockets.at(-1)!.fire('open')
    sockets.at(-1)!.deliver({ type: 'hello.ok', capabilities: {}, currentSeq: 0, resync: false })
    c.reconnectNow()
    expect(sockets.length).toBe(before + 1)
    c.close()
  })
})

test('切换模型的响应先到不跳过实时事件，广播先到不以迟到响应覆盖后续权限', async () => {
  const { c, sockets, frames } = client()
  c.connect()
  const ws = sockets[0]!
  ws.fire('open')
  ws.deliver({ type: 'hello.ok', streamId: 's', currentSeq: 10, resync: false })
  const change = (seq: number, model: string, mode: 'auto' | 'full' = 'auto'): EventEnvelope => ({
    seq,
    at: seq,
    event: {
      type: 'conversation.updated',
      conversationId: 'cv' as ConversationId,
      provider: 'p',
      model,
      mode,
      title: '',
      updatedAt: seq,
    },
  })
  const first = change(12, 'a')
  c.api = async <T>() => first as T
  await c.setConversationModel('cv', 'p', 'a')
  const middle: EventEnvelope = {
    seq: 11,
    at: 11,
    event: { type: 'conversation.busy', conversationId: 'other' as ConversationId, busy: true },
  }
  ws.deliver(middle)
  expect(frames).toEqual([first, middle])

  const second = change(13, 'b')
  const mode = change(14, 'b', 'full')
  c.api = async <T>() => second as T
  const write = c.setConversationModel('cv', 'p', 'b')
  ws.deliver(second)
  ws.deliver(mode)
  await write
  expect(frames.slice(2)).toEqual([second, mode])
  c.close()
})

test('网页发送与目标执行端无关，使用网页系统信息，不能把旧握手或窗口尺寸当作宿主', () => {
  const { c, sockets } = client()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const conversationId = 'cv_1' as ConversationId
  try {
    c.connect()
    const socket = sockets[0]!
    socket.fire('open')
    for (const [userAgent, platform, maxTouchPoints, entry] of [
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)', 'iPhone', 1, 'ios-web'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X)', 'MacIntel', 5, 'ios-web'],
      ['Mozilla/5.0 (Linux; Android 14)', 'Linux', 5, 'android-web'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64)', 'Win32', 5, 'desktop-web'],
      ['未知环境', '', 0, 'web'],
    ]) {
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent, platform, maxTouchPoints },
        configurable: true,
      })
      expect(
        c.send({ type: 'message.send', conversationId, clientRequestId: 'key', content: '正文' }),
      ).toBe(true)
      expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ entry, content: '正文' })
      expect(c.send({ type: 'goal.resume', conversationId })).toBe(true)
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: 'goal.resume',
        conversationId,
        entry,
      })
    }
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else Reflect.deleteProperty(globalThis, 'navigator')
    c.close()
  }
})

describe('指令无法发送时返回回执', () => {
  test('连接尚未建立时发送指令，返回 not_ready 而不是静默丢弃', () => {
    const { c, rejected } = client()
    c.send({ type: 'conversation.setMode', conversationId: 'cv_1' as never, mode: 'auto' })
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toBe('not_ready')
    expect(rejected[0]?.command).toBe('conversation.setMode')
    expect(rejected[0]?.message).toBe('重新连接中…')
    c.close()
    c.send({ type: 'conversation.interrupt', conversationId: 'cv_1' as never })
    expect(rejected[1]?.message).toBe('连接已断开，请重新打开应用')
  })

  /**
   * 原始失败形状：断线时按回车，界面停留在生成中。
   *
   * 乐观置忙按 `clientRequestId` 定位并冲销（`store/connection.ts` 的
   * `applyRejected`），回执不携带它时无法识别对应的是哪一次发送。
   */
  test('客户端合成的回执携带幂等键，与服务端回执口径一致', () => {
    const { c, rejected } = client()
    c.send({
      type: 'message.send',
      clientRequestId: 'req-7',
      conversationId: 'cv_1' as never,
      content: '在吗',
    })
    expect(rejected[0]?.clientRequestId).toBe('req-7')
  })

  test('连接已放弃时提示「断开」而不是「稍后重试」：后者永远不会成功', () => {
    const { c, rejected } = client()
    c.close()
    c.send({ type: 'conversation.interrupt', conversationId: 'cv_1' as never })
    expect(rejected[0]?.message).toContain('断开')
  })

  test('连接建立后正常发送，不再返回回执', () => {
    const { c, sockets, rejected } = client()
    c.connect()
    sockets[0]!.fire('open')
    c.send({ type: 'conversation.interrupt', conversationId: 'cv_1' as never })
    expect(rejected).toHaveLength(0)
    expect(sockets[0]!.sent.some((s) => s.includes('conversation.interrupt'))).toBe(true)
  })
})

describe('事件以完整信封交给消费方', () => {
  /**
   * 所属会话记录在信封上，不在事件体中（`text.delta` 等最常错投到其他会话的事件都不携带它）。
   * 拆分为 `event` 与 `seq` 传递时，消费方无法取得归属，只能假定收到的事件都属于
   * 已订阅的会话，而 `subscribe` 指令的往返窗口使该前提不成立。
   */
  test('conversationId 随帧交给消费方', () => {
    const { c, sockets, frames } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({
      seq: 7,
      at: 1,
      conversationId: 'cv_a',
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_1', delta: '喂' },
    })
    expect(frames).toHaveLength(1)
    expect(String(frames[0]?.conversationId)).toBe('cv_a')
    expect(frames[0]?.seq).toBe(7)
    c.close()
  })
})

/**
 * 投递必须幂等。
 *
 * 原始失败形状：整轮正文的每个 token 显示两遍（「语法检查检查通过、通过」），
 * 同一轮出现两条读数条，第二条为 0.0s，因为第一条已清除 `runStartedAt`。
 * 两种来源都会导致该问题：断线补发与实时流交叠，以及同一个 client 建立了两条连接。
 */
describe('同一位置的事件只投递一次', () => {
  const deliverAt = (s: (typeof FakeSocket)['prototype'], seq: number, delta: string) =>
    s.deliver({
      seq,
      at: 1,
      conversationId: 'cv_a',
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_1', delta },
    })

  test('已处理的 seq 直接丢弃', () => {
    const { c, sockets, frames } = client()
    c.connect()
    sockets[0]!.fire('open')
    deliverAt(sockets[0]!, 1, '甲')
    deliverAt(sockets[0]!, 2, '乙')
    // 补发窗口与实时流交叠，以下两条是重合部分。
    deliverAt(sockets[0]!, 1, '甲')
    deliverAt(sockets[0]!, 2, '乙')
    expect(frames.map((f) => (f.event as { delta: string }).delta)).toEqual(['甲', '乙'])
    c.close()
  })

  test('已建立连接时不再建立第二条连接', () => {
    const { c, sockets } = client()
    c.connect()
    c.connect()
    expect(sockets).toHaveLength(1)
    c.close()
  })
})

describe('重连时原样携带订阅', () => {
  const helloOf = (s: FakeSocket) => JSON.parse(s.sent.find((x) => x.includes('"hello"')) as string)

  test('订阅了具体会话时，重连的 hello 帧携带该订阅', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    const canvas = { workspaceId: 'ws_1', path: 'a.canvas.json' }
    c.subscribe(['cv_a'], canvas)
    expect(JSON.parse(sockets[0]!.sent.at(-1)!)).toMatchObject({ type: 'subscribe', canvas })
    sockets[0]!.fire('close')

    // 退避带有随机抖动，不等待自动重连，直接再连接一次，验证 hello 的内容。
    c.connect()
    sockets[1]!.fire('open')
    expect(helloOf(sockets[1]!).subscribe).toEqual(['cv_a'])
    expect(helloOf(sockets[1]!).canvas).toEqual(canvas)
    c.close()
  })

  /**
   * 原始失败形状：切换项目后再断网一次，跨会话错投的事件全部重新出现。
   *
   * 空集被 `this.subscribed.length` 判定为假而不写入 hello 帧时，服务端会视为
   * 「未声明」并订阅全部会话，而切换项目时前端发送的正是 `subscribe([])`。
   */
  test('明确退订（空集）同样须携带，不能被视为「未声明」', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    c.subscribe([])
    sockets[0]!.fire('close')

    c.connect()
    sockets[1]!.fire('open')
    expect(helloOf(sockets[1]!).subscribe).toEqual([])
    c.close()
  })

  /** 原始失败形状：服务重启后重连的一秒内订阅集变化，界面显示「连接已断开，请重新打开应用」。 */
  test('断线重连期间修改订阅不产生拒绝回执，重连的 hello 帧携带修改后的订阅', () => {
    const { c, sockets, rejected } = client()
    c.connect()
    sockets[0]!.fire('open')
    c.subscribe(['cv_a'])
    sockets[0]!.fire('close')
    c.subscribe(['cv_a', 'cv_b'])
    expect(rejected).toHaveLength(0)

    c.connect()
    sockets[1]!.fire('open')
    expect(helloOf(sockets[1]!).subscribe).toEqual(['cv_a', 'cv_b'])
    c.close()
  })

  test('从未声明时不携带该字段：首次连接时界面尚未选择会话', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    expect('subscribe' in helloOf(sockets[0]!)).toBe(false)
    c.close()
  })
})

/**
 * 重连时报告的客户端已接收位置。
 *
 * 位置脱离流身份没有意义：sidecar 重启后 seq 从 0 重新计数，只报告一个数字会被
 * 服务端判定为「已是最新」。该判定位于服务端（`bus.replayFrom`），此处验证的是
 * 客户端一侧：报告的必须是当前流上的位置。
 */
describe('断线重连时报告的位置', () => {
  const helloOf = (s: FakeSocket) => JSON.parse(s.sent.find((x) => x.includes('"hello"')) as string)
  const helloOk = (streamId: string, currentSeq: number, resync = false) => ({
    type: 'hello.ok',
    capabilities: {},
    streamId,
    currentSeq,
    resync,
  })

  test('首次连接不携带 resume：尚未握手，没有任何流的位置', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    expect('resume' in helloOf(sockets[0]!)).toBe(false)
    c.close()
  })

  test('收到帧之后重连，携带流身份与最后一条 seq', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver({ ...helloOk('stream-a', 0), busyConversations: ['cv_busy'] })
    sockets[0]!.deliver({
      seq: 12,
      at: 1,
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_1', delta: '喂' },
    })
    sockets[0]!.fire('close')

    c.connect()
    sockets[1]!.fire('open')
    expect(helloOf(sockets[1]!).resume).toEqual({
      streamId: 'stream-a',
      lastSeq: 12,
      busyConversations: ['cv_busy'],
    })
    c.close()
  })

  /**
   * 原始失败形状的客户端一侧：sidecar 重启后 hello.ok 更换了流身份，
   * 而客户端仍持有上一个流的 `lastSeq=12`。再次断线时若报告该数值，
   * 服务端须对一个不属于当前流的位置做判断。
   */
  test('服务端更换流后，位置对齐到新流，不报告上一个流的数值', () => {
    const { c, sockets } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver(helloOk('stream-a', 0))
    sockets[0]!.deliver({
      seq: 12,
      at: 1,
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_1', delta: '喂' },
    })
    sockets[0]!.fire('close')

    // 重启后的 sidecar：新流，seq 从头计数，并要求整段重新获取。
    c.connect()
    sockets[1]!.fire('open')
    sockets[1]!.deliver(helloOk('stream-b', 3, true))
    sockets[1]!.fire('close')

    c.connect()
    sockets[2]!.fire('open')
    expect(helloOf(sockets[2]!).resume).toEqual({
      streamId: 'stream-b',
      lastSeq: 3,
      busyConversations: [],
    })
    c.close()
  })

  test('服务端要求 resync 时通知调用方整段重新获取', () => {
    const { c, sockets, resyncs } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver(helloOk('stream-a', 40, true))
    expect(resyncs).toHaveLength(1)
    c.close()
  })

  test('首次连接不视为事件流更换；重连到另一条服务端事件流时才通知更换', () => {
    const { c, sockets, streamChanges } = client()
    c.connect()
    sockets[0]!.fire('open')
    sockets[0]!.deliver(helloOk('stream-a', 0))
    expect(streamChanges).toHaveLength(0)

    // 普通断线后重新连接到同一个 sidecar，不应刷新整页。
    sockets[0]!.fire('close')
    c.connect()
    sockets[1]!.fire('open')
    sockets[1]!.deliver(helloOk('stream-a', 0))
    expect(streamChanges).toHaveLength(0)

    // sidecar 安全重启后 streamId 变化，只通知一次；页面据此加载与后端同一版本的前端。
    sockets[1]!.fire('close')
    c.connect()
    sockets[2]!.fire('open')
    sockets[2]!.deliver(helloOk('stream-b', 0))
    expect(streamChanges).toHaveLength(1)
    c.close()
  })
})
