/** 覆盖安卓主页面原生语音事件、普通会话投递、原草稿保护、接管及迟到回调。 */
import { afterAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  HOME,
  installPage,
  uninstallPage,
} from '../../lib/devices/page.test-helper.ts'
import { voiceEvent } from './events.ts'

type Command = { op: string; session: string; text?: string; utterance?: string }
const commands: Command[] = []
const sends: unknown[] = []
let claim: () => Promise<boolean> = async () => true
let supported = true
installPage(`${HOME}/?android=1`, {
  globals: {
    __QYWORK_ANDROID__: true,
    __QYWORK_VOICE__: async (cmd: Command) => {
      commands.push(cmd)
      if (cmd.op === 'capabilities') return { dictation: supported, call: supported, screen: true }
      if (cmd.op === 'claim') return claim()
      return true
    },
  },
})
afterAll(uninstallPage)

async function mount(vision = false) {
  const { render, delegateEvents } = await import('solid-js/web')
  const { Composer } = await import('../Composer.tsx')
  const store = await import('../../lib/store/index.ts')
  const drafts = await import('../../lib/store/drafts.ts')
  const oldSend = store.client.send
  const oldApi = store.client.api
  store.client.send = (cmd) => {
    sends.push(cmd)
    return true
  }
  let account: object = {
    state: 'signed_in',
    accountId: 'first',
    deviceId: 'phone',
    email: 'same@example.com',
  }
  store.client.api = async <T,>(path: string) =>
    (path === '/api/cloud/state'
      ? account
      : {
          providers: vision
            ? [{ name: 'demo', models: [{ id: 'm', label: '测试模型', vision: true }] }]
            : [],
          library: [],
          media: [],
          roles: [],
          tools: [],
        }) as T
  const { refreshCloudState } = await import('../../lib/store/cloud.ts')
  await refreshCloudState()
  const { reloadModelCatalog } = await import('../../lib/store/settings.ts')
  await reloadModelCatalog()
  commands.length = sends.length = 0
  claim = async () => true
  store.setWorkspace({ id: 'a', root: '/private/a', name: '甲' })
  store.setState({
    connection: 'ready',
    capabilities: capabilitiesFor('android'),
    activeConversation: 'cv_a',
    conversations: ['cv_a', 'cv_b'].map((id) => ({
      id,
      workspaceId: 'a',
      title: id,
      provider: 'demo',
      model: 'm',
      parentConversationId: null,
      source: null,
    })) as never,
    followUps: [],
    busyConversations: [],
  })
  delegateEvents(['click', 'input'])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Composer empty={false} />, host)
  drafts.updateDraft('cv_a', () => ({ text: '原草稿', attachments: [] }))
  const button = (name: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  await Bun.sleep(0)
  const start = (name: string) => {
    const b = button(name)
    expect(b).not.toBeNull()
    b!.click()
    const session = commands.findLast((c) => c.op === 'start')!.session
    const emit = (kind: string, text = '', utterance = 'u1') =>
      window.dispatchEvent(
        new CustomEvent('qywork-voice', { detail: { kind, session, text, utterance } }),
      )
    emit('ready')
    return emit
  }
  return {
    store,
    drafts,
    identity: async (accountId?: string, email = 'same@example.com') => {
      account = { state: 'signed_in', accountId, deviceId: 'phone', email }
      await refreshCloudState()
    },
    start,
    button,
    host,
    cleanup: () => {
      dispose()
      host.remove()
      store.client.send = oldSend
      store.client.api = oldApi
      sessionStorage.clear()
    },
  }
}

test('临时语句不提交，最终语句只向原会话发送一次，播报只取同一请求的公开答复', async () => {
  const p = await mount()
  try {
    const emit = p.start('通话')
    emit('partial', '先发')
    expect(sends).toHaveLength(0)
    expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
    emit('final', '不要发')
    emit('final', '不要发')
    await until(() => sends.length > 0, '提交最终语句')
    expect(sends).toEqual([
      expect.objectContaining({
        type: 'message.send',
        conversationId: 'cv_a',
        content: '不要发',
        clientRequestId: 'u1',
      }),
    ])
    expect(commands.filter((c) => c.op === 'claim')).toEqual([
      expect.objectContaining({ utterance: 'u1', text: '不要发' }),
    ])
    expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
    let seq = 0
    const event = (type: string, fields: object = {}, conversationId = 'cv_a') =>
      voiceEvent({
        seq: ++seq,
        conversationId,
        event: { type, runId: 'r', conversationId, ...fields },
      } as never)
    event('run.started', { clientRequestId: 'u1' })
    event('thinking.delta', { delta: '不可播报' })
    event('text.delta', { delta: '其他会话' }, 'cv_b')
    event('text.delta', { stepId: 's', delta: '已' })
    event('text.delta', { stepId: 's', delta: '保留' })
    event('run.finished', { status: 'done' })
    event('run.finished', { status: 'done' })
    expect(commands.filter((c) => c.op === 'speak')).toEqual([
      expect.objectContaining({ text: '已保留', utterance: 'u1' }),
    ])
    emit('ended')
    emit('final', '迟到', 'u2')
    await Bun.sleep(0)
    expect(sends).toHaveLength(1)
  } finally {
    p.cleanup()
  }
})

