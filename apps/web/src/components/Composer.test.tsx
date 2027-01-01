/**
 * 覆盖目标栏（GoalChip）、输入区自动伸缩、工具栏浮层定位、触屏提交与右侧面板放大时的输入区停靠交互。
 *
 * CSS 负责「隐藏位置与浮出方式」，本文件锁定状态边界：空输入默认收起、悬浮时展开并延迟
 * 收起；草稿属于用户未提交的数据，鼠标离开时也不得替用户隐藏。悬停或聚焦而展开的输入区按浮层计数，
 * 内置浏览器的原生子视图据此让位；只因草稿保持展开时不计数。
 *
 * 另锁定主按钮的一条判据：忙态包含运行中的子 agent，此时主按钮仍是停止。
 * 补全菜单以输入框定位，运行位置行的显隐不改变定位基准，选择候选不提交表单。
 * 草稿、待发送附件与异步上传按会话隔离，切回与刷新后均恢复所属会话的内容。
 * 视频附件只在模型既不接受视频也不接受图片时拦截。
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { emptyBreakdown, emptyOmitted } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { capabilitiesFor } from '../lib/devices/page.test-helper.ts'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterEach(async () => {
  const store = await import('../lib/store/index.ts')
  const { flushSession } = await import('../lib/session.ts')
  store.setPanelMaximized(false)
  store.setState('context', null)
  // 草稿在挂载之间保留（刷新恢复），每条用例从空输入框开始。
  flushSession()
  sessionStorage.clear()
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function mountComposer(maximized = true, empty: () => boolean = () => true) {
  const { render } = await import('solid-js/web')
  const { Composer } = await import('./Composer.tsx')
  const store = await import('../lib/store/index.ts')
  if (!store.workspace()) store.setWorkspace({ id: 'ws_composer', root: 'C:/work', name: 'work' })
  if (!store.state.activeConversation) store.setState('activeConversation', 'cv_composer')
  store.openPanel('files')
  store.setPanelMaximized(maximized)
  // ModelPicker 挂载时会获取一次目录；本测试只测试停靠交互，不应依赖本地服务是否启动。
  const originalApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models') return { providers: [], library: [] } as T
    return originalApi.call(store.client, path, init) as Promise<T>
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Composer empty={empty()} />, host as unknown as HTMLElement)
  const wrap = host.querySelector('.composer-wrap') as HTMLDivElement
  const reveal = host.querySelector('.composer-reveal') as HTMLButtonElement
  const textarea = host.querySelector('.composer-input') as HTMLTextAreaElement
  return {
    dispose: () => {
      dispose()
      store.client.api = originalApi
    },
    host,
    reveal,
    textarea,
    wrap,
  }
}

function pointer(target: Element, type: 'pointerenter' | 'pointerleave') {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true }))
}

function click(button: HTMLButtonElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (button as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) {
    delegated.call(button, event)
    return
  }
  button.dispatchEvent(event)
}

function input(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value
  const delegated = (
    textarea as unknown as {
      $$input?: (event: Pick<InputEvent, 'currentTarget'>) => void
    }
  ).$$input
  if (delegated) {
    delegated.call(textarea, { currentTarget: textarea })
    return
  }
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }))
}

test('暂停目标显示继续按钮，删除图标与队列一致，确认删除后按快照移除目标栏', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationId = 'cv_goal'
  const goal = { id: 'gl_test', revision: 2, conversationId, objective: '完善基础功能' }
  store.setState({
    activeConversation: conversationId,
    busyConversations: [],
    followUps: [{ id: 'q_1', content: '跟进消息', steer: true }],
  })
  const { dispose, host } = await mountComposer(false)
  const send = store.client.send
  const commands: unknown[] = []
  store.client.send = (cmd) => {
    commands.push(cmd)
    return true
  }
  let seq = 0
  const publish = (value: unknown) => {
    store.applyEvent({
      seq: ++seq,
      at: 0,
      conversationId,
      event: { type: 'goal', goal: value },
    } as never)
  }
  const actions = () => [...host.querySelectorAll<HTMLButtonElement>('.goal-line button')]
  try {
    publish({ ...goal, status: 'paused' })
    expect(host.querySelector('.goal-line')?.textContent).toBe('目标完善基础功能继续')
    const trash = host.querySelector('.followup-card .followup-act.icon.danger svg')
    expect(trash).not.toBeNull()
    expect(actions()[1]?.getAttribute('aria-label')).toBe('删除目标')
    expect(actions()[1]?.querySelector('svg')?.outerHTML).toBe(trash?.outerHTML)
    click(actions()[0]!)
    expect(commands.pop()).toEqual({ type: 'goal.resume', conversationId })
    publish({ ...goal, status: 'active', revision: 3 })
    store.setState('busyConversations', [conversationId])
    expect(actions().map((b) => b.textContent)).toEqual(['停止', ''])
    expect(actions()[1]?.querySelector('svg')?.outerHTML).toBe(trash?.outerHTML)
    click(actions()[0]!)
    expect(commands.pop()).toEqual({ type: 'conversation.interrupt', conversationId })
    store.setState('busyConversations', [])
    publish({ ...goal, status: 'blocked', blockedReason: '缺少文件' })
    expect(host.querySelector('.goal-note')?.textContent).toBe('受阻：缺少文件')
    click(actions()[1]!)
    click(document.querySelector<HTMLButtonElement>('.confirm-actions .btn-ghost')!)
    expect(commands).toEqual([])
    click(actions()[1]!)
    publish({ ...goal, status: 'paused', revision: 4 })
    expect(document.querySelector('.confirm-dialog')).toBeNull()
    click(actions()[1]!)
    click(document.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')!)
    expect(commands).toEqual([
      { type: 'goal.delete', conversationId, goalId: goal.id, revision: 4 },
    ])
    expect(host.querySelector('.goal-chip')).not.toBeNull()
    publish(null)
    expect(host.querySelector('.goal-chip')).toBeNull()
    expect(host.querySelector('.followup-card')?.textContent).toContain('跟进消息')
  } finally {
    store.client.send = send
    dispose()
    store.setState({ activeConversation: null, goal: null, busyConversations: [], followUps: [] })
  }
})

test('多行输入与删除不强制测量输入区，排版文字与输入框一致', async () => {
  const { dispose, host, textarea } = await mountComposer(false)
  try {
    const fail = () => {
      throw new Error('输入事件不得同步读取布局')
    }
    Object.defineProperty(host.querySelector('.composer-body')!, 'offsetHeight', { get: fail })
    Object.defineProperty(textarea, 'scrollHeight', { get: fail })
    for (const value of ['第一行\n第二行\n第三行\n', '第一行', '']) {
      input(textarea, value)
      expect(textarea.parentElement?.dataset.text).toBe(textarea.value)
      expect(textarea.style.height).toBe('')
    }
  } finally {
    dispose()
  }
})

test('切换会话与项目时草稿各自保留，发送只清空当前会话', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_draft_a',
    busyConversations: [],
    followUps: [],
    conversations: ['cv_draft_a', 'cv_draft_b'].map((id) => ({
      id,
      provider: 'test',
      model: 'test-model',
    })) as never,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  try {
    input(textarea, '会话 A 的草稿')
    store.setState('activeConversation', 'cv_draft_b')
    expect(textarea.value).toBe('')
    input(textarea, '会话 B 的草稿')
    store.setState('activeConversation', 'cv_draft_a')
    expect(textarea.value).toBe('会话 A 的草稿')
    store.setState('activeConversation', null)
    expect(textarea.value).toBe('')
    store.setState('activeConversation', 'cv_draft_b')
    expect(textarea.value).toBe('会话 B 的草稿')
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    expect(commands).toContainEqual(
      expect.objectContaining({
        type: 'message.send',
        conversationId: 'cv_draft_b',
        content: '会话 B 的草稿',
      }),
    )
    expect(textarea.value).toBe('')
    store.setState('activeConversation', 'cv_draft_a')
    expect(textarea.value).toBe('会话 A 的草稿')
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('模型选择直接等待保存回执，不依赖实时广播；确认前保留草稿，失败后可以重选', async () => {
  const store = await import('../lib/store/index.ts')
  const id = 'cv_pick'
  const original = { id, provider: 'p', model: 'a', updatedAt: 1, title: '', mode: 'auto' }
  store.setState({
    activeConversation: id,
    conversations: [original] as never,
    busyConversations: [],
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const send = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  const saved = Promise.withResolvers<void>()
  const frame = {
    seq: 2,
    event: {
      type: 'conversation.updated',
      conversationId: id,
      provider: 'p',
      model: 'b',
      updatedAt: 2,
      title: '',
      mode: 'auto',
    },
  } as const
  let reads = 0
  let fail = true
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models') {
      const models = ['a', 'b'].map((model) => ({
        id: model,
        label: model,
        known: true,
        effortLevels: ['high'],
      }))
      return { providers: [{ name: 'p', models }] } as T
    }
    if (path === `/api/conversations/${id}/context`) {
      reads++
      return { context: { total: 7 } } as T
    }
    if (path === `/api/conversations/${id}` && init?.method === 'PATCH') {
      if (fail) throw new Error('会话不存在')
      await saved.promise
      return frame as T
    }
    throw new Error(`未替换的接口：${path}`)
  }
  try {
    await store.reloadModelCatalog()
    input(textarea, '保留草稿')
    const chip = host.querySelector<HTMLButtonElement>('.model-picker .mode-chip')!
    const button = host.querySelector<HTMLButtonElement>('.send-btn')!
    const pick = () => {
      click(host.querySelector<HTMLButtonElement>('.model-entry')!)
      click(host.querySelectorAll<HTMLButtonElement>('.model-item')[1]!)
    }
    click(chip)
    pick()
    await until(() => !store.savingModel(), '保存未结束')
    expect(store.state.notice?.message).toBe('模型切换失败：会话不存在')
    expect(chip.textContent).toContain('a')
    fail = false
    pick()
    expect(button.disabled).toBe(true)
    expect(host.querySelectorAll('.model-entry:disabled')).toHaveLength(2)
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(commands).toEqual([])
    expect(textarea.value).toBe('保留草稿')
    expect(store.activeModel()?.model).toBe('a')
    saved.resolve()
    await until(() => !store.savingModel(), '未收到切换结果')
    expect(chip.textContent).toContain('b')
    expect(button.disabled).toBe(false)
    expect(store.activeModel()?.model).toBe('b')
    expect(store.state.notice).toBeNull()
    store.applyEvent(frame as never)
    store.applyEvent({ seq: 1, event: { ...frame.event, model: 'a', updatedAt: 1 } } as never)
    expect(store.activeModel()?.model).toBe('b')
    expect(reads).toBe(1)
    expect(store.state.context?.tokens).toBe(7)
  } finally {
    saved.resolve()
    store.client.send = send
    dispose()
    store.setState({ activeConversation: null, conversations: [], notice: null })
  }
})

test('触屏上回车不发送：手机键盘没有 Shift，回车用于换行，经发送按钮发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_touch',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_touch', provider: 'test', model: 'test-model' }] as never,
  })
  const originalMatch = globalThis.matchMedia
  globalThis.matchMedia = ((query: string) =>
    ({ matches: query === '(pointer: coarse)', media: query }) as MediaQueryList) as never
  const { dispose, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  try {
    textarea.focus()
    input(textarea, '第一行')
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    textarea.dispatchEvent(event)
    expect(commands).toEqual([])
    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(textarea)
    click(textarea.form!.querySelector('.send-btn') as HTMLButtonElement)
    await Promise.resolve()
    expect(commands).toHaveLength(1)
    expect(textarea.value).toBe('')
    expect(document.activeElement).not.toBe(textarea)
  } finally {
    globalThis.matchMedia = originalMatch
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('输入法组合期间与确认选词的回车不发送，组合结束后的回车发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_ime',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_ime', provider: 'test', model: 'test-model' }] as never,
  })
  const { dispose, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  /** 回车的 keydown；`keyCode` 以属性写入：事件构造参数不接受它。 */
  const enter = (init: { isComposing?: boolean; keyCode?: number }) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: init.isComposing ?? false,
    })
    if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
    textarea.dispatchEvent(event)
  }
  try {
    input(textarea, '你好')
    enter({ isComposing: true })
    // macOS 的 WebKit：先结束组合，确认选词的 keydown 中 isComposing 为 false、keyCode 为 229。
    enter({ keyCode: 229 })
    expect(commands).toEqual([])
    expect(textarea.value).toBe('你好')
    enter({})
    expect(commands).toContainEqual(
      expect.objectContaining({ type: 'message.send', conversationId: 'cv_ime', content: '你好' }),
    )
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('附件上传期间切换会话，完成后只加入原会话草稿', async () => {
  const store = await import('../lib/store/index.ts')
  store.setState('activeConversation', 'cv_upload_a')
  const { dispose, host, textarea } = await mountComposer(false)
  const beforeApi = store.client.api
  let finish!: (value: unknown) => void
  let requestPath = ''
  store.client.api = async <T,>(path: string) => {
    requestPath = path
    return (await new Promise<unknown>((resolve) => {
      finish = resolve
    })) as T
  }
  try {
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [new File(['attachment'], 'a.txt', { type: 'text/plain' })] },
    })
    textarea.dispatchEvent(paste)
    expect(requestPath).toContain('cv_upload_a')
    expect(host.textContent).toContain('上传中 1')
    store.setState('activeConversation', 'cv_upload_b')
    expect(host.textContent).not.toContain('上传中 1')
    finish({
      attachment: { type: 'file', name: 'a.txt', mime: 'text/plain', size: 10, path: 'C:/a.txt' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.querySelector('[aria-label="移除 a.txt"]')).toBeNull()
    store.setState('activeConversation', 'cv_upload_a')
    expect(host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
    expect(host.textContent).not.toContain('上传中')
  } finally {
    store.client.api = beforeApi
    dispose()
    store.setState('activeConversation', null)
  }
})

/**
 * 原始失败形状：从文件树把文件拖到输入框上松开没有任何反应。文件树以 HTML5 拖放投递，桌面外壳截获拖放后
 * Windows 上页面不触发 `drop` 事件；输入框也只接收系统拖入的文件。
 */
test('从文件树拖入输入框的文件以绝对路径加入附件，松开时不打开该文件', async () => {
  const store = await import('../lib/store/index.ts')
  const { attachTreeDrag } = await import('./side-panel/tree-drag.ts')
  const previous = store.workspace()
  store.setWorkspace({ id: 'ws_tree_drag', root: 'C:/work', name: 'work' })
  store.setState('activeConversation', 'cv_tree_drag')
  const { dispose, host, wrap } = await mountComposer(false)
  wrap.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 500,
      right: 800,
      bottom: 700,
      x: 0,
      y: 500,
      width: 800,
      height: 200,
    }) as DOMRect
  const row = document.createElement('button')
  document.body.append(row)
  let clicks = 0
  row.addEventListener('click', () => clicks++)
  attachTreeDrag(row, () => ({ path: 'output/成品.pptx', name: '成品.pptx' }))
  const at = (type: string, x: number, y: number) =>
    (type === 'pointerdown' ? row : window).dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: x,
        clientY: y,
      }),
    )
  try {
    at('pointerdown', 100, 100)
    at('pointermove', 150, 300)
    const ghost = document.querySelector<HTMLElement>('.tree-drag-ghost')!
    expect(ghost.textContent).toBe('成品.pptx')
    const { placeBrowserView, parkBrowserView } = await import('../lib/browser.ts')
    Object.defineProperty(ghost, 'offsetWidth', { value: 90 })
    try {
      placeBrowserView('html', { x: 380, y: 100, width: 420, height: 400 })
      at('pointermove', 350, 300)
      expect(ghost.style.transform).toBe('translate(282px, 308px)')
    } finally {
      parkBrowserView('html')
    }
    at('pointermove', 300, 600)
    expect(wrap.classList.contains('drag-over')).toBe(true)
    at('pointerup', 300, 600)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(clicks).toBe(0)
    expect(document.querySelector('.tree-drag-ghost')).toBeNull()
    expect(wrap.classList.contains('drag-over')).toBe(false)
    const { draftOf } = await import('../lib/store/drafts.ts')
    expect(draftOf('cv_tree_drag').attachments[0]?.path).toBe('C:/work/output/成品.pptx')
    expect(host.querySelector('.attach-chip.file')?.getAttribute('data-tip')).toBe('成品.pptx')

    // 移动不超过阈值按点击处理，不加入附件。
    at('pointerdown', 100, 100)
    at('pointermove', 102, 101)
    at('pointerup', 102, 101)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(clicks).toBe(1)
    expect(host.querySelectorAll('.attach-chip.file')).toHaveLength(1)
  } finally {
    row.remove()
    dispose()
    store.setWorkspace(previous)
    store.setState('activeConversation', null)
  }
})

