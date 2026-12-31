/**
 * 启动轮次前被拒绝时发出的事件序列。
 *
 * **覆盖范围**：`run-control.ts` 中 `startRun` 使用云端型号时的价格同步与本轮开始时刻的取值
 * （`runtime/session/turn/open-run.ts` 写入 run 行、`drive.ts` 发出 `run.started`），以及七个拒绝出口（占位失败、未找到项目
 * 目录、三处均无法取得模型、会话装配抛错、装配 adapter 抛错、压缩比例不合法、会话被另一个进程占用），
 * 会话行没有记录接口时本轮写入并广播接口与模型，
 * 以及 `runs.ts` 在释放占位时的忙闲广播。这七个出口都不产生 run 行，因此**不会有 `run.finished`**，
 * 终态是 `conversation.busy: false`（约定写在 `core` 的 `RunErrorEvent` 上）。
 * 准备阶段收到停止不属于拒绝出口：它写入 run 行，以用户中断结束，序列与轮次中途的停止相同。
 * 目标自动继续与跟进消息两条路径由 `goal-loop.test.ts` / `followup.test.ts` 覆盖。
 *
 * 断言的是**整条序列**而不是是否发出过 run.error：遗漏忙闲事件时界面停留在
 * 「生成中」，而只断言错误码的用例仍会通过。
 *
 * 占位成功后的四个出口序列相同：`busy=true` → `run.error` → `busy=false`。
 * 报错在前、释放在后，因为释放是收尾路径的最后一步。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationId, EventEnvelope } from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  createConversation,
  getConversation,
  listMessages,
  listRuns,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { EventBus } from './bus.ts'
import { handleCommand } from './commands.ts'
import { startRun } from './run-control.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

let dir = ''
let dbPath = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let workspaceId = ''
let events: EventEnvelope[] = []

/**
 * 假接口配置。`apiKey` 传入空串时 `buildAdapter` 在本地即抛出 `no_api_key`，
 * 不发送任何请求，用例因此无需启动 provider。
 */
function config(apiKey: string): QyConfig {
  return {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey,
        baseUrl: 'https://example.invalid/v1',
        models: { 'deepseek-v4-flash': {} },
      },
    },
    mode: 'auto',
  } as QyConfig
}

function deps(cfg: QyConfig) {
  return { store, content, config: cfg, bus, runs, subagents }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-reject-'))
  dbPath = join(dir, 'reject.sqlite3')
  store = new Store({ path: dbPath, owner: 'serve' })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  workspaceId = upsertWorkspace(store, dir, 'reject-ws').id
  bus.subscribe({
    id: 'test',
    origin: 'cli',
    conversations: null,
    send: (frame) => events.push(frame),
  })
})

afterAll(async () => {
  store?.close()
  content?.close()
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

function conversation(model = 'deepseek-v4-flash'): ConversationId {
  events = []
  return createConversation(store, {
    workspaceId: workspaceId as never,
    provider: model ? 'fake' : '',
    model,
  }).id
}

/** 将收到的事件压缩为可比较的一行：忙闲事件附带布尔值，错误附带错误码与 runId。 */
function trace(): string[] {
  return events.map((frame) => {
    const e = frame.event
    if (e.type === 'conversation.busy') return `busy=${e.busy}`
    if (e.type === 'run.error') return `run.error ${e.code} runId=${JSON.stringify(e.runId)}`
    return e.type
  })
}

/** 等待当前会话的收尾广播，不以固定时长推断后台准备已经完成。 */
function waitForIdle(conversationId: ConversationId): Promise<void> {
  return new Promise((resolve, reject) => {
    const id = `reject-idle-${conversationId}`
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error(`会话未在限时内结束：${JSON.stringify(trace())}`))
    }, 5_000)
    const unsubscribe = bus.subscribe({
      id,
      origin: 'cli',
      conversations: new Set([conversationId]),
      send: (frame) => {
        if (frame.event.type !== 'conversation.busy' || frame.event.busy) return
        clearTimeout(timer)
        unsubscribe()
        resolve()
      },
    })
  })
}

test('未配置 key：装配 adapter 时抛出，忙闲状态恢复为空闲', async () => {
  const cv = conversation()
  const idle = waitForIdle(cv)
  await startRun(cv, '你好', undefined, deps(config('')))
  await idle

  expect(trace()).toEqual(['busy=true', 'run.error no_api_key runId=""', 'busy=false'])
  expect(runs.hasRun(cv)).toBe(false)
})

