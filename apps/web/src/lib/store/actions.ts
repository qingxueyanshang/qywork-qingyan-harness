/**
 * 用户驱动的动作：切换会话、发送消息、中断、重试、切换模型、压缩、继续执行目标、运行 team。
 *
 * 与 `events/` 的分工：`events/` 处理服务端推送的事件，本文件处理
 * 用户操作。两者都只经由 `setState` 修改同一份 store，不存在第二本账。
 */

import type {
  Attachment,
  ConversationSummary,
  EffortLevel,
  Goal,
  PermissionMode,
} from '@qywork/core'
import { taskPrompt } from '@qywork/core'
import { batch, createSignal } from 'solid-js'
import { produce } from 'solid-js/store'
import { ApiError } from '../client.ts'
import { compareProjects } from '../devices/directory.ts'
import { rememberCloudProject } from '../devices/target.ts'
import { readSession, writeSession } from '../session.ts'
import { saveAccountSettings } from './appearance/preferences/changes.ts'
import { client } from './client.ts'
import { report } from './client-log.ts'
import { readListSnapshot } from './conversation-list.ts'
import { isLocalExecution, targetFeatures } from './devices.ts'
import { noteSent } from './drafts.ts'
import { discardPace } from './events/pace.ts'
import {
  addWorkspace,
  explainApiError,
  loadKnownWorkspaces,
  loadServerConfig,
  loadWorkspace,
  type ModelOption,
  modelCatalog,
  removeKnownWorkspace,
  saveServerConfig,
  type WorkspaceInput,
  type WorkspaceSnapshot,
} from './settings.ts'
import { isDesktopShell, tauriInvoke } from './shell.ts'
import { beginRoundDraft, hasRun, isRunning, prepayBusy, setState, state } from './state.ts'
import { setWorkspace, viewingAtSend, type WorkspaceInfo, workspace } from './ui.ts'
import { reloadActiveConversation } from './views/history.ts'
import { syncViews } from './views/subscription.ts'

/**
 * 获取当前项目的会话列表，并保证始终有一条活动会话。
 *
 * 最后一个分支是必需的：模型选择器（`disabled={!state.activeConversation}`）、
 * 思考强度、`sendMessage` 都以存在活动会话为前提。没有活动会话时，
 * 输入框可以输入，但无法发送，也无法选择模型；新项目与新安装的应用
 * 首次打开时即处于该状态。
 *
 * 新建空会话不产生额外开销：这是用户接下来必然执行的第一个操作，
 * 且空会话不占用额度、不发送请求。
 */
export async function loadConversations(): Promise<void> {
  const ws = workspace()?.id
  const project = activation
  const request = ++listRequest
  const res = await readListSnapshot(
    () => client.api<{ conversations: ConversationSummary[]; seq: number }>('/api/conversations'),
    () => ws,
  )
  if (request !== listRequest || activation !== project || workspace()?.id !== ws) return
  setState('conversations', res.conversations)
  if (res.conversations.some((c) => c.id === state.activeConversation)) return
  const pick = rememberedOr(res.conversations)
  if (pick) {
    await selectConversation(pick.id)
    return
  }
  await newConversation(true)
}

/** 当前会话的记录键，按项目区分：会话 id 只在所属项目的列表中有效。 */
function conversationKey(wsId = workspace()?.id ?? ''): string {
  return `qywork.conversation:${wsId}`
}

/**
 * 当前项目要打开的会话：本页在该项目中最后查看的会话（刷新与切换项目共用这条规则）；
 * 它已被删除或归档、不在列表中时改为第一条。
 */
function rememberedOr(list: ConversationSummary[], wsId?: string): ConversationSummary | undefined {
  const saved = readSession<string>(conversationKey(wsId))
  return list.find((c) => c.id === saved) ?? list[0]
}

/** 切换的目标：列表中已知的项目，或新建、按路径打开的项目（`WorkspaceInput`）。 */
export type WorkspaceTarget =
  | WorkspaceInput
  | { id: string; rootPath: string; name: string; unavailable?: boolean }