test('执行端能力变更时权限、分支和 @ 候选同步更新，迟到的扩展不能替代项目角色', async () => {
  const store = await import('../lib/store/index.ts')
  const { dispose, host, textarea } = await mountComposer(false)
  const previous = { capabilities: store.state.capabilities, git: store.state.git }
  const send = store.client.send
  const commands: unknown[] = []
  const calls: string[] = []
  const pending = Promise.withResolvers<unknown>()
  store.client.send = (cmd) => {
    commands.push(cmd)
    return true
  }
  store.client.api = async <T,>(path: string) => {
    calls.push(path)
    if (path === '/api/team') return { roles: [{ id: 'writer', name: '写作' }] } as T
    if (path === '/api/team/cli')
      return { agents: [{ id: 'demo', vendor: 'demo', connected: true }] } as T
    if (path === '/api/tools') {
      if (store.state.capabilities?.features?.gitRead)
        return {
          tools: [
            { name: 'mobile_mcp', source: 'mcp:server' },
            { name: 'ignored', source: 'plugin:other' },
          ],
        } as T
      return pending.promise as Promise<T>
    }
    throw new Error(path)
  }
  const device = (platform: string) =>
    store.setState({
      capabilities: { ...capabilitiesFor(platform), hostTools: false },
      git: { workspaceId: store.workspace()!.id, branch: 'main' },
    })
  const options = () => host.querySelector('[role="listbox"]')?.textContent ?? ''
  const permission = () => host.querySelector<HTMLButtonElement>('.mode-chip.access')
  try {
    device('win32')
    click(permission()!)
    expect(commands.pop()).toMatchObject({ type: 'conversation.setMode', mode: 'full' })
    expect(host.querySelector('.branch-picker')).not.toBeNull()
    input(textarea, '@')
    await until(() => calls.includes('/api/tools'), '读取电脑扩展')
    calls.length = 0
    device('android')
    await until(() => options().includes('writer'), '显示项目角色')
    expect(permission()).toBeNull()
    expect(host.querySelector('.branch-picker')).not.toBeNull()
    expect(calls.sort()).toEqual(['/api/team', '/api/tools'])
    expect(options()).toContain('mobile_mcp')
    expect(options()).not.toContain('ignored')
    store.setMode('full')
    expect(commands).toEqual([])
    pending.resolve({ tools: [{ name: 'demo_tool', source: 'plugin:demo' }] })
    await new Promise((done) => setTimeout(done, 0))
    expect(options()).not.toContain('demo')
    device('linux')
    await until(
      () => options().includes('demo_tool') && options().includes('cli:demo'),
      '恢复电脑候选',
    )
    expect(permission()).not.toBeNull()
  } finally {
    input(textarea, '')
    store.client.send = send
    dispose()
    store.setState(previous)
  }
})