/** 与手动压缩遇到同一配置时的错误码相同（`session-diagnostics.test.ts`）：都在写入 run 之前以 `invalid_request` 结束。 */
test('压缩比例不合法：在写入 run 之前以 invalid_request 结束，忙闲状态恢复为空闲', async () => {
  const cv = conversation()
  const cfg = { ...config('sk-fake'), compactPercent: { large: 52.5 } } as QyConfig
  const idle = waitForIdle(cv)
  await startRun(cv, '你好', undefined, deps(cfg))
  await idle

  expect(trace()).toEqual(['busy=true', 'run.error invalid_request runId=""', 'busy=false'])
  const error = events.map((f) => f.event).find((e) => e.type === 'run.error')
  expect(error?.type === 'run.error' ? error.message : '').toContain('compactPercent.large')
  expect(listRuns(store, cv)).toEqual([])
  expect(runs.hasRun(cv)).toBe(false)
})

test('未配置任何模型：返回结构化的 no_model，忙闲状态恢复为空闲', async () => {
  const cv = conversation('')
  const cfg = config('sk-fake')
  // 删除键而不是设为 undefined：`exactOptionalPropertyTypes` 已开启，可选键不接受 undefined。
  delete cfg.active
  await startRun(cv, '你好', undefined, deps(cfg))

  expect(trace()).toEqual(['busy=true', 'run.error no_model runId=""', 'busy=false'])
  expect(events.at(-1)?.event).toMatchObject({ busy: false, result: { outcome: 'failed' } })
  expect(runs.hasRun(cv)).toBe(false)
})

test('会话已有任务运行中：不发出任何事件，不改变忙闲状态', async () => {
  const cv = conversation()
  expect(runs.reserve(cv, new AbortController())).toBe(true)
  events = []

  await startRun(cv, '你好', undefined, deps(config('sk-fake')))

  /*
   * **该用例不应产生任何事件。** 占位属于另一轮，该会话当前确实仍在运行：
   * 补发 `busy=false` 会使正在运行的轮次在界面上显示为空闲；发布 `run.error` 会使
   * 客户端把这条不属于任何轮次的报错写入正在运行的那一轮的收尾条。
   */
  expect(trace()).toEqual([])
  expect(runs.hasRun(cv)).toBe(true)
  runs.release(cv)
})

/**
 * 同一会话被另一个进程占用（终端的 qy 正在运行该会话）。占用进程是 `store` 包的测试子进程，
 * 创建一轮后不退出。跨进程的判定位于账本的 `createRun`，本进程的占位表中没有该会话，
 * 因此序列与「装配抛错」相同，`run.error` 的正文指明占用方。
 */
test('会话被另一个进程占用：返回错误并指明占用方，该错误不写入数据库，忙闲状态恢复为空闲', async () => {
  const cv = conversation()
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, '../../store/src/concurrency-child.ts')],
    {
      env: {
        ...process.env,
        QY_CC_MODE: 'hold',
        QY_CC_DB: dbPath,
        QY_CC_ARG: `${cv}|${workspaceId}`,
        QY_CC_OWNER: 'cli',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  try {
    const reader = holder.stdout.getReader()
    let text = ''
    while (!text.includes(String.fromCharCode(10))) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    expect(JSON.parse(text.trim()).ok).toBe(true)
    events = []

    const idle = waitForIdle(cv)
    await startRun(cv, '你好', undefined, deps(config('sk-fake')))
    await idle

    expect(trace()).toEqual(['busy=true', 'run.error internal_error runId=""', 'busy=false'])
    const error = events.map((f) => f.event).find((e) => e.type === 'run.error')
    expect(error?.type === 'run.error' ? error.message : '').toContain(
      `该会话已在终端的 qy 中执行（pid ${holder.pid}）`,
    )
    expect(listMessages(store, cv)).toEqual([])
    expect(runs.hasRun(cv)).toBe(false)
  } finally {
    holder.kill()
    await holder.exited
  }
}, 30_000)

/**
 * 启动轮次的准备阶段抛出的错误。
 *
 * 用 `PRAGMA query_only` 使 SQLite 拒绝写入以注入错误：`new Session()` 装配时需要由
 * `upsertWorkspace` 写回工作区的最近打开时间，这是占位之后的第一处写入，
 * 而 SQLite 写入在真实运行中会因并发写锁、磁盘已满、库文件只读而失败。
 *
 * 断言延续到下一条消息照常启动轮次为止：未释放占位的后果不在本轮的报错，
 * 而在于**此后**每条消息都被拒绝为「已有任务在执行」，直到进程重启。
 */