test('接管、切换会话和失联使未领取的发送许可失效，不发送中断任务命令', async () => {
  for (const mode of ['ended', 'handoff', 'switch', 'offline', 'model', 'project', 'hidden']) {
    const p = await mount()
    try {
      const promise = Promise.withResolvers<boolean>()
      claim = () => promise.promise
      const emit = p.start('通话')
      emit('final', '旧内容')
      if (mode === 'ended' || mode === 'handoff') emit(mode)
      if (mode === 'project') p.store.setWorkspace({ id: 'b', root: '/private/b', name: '甲' })
      if (mode === 'model') p.store.setState('conversations', 0, 'model', 'other')
      if (mode === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true })
        document.dispatchEvent(new Event('visibilitychange'))
        Reflect.deleteProperty(document, 'hidden')
      }
      if (mode === 'switch') p.store.setState('activeConversation', 'cv_b')
      if (mode === 'offline') p.store.setState('connection', 'offline')
      promise.resolve(true)
      await Bun.sleep(0)
      expect(sends).toEqual([])
      expect(commands.some((c) => c.op === 'abort')).toBe(mode !== 'ended' && mode !== 'handoff')
      expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
    } finally {
      p.cleanup()
    }
  }
})

test('原生听写保留尾句，不覆盖后续人工编辑；未知视觉能力不提供共享入口', async () => {
  const p = await mount()
  try {
    expect(p.button('共享画面')).toBeNull()
    const emit = p.start('语音输入')
    emit('partial', '临时')
    p.button('停止语音输入')!.click()
    expect(commands.at(-1)?.op).toBe('stop')
    emit('final', '定稿')
    emit('ended')
    expect(p.drafts.draftOf('cv_a').text).toBe('原草稿定稿')
    const another = p.start('语音输入')
    another('partial', '片段')
    p.drafts.updateDraft('cv_a', () => ({ text: '手动修订', attachments: [] }))
    another('final', '迟到')
    expect(p.drafts.draftOf('cv_a').text).toBe('手动修订')
    expect(sends).toEqual([])
  } finally {
    p.cleanup()
  }
})

test('静音、插话和拒绝阻止迟到的播报，静音期间没有发送', async () => {
  const p = await mount()
  try {
    const emit = p.start('通话')
    emit('muted', 'true')
    emit('final', '静音时的回调')
    expect(sends).toHaveLength(0)
    emit('muted', 'false')
    emit('final', '检查进度', 'u2')
    await until(() => sends.length === 1, '通话提交')
    emit('barge')
    for (const [seq, event] of [
      { type: 'run.started', conversationId: 'cv_a', clientRequestId: 'u2' },
      { type: 'text.delta', stepId: 's', delta: '迟到答复' },
      { type: 'run.finished', status: 'done' },
    ].entries()) {
      voiceEvent({ seq, conversationId: 'cv_a', event: { ...event, runId: 'r' } } as never)
    }
    expect(commands.some((c) => c.op === 'speak')).toBe(false)
    claim = async () => false
    emit('final', '无授权', 'u3')
    await Bun.sleep(0)
    expect(sends.length).toBe(1)
  } finally {
    p.cleanup()
  }
})

test('拒绝录音、系统中断和接管后不保留临时听写，旧结果不能覆盖草稿或重开录音', async () => {
  const p = await mount()
  try {
    const emit = p.start('语音输入')
    emit('partial', '未完成的内容')
    emit('error', '音频已中断')
    emit('final', '迟到')
    expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
    p.button('语音输入')!.click()
    const session = commands.at(-1)!.session
    for (const kind of ['error', 'ready', 'final'])
      window.dispatchEvent(
        new CustomEvent('qywork-voice', { detail: { session, kind, text: '麦克风不可用' } }),
      )
    expect(commands.filter((c) => c.op === 'start')).toHaveLength(2)
    expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
    expect(sends).toEqual([])
  } finally {
    p.cleanup()
  }
})