test('同名技能分别列出归属，发送时保留所选项目目录，手输名称不变', async () => {
  const { skillReference } = await import('@qywork/core')
  const store = await import('../lib/store/index.ts')
  const before = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_scoped_skill',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_scoped_skill', provider: 'test', model: 'test-model' }] as never,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const original = store.client.api,
    send = store.client.send
  const skills = (['builtin', 'project', 'global'] as const).map((scope) => ({
    name: 'pptx-editable-rebuild',
    scope,
    dir: scope === 'builtin' ? 'cloud-skill://example' : `/${scope}/pptx`,
    description: '复原',
    shadowedBy: scope === 'builtin' ? null : 'builtin',
  }))
  store.client.api = async <T,>(path: string, init?: RequestInit) =>
    path === '/api/skills'
      ? ({ skills, dirs: [] } as T)
      : (original.call(store.client, path, init) as Promise<T>)
  const commands: unknown[] = []
  store.client.send = (cmd) => {
    commands.push(cmd)
    return true
  }
  try {
    input(textarea, '#pptx')
    await until(() => host.querySelectorAll('[role="option"]').length === 3, '三层技能均已列出')
    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options.map((x) => x.querySelector('.composer-option-label')?.textContent)).toEqual([
      '内置技能',
      '项目技能',
      '全局技能',
    ])
    click(options[1]!)
    expect(textarea.value).toBe('#pptx-editable-rebuild〔项目技能〕 ')
    const next = `${textarea.value}用于正文，另有 #pptx-editable-rebuild。`
    input(textarea, next)
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    expect(commands).toContainEqual(
      expect.objectContaining({
        type: 'message.send',
        content: `${skillReference(skills[1]!)} 用于正文，另有 #pptx-editable-rebuild。`,
      }),
    )
  } finally {
    store.client.send = send
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: before,
    })
  }
})