/** 选择变更后旧请求失效。连续预览共用首次选择前的项目，不回到尚未确认的中间项。 */
interface Activation {
  previous?: {
    workspace: WorkspaceInfo | null
    conversations: ConversationSummary[]
    active: string | null
  }
}
let activation: Activation = {}
let listRequest = 0
let selection = 0

/**
 * 把前端的当前项目换为 `info`。项目、会话列表、打开的文件、分支状态与当前会话在同一批更新中替换，
 * 面板不会在新项目下先渲染上一项目的会话。`conversationId` 为 null 时不打开任何会话。
 * 分支状态只在项目确实变化时清空：upsert 响应到达时以同一项目再次调用，
 * 此前用户在新项目中打开的文件不应被关闭。
 */
function switchTo(
  info: WorkspaceInfo | null,
  conversations: ConversationSummary[],
  conversationId: string | null,
): Promise<void> {
  return batch(() => {
    if (workspace()?.id !== info?.id) {
      setState('git', null)
    }
    setWorkspace(info)
    if (info) rememberCloudProject(info.id)
    setState('conversations', conversations)
    if (conversationId) return selectConversation(conversationId)
    setState({
      activeConversation: null,
      followUps: [],
      backgroundCommands: [],
      fileChanges: [],
      todos: [],
      todosSeq: 0,
    })
    syncViews()
    return Promise.resolve()
  })
}

/**
 * 切换到另一个项目，不重启任何进程。
 *
 * 切换项目只是更换参数，因为服务端按会话 / 按请求查找项目（`workspaceOf` 与 `?ws=`），
 * 不保存进程级的「当前根目录」。若把根目录存为进程级常量，切换项目就需要替换整个
 * sidecar：重启服务、断开 WebSocket、中断正在运行的轮次，且只有桌面端能够完成。
 *
 * 顺序不能调换：先修改活动项目，再获取数据。`client.api` 按当前活动项目
 * 拼接 `?ws=`，顺序颠倒时取回的仍是上一个项目的会话。
 *
 * 切换到列表中已知的项目时不等待 upsert 的响应：立即打开指定会话，未指定时打开本页在该项目中最后查看的会话，
 * 其历史与右侧面板的读取和 upsert 并行。经远程隧道时一次往返约 0.5–2 秒，先等 upsert 再读历史是两次串行往返。
 * upsert 响应到达后换上服务端的会话列表；最后查看的会话已不在列表中或没有记录时改为第一条，
 * 较早发出的历史请求由 `selectConversation` 取消。upsert 失败时回到切换前的项目与会话：否则界面停在
 * 会话列表为空的新项目上，且点击当前项目只会收起列表，没有重试的入口。
 * 新建与按路径打开的项目没有 id，只能在 upsert 之后切换。
 *
 * 等待期间又切换到其他项目时，本次的响应不再写入（`activation`），较早的响应不覆盖较晚的选择。
 *
 * 面板的打开文件按项目与会话读取。
 * 面板中「展开了哪些目录 / 选中了哪一行 / 正在查看哪个 diff」不在此处清除：
 * 它们是面板的局部状态，由 `SidePanel` 按项目 id 整体重新挂载处理（见该处注释）。
 *
 * 可多开的页面不在此处关闭。它们按项目分别记录（`ui.ts` 的 `panels`），切换项目只是
 * 换用另一个键读取：终端中的命令继续运行，浏览器页面保持不变，切回后仍是原状态。
 */