test('会话装配抛错：占位随之释放，下一条消息照常启动轮次', async () => {
  const cv = conversation()
  store.db.run('PRAGMA query_only = true')
  try {
    await startRun(cv, '你好', undefined, deps(config('sk-fake')))
  } finally {
    store.db.run('PRAGMA query_only = false')
  }

  expect(trace()).toEqual(['busy=true', 'run.error internal_error runId=""', 'busy=false'])
  expect(runs.hasRun(cv)).toBe(false)

  events = []
  const idle = waitForIdle(cv)
  await startRun(cv, '再来一次', undefined, deps(config('')))
  await idle
  expect(trace()).toEqual(['busy=true', 'run.error no_api_key runId=""', 'busy=false'])
})

test('未找到会话的项目目录：占位立即释放', async () => {
  const cv = conversation()
  store.db.run('delete from workspaces where id = ?', [workspaceId])
  events = []

  await startRun(cv, '你好', undefined, deps(config('sk-fake')))

  expect(trace()).toEqual(['busy=true', 'run.error internal_error runId=""', 'busy=false'])
  expect(runs.hasRun(cv)).toBe(false)
})

test('使用云端型号的轮次先同步云端价格；同步失败时沿用已保存的价格继续；其他接口的轮次不同步', async () => {
  const cloudConfig = {
    ...config(''),
    providers: {
      ...config('').providers,
      qywork: { kind: 'anthropic_messages', apiKey: '', models: { 'claude-sonnet-5-5': {} } },
    },
  } as QyConfig
  // 前一个用例删除了共用的项目，本用例使用自己的项目。
  const ws = upsertWorkspace(store, dir, 'cloud-ws').id as never
  const order: string[] = []
  const sync = (fail: boolean) => async () => {
    order.push('sync')
    if (fail) throw new Error('云端无法访问')
  }
  for (const fail of [false, true]) {
    events = []
    order.length = 0
    const cv = createConversation(store, {
      workspaceId: ws,
      provider: 'qywork',
      model: 'claude-sonnet-5-5',
    }).id
    const idle = waitForIdle(cv)
    await startRun(cv, '你好', undefined, { ...deps(cloudConfig), syncCloudPrices: sync(fail) })
    await idle
    // 同步之后才装配 adapter：本例未配置 key，装配时抛出 no_api_key。
    expect(order).toEqual(['sync'])
    expect(trace()).toEqual(['busy=true', 'run.error no_api_key runId=""', 'busy=false'])
  }
  order.length = 0
  events = []
  const local = createConversation(store, {
    workspaceId: ws,
    provider: 'fake',
    model: 'deepseek-v4-flash',
  }).id
  const idle = waitForIdle(local)
  await startRun(local, '你好', undefined, { ...deps(cloudConfig), syncCloudPrices: sync(false) })
  await idle
  expect(order).toEqual([])
})

/**
 * 原始失败形状：本轮的开始时刻取建行时刻，建行之前的价格同步、Session 装配与目录扫描不计入，
 * 界面耗时从准备阶段结束后才开始计算。价格同步在此延迟 20ms，使新旧两种取值必然不同。
 */
test('本轮的开始时刻取占位成功的时刻：准备阶段计入耗时，开始事件与 run 行取同一个值', async () => {
  // 返回 401（`auth_failed`）：本轮立即结束且不重发，用例无需等待退避。
  const provider = Bun.serve({ port: 0, fetch: () => new Response('未授权', { status: 401 }) })
  try {
    const cloudConfig = {
      ...config('sk-fake'),
      providers: {
        qywork: {
          kind: 'openai_responses',
          apiKey: 'sk-fake',
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: { 'deepseek-v4-flash': {} },
        },
      },
    } as QyConfig
    const ws = upsertWorkspace(store, dir, 'started-ws').id as never
    events = []
    const cv = createConversation(store, {
      workspaceId: ws,
      provider: 'qywork',
      model: 'deepseek-v4-flash',
    }).id
    let syncAt = 0
    const idle = waitForIdle(cv)
    const before = Date.now()
    await startRun(cv, '你好', undefined, {
      ...deps(cloudConfig),
      syncCloudPrices: async () => {
        syncAt = Date.now()
        await Bun.sleep(20)
      },
    })
    await idle

    const started = events.map((f) => f.event).find((e) => e.type === 'run.started')
    expect(started?.type).toBe('run.started')
    if (started?.type !== 'run.started') return
    expect(started.startedAt).toBeGreaterThanOrEqual(before)
    expect(started.startedAt).toBeLessThanOrEqual(syncAt)
    expect(listRuns(store, cv).map((r) => r.createdAt)).toEqual([started.startedAt])
  } finally {
    await provider.stop(true)
  }
})