test('重新打开技能候选或收到安装事件后重新读取，过期请求不得覆盖新结果', async () => {
  const { dispose, host, textarea } = await mountComposer(false)
  const store = await import('../lib/store/index.ts')
  const api = store.client.api
  let installed = false
  let resolveStale: ((value: unknown) => void) | undefined
  let requests = 0
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path !== '/api/skills') return api.call(store.client, path, init) as Promise<T>
    requests++
    if (requests === 1)
      return new Promise<unknown>((done) => {
        resolveStale = done
      }) as Promise<T>
    return {
      dirs: [],
      skills: installed
        ? [
            {
              name: 'demo',
              description: 'demo skill',
              scope: 'project',
              dir: '/workspace/.agents/skills/demo',
              shadowedBy: null,
            },
          ]
        : [],
    } as T
  }
  try {
    input(textarea, '#')
    await new Promise((done) => setTimeout(done, 0))
    input(textarea, '')
    installed = true
    input(textarea, '#')
    await new Promise((done) => setTimeout(done, 0))
    expect(host.textContent).toContain('demo')
    resolveStale?.({ dirs: [], skills: [] })
    await new Promise((done) => setTimeout(done, 0))
    expect(host.textContent).toContain('demo')
    installed = false
    store.invalidateExtensions()
    await new Promise((done) => setTimeout(done, 0))
    expect(host.querySelector('[role="listbox"]')?.textContent).not.toContain('demo')
    expect(requests).toBe(3)
  } finally {
    store.client.api = api
    dispose()
  }
})