export async function activateWorkspace(
  target: WorkspaceTarget,
  conversationId?: string,
): Promise<void> {
  const started = Date.now()
  // 目录已标记为不可用时先向服务端确认是否恢复，不预先显示该项目及其历史。
  const preview = 'id' in target && !target.unavailable
  const seq: Activation = {}
  if (preview || activation.previous) {
    seq.previous = activation.previous ?? {
      workspace: workspace(),
      conversations: state.conversations,
      active: state.activeConversation,
    }
  }
  activation = seq
  if (preview) {
    const saved = conversationId ?? readSession<string>(conversationKey(target.id)) ?? null
    void switchTo({ id: target.id, root: target.rootPath, name: target.name }, [], saved)
  }
  // 新建与切换共用这一次 upsert；服务端同时保证至少有一条用户会话并返回完整列表。
  const result = await readListSnapshot(
    () =>
      addWorkspace('id' in target ? { id: target.id } : target).catch((error: unknown) => ({
        // 恢复原项目时也须合并请求期间的通知，不能恢复已移除的会话。
        error,
        workspace: seq.previous?.workspace ?? null,
        conversations: seq.previous?.conversations.map((c) => ({ ...c })) ?? [],
        seq: 0,
      })),
    (r) => r.workspace?.id,
  )
  if (seq !== activation) return
  const previous = seq.previous
  delete seq.previous
  if (
    'error' in result ||
    (conversationId && !result.conversations.some((c) => c.id === conversationId))
  ) {
    if (previous) {
      const list = 'error' in result ? result.conversations : previous.conversations
      const pick = list.find((c) => c.id === previous.active) ?? list[0]
      await switchTo(previous.workspace, list, pick?.id ?? null)
      if (previous.workspace && !pick && seq === activation) await loadConversations()
    }
    throw 'error' in result ? result.error : new Error('会话已不在该项目中')
  }
  await openSnapshot(result, conversationId)
  const ms = Date.now() - started
  if (ms >= 1000) report('info', '切换项目', { ms, conversations: result.conversations.length })
}

/** 移除和普通切换共用同一份服务端快照，不再按路径重新添加目标项目。 */
function openSnapshot(
  { workspace: ws, conversations }: WorkspaceSnapshot,
  conversationId?: string,
) {
  const info = { id: ws.id, root: ws.rootPath, name: ws.name }
  // 记录键按响应中的项目读取：新建项目在此之前没有 id。
  const pick = conversationId ?? rememberedOr(conversations, ws.id)?.id
  // 快照生成后，最后一条会话可能已被其他页面归档。
  if (!pick) {
    void switchTo(info, conversations, null)
    return loadConversations()
  }
  return switchTo(info, conversations, pick)
}

export async function removeProject(id: string): Promise<boolean> {
  const next = await readListSnapshot(
    () => removeKnownWorkspace(id),
    (r) => r.workspace.id,
  )
  if (!next || workspace()?.id !== id) return false
  activation = {}
  await openSnapshot(next)
  return true
}

/**
 * 没有项目记录时服务端给出的项目。本机返回最近打开的项目；远程监听器不接受缺省的项目，
 * 取该设备列表中第一个可用的项目。
 */
async function defaultWorkspace(): Promise<WorkspaceInfo | null> {
  if (isLocalExecution()) return loadWorkspace()
  const { workspaces } = await loadKnownWorkspaces(client)
  const first = workspaces
    .filter((w) => !w.unavailable)
    .sort((a, b) => compareProjects({ ...a, deviceId: null }, { ...b, deviceId: null }))[0]
  return first ? { id: first.id, root: first.rootPath ?? '', name: first.name } : null
}

/** 恢复本页的项目。记录失效时清除原会话，再查询服务端最近可用的项目。 */
export async function restoreWorkspaceSession(): Promise<void> {
  const seq = {}
  activation = seq
  let ws: WorkspaceInfo | null
  try {
    ws = await (workspace() ? loadWorkspace() : defaultWorkspace())
  } catch (e) {
    if (seq !== activation) return
    if (!(e instanceof ApiError && e.status === 404 && workspace())) throw e
    await switchTo(null, [], null)
    ws = await defaultWorkspace()
  }
  if (seq !== activation) return
  if (!ws || workspace()?.id !== ws.id) await switchTo(ws, [], null)
  else setWorkspace(ws)
  if (ws && seq === activation) await loadConversations()
}

/**
 * 切换到另一条会话。
 *
 * 两处必须有终态，否则都会静默失败：
 *
 * 1. `discardPace()` 与切换视图表必须在同一处。若只在 `reloadActiveConversation`
 *    中丢弃积压内容，丢弃发生在 await 之后，其间到达的 delta 会写入新会话的正文
 *    末尾，使新会话开头出现上一条会话的部分正文。
 * 2. 获取失败时写入该会话的 `error`。调用点写的是 `void selectConversation(id)`，
 *    其中任何一次 `client.api` 抛错都会成为 unhandled rejection：视图表刚建立且为空、
 *    正文未加载，界面停留在空会话上且没有任何提示。
 */
