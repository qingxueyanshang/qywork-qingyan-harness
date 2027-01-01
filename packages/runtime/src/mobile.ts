/** 私有 JS 上下文的命令入口。宿主独占连接，关闭时先等待所有工具退出。 */
import { CLOUD_PROVIDER, type ConversationId, type MessageId, type WorkspaceId } from '@qywork/core'
import {
  createConversation,
  findRunByClientRequest,
  getWorkspace,
  getWorkspaceByPath,
  listConversationHistoryPage,
  listConversations,
  listWorkspaces,
  openMobileStore,
  upsertWorkspace,
  workspaceOf,
} from '@qywork/store/mobile'
import type { MobileCommand, MobileHost, MobileSend } from './mobile/host.ts'
import { submitDue } from './mobile/schedules.ts'
import { runMobileTurn, runResult } from './mobile/turn.ts'

export type { MobileCommand, MobileHost } from './mobile/host.ts'

export function createMobileRuntime(host: MobileHost) {
  const storage = openMobileStore(host)
  const { store } = storage
  // 仅保存进行中调用的取消句柄和等待者，运行状态与已处理的请求号均从账本查询。
  const active = new Map<
    string,
    {
      request: string
      controller: AbortController
      done: ReturnType<typeof runMobileTurn>
    }
  >()
  let closing: Promise<void> | undefined

  function checkModel(model: string) {
    if (!model || model !== host.model?.id) throw new Error('未选择该模型')
  }

  function create(name: string, model: string) {
    if (!name.trim()) throw new Error('项目名称不能为空')
    checkModel(model)
    const rootPath = host.createRoot()
    try {
      return store.tx(() => {
        if (getWorkspaceByPath(store, rootPath)) throw new Error('项目根目录已登记')
        const workspaceId = upsertWorkspace(store, rootPath, name.trim()).id
        const conversationId = createConversation(store, {
          workspaceId,
          provider: CLOUD_PROVIDER,
          model,
        }).id
        return { workspaceId, conversationId, rootPath }
      })
    } catch (error) {
      host.removeEmptyRoot(rootPath)
      throw error
    }
  }

  function list() {
    const workspaces = listWorkspaces(store).map(({ id: workspaceId, name }) => ({
      workspaceId,
      name,
      conversations: listConversations(store, workspaceId).map(
        ({ id: conversationId, title, model, updatedAt }) => ({
          conversationId,
          title,
          model,
          updatedAt,
        }),
      ),
    }))
    return { workspaces }
  }

  async function open(
    command: Extract<MobileCommand, { type: 'workspace.open' | 'conversation.create' }>,
  ) {
    const { workspaceId } = command
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('缺少项目编号')
    const workspace = getWorkspace(store, workspaceId as WorkspaceId, 'listed')
    if (!workspace) throw new Error('本机项目不存在')
    if (command.type === 'workspace.open') {
      const { conversationId } = command
      if (typeof conversationId !== 'string' || !conversationId) throw new Error('缺少会话编号')
      if (workspaceOf(store, conversationId as ConversationId)?.id !== workspace.id)
        throw new Error('会话不属于该项目')
    } else {
      checkModel(command.model)
    }
    // 只检查原有目录。宿主确认之前不能登记会话或返回历史。
    const rootPath = store.host.normalizeWorkspaceRoot(workspace.rootPath)
    await host.files.list(rootPath, '.')
    if (closing) throw new Error('本机执行环境已关闭')
    const conversation =
      command.type === 'workspace.open'
        ? listConversations(store, workspace.id).find((c) => c.id === command.conversationId)
        : createConversation(store, {
            workspaceId: workspace.id,
            provider: CLOUD_PROVIDER,
            model: command.model,
          })
    if (!conversation) throw new Error('本机会话不可用')
    const { id: conversationId, title, model } = conversation
    const history = listConversationHistoryPage(store, conversationId, {
      limit: 30,
      before:
        command.type === 'workspace.open' && command.before ? (command.before as MessageId) : null,
    })
    // 界面只需要展示文字，不传递原生推理签名与密文。
    for (const step of history.steps) {
      if (step.payload?.kind === 'response_reasoning') step.payload = null
    }
    return { name: workspace.name, workspaceId, conversationId, rootPath, title, model, history }
  }

  function send(command: MobileSend) {
    const { conversationId, clientRequestId, content } = command
    if (!host.model) throw new Error('未选择模型')
    if (!clientRequestId.trim() || !content.trim()) throw new Error('请求号和消息正文不能为空')
    const pending = active.get(conversationId)
    if (pending?.request === clientRequestId) return pending.done
    const previous = findRunByClientRequest(
      store,
      conversationId as ConversationId,
      clientRequestId,
    )
    if (previous) return runResult(previous)
    if (pending) throw new Error('该会话正在执行')
    const controller = new AbortController()
    const startedAt = Date.now()
    const done = Promise.resolve()
      .then(() =>
        runMobileTurn(
          host,
          storage,
          { conversationId, clientRequestId, content, type: 'message.send' },
          startedAt,
          controller.signal,
        ),
      )
      .finally(() => active.delete(conversationId))
    active.set(conversationId, { request: clientRequestId, controller, done })
    return done
  }

  async function dispatch(command: MobileCommand) {
    if (closing) throw new Error('本机执行环境已关闭')
    switch (command.type) {
      case 'workspace.create':
        return create(command.name, command.model)
      case 'workspace.list':
        return list()
      case 'workspace.open':
      case 'conversation.create':
        return open(command)
      case 'message.send':
        return send(command)
      case 'conversation.interrupt': {
        const entry = active.get(command.conversationId)
        if (!entry) return { interrupted: false }
        entry.controller.abort({ source: 'user', observedAt: Date.now() })
        await Promise.allSettled([entry.done])
        return { interrupted: true }
      }
      case 'run.lookup': {
        const run = findRunByClientRequest(
          store,
          command.conversationId as ConversationId,
          command.clientRequestId,
        )
        return run && runResult(run)
      }
      default:
        throw new Error('不支持该本机命令')
    }
  }

  const unsubscribe =
    host.model &&
    host.onScheduleTick?.(async (conversationId) => {
      if (!closing) await submitDue(host, store, conversationId, (id) => active.has(id), send)
    })

  function close() {
    if (!closing) {
      const tasks = [...active.values()]
      closing = Promise.allSettled(tasks.map((task) => task.done)).then(storage.close)
      for (const task of tasks)
        task.controller.abort({ source: 'consumer_closed', observedAt: Date.now() })
      unsubscribe?.()
    }
    return closing
  }
  return { dispatch, close }
}