test('补全菜单的定位基准不受运行位置行影响，选择候选不提交', async () => {
  const { createSignal } = await import('solid-js')
  const [empty, setEmpty] = createSignal(true)
  const { dispose, host, textarea } = await mountComposer(false, empty)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
  document.head.append(style)
  try {
    const form = host.querySelector('form')!
    let submitted = false
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      submitted = true
    })
    for (const isEmpty of [true, false, true]) {
      setEmpty(isEmpty)
      input(textarea, '/')
      const menu = host.querySelector<HTMLElement>('[role="listbox"]')!
      expect(menu).not.toBeNull()
      expect(host.querySelector('.run-context') !== null).toBe(isEmpty)
      expect(window.getComputedStyle(menu).position).toBe('absolute')
      let anchor = menu.parentElement
      while (anchor) {
        const position = window.getComputedStyle(anchor).position
        if (position && position !== 'static') break
        anchor = anchor.parentElement
      }
      expect(anchor).toBe(form)
      const goal = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
        (option) => option.querySelector('code')?.textContent === '/goal',
      )!
      expect(goal.type).toBe('button')
      click(goal)
      expect(textarea.value).toBe('/goal ')
      expect(submitted).toBe(false)
    }
  } finally {
    style.remove()
    dispose()
  }
})