export async function selectConversation(id: string): Promise<void> {
  const current = state.views[id]
  if (state.activeConversation === id && current && current.history.loading !== 'unloaded') {
    if (current.history.error?.phase === 'initial') await reloadActiveConversation()
    return
  }
  selection++
  // 队列与后台命令只属于当前会话；切换时立即移除，不能等历史请求返回后再替换。
  setState({
    activeConversation: id,
    followUps: [],
    backgroundCommands: [],
    fileChanges: [],
    todos: [],
    todosSeq: 0,
  })
  writeSession(conversationKey(), id)
  discardPace()
  // 在此处显式建立视图表并订阅，不等待 effect 执行：下方紧接着 await，
  // 重新获取的结果要写入该会话的视图表，视图表尚未建立时正文无处写入。
  syncViews()
  try {
    await reloadActiveConversation()
  } catch (e) {
    setState('views', id, 'error', {
      code: 'internal_error',
      message: `无法打开会话：${e instanceof Error ? e.message : String(e)}`,
    })
  }
}

/**
 * 停止当前会话正在执行的全部任务。
 *
 * 按会话寻址：会话中运行的不只有 run，而界面上的停止按钮只有一个。
 */
export function interrupt(): void {
  const id = state.activeConversation
  if (!id) return
  client.send({ type: 'conversation.interrupt', conversationId: id as never })
}

/**
 * 设定目标（`/goal`），或改写当前目标。这是设定目标的唯一入口。
 *
 * 空正文在此处直接拦截：空的 `/goal` 发送到服务端只会得到一条拒绝，
 * 已输入的内容被清除，界面上增加一条错误提示。
 *
 * 不在此处判定「已有目标」：这是账本的规则（改写运行中的目标是合法的），
 * 前端复制一份判定会形成两处可能不一致的规则。
 */
export function setGoal(objective: string): void {
  const id = state.activeConversation
  const text = objective.trim()
  if (!id || !text) return
  client.send({ type: 'goal.set', conversationId: id as never, objective: text })
}

/**
 * 让已停止的目标继续自动执行。
 *
 * 它不只是把状态改回 `active`，而是重新启用逐轮自动继续本身。
 * 服务端的自动继续标记保存在进程内存中，不写入磁盘（`server/runs.ts` 的 `GoalArm`），
 * 因此进程重启、会话恢复之后目标仍在账本中，却不会自动开始下一轮；此时该按钮
 * 是恢复循环的唯一操作。
 *
 * 停止不在此处：开始执行后停止目标即中断当前轮次（`interrupt`），run 结束时服务端
 * 会把目标置回 `paused` 并解除标记。另设一条「暂停目标」指令等于为同一操作
 * 提供第二个入口。
 */
export function resumeGoal(): void {
  const id = state.activeConversation
  // 运行中服务端会返回 conflict，前端此处的判断只用于避免无效点击。
  if (!id || isRunning()) return
  client.send({ type: 'goal.resume', conversationId: id as never })
}

export function deleteGoal(goal: Goal): void {
  const { conversationId, id: goalId, revision } = goal
  client.send({ type: 'goal.delete', conversationId, goalId, revision })
}

/** 保存期间不能向同一会话提交下一轮：消息与模型修改经不同连接发送。 */
const [modelWrites, setModelWrites] = createSignal<string[]>([])

export function savingModel(): boolean {
  const id = state.activeConversation
  return !!id && modelWrites().includes(id)
}

/** 实时连接可能已经失效但尚未报告断开。用写入响应确认选择，与其他端收到的广播共用事件处理。 */
export async function setModel(provider: string, model: string): Promise<void> {
  const id = state.activeConversation
  if (!id || savingModel()) return
  setModelWrites((ids) => [...ids, id])
  try {
    await client.setConversationModel(id, provider, model)
    if (state.notice?.reason === 'model_save_failed') setState('notice', null)
  } catch (e) {
    setState('notice', {
      reason: 'model_save_failed',
      message: `模型切换失败：${explainApiError(e, '请求失败')}`,
    })
  } finally {
    setModelWrites((ids) => ids.filter((v) => v !== id))
  }
}