test('页面隐藏期间到达的开麦通知不能让原通话恢复后继续发送', async () => {
  const p = await mount()
  try {
    p.button('通话')!.click()
    const session = commands.at(-1)!.session
    const emit = (kind: string) =>
      window.dispatchEvent(
        new CustomEvent('qywork-voice', {
          detail: { session, kind, text: '旧内容', utterance: 'late' },
        }),
      )
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    emit('ready')
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    emit('final')
    await Bun.sleep(0)
    expect(sends).toEqual([])
    expect(commands.filter((c) => c.op === 'abort')).toEqual([{ op: 'abort', session }])
  } finally {
    Reflect.deleteProperty(document, 'hidden')
    p.cleanup()
  }
})

test('通话中插话撤销尚未提交的旧句许可，下一句独立提交', async () => {
  const p = await mount()
  try {
    const gate = Promise.withResolvers<boolean>()
    claim = () => gate.promise
    const emit = p.start('通话')
    emit('final', '未提交')
    emit('barge')
    gate.resolve(true)
    await Bun.sleep(0)
    expect(sends).toEqual([])
    emit('final', '新句', 'u2')
    await until(() => sends.length === 1, '新句提交')
    expect(sends).toEqual([
      expect.objectContaining({ type: 'message.send', content: '新句', clientRequestId: 'u2' }),
    ])
  } finally {
    p.cleanup()
  }
})

test('系统选择器拒绝、原会话切换或页面失效后，迟到的画面不进预览和草稿', async () => {
  const p = await mount(true)
  const shot = () => {
    p.button('共享画面')!.click()
    const open = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
      (b) => b.textContent === '选择共享范围',
    )!
    open.click()
    const session = commands.at(-1)!.session
    expect(commands.at(-1)?.op).toBe('screen')
    return {
      session,
      emit: (kind: string) =>
        window.dispatchEvent(
          new CustomEvent('qywork-voice', {
            detail: { kind, session, text: kind === 'frame' ? 'AQ==' : '' },
          }),
        ),
    }
  }
  try {
    const denied = shot()
    denied.emit('screenEnded')
    const second = shot()
    denied.emit('frame')
    expect(document.querySelector('dialog')).toBeNull()
    p.store.setState('activeConversation', 'cv_b')
    p.store.setState('activeConversation', 'cv_a')
    second.emit('frame')
    await until(() => p.button('共享画面') !== null, '新页面完成原生能力探测')
    const third = shot()
    window.dispatchEvent(new Event('pagehide'))
    third.emit('frame')
    expect(commands.filter((c) => c.op === 'endScreen').map((c) => c.session)).toEqual([
      second.session,
      third.session,
    ])
    expect(document.querySelector('dialog')).toBeNull()
    expect(sends).toEqual([])
    expect(p.drafts.draftOf('cv_a').attachments).toEqual([])
  } finally {
    p.cleanup()
  }
})

test('同邮箱的另一账号不能沿用通话、共享或待领取的原生权限', async () => {
  const p = await mount(true)
  try {
    const pending = Promise.withResolvers<boolean>()
    claim = () => pending.promise
    const emit = p.start('通话')
    emit('final', '上一账号')
    await p.identity('second')
    pending.resolve(true)
    await Bun.sleep(0)
    expect(sends).toEqual([])
    expect(commands.at(-1)?.op).toBe('abort')
    p.button('共享画面')!.click()
    await p.identity('second', 'renamed@example.com')
    expect(document.querySelector('dialog') !== null).toBe(true)
    await p.identity()
    expect(document.querySelector('dialog') === null).toBe(true)
    expect(p.button('通话') === null).toBe(true)
    expect(p.button('共享画面') === null).toBe(true)
  } finally {
    p.cleanup()
  }
})