/** 原始失败形状：在补全菜单中选中 /new 即新建会话，用户无法先写下新会话要做的事。 */
test('选中 /new 只填入命令；写下要求后提交，新建会话并把要求作为第一条消息发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_slash_from',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_slash_from', provider: 'test', model: 'test-model' }] as never,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const mountedApi = store.client.api
  const created: string[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/conversations' && init?.method === 'POST') {
      created.push(path)
      return {
        conversation: {
          id: 'cv_slash_opened',
          workspaceId: store.workspace()?.id,
          provider: 'test',
          model: 'test-model',
        },
      } as T
    }
    if (path === '/api/models') return mountedApi.call(store.client, path, init) as Promise<T>
    // 切换到新会话后读取其内容的请求不在本用例的范围内：直接失败，由切换会话的处理记录为该会话的错误。
    throw new Error(`本用例未提供 ${path}`)
  }
  const beforeSend = store.client.send
  const commands: { type: string; conversationId?: string; content?: string }[] = []
  store.client.send = (command) => {
    commands.push(command as (typeof commands)[number])
    return true
  }
  try {
    input(textarea, '/')
    const option = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]'),
    ).find((item) => item.querySelector('code')?.textContent === '/new')!
    click(option)
    expect(textarea.value).toBe('/new ')
    await new Promise((done) => setTimeout(done, 0))
    expect(created).toEqual([])

    input(textarea, '/new 排查登录超时')
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    await until(() => commands.some((c) => c.type === 'message.send'), '新会话的第一条消息')
    expect(created).toHaveLength(1)
    expect(commands.filter((c) => c.type === 'message.send')).toEqual([
      expect.objectContaining({ conversationId: 'cv_slash_opened', content: '排查登录超时' }),
    ])
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('平板上模型菜单和上下文详情对齐各自按钮，手机上仅移回超出工具栏的部分', async () => {
  const { host, dispose } = await mountComposer(false)
  const store = await import('../lib/store/index.ts')
  const { happyDOM } = window as unknown as import('happy-dom').Window
  const originalWidth = window.innerWidth
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
  const bounds = spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.matches('.composer-bar')) return new DOMRect(13, 300, window.innerWidth - 26, 38)
    if (this.matches('.model-picker')) return new DOMRect(138, 306, 123, 21)
    if (this.matches('.ctx-wrap')) return new DOMRect(77, 306, 61, 21)
    if (this.matches('.model-menu')) return new DOMRect(138, 214, 212, 86)
    if (this.matches('.ctx-pop')) return new DOMRect(77, -12, 240, 312)
    return new DOMRect()
  })
  try {
    store.setState('context', {
      tokens: 0,
      limit: 1000,
      percent: 0,
      compactAt: 800,
      breakdown: emptyBreakdown(),
      omitted: emptyOmitted(),
    })
    for (const width of [711, 320]) {
      happyDOM.setViewport({ width })
      document.head.append(style)
      for (const [anchor, panel, shift] of [
        ['.model-picker', '.model-menu', -43],
        ['.ctx-wrap', '.ctx-pop', -10],
      ] as const) {
        const wrapper = host.querySelector<HTMLElement>(anchor)!
        expect(getComputedStyle(wrapper).position).toBe('relative')
        const trigger = wrapper.querySelector('button')!
        click(trigger)
        const popup = wrapper.querySelector<HTMLElement>(panel)!
        expect(popup.style.left).toBe(width === 711 ? '0px' : `${shift}px`)
        if (panel === '.ctx-pop') expect(popup.style.getPropertyValue('--popup-room')).toBe('292px')
        click(trigger)
        expect(wrapper.querySelector(panel)).toBeNull()
      }
      style.remove()
    }
  } finally {
    bounds.mockRestore()
    style.remove()
    happyDOM.setViewport({ width: originalWidth })
    dispose()
  }
})