/** 切换当前会话的权限模式，等服务端广播 `conversation.updated` 后再更新显示。 */
export function setMode(mode: PermissionMode): void {
  if (mode === 'full' && !targetFeatures().fullAccess) return
  const id = state.activeConversation
  if (!id) return
  client.send({ type: 'conversation.setMode', conversationId: id as never, mode })
}

/**
 * 切换当前模型的思考强度。
 *
 * 写入「接口 × 模型」对应的配置项，经由 `/api/config` 这条已有的写入路径：配置的
 * 真源是 config.json，不新增接口。档位不是全局单一值：本仓库同时接入多家
 * 模型，可用档位从 0 档到 5 档不等（Claude 五档、DeepSeek 三档，也有模型没有档位），
 * 且 Agent Team 的每个角色各自使用一个模型，全局单一值必然与部分模型不匹配。
 *
 * 读写与模型目录使用同一执行端。保存成功后按执行端的配置刷新目录。
 *
 * 写入带读取时的版本号，服务端以 409 拒绝期间被其他写入方修改过的配置时，按最新配置重放。不带版本号时，
 * 读取与写入之间的云端型号同步或登录会被这次整份写回覆盖。
 */
export async function setEffort(
  provider: string,
  model: string,
  effort: EffortLevel,
): Promise<void> {
  const save = saveAccountSettings
  for (let attempt = 0; ; attempt++) {
    const payload = await loadServerConfig()
    const owner = payload.config.providers[provider]
    if (!owner || !Object.hasOwn(owner.models, model)) throw new Error('模型不存在')
    const entry = { ...owner.models[model], effort }
    if (save !== saveAccountSettings) throw new Error('账号已变更')
    try {
      await saveServerConfig(
        {
          ...payload.config,
          providers: {
            ...payload.config.providers,
            [provider]: { ...owner, models: { ...owner.models, [model]: entry } },
          },
        },
        payload.version,
      )
      save?.({ modelEfforts: { [JSON.stringify([provider, model])]: effort } })
      return
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409) || attempt >= 5) throw e
    }
  }
}

/**
 * 手动压缩当前会话上下文。
 *
 * 与「发送前检查触发的自动压缩」并列的第二个触发点，但压缩本身只有一份实现：
 * 两者都调用 `RuntimeCompaction.run()`，此处经由 `conversation.compact` 指令
 * （`server/run-control.ts`）。用户在长会话中主动触发，是为了在下一轮之前先
 * 释放上下文空间，而不是等待占用接近阈值。
 *
 * 自动压缩在发送前按占用检查（见 `agent/loop/compact.ts`）；provider 的容量拒绝不触发压缩，
 * 只如实报错。
 *
 * 结果通过 compaction 事件返回（done 与 failed 都会返回）；接口、模型或压缩比例的配置不合法时没有发生压缩，
 * 经 run.error 返回。因此此处不做乐观更新。
 *
 * 不要按 `isRunning()` 提前返回：忙态包含运行中的子 agent，而服务端只在有一轮运行时拒绝压缩（`runs.reserve`），
 * 并以 `command.rejected` 显示原因。按忙态返回时，等待子任务期间的压缩既不执行也没有任何提示。
 */
export function compactContext(): void {
  const id = state.activeConversation
  if (!id) return
  client.send({ type: 'conversation.compact', conversationId: id as never })
}

export interface TeamRoleRow {
  id: string
  name: string
  description: string
  /** 未填写时使用当前会话的模型。 */
  model?: string
}

export interface TeamInfo {
  roles: TeamRoleRow[]
  error: string | null
}

export function loadTeam(): Promise<TeamInfo> {
  return client.api<TeamInfo>('/api/team')
}

/** 本机已安装的外部 agent CLI。只读：数据来自探测，没有对应的写接口。 */
export interface CliAgentRow {
  id: string
  vendor: string
  path: string
  connected: boolean
}
export function loadTeamClis(): Promise<{ agents: CliAgentRow[] }> {
  return client.api<{ agents: CliAgentRow[] }>('/api/team/cli')
}

