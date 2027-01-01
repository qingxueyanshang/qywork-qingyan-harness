/**
 * 覆盖 `RunStatus.tsx`：整轮状态条的显示与隐藏时机。
 *
 * 锁定的失败形状：
 *
 * - 上一轮修改过文件，用户按下回车后 chip 带着上一轮的读数出现，随后缩小。
 * - chip 等到 `run.started` 才出现：服务端发出它之前有数秒准备步骤，chip 在发送数秒后弹出，推动下方布局。
 * - 本轮只写入过先创建后删除的临时文件时，显示一个没有任何内容的空白 chip。
 * - 会话流读数条上打开运行面板的图标与 chip 中的读数按钮共用类名，前者的 18px 宽与默认透明作用于后者，
 *   chip 中只剩加载图标，待办与文件读数均不可见。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DesktopTargetEvent, EventEnvelope } from '@qywork/core'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  await resetStore()
  await GlobalRegistrator.unregister()
})
/**
 * store 是模块级单例，`bun test` 在一个进程中运行全部文件：**本文件修改过的字段必须恢复原值**，
 * 否则其他文件中断言字段为空的测试会随文件顺序随机失败。
 */
async function resetStore() {
  const store = await import('../lib/store/index.ts')
  if (sendBefore) {
    ;(store.client as unknown as { send: typeof sendBefore }).send = sendBefore
    sendBefore = null
  }
  store.setState({
    activeConversation: null,
    connection: 'connecting',
    busyConversations: [],
    views: {},
    todos: [],
    fileChanges: [],
    lastRunId: null,
    desktopTargets: [],
  })
}

/** 被替换前的 `client.send`，收尾时恢复。见 `afterPreviousRun`。 */
let sendBefore: ((cmd: never) => void) | null = null

const CV = 'cv_chip'
const OTHER = 'cv_wechat'
function toolFrame(
  toolName: string,
  head: string,
  stepId = toolName,
  { batchId = stepId, waveIndex = 0, precedesControl = false } = {},
) {
  return {
    seq: 3,
    at: 0,
    conversationId: CV,
    event: {
      type: 'tool.started',
      runId: 'run_now',
      stepId,
      toolName,
      toolCallId: stepId,
      action: {
        head,
        kind: 'call',
        verb: '操作',
        object: null,
        target: null,
        ...(precedesControl ? { precedesControl } : {}),
      },
      args: {},
      batchId,
      waveIndex,
      callIndex: waveIndex,
    },
  } as never
}

function completeTool(stepId: string) {
  return {
    seq: 4,
    at: 0,
    conversationId: CV,
    event: {
      type: 'tool.finished',
      runId: 'run_now',
      stepId,
      toolCallId: stepId,
      status: 'success',
      durationMs: 1,
      outcome: { status: 'success', executed: true, message: '完成' },
    },
  } as never
}

function targets(...targets: DesktopTargetEvent['targets']): EventEnvelope<DesktopTargetEvent> {
  return { seq: 5, at: 0, event: { type: 'desktop.target', targets } }
}

async function mount() {
  const { render } = await import('solid-js/web')
  const { RunStatus } = await import('./RunStatus.tsx')
  const host = document.createElement('div')
  const dispose = render(() => <RunStatus />, host as unknown as HTMLElement)
  return { host, dispose }
}

/**
 * 一轮执行完毕后的静止状态：待办剩两条未完成，上一轮修改过一个文件。
 *
 * 同时把 `client.send` 替换为空实现：本文件验证按下回车后的界面渲染，
 * 而测试环境没有连接；不替换时 `sendMessage` 会立即收到 `not_ready` 回执，
 * 乐观设置的忙碌状态被撤销为空闲（`store/connection.ts` 的 `applyRejected`）。
 */
async function afterPreviousRun() {
  const store = await import('../lib/store/index.ts')
  sendBefore ??= store.client.send.bind(store.client)
  store.client.send = () => true
  store.setState({
    activeConversation: CV,
    connection: 'ready',
    views: {
      [CV]: {
        transcript: [],
        history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
        changes: null,
        runUserMessageId: null,
        runStartedAt: null,
        runId: null,
        liveSeq: 0,
        runSeq: 0,
        usage: null,
        generatingToolCall: false,
        request: null,
        error: null,
      },
    },
    busyConversations: [],
    lastRunId: 'run_prev',
    todos: [
      { id: 't1', content: '一', status: 'completed' },
      { id: 't2', content: '二', status: 'pending' },
    ],
    fileChanges: [{ path: 'a.ts', additions: 30, deletions: 5, changeType: 'modified' }],
  })
  return store
}