describe('放大面板中的输入区', () => {
  test('上下文详情不显示计量来源字段', async () => {
    const { dispose, host } = await mountComposer(false)
    try {
      const store = await import('../lib/store/index.ts')
      store.setState('context', {
        tokens: 32_000,
        limit: 200_000,
        percent: 16,
        compactAt: 160_000,
        breakdown: {
          systemPrompt: 1000,
          systemTools: 1000,
          mcpTools: 0,
          memory: 0,
          skills: 0,
          workspaceState: 0,
          historyMessages: 30_000,
          summary: 0,
          executionRecords: 0,
          intermediateContent: 0,
        },
        omitted: { historyOriginal: 0, intermediateOriginal: 0 },
      })
      click(host.querySelector('.ctx-meter') as HTMLButtonElement)

      const dialog = host.querySelector('[aria-label="上下文占用明细"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).not.toContain('真值投影')
      expect(dialog?.textContent).not.toContain('真值校准')
      expect(dialog?.textContent).not.toContain('实际统计')
      expect(dialog?.textContent).not.toContain('估算统计')
      expect(dialog?.querySelector('.ctx-source')).toBeNull()
    } finally {
      dispose()
    }
  })

  /** 原始失败形状：会话绑定的接口已从配置中删除，读数整体消失，没有任何说明。 */
  test('上下文占用读取失败时读数显示 N/A，悬停提示为服务端原因', async () => {
    const { dispose, host } = await mountComposer(false)
    const store = await import('../lib/store/index.ts')
    try {
      store.setState('context', null)
      store.setState('contextError', '会话绑定的接口或模型已不在配置中')
      const meter = host.querySelector('.ctx-meter')!
      expect(meter.textContent).toBe('N/A')
      expect(meter.getAttribute('data-tip')).toBe('会话绑定的接口或模型已不在配置中')
    } finally {
      store.setState('contextError', null)
      dispose()
    }
  })

  test('空输入默认收起，悬浮时立即展开，离开后延迟收起', async () => {
    const { dispose, reveal, wrap } = await mountComposer()
    try {
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(reveal.getAttribute('aria-expanded')).toBe('false')

      pointer(wrap, 'pointerenter')
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(reveal.getAttribute('aria-expanded')).toBe('true')

      pointer(wrap, 'pointerleave')
      await until(() => !wrap.classList.contains('panel-dock-open'), '鼠标离开后输入区收起')
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
    } finally {
      dispose()
    }
  })

  test('点击触发条后聚焦；已有草稿时鼠标离开仍保持展开', async () => {
    const { dispose, reveal, textarea, wrap } = await mountComposer()
    try {
      const nativeFocus = textarea.focus.bind(textarea)
      let focusCalls = 0
      textarea.focus = (options?: FocusOptions) => {
        focusCalls += 1
        nativeFocus(options)
      }
      click(reveal)
      expect(focusCalls).toBe(1)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)

      input(textarea, '还没发送的草稿')
      // 收起的延迟由模拟计时器推进。失焦在微任务中处理：先让出一轮事件循环使其完成，
      // 再推进超过延迟，收起的判定随之执行。
      jest.useFakeTimers()
      textarea.blur()
      pointer(wrap, 'pointerleave')
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(200)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(reveal.getAttribute('aria-expanded')).toBe('true')
    } finally {
      dispose()
      jest.useRealTimers()
    }
  })

  /**
   * 原始失败形状：面板放大且显示内置浏览器页时，展开的输入区绘制在原生子视图的矩形内，被网页遮挡，
   * 正在输入的内容不可见。
   */
  test('悬停或聚焦而展开时按浮层计数；鼠标离开且失焦后只因草稿保持展开时不计数', async () => {
    const store = await import('../lib/store/index.ts')
    const { dispose, reveal, textarea, wrap } = await mountComposer()
    try {
      expect(store.overlayOpen()).toBe(false)
      pointer(wrap, 'pointerenter')
      expect(store.overlayOpen()).toBe(true)

      click(reveal)
      input(textarea, '还没发送的草稿')
      jest.useFakeTimers()
      textarea.blur()
      pointer(wrap, 'pointerleave')
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(200)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(store.overlayOpen()).toBe(false)
    } finally {
      dispose()
      jest.useRealTimers()
    }
    expect(store.overlayOpen()).toBe(false)
  })

  /** 原始失败形状：整页刷新后未发送的草稿与附件丢失。刷新以 `flushSession` 后重新挂载模拟。 */
  test('未发送的草稿与附件在刷新后恢复', async () => {
    const { flushSession } = await import('../lib/session.ts')
    const store = await import('../lib/store/index.ts')
    store.setState('activeConversation', 'cv_refresh_draft')
    const first = await mountComposer(false)
    const beforeApi = store.client.api
    store.client.api = async <T,>() =>
      ({
        attachment: { type: 'file', name: 'a.txt', mime: 'text/plain', size: 1, path: 'C:/a.txt' },
      }) as T
    input(first.textarea, '刷新前的草稿')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [new File(['a'], 'a.txt', { type: 'text/plain' })] },
    })
    first.textarea.dispatchEvent(paste)
    await new Promise((resolve) => setTimeout(resolve, 0))
    store.client.api = beforeApi
    first.dispose()
    flushSession()
    const second = await mountComposer(false)
    try {
      expect(second.textarea.value).toBe('刷新前的草稿')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
      store.setState('activeConversation', 'cv_refresh_other')
      expect(second.textarea.value).toBe('')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).toBeNull()
      store.setState('activeConversation', 'cv_refresh_draft')
      expect(second.textarea.value).toBe('刷新前的草稿')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
    } finally {
      second.dispose()
      store.setState('activeConversation', null)
    }
  })

  test('普通输入区不预先启用悬浮状态；放大后首帧直接收起，再启用过渡', async () => {
    const { dispose, reveal, wrap } = await mountComposer(false)
    try {
      pointer(wrap, 'pointerenter')
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(reveal.getAttribute('aria-expanded')).toBe('false')

      const store = await import('../lib/store/index.ts')
      store.setPanelMaximized(true)
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(wrap.classList.contains('panel-dock-ready')).toBe(false)

      await until(() => wrap.classList.contains('panel-dock-ready'), '放大后启用过渡')
      expect(wrap.classList.contains('panel-dock-ready')).toBe(true)
    } finally {
      dispose()
    }
  })
})