/**
 * 当前会话使用的「接口 × 模型」。会话不存在时返回 null，不编造默认值。
 *
 * 会话没有记录模型（创建时尚未配置模型）时取配置的默认值，与服务端发送时的优先顺序相同
 * （会话当前 > 配置默认），否则选择器显示「选择模型」，而发送实际使用默认模型。
 *
 * 两项一起返回。只返回模型名时，若两个接口配置了同一个 id，选择器会高亮
 * 两项，而用户实际切换到的只有一项。
 */
export function activeModel(): { provider: string; model: string } | null {
  const id = state.activeConversation
  if (!id) return null
  const conv = state.conversations.find((c) => c.id === id)
  if (!conv) return null
  if (!conv.model) return modelCatalog()?.active ?? { provider: conv.provider, model: conv.model }
  return { provider: conv.provider, model: conv.model }
}

/** 当前会话的权限模式。会话不存在时返回 null。 */
export function activeMode(): PermissionMode | null {
  const id = state.activeConversation
  return (id && state.conversations.find((c) => c.id === id)?.mode) || null
}

/**
 * 当前「接口 × 模型」在目录中对应的行。
 *
 * 逐模型不同的能力（思考档位、是否接受图片）一律从该行读取。分两处各自解析
 * 必然出现「档位来自 A 模型、图片入口按 B 模型判定」的情况，而用户随时可能切换模型。
 */
export function activeModelRow(): ModelOption | null {
  const c = modelCatalog()
  const ref = activeModel()
  if (!c || !ref) return null
  const owner = c.providers.find((p) => p.name === ref.provider)
  return owner?.models.find((m) => m.id === ref.model) ?? null
}

/** 单条写入与列表读取共用通知合并。新建标识不会复用，创建期间的通知均适用。 */
function writeConversation(path: string, init: RequestInit) {
  return readListSnapshot(
    async () => {
      const { conversation, seq = 0 } = await client.api<{
        conversation: ConversationSummary
        seq?: number
      }>(path, init)
      return { conversation, conversations: [conversation], seq }
    },
    (r) => r.conversation.workspaceId,
  )
}

/** 重命名。空标题的校验只在服务端进行（返回 422 且不落盘），两端各写一份必然出现不一致。 */
export async function renameConversation(id: string, title: string): Promise<void> {
  const { conversation } = await writeConversation(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  })
  setState(
    produce((s) => {
      const conv = s.conversations.find((c) => c.id === id)
      if (conv) conv.title = conversation.title
    }),
  )
}

/** 归档：只从列表中移除，服务端不删除任何数据。 */
export async function archiveConversation(id: string): Promise<void> {
  await client.api(`/api/conversations/${encodeURIComponent(id)}/archive`, { method: 'POST' })
  await dropConversations([id])
}

/**
 * 把当前会话导出为排障 JSON。
 *
 * 内容由服务端从消息、run、step 与逐请求账本实时读取；此处不读取 `transcript()` 再拼出一份
 * 已分页、已折叠的界面副本。桌面端交给系统保存对话框，浏览器与手机使用原生下载。
 */
