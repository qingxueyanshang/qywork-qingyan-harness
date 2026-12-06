/** 覆盖附件正在复制时子 agent 开始执行：尚未发布的分支及其上传文件均不得保留。 */
import { expect, test } from 'bun:test'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  appendMessage,
  ContentStore,
  createConversation,
  listConversations,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { attachmentsDirOf } from '../api/attachments.ts'
import { SubagentRegistry } from '../subagents.ts'
import { forkWithAttachments } from './fork.ts'

test('准备附件期间派发子 agent 时放弃整个分支，停止并收尾后可重新创建', async () => {
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  try {
    const ws = upsertWorkspace(store, '/workspace/palette', 'palette')
    const origin = createConversation(store, {
      workspaceId: ws.id,
      model: 'model',
      provider: 'test',
    })
    const dir = attachmentsDirOf(origin.id)
    const path = join(dir, 'colors.txt')
    await mkdir(dir, { recursive: true })
    await writeFile(path, 'blue')
    appendMessage(store, {
      conversationId: origin.id,
      role: 'user',
      content: '保留色卡',
      attachments: [{ type: 'file', path, name: 'colors.txt', mime: 'text/plain', size: 4 }],
    })
    const agents = new SubagentRegistry()
    const fork = () =>
      forkWithAttachments(store, content, origin.id, '更换配色', (id) => agents.has(id))
    const dirs = await readdir(dirname(dir))
    const preparing = fork()
    const controller = new AbortController()
    agents.add(origin.id, 'dispatch_1', { name: '配色师', kind: 'temp', controller })
    expect(await preparing).toBeNull()
    expect(await readdir(dirname(dir))).toEqual(dirs)
    expect(listConversations(store, ws.id).map((c) => c.id)).toEqual([origin.id])
    expect(agents.interruptConversation(origin.id)).toBe(true)
    expect(await fork()).toBeNull()
    agents.remove(origin.id, 'dispatch_1', controller)
    expect((await fork())?.title).toBe('更换配色')
  } finally {
    store.close()
    content.close()
  }
})
