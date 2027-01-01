/** 覆盖 mobile/api.ts 的本机用户边界，使用隔离的项目与会话记录。 */
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConversation, Store, upsertWorkspace } from '@qywork/store'
import type { ApiRequestDeps } from '../../api/types.ts'
import { handleMobileBrowserApi } from './api.ts'
import { androidFiles } from './files.ts'
import { createMobileBrowser, type MobileCommand } from './port.ts'

test('本机接管按会话所属项目发送，不向远端或其他会话开放页面操作或脚本', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-api-'))
  const store = new Store({ path: join(root, 'store.sqlite3') })
  try {
    const workspaceId = upsertWorkspace(store, root, 'A').id
    const conversationId = createConversation(store, {
      workspaceId,
      provider: 'demo',
      model: 'm',
      title: '浏览器',
    }).id
    const calls: MobileCommand[] = []
    const mobile = createMobileBrowser(
      async (c) => {
        calls.push(c)
        return {
          ok: true,
          requestId: c.requestId,
          data: c.op === 'ready' ? { ready: true, isolated: true, epoch: 'E' } : {},
        }
      },
      androidFiles(root),
      () => false,
    )
    const url = new URL(`http://localhost/api/browser/show?ws=${workspaceId}`)
    const run = async (body: object, remoteClient = false, ws: string = workspaceId) => {
      const req = new Request(url.href, { method: 'POST', body: JSON.stringify(body) })
      return (
        await handleMobileBrowserApi(
          url,
          req,
          { store, remoteClient, workspaceId: ws } as ApiRequestDeps,
          mobile,
        )
      )?.status
    }
    expect(await run({ conversationId }, true)).toBe(403)
    expect(await run({ conversationId }, false, 'other')).toBe(400)
    expect(await run({ conversationId, script: '1' })).toBe(400)
    expect(calls).toEqual([])
    expect(await run({ conversationId, tabId: 't1' })).toBe(200)
    expect(calls.at(-1)).toMatchObject({ op: 'show', workspaceId, conversationId, tabId: 't1' })
    expect(mobile.available()).toBe(false)
    expect(await run({ conversationId, url: 'file:///private' })).toBe(409)
    expect(calls.filter((c) => c.op === 'show')).toHaveLength(1)
  } finally {
    store.close()
  }
})