export async function exportActiveConversation(): Promise<'saved' | 'cancelled'> {
  const id = state.activeConversation
  if (!id) return 'cancelled'

  const path = `/api/conversations/${encodeURIComponent(id)}/export`
  const response = await client.raw(path)
  if (!response.ok) {
    throw new ApiError(response.status, path, await response.text().catch(() => ''))
  }

  const contents = await response.text()
  const fileName = `qywork-session-${id}.json`
  if (isDesktopShell()) {
    try {
      const saved = await tauriInvoke<string | null>('save_session_export', { fileName, contents })
      return saved ? 'saved' : 'cancelled'
    } catch (error) {
      // Tauri 移动端外壳没有可写的普通文件路径，回退到同一个 Web 下载流程；桌面端写入失败时如实抛出。
      if (!String(error).includes('移动端请使用浏览器下载')) throw error
    }
  }

  const url = URL.createObjectURL(new Blob([contents], { type: 'application/json;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return 'saved'
}

/**
 * 删除：服务端执行硬删除，消息、run、步骤一并删除。
 *
 * 返回值是回收失败的提示，不是删除失败：此时会话已不在账本中。
 * 两者合并为一个异常时界面显示「删除失败」，再次删除返回 404。
 */
export async function deleteConversation(id: string): Promise<string | null> {
  const res = await client.api<{ reclaimError?: string }>(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
  await dropConversations([id])
  return res.reclaimError ?? null
}

/** 归档、删除通知与发起页的响应共用移除操作。只有移除当前会话时才重新选择。 */
export async function dropConversations(ids: readonly string[]): Promise<void> {
  const removed = new Set(ids)
  const remaining = state.conversations.filter((c) => !removed.has(c.id))
  if (!state.activeConversation || !removed.has(state.activeConversation)) {
    if (remaining.length !== state.conversations.length) setState('conversations', remaining)
    return
  }
  void switchTo(workspace(), remaining, null)
  await loadConversations()
}

export async function newConversation(ifEmpty = false): Promise<void> {
  const project = activation
  const from = selection
  const { conversation, conversations } = await writeConversation('/api/conversations', {
    method: 'POST',
    body: JSON.stringify(ifEmpty ? { ifEmpty: true } : {}),
  })
  if (project !== activation || workspace()?.id !== conversation.workspaceId) return
  if (!conversations.some((c) => c.id === conversation.id)) {
    if (!state.activeConversation) await loadConversations()
    return
  }
  if (!state.conversations.some((c) => c.id === conversation.id)) {
    setState('conversations', (list) => [conversation, ...list])
  }
  if (selection === from) await selectConversation(conversation.id)
}

const [openingFork, setOpeningFork] = createSignal<string | null>(null)

/** 分支历史加载期间仍可编辑草稿，不能先于命令参数提交另一条消息。 */
export function awaitingForkMessage(): boolean {
  return openingFork() !== null && openingFork() === state.activeConversation
}

/** 返回已创建但未发送首条消息的分支 id，供输入区保存草稿。 */
export async function forkConversation(title: string): Promise<string | null> {
  const source = state.activeConversation
  if (!source || !title.trim()) throw new Error('请选择会话并填写新对话内容')
  const ws = workspace()?.id
  const project = activation
  const from = selection
  const { conversation, conversations } = await writeConversation(
    `/api/conversations/${encodeURIComponent(source)}/fork`,
    { method: 'POST', body: JSON.stringify({ title }) },
  )
  const id = conversation?.id
  if (!id || id === source) throw new Error('未返回新的会话标识')
  if (!conversations.some((c) => c.id === id)) throw new Error('分支已不在会话列表中')
  if (workspace()?.id === ws && !state.conversations.some((c) => c.id === id)) {
    setState('conversations', (list) => [conversation, ...list])
  }
  const current = (expected: string, revision: number) =>
    workspace()?.id === ws &&
    activation === project &&
    selection === revision &&
    state.activeConversation === expected
  if (current(source, from)) {
    setOpeningFork(id)
    try {
      const opening = selectConversation(id)
      const target = selection
      await opening
      // 会话切出后再切回同一 id 也是另一次选择。核对后同步发送，不经过命令解析。
      if (current(id, target)) {
        const view = state.views[id]
        if (!view || view.history.loading || view.history.error || view.error) return id
        if (!checkMessageModel()) return id
        return sendMessage(title) ? null : id
      }
    } catch (e) {
      setState('notice', {
        reason: 'fork_message_failed',
        message: `分支首条消息未发送：${e instanceof Error ? e.message : String(e)}`,
      })
      return id
    } finally {
      setOpeningFork((pending) => (pending === id ? null : pending))
    }
  }
  setState('notice', {
    reason: 'fork_selection_changed',
    message: '会话已切换，首条消息已保留在分支草稿中',
  })
  return id
}

/** 模型目录尚未加载时由服务端判定；已知没有模型时保留待发送内容。 */
export function checkMessageModel(): boolean {
  if (activeModel()?.model || modelCatalog() === null) return true
  setState('notice', { message: '未配置模型', reason: 'no_model' })
  return false
}

/**
 * `message.send` 的幂等键。不要改用 `crypto.randomUUID()`：它只在安全来源（HTTPS 与 localhost）中存在，
 * 手机经 `http://192.168.x.x` 打开页面时为 undefined，发送随即抛出异常。
 */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 发送一条消息。有 run 正在运行时不拒绝，而是加入队列，去向由 `steer` 决定。
 *
 * `steer` 由调用方提供：Enter 使用默认值，Ctrl+Enter 使用相反值（`Composer.tsx`）。
 * 没有 run 运行时该参数无意义，两种取值都会立即开始一轮。
 */
export function sendMessage(
  content: string,
  attachments?: Attachment[],
  steer = false,
  requestId = newRequestId(),
): boolean {
  const id = state.activeConversation
  // 只有附件没有文字也是有效消息：用户可能只要求模型查看图片，
  // 不应要求额外输入文字。
  if (!id || (!content.trim() && !attachments?.length)) return false
  const viewing = viewingAtSend()
  if (
    !client.send({
      type: 'message.send',
      ...(viewing !== undefined ? { viewing } : {}),
      clientRequestId: requestId,
      conversationId: id as never,
      content,
      ...(attachments?.length ? { attachments } : {}),
      ...(steer ? { steer: true } : {}),
    })
  )
    return false
  noteSent(requestId, id, { text: content, attachments: attachments ?? [] })
  const queued = hasRun()
  setState(
    produce((s) => {
      const v = s.views[id]
      /*
       * 乐观呈现，不等待服务端回执。忙碌与空闲两种状态写入不同位置：
       * 空闲时该消息是下一轮的开头，进入会话流；忙碌时它在队列中，进入卡片区。
       * 若都插入会话流，会话流中会出现一段尚未发生的对话。
       *
       * 卡片与会话流条目的 id 都取自 `clientRequestId`，与服务端队列条目同源：
       * 随后的快照整体覆盖时同一条目不会重复出现，服务端已排入队列的消息由快照移出会话流。
       */
      const message = {
        id: requestId,
        content,
        ...(attachments?.length ? { attachments } : {}),
        steer,
      }
      if (queued) s.followUps.push(message)
      else beginRoundDraft(s, id, message)
      if (v) v.error = null
    }),
  )
  /*
   * 乐观置忙：用户按下回车后，左栏对应行与输入框立即进入执行状态，不等待服务端回执。
   *
   * 写入的是同一张表，而不是为当前会话另记一个布尔值：服务端占位成功后会用
   * `conversation.busy` 覆盖同一项。携带 `requestId` 是为了在该指令被拒时
   * 撤销此次预置（`applyRejected`）：被拒的指令服务端从未置忙，不会有忙闲事件到达。
   */
  prepayBusy(id, requestId, taskPrompt(content, attachments))
  return true
}

/**
 * 修改一条排队中的跟进消息的去向；会话已空闲时，服务端将其按「立即发送」处理。
 *
 * 两种状态由服务端在同一个同步块中裁决，客户端不预先判断：客户端持有的忙闲状态是
 * 上一次事件留下的值，用户点击时可能已不成立。
 */
export function steerFollowUp(id: string, steer: boolean): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  client.send({ type: 'followup.steer', conversationId: conversationId as never, id, steer })
}

/** 删除一条排队中的跟进消息。删除后既不注入也不发送。 */
export function dropFollowUp(id: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  client.send({ type: 'followup.drop', conversationId: conversationId as never, id })
}

/**
 * 停止当前会话的一条后台命令。该行由服务端的 `commands.changed` 移除，此处不预先移除：
 * 停止被拒绝（命令已结束）时，行的去留同样以服务端快照为准。
 */
export function stopBackgroundCommand(id: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  client.send({ type: 'command.stop', conversationId: conversationId as never, id })
}

/** 停止当前会话的一个子 agent。运行状态以服务端的忙态为准，此处不预先改动。 */
export function stopSubagent(subagentId: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  client.send({ type: 'subagent.stop', conversationId: conversationId as never, subagentId })
}