/**
 * 主按钮的判据是忙态，而忙态包含运行中的子 agent。本轮收尾之后仍有子 agent 在运行时，
 * 该按钮必须仍是停止，否则界面上没有其他入口能停止它们。
 */
describe('仅子 agent 运行中时主按钮仍是停止', () => {
  test('收尾条已位于会话流末尾且输入为空时，按钮是停止', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: 'cv_subagent_only',
      busyConversations: ['cv_subagent_only'],
      lastRunId: 'rn_1',
      followUps: [{ id: 'q_1', content: '顺带看看日志', steer: false }],
    })
    store.openView('cv_subagent_only')
    store.setState('views', 'cv_subagent_only', 'transcript', [
      {
        id: 'run_rn_1',
        kind: 'run',
        text: '',
        run: {
          runId: 'rn_1',
          stopReason: 'completed',
          usage: null,
          startedAt: 1,
          endedAt: 2,
          errorMessage: null,
        },
      },
    ] as never)

    const { dispose, host } = await mountComposer(false)
    try {
      expect(store.runClosed()).toBe(true)
      expect(store.isRunning()).toBe(true)
      expect(host.querySelector('.send-btn')?.getAttribute('aria-label')).toBe('停止')
      // 队列卡片上的按钮与 `sendMessage` 使用同一判据：没有运行中的 run 时显示「发送」；
      // 两处分别判定时，卡片上显示「加入队列」而服务端已立即启动一轮。
      expect(host.querySelector('.followup-act')?.textContent).toBe('发送')
    } finally {
      dispose()
      store.dropView('cv_subagent_only')
      store.setState({
        activeConversation: null,
        busyConversations: [],
        lastRunId: null,
        followUps: [],
      })
    }
  })
})

describe('视频附件', () => {
  /**
   * 要防止的形状：模型不接受原生视频时一律拦截，而后端对这种情况会把视频替换为一行说明，
   * 由模型调用 read_file 抽取关键帧读取。模型接受图片时照常发送，图片与视频都不接受时才拦截。
   */
  test('模型接受图片时可发送视频；图片与视频都不接受时拦截并保留附件', async () => {
    const store = await import('../lib/store/index.ts')
    const settings = await import('../lib/store/settings.ts')
    const conversationsBefore = [...store.state.conversations]
    const row = (id: string, vision: boolean) => ({
      id,
      label: id,
      chatToolSchema: 'native',
      effortLevels: [],
      effort: null,
      currency: 'USD',
      vision,
      video: false,
      known: true,
    })
    const beforeApi = store.client.api
    store.client.api = async <T,>(path: string) =>
      (path === '/api/models'
        ? {
            providers: [{ name: 'p', models: [row('frames', true), row('text', false)] }],
            media: [],
            mediaLibrary: [],
            library: [],
          }
        : {
            attachment: {
              type: 'video',
              name: 'a.mp4',
              mime: 'video/mp4',
              size: 1,
              path: 'C:/a.mp4',
            },
          }) as T
    await settings.reloadModelCatalog()
    store.setState({
      activeConversation: 'cv_video',
      busyConversations: [],
      followUps: [],
      conversations: [
        { id: 'cv_video', provider: 'p', model: 'frames' },
        { id: 'cv_video_text', provider: 'p', model: 'text' },
      ] as never,
    })
    const { dispose, host, textarea } = await mountComposer(false)
    const beforeSend = store.client.send
    const commands: { type: string; attachments?: unknown[] }[] = []
    store.client.send = (command) => {
      commands.push(command as never)
      return true
    }
    const attachVideo = async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: { files: [new File(['v'], 'a.mp4', { type: 'video/mp4' })] },
      })
      textarea.dispatchEvent(paste)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    try {
      await attachVideo()
      input(textarea, '这是录制好的视频')
      click(host.querySelector('.send-btn') as HTMLButtonElement)
      expect(commands.filter((c) => c.type === 'message.send')).toHaveLength(1)
      expect(commands[0]?.attachments).toHaveLength(1)
      expect(store.state.notice).toBeNull()

      store.setState('activeConversation', 'cv_video_text')
      await attachVideo()
      input(textarea, '这是录制好的视频')
      click(host.querySelector('.send-btn') as HTMLButtonElement)
      expect(commands.filter((c) => c.type === 'message.send')).toHaveLength(1)
      expect(store.state.notice?.reason).toBe('model_without_video')
      expect(host.querySelector('[aria-label="移除 a.mp4"]')).not.toBeNull()
    } finally {
      store.client.send = beforeSend
      store.client.api = beforeApi
      dispose()
      await settings.reloadModelCatalog().catch(() => {})
      store.setState({
        activeConversation: null,
        busyConversations: [],
        followUps: [],
        notice: null,
        conversations: conversationsBefore,
      })
    }
  })
})