/**
 * 原始失败形状：创建时没有默认模型的会话按默认模型对话，会话行始终为空，上下文面板以 409 报告未选择模型，
 * 模型选择也一直显示「选择模型」。
 */
test('会话行没有记录接口时，本轮写入默认的接口与模型并广播给界面', async () => {
  // 返回 401（`auth_failed`）：本轮立即结束且不重发。
  const provider = Bun.serve({ port: 0, fetch: () => new Response('未授权', { status: 401 }) })
  try {
    const cfg = config('sk-fake')
    cfg.providers.fake!.baseUrl = `http://127.0.0.1:${provider.port}/v1`
    // 前一个用例以另一名称登记了同一目录，模块级的项目 id 已失效，与相邻用例相同按目录重新登记。
    const ws = upsertWorkspace(store, dir, 'bind-ws').id as never
    events = []
    const cv = createConversation(store, { workspaceId: ws, provider: '', model: '' }).id
    const idle = waitForIdle(cv)
    await startRun(cv, '你好', undefined, deps(cfg))
    await idle
    expect(getConversation(store, cv)).toMatchObject({
      provider: 'fake',
      model: 'deepseek-v4-flash',
    })
    const updated = events.map((f) => f.event).find((e) => e.type === 'conversation.updated')
    expect(updated).toMatchObject({
      conversationId: cv,
      provider: 'fake',
      model: 'deepseek-v4-flash',
    })
  } finally {
    await provider.stop(true)
  }
})

/**
 * 原始失败形状：停止指令在占位之后、写入 run 行之前到达时，注册表中只有占位而没有中止句柄，
 * 指令被回复为「本轮已结束」，该轮在准备阶段结束后照常开始。价格同步在此挂起，使停止落在准备阶段。
 * 终态与轮次中途的停止相同：用户消息落库，本轮以用户中断结束，事件序列含开始与结束。
 */
test('准备阶段收到停止：不回复「本轮已结束」，本轮以用户中断结束，不发出模型请求，会话恢复空闲', async () => {
  // 返回 401：停止未生效时本轮立即以 auth_failed 结束，用例以断言失败结束而不是等待超时。
  let requests = 0
  const provider = Bun.serve({
    port: 0,
    fetch: () => {
      requests++
      return new Response('未授权', { status: 401 })
    },
  })
  let release = () => {}
  try {
    const cloudConfig = {
      ...config('sk-fake'),
      providers: {
        qywork: {
          kind: 'openai_responses',
          apiKey: 'sk-fake',
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: { 'deepseek-v4-flash': {} },
        },
      },
    } as QyConfig
    const ws = upsertWorkspace(store, dir, 'interrupt-ws').id as never
    events = []
    const cv = createConversation(store, {
      workspaceId: ws,
      provider: 'qywork',
      model: 'deepseek-v4-flash',
    }).id
    let entered = () => {}
    const syncing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const sent: { type: string; message?: string }[] = []
    const socket = {
      data: { authed: true, id: 'c1', origin: 'cli' },
      send: (raw: string) => sent.push(JSON.parse(raw)),
    }
    const idle = waitForIdle(cv)
    await startRun(cv, '你好', undefined, {
      ...deps(cloudConfig),
      syncCloudPrices: async () => {
        entered()
        await held
      },
    })
    await syncing

    await handleCommand({ type: 'conversation.interrupt', conversationId: cv }, {
      ...deps(cloudConfig),
      ws: socket,
    } as never)
    release()
    await idle

    expect(sent).toEqual([])
    // 分支广播属于工作区，与本轮无关。
    expect(trace().filter((t) => t !== 'git.state')).toEqual([
      'busy=true',
      'conversation.updated',
      'run.started',
      'run.finished',
      'busy=false',
    ])
    const idleFrame = events.find((f) => f.event.type === 'conversation.busy' && !f.event.busy)
    expect(idleFrame?.event).not.toHaveProperty('result')
    const finished = events.map((f) => f.event).find((e) => e.type === 'run.finished')
    expect(finished).toMatchObject({ status: 'interrupted', stopReason: 'user_interrupt' })
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['你好'])
    expect(listRuns(store, cv).map((r) => [r.status, r.stopReason])).toEqual([
      ['interrupted', 'user_interrupt'],
    ])
    expect(listRuns(store, cv)[0]?.interruption).toMatchObject({ source: 'user' })
    expect(requests).toBe(0)
    expect(runs.isBusy(cv)).toBe(false)
  } finally {
    release()
    await provider.stop(true)
  }
})