const startedFrame = (runId: string, seq = 1) =>
  ({
    seq,
    at: 0,
    conversationId: CV,
    event: {
      type: 'run.started',
      runId,
      conversationId: CV,
      model: 'm',
      userMessageId: null,
      startedAt: 0,
    },
  }) as never

const finishedFrame = (runId: string) =>
  ({
    seq: 2,
    at: 0,
    conversationId: CV,
    event: {
      type: 'run.finished',
      runId,
      status: 'done',
      stopReason: 'completed',
      usage: null,
      stepCount: 1,
      durationMs: 10,
      fileChanges: [],
    },
  }) as never

describe('整轮状态条随轮次显示，不随忙碌状态显示', () => {
  test('短动作、读取、等待和思考均保持同一操作提示，前后台切换只更新悬停详情', async () => {
    const store = await afterPreviousRun()
    const { flushPace } = await import('../lib/store/events/pace.ts')
    store.sendMessage('继续')
    store.applyEvent(startedFrame('run_now'))
    store.setState('todos', [])
    const { host, dispose } = await mount()
    try {
      const mood = store.petMood()
      const current = () => host.querySelector<HTMLElement>('.run-target')
      const bg = { conversationId: CV, app: 'msedge.exe', foreground: false }
      store.applyEvent(targets({ ...bg, conversationId: OTHER, foreground: true }))
      expect(host.textContent).toBe('')
      store.applyEvent(targets())
      store.applyEvent(toolFrame('load_tool', '工具加载'))
      expect(host.textContent).toBe('')
      store.applyEvent(toolFrame('desktop_windows', '电脑控制'))
      const node = current()
      expect(node?.textContent).toBe('正在操作电脑')
      store.applyEvent(completeTool('desktop_windows'))
      for (const name of [
        'desktop_observe',
        'desktop_act',
        'desktop_act_sequence',
        'desktop_wait',
      ]) {
        store.applyEvent(toolFrame(name, '电脑控制'))
        expect(current()).toBe(node)
        store.applyEvent(targets(bg))
        expect(current()?.dataset.tip).toBe('正在后台操作 msedge.exe')
        store.applyEvent(targets({ ...bg, foreground: true }, { ...bg, app: '编辑器.exe' }))
        expect(current()?.dataset.tip).toBe('正在前台操作 msedge.exe')
        expect(store.petMood()).toBe('desktop')
        store.applyEvent(targets())
        expect(store.petMood()).toBe(mood)
        expect(current()?.dataset.tip).toBeUndefined()
        store.applyEvent(completeTool(name))
        expect(current()).toBe(node)
        expect(host.textContent).toBe('正在操作电脑')
      }
      store.applyEvent({
        seq: 6,
        at: 0,
        conversationId: CV,
        event: {
          type: 'thinking.delta',
          stepId: 'think',
          runId: 'run_now',
          delta: '下一步',
          at: 0,
        },
      } as never)
      flushPace()
      store.applyEvent(toolFrame('write_todos', '待办管理'))
      store.applyEvent(toolFrame('read_resource', '会话读取'))
      store.applyEvent(toolFrame('load_tool', '工具加载', 'load_again'))
      expect(current()).toBe(node)
      store.applyEvent(toolFrame('browser_navigate', '网页控制'))
      expect(current()).toBe(node)
      expect(host.textContent).toBe('正在操作网页')
      store.applyEvent(completeTool('browser_navigate'))
      store.applyEvent(toolFrame('browser_wait', '网页控制'))
      store.applyEvent(completeTool('browser_wait'))
      expect(current()).toBe(node)
      store.applyEvent({
        seq: 7,
        at: 0,
        conversationId: CV,
        event: { type: 'text.delta', stepId: 'reply', runId: 'run_now', delta: '操作完成', at: 0 },
      } as never)
      flushPace()
      expect(host.textContent).toBe('')
      expect(host.querySelectorAll('.run-status')).toHaveLength(0)
    } finally {
      dispose()
      await resetStore()
    }
  })

  test('混合批次中的其他工具不打断连续控制，独立读取批次结束操作阶段', async () => {
    const store = await afterPreviousRun()
    store.sendMessage('继续')
    store.applyEvent(startedFrame('run_now'))
    store.setState('todos', [])
    const { host, dispose } = await mount()
    try {
      store.applyEvent(
        toolFrame('read_file', '文件读写', 'before', { batchId: 'list', precedesControl: true }),
      )
      store.applyEvent(completeTool('before'))
      expect(host.textContent).toBe('')
      store.applyEvent(
        toolFrame('desktop_windows', '电脑控制', 'windows', { batchId: 'list', waveIndex: 1 }),
      )
      const node = host.querySelector('.run-target')
      expect(node?.textContent).toBe('正在操作电脑')
      store.applyEvent(completeTool('windows'))
      store.applyEvent(toolFrame('grep', '文件读写', 'search', { batchId: 'list', waveIndex: 2 }))
      expect(host.querySelector('.run-target') === node).toBe(true)
      store.applyEvent(completeTool('search'))
      store.applyEvent(
        toolFrame('run_command', '命令执行', 'check', {
          batchId: 'inspect',
          precedesControl: true,
        }),
      )
      expect(host.querySelector('.run-target') === node).toBe(true)
      store.applyEvent(completeTool('check'))
      store.applyEvent(
        toolFrame('desktop_observe', '电脑控制', 'observe', { batchId: 'inspect', waveIndex: 1 }),
      )
      store.applyEvent(completeTool('observe'))
      store.applyEvent(
        toolFrame('read_file', '文件读写', 'source', { batchId: 'inspect', waveIndex: 2 }),
      )
      store.applyEvent(completeTool('source'))
      expect(host.querySelector('.run-target') === node).toBe(true)
      store.applyEvent(toolFrame('read_file', '文件读写', 'separate'))
      expect(host.textContent).toBe('')
    } finally {
      dispose()
      await resetStore()
    }
  })

  test('转为其他工作时只撤下操作提示，上一轮的操作不延续到下一轮', async () => {
    const store = await afterPreviousRun()
    store.sendMessage('继续')
    store.applyEvent(startedFrame('run_now'))
    const { host, dispose } = await mount()
    try {
      const progress = host.querySelector('.run-jump')
      store.applyEvent(toolFrame('browser_tabs', '网页控制'))
      expect(host.textContent).toBe('正在操作网页·已完成 1 / 2')
      store.applyEvent(completeTool('browser_tabs'))
      expect(host.textContent).toContain('正在操作网页')
      store.applyEvent(toolFrame('run_command', '命令执行'))
      expect(host.textContent).toBe('已完成 1 / 2')
      expect(host.querySelector('.run-jump')).toBe(progress)
      store.applyEvent(toolFrame('desktop_observe', '电脑控制'))
      expect(host.textContent).toContain('正在操作电脑')
      store.applyEvent(finishedFrame('run_now'))
      expect(host.textContent).toBe('')
      store.applyEvent(startedFrame('run_next', 8))
      expect(host.textContent).toBe('已完成 1 / 2')
    } finally {
      dispose()
      await resetStore()
    }
  })

  test('切换会话只显示所属轮次的操作，断线、报错和停止时撤下', async () => {
    const store = await afterPreviousRun()
    const { onConnectionState } = await import('../lib/store/connection.ts')
    const api = store.client.api
    store.sendMessage('继续')
    store.applyEvent(startedFrame('run_now'))
    store.setState({ todos: [], busyConversations: [CV, OTHER] })
    const { host, dispose } = await mount()
    try {
      store.applyEvent(toolFrame('desktop_observe', '电脑控制'))
      expect(host.textContent).toBe('正在操作电脑')
      store.setState('activeConversation', OTHER)
      store.setState('views', OTHER, 'runStartedAt', 1)
      expect(host.textContent).toBe('')
      store.setState('activeConversation', CV)
      const step = {
        id: 'tab',
        kind: 'tool_action',
        status: 'success',
        runId: 'run_now',
        toolName: 'browser_act',
        providerBatchId: 'browse',
        payload: {
          kind: 'tool_result',
          action: { head: '网页控制', verb: '点击', kind: 'call', object: null, target: null },
          outcome: { status: 'success' },
        },
      }
      store.client.api = async <T,>() =>
        ({
          messages: [{ id: 'm', role: 'user', content: '继续', createdAt: 0 }],
          runs: [
            {
              id: 'run_now',
              userMessageId: 'm',
              status: 'running',
              createdAt: 1,
              finishedAt: null,
            },
          ],
          steps: [
            step,
            {
              ...step,
              id: 'source',
              toolName: 'read_file',
              payload: { ...step.payload, action: { ...step.payload.action, head: '文件读写' } },
            },
            { kind: 'thinking', id: 'think', runId: 'run_now', content: '下一步' },
          ],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: { runId: 'run_now', seq: 6, request: null },
        }) as T
      await store.loadConversationView(CV)
      expect(host.textContent).toBe('正在操作网页')
      store.applyEvent(targets({ conversationId: CV, app: 'msedge.exe', foreground: true }))
      onConnectionState('reconnecting')
      expect(host.textContent).toBe('')
      expect(store.petMood()).not.toBe('desktop')
      store.setState('connection', 'ready')
      expect(host.textContent).toBe('正在操作网页')
      store.applyEvent({
        seq: 9,
        at: 0,
        conversationId: CV,
        event: { type: 'run.error', runId: 'run_now', code: 'internal_error', message: '失败' },
      } as never)
      expect(host.textContent).toBe('')
      store.setState('views', CV, 'error', null)
      store.applyEvent({
        seq: 10,
        at: 0,
        event: { type: 'conversation.busy', conversationId: CV, busy: false },
      } as never)
      expect(host.textContent).toBe('')
    } finally {
      store.client.api = api
      dispose()
      await resetStore()
    }
  })

  test('按下回车即显示，上一轮的文件读数不计入本轮，run.started 到达时内容不变', async () => {
    const store = await afterPreviousRun()
    const { host, dispose } = await mount()
    expect(host.textContent).toBe('')

    store.sendMessage('接着干')
    expect(store.isRunning()).toBe(true)
    const chip = host.querySelector('.run-status')
    expect(host.textContent).toContain('已完成 1 / 2')
    expect(host.textContent).not.toContain('个文件')

    const before = host.textContent
    store.applyEvent(startedFrame('run_now'))
    expect(host.querySelector('.run-status')).toBe(chip)
    expect(host.textContent).toBe(before)

    dispose()
  })

  test('发送被拒绝时 chip 随忙碌状态一并撤销', async () => {
    const store = await afterPreviousRun()
    const { host, dispose } = await mount()
    // 恢复真实的 `client.send`：测试环境没有连接，指令立即以 `not_ready` 被拒绝。
    ;(store.client as unknown as { send: typeof sendBefore }).send = sendBefore
    store.sendMessage('接着干')

    expect(store.isRunning()).toBe(false)
    expect(store.viewOf(CV).runStartedAt).toBe(null)
    expect(host.textContent).toBe('')

    dispose()
  })

  test('同一文件先由文件工具写入、再由观察器判定一次无行数写入，读数只累加已知行数', async () => {
    const store = await afterPreviousRun()
    const { host, dispose } = await mount()
    store.sendMessage('接着干')
    store.applyEvent(startedFrame('run_now'))
    const changed = (changes: unknown[]) =>
      ({
        seq: 3,
        at: 0,
        conversationId: CV,
        event: { type: 'file.changed', changes, runId: 'run_now' },
      }) as never
    store.applyEvent(
      changed([{ path: 'p.html', changeType: 'created', additions: 442, deletions: 49 }]),
    )
    store.applyEvent(changed([{ path: 'p.html', changeType: 'modified' }]))

    expect(host.textContent).toContain('1 个文件+442-49')

    dispose()
  })

  test('本轮只有先创建后删除的临时文件时不显示状态条', async () => {
    const store = await afterPreviousRun()
    store.setState('todos', [])
    const { host, dispose } = await mount()
    store.sendMessage('接着干')
    store.applyEvent(startedFrame('run_now'))
    const changed = (changes: unknown[]) =>
      ({
        seq: 3,
        at: 0,
        conversationId: CV,
        event: { type: 'file.changed', changes, runId: 'run_now' },
      }) as never
    store.applyEvent(changed([{ path: 'tmp/x.lock', changeType: 'created' }]))
    store.applyEvent(changed([{ path: 'tmp/x.lock', changeType: 'deleted' }]))

    expect(store.hasRunStatus()).toBe(false)
    expect(host.querySelector('.changes-chip')).toBeNull()

    dispose()
  })

  test('生成四张图片时原有的文件按钮显示四个文件及增删量', async () => {
    const store = await afterPreviousRun()
    store.setState('todos', [])
    const { host, dispose } = await mount()
    store.sendMessage('生成四张图片')
    store.applyEvent(startedFrame('run_now'))
    store.applyEvent({
      seq: 3,
      at: 0,
      conversationId: CV,
      event: {
        type: 'file.changed',
        changes: Array.from({ length: 4 }, (_, i) => ({
          path: `out/${i}.png`,
          changeType: 'created',
          additions: 1,
          deletions: 0,
        })),
        runId: 'run_now',
      },
    } as never)
    const buttons = host.querySelectorAll('.changes-chip button')
    expect(buttons.length).toBe(1)
    expect(buttons[0]?.textContent).toBe('4 个文件+4-0')
    dispose()
  })

  /** 原始失败形状：本轮只生成了一份 Office 文档，状态条显示「1 个文件 +0 -0」，变更页对同一文件不显示行数。 */
  test('本轮写入的文件都没有行数时，状态条只显示文件数', async () => {
    const store = await afterPreviousRun()
    store.setState('todos', [])
    const { host, dispose } = await mount()
    store.sendMessage('接着干')
    store.applyEvent(startedFrame('run_now'))
    store.applyEvent({
      seq: 3,
      at: 0,
      conversationId: CV,
      event: {
        type: 'file.changed',
        changes: [{ path: 'report.docx', changeType: 'created' }],
        runId: 'run_now',
      },
    } as never)

    const button = host.querySelector<HTMLElement>('.changes-chip button')
    expect(button?.textContent).toBe('1 个文件')
    expect(button?.querySelector('.add')).toBeNull()

    dispose()
  })

  test('按应用的样式，待办与文件读数按钮可见且不被压缩为图标宽度', async () => {
    const style = document.createElement('style')
    style.textContent = ['composer.css', 'transcript.css']
      .map((name) => readFileSync(new URL(`../styles/app/${name}`, import.meta.url), 'utf8'))
      .join('\n')
    document.head.append(style)
    const store = await afterPreviousRun()
    const { host, dispose } = await mount()
    document.body.append(host)
    try {
      store.sendMessage('接着干')
      store.applyEvent(startedFrame('run_now'))
      store.applyEvent({
        seq: 3,
        at: 0,
        conversationId: CV,
        event: {
          type: 'file.changed',
          changes: [{ path: 'b.ts', changeType: 'modified', additions: 2, deletions: 1 }],
          runId: 'run_now',
        },
      } as never)
      store.applyEvent(toolFrame('desktop_act', '电脑控制'))
      const chip = host.querySelector<HTMLElement>('.changes-chip')!
      const chipCss = window.getComputedStyle(chip)
      expect(chipCss.whiteSpace).toBe('nowrap')
      expect(chipCss.overflow).toBe('hidden')
      expect(chipCss.maxWidth).toBe('100%')
      const target = host.querySelector<HTMLElement>('.changes-chip .run-target')!
      expect(window.getComputedStyle(target).textOverflow).toBe('ellipsis')
      expect(window.getComputedStyle(target).whiteSpace).toBe('nowrap')
      const buttons = [...host.querySelectorAll<HTMLElement>('.changes-chip button')]
      expect(buttons.map((b) => b.textContent)).toEqual(['已完成 1 / 2', '1 个文件+2-1'])
      for (const b of buttons) {
        const css = window.getComputedStyle(b)
        expect(css.opacity).not.toBe('0')
        expect(css.width).not.toBe('18px')
        expect(css.whiteSpace).toBe('nowrap')
        expect(css.textOverflow).toBe('ellipsis')
      }
    } finally {
      dispose()
      host.remove()
      style.remove()
      await resetStore()
    }
  })

  test('停靠宠物时状态条两侧对称留白，保持相对输入区居中', () => {
    const css = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
    const base = css.match(/\.run-status \{[^}]*\}/)?.[0] ?? ''
    expect(base).toContain('padding: 0 max(var(--s-5), var(--pet-dock-width, 0px));')
    expect(base).not.toContain('var(--s-5) + var(--pet-dock-width')
    expect(css).toContain('padding: 0 max(var(--s-3), var(--pet-dock-width, 0px));')
  })

  test('run.finished 到达后立即隐藏，不等待 conversation.busy 帧', async () => {
    const store = await afterPreviousRun()
    const { host, dispose } = await mount()
    store.sendMessage('接着干')
    store.applyEvent(startedFrame('run_now'))
    expect(host.textContent).not.toBe('')

    store.applyEvent(finishedFrame('run_now'))
    // 忙碌状态仍未清除（服务端的 conversation.busy 在下一帧发送）。
    expect(store.isRunning()).toBe(true)
    expect(host.textContent).toBe('')

    dispose()
  })
})