test('手动提交会打断通话播报并撤销待提交的旧语句，但不结束通话或停止任务', async () => {
  const p = await mount()
  try {
    const pending = Promise.withResolvers<boolean>()
    claim = () => pending.promise
    const emit = p.start('通话')
    emit('final', '旧语句')
    p.host
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    pending.resolve(true)
    await Bun.sleep(0)
    expect(sends).toEqual([expect.objectContaining({ type: 'message.send', content: '原草稿' })])
    expect(commands.map((c) => c.op)).toContain('interrupt')
    expect(commands.map((c) => c.op)).not.toContain('abort')
    emit('final', '新语句', 'u2')
    await until(() => sends.length === 2, '提交下一句')
    expect(sends[1]).toMatchObject({ type: 'message.send', content: '新语句' })
  } finally {
    p.cleanup()
  }
})

for (const switched of [false, true]) {
  test(`原生取帧先预览再上传，${switched ? '中途切换账号后不自动附图' : '仅将确认后的图片附给下一句'}`, async () => {
    const p = await mount(true)
    const original = {
      decode: globalThis.createImageBitmap,
      context: HTMLCanvasElement.prototype.getContext,
      blob: HTMLCanvasElement.prototype.toBlob,
      url: URL.createObjectURL,
    }
    const api = p.store.client.api
    const uploaded: File[] = []
    const gate = Promise.withResolvers<void>()
    p.store.client.api = async <T,>(path: string, init?: RequestInit) => {
      if (!path.startsWith('/api/attachments?'))
        return api.call(p.store.client, path, init) as Promise<T>
      const uri = new URL(path, HOME)
      const file = init?.body as File
      expect(uri.searchParams.get('ws')).toBe('a')
      expect(uri.searchParams.get('conversation')).toBe('cv_a')
      uploaded.push(file)
      await gate.promise
      return {
        attachment: {
          name: file.name,
          size: file.size,
          type: 'image',
          mime: 'image/png',
          path: 'attachments/cv_a/frame.png',
        },
      } as T
    }
    Object.assign(globalThis, {
      createImageBitmap: async () => ({ width: 30, height: 10, close: () => {} }),
    })
    Object.assign(HTMLCanvasElement.prototype, {
      getContext: () => ({ drawImage: () => {}, clearRect: () => {}, fillRect: () => {} }),
      toBlob: (cb: BlobCallback) => cb(new Blob(['approved'])),
    })
    URL.createObjectURL = () => 'blob:approved'
    const action = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
        (b) => b.textContent === label,
      )
    try {
      p.button('共享画面')!.click()
      action('选择共享范围')!.click()
      const capture = commands.at(-1)!
      expect(capture.op).toBe('screen')
      for (const kind of ['frame', 'screenEnded'])
        window.dispatchEvent(
          new CustomEvent('qywork-voice', {
            detail: { kind, session: capture.session, text: kind === 'frame' ? 'AQ==' : '' },
          }),
        )
      await until(() => !!action('上传供下句使用'), '确认裁剪范围')
      expect(document.querySelector('dialog')?.textContent).toContain('测试模型')
      expect(uploaded).toEqual([])
      action('上传供下句使用')!.click()
      await until(() => uploaded.length === 1, '确认后上传')
      expect(await uploaded[0]!.text()).toBe('approved')
      if (switched) {
        await p.identity('second')
        await p.identity('first')
      }
      gate.resolve()
      await until(() => p.drafts.draftOf('cv_a').attachments.length === 1, '附件进入原会话')
      await Bun.sleep(0)
      const emit = p.start('通话')
      emit('final', '查看')
      await until(() => sends.length === 1, '发送语句')
      const sent = sends[0] as { attachments?: { path: string }[] }
      expect(sent.attachments?.map((a) => a.path)).toEqual(
        switched ? undefined : ['attachments/cv_a/frame.png'],
      )
      expect(p.drafts.draftOf('cv_a').text).toBe('原草稿')
      expect(p.drafts.draftOf('cv_a').attachments.length).toBe(switched ? 1 : 0)
      emit('final', '下一句', 'u2')
      await until(() => sends.length === 2, '再次发送')
      expect(sends[1]).not.toHaveProperty('attachments')
    } finally {
      gate.resolve()
      p.cleanup()
      Object.assign(globalThis, { createImageBitmap: original.decode })
      Object.assign(HTMLCanvasElement.prototype, {
        getContext: original.context,
        toBlob: original.blob,
      })
      URL.createObjectURL = original.url
    }
  })
}

test('缺少端侧资源时不提供听写或通话', async () => {
  supported = false
  const p = await mount()
  try {
    expect(p.button('语音输入')).toBeNull()
    expect(p.button('通话')).toBeNull()
    expect(commands.some((c) => c.op === 'start')).toBe(false)
  } finally {
    supported = true
    p.cleanup()
  }
})
