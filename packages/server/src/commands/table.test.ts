/**
 * 覆盖范围：`commands.ts` 的 `handleCommand` 按 `commands/table.ts` 的总表分派时，协议外的指令类型
 * （含 `constructor` 等对象原型上的键与缺少类型）一律以 `unknown_command` 回执。覆盖 `commands/conversation.ts` 的执行端权限判定。
 */

import { expect, test } from 'bun:test'
import { createConversation, getConversation, Store, upsertWorkspace } from '@qywork/store'
import { handleCommand } from '../commands.ts'

function socket() {
  const sent: unknown[] = []
  return {
    sent,
    ws: {
      data: { authed: true, id: 'c1', origin: 'cli' },
      send: (raw: string) => sent.push(JSON.parse(raw)),
    } as never,
  }
}

/** 类型来自网络：按普通对象取值时，原型上的键会取到对象自带的成员，指令没有回执。 */
test('协议外的指令类型以 unknown_command 回执，原型上的键与缺少类型同样如此', async () => {
  for (const [cmd, command] of [
    [{ type: 'no.such' }, 'no.such'],
    [{ type: 'constructor' }, 'constructor'],
    [{ type: 'toString' }, 'toString'],
    [{ type: '__proto__' }, '__proto__'],
    [{}, '(missing)'],
  ] as const) {
    const sock = socket()
    await handleCommand(cmd as never, { ws: sock.ws, runs: { updating: false } } as never)
    expect(sock.sent).toEqual([
      {
        type: 'command.rejected',
        command,
        reason: 'unknown_command',
        message: '服务端无法识别该指令',
      },
    ])
  }
})

test('会话权限以执行端为准：安卓拒绝完全访问，已授权的网页可切换电脑会话权限', async () => {
  const platform = process.platform
  const store = new Store({ path: ':memory:' })
  const workspace = upsertWorkspace(store, '/example', '测试')
  const cv = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'test',
    model: 'm',
    mode: 'auto',
  })
  const events: unknown[] = []
  const sent: unknown[] = []
  const ws = {
    data: { authed: true, id: 'c1', origin: 'external', remoteClient: true },
    send: (raw: string) => sent.push(JSON.parse(raw)),
  }
  const setMode = (mode: 'full' | 'auto') =>
    handleCommand({ type: 'conversation.setMode', conversationId: cv.id, mode }, {
      store,
      ws,
      runs: {},
      bus: { publish: (ev: unknown) => events.push(ev) },
    } as never)
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    for (const remoteClient of [false, true]) {
      ws.data.remoteClient = remoteClient
      await setMode('full')
      expect(sent.pop()).toMatchObject({
        type: 'command.rejected',
        command: 'conversation.setMode',
        reason: 'invalid_payload',
      })
      expect(getConversation(store, cv.id)?.mode).toBe('auto')
      expect(events).toEqual([])
    }
    Object.defineProperty(process, 'platform', { value: 'linux' })
    for (const mode of ['full', 'auto'] as const) {
      await setMode(mode)
      expect(getConversation(store, cv.id)?.mode).toBe(mode)
      expect(events.pop()).toMatchObject({
        type: 'conversation.updated',
        conversationId: cv.id,
        mode,
      })
    }
    expect(sent).toEqual([])
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
    store.close()
  }
})
