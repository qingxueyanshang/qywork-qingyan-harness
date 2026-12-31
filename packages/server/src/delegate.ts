/**
 * 任务派发端口的服务端实现：将任务派发给子 agent，或推进整个工作流图。
 *
 * **实现位于 server。** 派发任务即新建或续接一条子会话，需要 `Session` 与账本，两者在依赖图上均高于
 * tools。因此工具侧只声明端口（`DelegatePort`），实现位于此处。
 *
 * **派发后立即返回，完成以事件通知。** `dispatch` 只负责启动子 agent；子 agent 完成之后，
 * 此处写入节点终态、组装回执，再将回执作为一条消息投递到父会话（父会话忙碌时在下一个 step
 * 边界注入，空闲时立即启动一轮）。派发不等待，本轮结束时也不停止子 agent；需要在本轮内等待时，
 * `awaitReceipt` 只等待回执进入队列，回执本身仍由队列送达。
 *
 * **单一派发函数。** `subagent` 工具的单次派发与 `workflow` 图上的每个节点都经由它：
 * 解析目标 → 子 agent 记录（新建或已有）→ 按种类执行 → 完成回调。不区分内置与外部 CLI。
 *
 * **子 agent 的 id 即其子会话 id。** 三个种类共用一个 id 空间：角色与临时子 agent 的子会话有正文；
 * 外部 CLI 的会话记录只有元数据与外部会话句柄（`externalSession`），正文保存在 CLI 一侧。
 */

import type { DelegatePort, SubagentHandoff, SubagentSummary } from '@qywork/agent'
import { applySpecOverride, lookupModel, type TokenDensity } from '@qywork/ai'
import {
  CLOUD_PROVIDER,
  type Conversation,
  type ConversationId,
  type DispatchUsage,
  type EffortLevel,
  type FileChange,
  type FollowUp,
  foldWorkflow,
  log,
  type NodeState,
  pendingCheckpoint,
  type RunId,
  type StepId,
  SUBAGENT_KIND_LABEL,
  SUBAGENT_NODE_ID,
  type SubagentKind,
  type SubagentTarget,
  targetLabel,
  type WorkflowCheckpointNode,
  type WorkflowNode,
  type WorkflowProjection,
  type WorkflowTransition,
  workflowResults,
} from '@qywork/core'
import {
  collectSecrets,
  loadTeamConfig,
  type ModelRef,
  RuntimeSink,
  resolveModel,
} from '@qywork/runtime'
import {
  createConversation,
  fileReadHash,
  getConversation,
  latestSubagentPhases,
  listChildConversations,
  listWorkflowRecords,
  setConversationExternalSession,
  setConversationTitle,
  setStepNodeState,
} from '@qywork/store'
import {
  type AdvanceResult,
  advance,
  type CliAgent,
  detectClis,
  findCli,
  type NodeDispatch,
  type OrchestratorReview,
  type Role,
  runCli,
  validatePlan,
} from '@qywork/team'
import { cloudSkillDir, deliverAgentOutput, MAX_TIMEOUT_MS, openChangeWindow } from '@qywork/tools'
import { cliHistoryHandoff } from './conversations/cli-history.ts'
import { prepareSubagentHandoff } from './delegate-handoff.ts'
import type { CommandDeps } from './deps.ts'
import { gitEnv } from './git.ts'
import {
  effortLevelsOf,
  type MemberOutcome,
  memberEffort,
  memberModel,
  resolveModel as resolveMemberModel,
  runBuiltinMember,
} from './team-run.ts'

/** 任务派发只使用装配的三项基础依赖（账本、正文库、配置）与两张服务级表，不涉及 WebSocket。 */
type DelegateDeps = Omit<CommandDeps, 'ws'>

/** 临时子 agent 的运行约束：无系统提示词、不限制工具。名称取自派发参数。 */
const tempRole = (name: string): Role => ({ id: 'temp', name, description: '', systemPrompt: '' })

interface Resolved {
  conversation: Conversation
  /** 内置子 agent 的运行约束；外部 CLI 为 null。 */
  role: Role | null
  cli: CliAgent | null
  created: boolean
  /** 本次运行的思考档位，已在解析时校验；省略时内置子 agent 取模型配置，外部 CLI 不传参数。 */
  effort?: EffortLevel
  /** 交给执行者的完整任务正文；未指定时直接发送原任务。 */
  prompt?: string
  /** 解析时发现的、需要告知模型的事实：会话未能续接、角色已不存在、交接文件版本变化。 */
  note?: string
}

/** 派发参数中与执行者设置与交接相关的选项。模型只在新建时生效，档位与交接每次派发生效。 */
interface DispatchWanted {
  provider?: string
  model?: string
  effort?: EffortLevel
  handoff?: SubagentHandoff
}

/** 节点所在的卡片（run 与 step），以及它是否属于工作流图。 */
interface DispatchAt {
  runId: string
  stepId?: string
  nodeId?: string
  /** 仅图节点具有：工作流图的 id，以及该节点产出摘录所占的份额（单份视图尺寸的 1/share）。 */
  workflow?: { workflowId: string; share: number }
}

/** 子 agent 执行完毕后可知的全部事实。 */
interface Outcome extends MemberOutcome {
  output: string
  /** 仅外部 CLI 具有：它是本机的另一个进程，其文件改动只能由工作区观察器获知。 */
  fileChanges?: FileChange[]
  /** 仅内置子 agent 具有：外部 CLI 使用自身的账号，用量不经过本应用。 */
  usage?: DispatchUsage
}

/** 回执中的用量一句，单位与运行上下文的上下文占用相同（万 token）。 */
function usageText(u: DispatchUsage): string {
  const wan = (n: number) => (n < 10_000 ? '不足 1 万' : `约 ${Math.round(n / 1000) / 10} 万`)
  return `用量：输入${wan(u.promptTokens)} token（其中缓存命中${wan(u.cachedTokens)}），输出${wan(u.outputTokens)} token`
}

/**
 * 会话的子 agent 清单：种类、模型、当前状态。运行快照与右栏的子 agent 页读取同一份数据。
 * 状态按账本中最近一次节点状态判定，等待回复与执行失败分开记录。
 */
export async function listSubagents(
  deps: Pick<DelegateDeps, 'store'>,
  conversationId: ConversationId,
): Promise<(SubagentSummary & { createdAt: number })[]> {
  // 状态取自该子 agent 最后一次出现在卡片上的节点，三个种类使用同一规则：外部 CLI 不创建 run，按 runs 判定将始终为空闲。
  const phases = latestSubagentPhases(deps.store, conversationId)
  const out: (SubagentSummary & { createdAt: number })[] = []
  for (const c of listChildConversations(deps.store, conversationId)) {
    const phase = phases.get(c.id)
    const cli = c.source === 'cli' && c.sourceRef ? await findCli(c.sourceRef) : null
    out.push({
      id: c.id,
      kind: c.source === 'cli' ? 'cli' : c.source === 'role' ? 'role' : 'temp',
      name: c.title,
      provider: c.provider,
      model: c.model,
      status:
        phase === 'working'
          ? 'running'
          : phase === 'awaiting_user'
            ? 'awaiting_user'
            : phase === 'failed' || phase === 'interrupted'
              ? 'failed'
              : 'idle',
      resumable: c.source !== 'cli' || (!!c.externalSession && !!cli?.resumeArgs),
      createdAt: c.createdAt,
    })
  }
  return out
}

export function makeDelegate(ctx: {
  deps: DelegateDeps
  workspaceRoot: string
  /** 发起派发的会话。子 agent 均归属于该会话，进度事件也发送给它。 */
  conversationId: ConversationId
  /**
   * 将一条回执投递到该会话：会话忙碌时排入队列，在下一个 step 边界注入；空闲时立即启动一轮。
   *
   * **由调用方注入，不直接 import**：该函数与 `message.send` 是同一个实现（`run-control.ts`），
   * 而它需要调用 `startRun`，直接 import 会使 `run-control` ↔ `delegate` 成环。
   */
  deliver: (followUp: FollowUp) => void
  operator?: () => FollowUp['operator']
  compact: (child: ConversationId, signal: AbortSignal) => ReturnType<DelegatePort['compact']>
}): DelegatePort {
  const { deps, workspaceRoot, conversationId, deliver } = ctx

  /**
   * 本轮各次外部 CLI 已报告的工作区相对路径。一个 `makeDelegate` 对应一个
   * `Session`，即一轮（`run-control.ts` 为每条消息新建）。
   *
   * 观察器用它对账：删除整个目录时，递归 watch 只给出该目录的一条事件，目录中的文件
   * 在两个来源中均不可见；不对账时这些文件停留在最后一次观察到的状态。
   */
  const reported = new Set<string>()

  /**
   * 角色与团队规则**每次直接读取文件**，不经由 `acquireExtensions`。
   *
   * 扩展由引用计数缓存，服务运行期间始终持有一份；经由缓存读取时，模型在本轮用 `define_role`
   * 新建的角色在同一轮派发任务时不可见。设置页的接口（`api/team.ts`）出于同样的原因也直接读取文件。
   */
  const team = async () => {
    const cfg = await loadTeamConfig(workspaceRoot)
    return { roles: cfg.roles, rules: cfg.rules }
  }

  /**
   * 父会话当前的「接口 × 模型」。子 agent 未指定模型时沿用该组合，而不是 `config.active`。
   * **每次实时读取**：模型是会话级属性，用户可随时在界面上切换。
   */
  const inherited = (): ModelRef | undefined => {
    const c = getConversation(deps.store, conversationId)
    return c?.provider && c.model ? { provider: c.provider, model: c.model } : undefined
  }

  /** 确定本次使用的接口与模型：指定了模型时解析该模型，未指定时继承父会话。 */
  const pick = (
    named?: string,
    provider?: string,
  ): { explicit?: ModelRef; inherit?: ModelRef } | { error: string } => {
    if (provider && !named) return { error: `指定接口 ${provider} 时必须同时指定模型` }
    if (named) {
      const r = resolveMemberModel(named, deps.config, provider)
      return 'error' in r ? r : { explicit: r }
    }
    const pair = inherited()
    return pair ? { inherit: pair } : {}
  }

  /** 本会话已有的子 agent。 */
  const children = () => listChildConversations(deps.store, conversationId)

  /**
   * 续接时给出了新名称：写入子会话标题并广播。回执、图节点与运行上下文中的子 agent 清单都取该标题，
   * 子 agent 转而承担另一项任务后，三处一并显示新名称。
   */
  const retitle = (conversation: Conversation, name: string | undefined): Conversation => {
    if (!name || name === conversation.title) return conversation
    const renamed = setConversationTitle(deps.store, conversation.id, name)
    if (!renamed) return conversation
    deps.bus.publish(
      {
        type: 'conversation.updated',
        conversationId: renamed.id,
        provider: renamed.provider,
        model: renamed.model,
        title: renamed.title,
        mode: renamed.mode,
        updatedAt: renamed.updatedAt,
      },
      renamed.id,
    )
    return renamed
  }

  /**
   * 解析派发目标。已有子 agent 按 id 取得，并校验其属于本会话；新建时立即写入一条会话记录，
   * id 随即固定，进度事件与图卡片在子 agent 开始运行之前即可取得入口。
   *
   * 角色库与 CLI 清单在开头一次读取，其后全部同步执行：停止只需在读取之后检查一次，
   * 检查通过之后不再有 await，停止无法插入到改名、新建子会话与登记之间。
   */
  const resolveTarget = async (
    target: SubagentTarget,
    task: string,
    signal: AbortSignal,
    wanted: DispatchWanted,
  ): Promise<Resolved | { error: string }> => {
    const { model, provider, handoff } = wanted
    const [{ roles }, clis] = await Promise.all([team(), detectClis()])
    if (signal.aborted) return { error: '已停止' }
    const findDetected = (id: string) => clis.find((c) => c.id === id)
    const parent = getConversation(deps.store, conversationId)
    if (!parent) return { error: '未找到当前会话' }
    /** 内置子 agent 的档位按子会话的接口与模型计算；新建时在创建子会话之前调用，校验失败不留下空会话。 */
    const effortOf = (ref: ModelRef, role: Role | null) =>
      memberEffort(ref, deps.config, wanted.effort, role)
    /** 外部 CLI 的档位原样传给 CLI，只确认厂商表声明了对应参数；检查时机同上。 */
    const cliEffortOf = (cli: CliAgent): { effort?: EffortLevel } | { error: string } => {
      if (!wanted.effort) return {}
      if (!cli.effortArgs) return { error: `${cli.id} 没有思考强度参数，无法指定 ${wanted.effort}` }
      return { effort: wanted.effort }
    }
    /** 在改名或新建子会话之前完成交接核对，随后重新检查中止信号，避免越界或中途停止留下空子会话。 */
    const checkHandoff = async (spec: {
      workspaceId: string
      provider: string
      model: string
      title: string
      source: SubagentKind | null
      sourceRef?: string | null
      role: Role | null
      cli: CliAgent | null
    }): Promise<{ prompt?: string; note?: string } | { error: string }> => {
      if (!handoff) return {}
      const checked = await prepareSubagentHandoff({
        handoff,
        task,
        workspaceRoot,
        parent,
        target: {
          workspaceId: spec.workspaceId,
          provider: spec.provider,
          model: spec.model,
          title: spec.title,
          source: spec.source,
          ...(spec.sourceRef !== undefined ? { sourceRef: spec.sourceRef } : {}),
        },
        role: spec.role,
        cli: spec.cli,
        parentReadHash: (realPath) => fileReadHash(deps.store, conversationId, realPath),
      })
      if (signal.aborted) return { error: '已停止' }
      if (!checked.ok) return { error: checked.error }
      return {
        prompt: checked.prompt,
        ...(checked.note ? { note: checked.note } : {}),
      }
    }
    const joinNotes = (...parts: (string | undefined)[]): { note?: string } => {
      const joined = parts.filter((s): s is string => Boolean(s)).join('；')
      return joined ? { note: joined } : {}
    }

    /**
     * 内置技能只能由经云端接口发送的子 agent 读取。任务写明了内置技能的地址时拒绝派发：照常派发时，子 agent 执行到读取
     * 才失败，此前的费用已经产生。只提到名称时附一句说明：同名的本地技能仍可使用。
     */
    const checkSkills = (executor: string): { note?: string } | { error: string } => {
      if (executor === CLOUD_PROVIDER) return {}
      const packages = deps.builtinSkills?.(conversationId)?.packages ?? []
      const addressed = packages.find((p) => task.includes(cloudSkillDir(p.id)))
      if (addressed) {
        return {
          error: `任务要求读取内置技能 ${addressed.name}（${cloudSkillDir(addressed.id)}），而该子 agent 使用的不是账号提供的对话模型，无法读取。请改派账号提供的模型，或去掉任务中的该地址`,
        }
      }
      const named = packages.filter((p) => task.includes(p.name)).map((p) => p.name)
      return named.length
        ? {
            note: `该子 agent 使用的不是账号提供的对话模型，无法读取内置技能 ${named.join('、')}，只能使用同名的本地技能`,
          }
        : {}
    }

    if ('subagent' in target) {
      if (model || provider) {
        return { error: '续接已有子 agent 时不能另行指定模型，子 agent 沿用其原有会话' }
      }
      const child = getConversation(deps.store, target.subagent as ConversationId)
      if (!child || child.parentConversationId !== conversationId) {
        return { error: `本会话中没有子 agent ${target.subagent}` }
      }
      const skills = checkSkills(child.provider)
      if ('error' in skills) return skills
      if (child.source === 'cli') {
        const cli = child.sourceRef ? findDetected(child.sourceRef) : null
        if (!cli) return { error: `本机未识别到 ${child.sourceRef}` }
        const effort = cliEffortOf(cli)
        if ('error' in effort) return effort
        const checked = await checkHandoff({
          workspaceId: child.workspaceId,
          provider: child.provider,
          model: child.model,
          title: target.name ?? child.title,
          source: child.source,
          sourceRef: child.sourceRef,
          role: null,
          cli,
        })
        if ('error' in checked) return checked
        const history =
          child.externalSession && cli.resumeArgs
            ? checked
            : cliHistoryHandoff(
                deps.store,
                conversationId,
                child.id,
                cli.id,
                checked.prompt ?? task,
              )
        if ('error' in history) return history
        return {
          conversation: retitle(child, target.name),
          role: null,
          cli,
          created: false,
          ...effort,
          ...history,
        }
      }
      const found =
        child.source === 'role' ? roles.find((r) => r.id === child.sourceRef) : undefined
      const effort = effortOf({ provider: child.provider, model: child.model }, found ?? null)
      if ('error' in effort) return effort
      const checked = await checkHandoff({
        workspaceId: child.workspaceId,
        provider: child.provider,
        model: child.model,
        title: target.name ?? child.title,
        source: child.source,
        sourceRef: child.sourceRef,
        role: found ?? null,
        cli: null,
      })
      if ('error' in checked) return checked
      const conversation = retitle(child, target.name)
      const base = {
        conversation,
        cli: null,
        created: false,
        ...effort,
        ...(checked.prompt ? { prompt: checked.prompt } : {}),
      }
      if (found) return { ...base, role: found, ...joinNotes(skills.note, checked.note) }
      if (conversation.source === 'role') {
        return {
          ...base,
          role: tempRole(conversation.title),
          ...joinNotes(
            `角色 ${conversation.sourceRef} 已不在 team.json，本次按临时子 agent 运行（无系统提示词与工具限制）`,
            skills.note,
            checked.note,
          ),
        }
      }
      return {
        ...base,
        role: tempRole(conversation.title),
        ...joinNotes(skills.note, checked.note),
      }
    }

    if (target.kind === 'cli') {
      // 外部 CLI 使用自身的模型。此处直接返回错误，不要忽略模型参数照常执行：忽略时界面显示的模型与实际使用的模型不一致。
      if (model || provider) {
        return {
          error: `${target.cli} 使用自身的模型，无法指定 ${provider ? `${provider}/` : ''}${model ?? ''}`,
        }
      }
      const cli = findDetected(target.cli)
      if (!cli) return { error: `本机未识别到 ${target.cli}` }
      const effort = cliEffortOf(cli)
      if ('error' in effort) return effort
      const skills = checkSkills('cli')
      if ('error' in skills) return skills
      const title = target.name ?? `${cli.vendor} ${cli.id}`
      const checked = await checkHandoff({
        workspaceId: parent.workspaceId,
        provider: 'cli',
        model: cli.id,
        title,
        source: 'cli',
        sourceRef: cli.id,
        role: null,
        cli,
      })
      if ('error' in checked) return checked
      const conversation = createConversation(deps.store, {
        workspaceId: parent.workspaceId,
        provider: 'cli',
        model: cli.id,
        title,
        source: 'cli',
        sourceRef: cli.id,
        parentConversationId: conversationId,
      })
      return {
        conversation,
        role: null,
        cli,
        created: true,
        ...effort,
        ...(checked.prompt ? { prompt: checked.prompt } : {}),
        ...joinNotes(skills.note, checked.note),
      }
    }

    const picked = pick(model, provider)
    if ('error' in picked) return picked
    let role: Role
    if (target.kind === 'role') {
      const found = roles.find((r) => r.id === target.role)
      if (!found) return { error: `本项目中没有角色 ${target.role}` }
      role = found
    } else {
      role = tempRole(target.name)
    }
    const active = memberModel(role, deps.config, picked)
    if ('error' in active) return active
    const effort = effortOf(active, role)
    if ('error' in effort) return effort
    const skills = checkSkills(active.provider)
    if ('error' in skills) return skills
    const title = target.name ?? role.name
    const checked = await checkHandoff({
      workspaceId: parent.workspaceId,
      provider: active.provider,
      model: active.model,
      title,
      source: target.kind,
      sourceRef: target.kind === 'role' ? role.id : null,
      role: target.kind === 'role' ? role : null,
      cli: null,
    })
    if ('error' in checked) return checked
    const conversation = createConversation(deps.store, {
      workspaceId: parent.workspaceId,
      provider: active.provider,
      model: active.model,
      title,
      source: target.kind,
      ...(target.kind === 'role' ? { sourceRef: role.id } : {}),
      parentConversationId: conversationId,
    })
    return {
      conversation,
      role,
      cli: null,
      created: true,
      ...effort,
      ...(checked.prompt ? { prompt: checked.prompt } : {}),
      ...joinNotes(skills.note, checked.note),
    }
  }

  /**
   * 节点的名称与种类，用于在图上写入状态。同步函数：角色、CLI、已有子 agent 三份清单在图开始运行前读取一次。
   * 续接已有子 agent 时种类只能从其会话记录取得：参数中只有 id。
   */
  const describeWith =
    (roles: Role[], clis: CliAgent[], existing: Conversation[]) =>
    (target: SubagentTarget): { label: string; kind?: SubagentKind } | null => {
      if ('subagent' in target) {
        const c = existing.find((x) => x.id === target.subagent)
        return c ? { label: target.name ?? c.title, ...(c.source ? { kind: c.source } : {}) } : null
      }
      if (target.kind === 'temp') return { label: target.name, kind: 'temp' }
      if (target.kind === 'role') {
        const r = roles.find((x) => x.id === target.role)
        return r ? { label: target.name ?? r.name, kind: 'role' } : null
      }
      const cli = clis.find((x) => x.id === target.cli)
      return cli ? { label: target.name ?? `${cli.vendor} ${cli.id}`, kind: 'cli' } : null
    }

  /**
   * 节点状态变化：先写入所在卡片的 step，再广播。单次派发与图上的节点使用同一路径：单次派发即
   * 只有一个节点的图。**先写入账本再广播**：界面切换到其他会话期间会错过广播，切换回来时从 step 回放。
   * 没有 `stepId` 的调用（没有卡片）不记录任何内容。
   */
  const note =
    (at: { runId: string; stepId?: string }, nodeId: string) =>
    (state: NodeState): void => {
      if (!at.stepId) return
      setStepNodeState(deps.store, at.stepId as StepId, nodeId, state)
      deps.bus.publish(
        { type: 'team.member', runId: at.runId as RunId, stepId: at.stepId, nodeId, state },
        conversationId,
      )
    }

  /**
   * 产出经过投递限制时使用的上下文。**摘录长度按父会话当前模型的窗口计算**：回执进入的是父会话的上下文。
   * 模型不在配置中时按未收录模型的保守窗口计算，不因此拒绝发送回执。
   */
  const deliveryContext = (runId: string) => {
    const conv = getConversation(deps.store, conversationId)
    const stored = resolveModel(
      deps.config,
      conv?.provider && conv.model ? { provider: conv.provider, model: conv.model } : undefined,
    )
    const spec = applySpecOverride(
      lookupModel(
        stored?.model ?? conv?.model ?? '',
        stored?.kind ?? 'openai_chat_completions',
        undefined,
        stored?.spec?.base,
      ),
      stored?.spec,
    )
    return {
      sink: new RuntimeSink(deps.store, deps.content, runId as RunId),
      contextWindow: spec.contextWindow,
      density: spec.density as TokenDensity,
    }
  }

  /**
   * 子 agent 的产出经过投递限制。**不能省略此步骤**：产出没有上限，一次中途被终止的外部 CLI
   * 回执实测为二十六万字符；整段进入上下文后压缩无法处理（单条消息超过压缩保留的
   * 上下文末尾），该轮的读数会直接超出窗口。超出摘录尺寸的部分写入磁盘，正文中保留定位符。
   */
  const excerpt = (at: DispatchAt, nodeId: string, body: string): string => {
    if (!body) return ''
    return deliverAgentOutput(deliveryContext(at.runId), {
      toolName: at.workflow ? 'workflow' : 'subagent',
      sourceType: at.workflow ? `workflow:${nodeId}` : 'subagent',
      body,
      ...(at.workflow ? { share: at.workflow.share } : {}),
    }).text
  }

  /** 将一条回执加入队列。id 只需唯一：它用于队列去重与卡片寻址。 */
  const send = (content: string, origin: 'subagent' | 'workflow'): void => {
    deliver({ id: `rc_${crypto.randomUUID()}`, content, steer: true, origin })
  }

  // ─────────────────────────── 派发 ───────────────────────────

  const dispatch: DelegatePort['dispatch'] = async (input) => {
    return start(input.target, input.task, {
      runId: input.runId,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      nodeId: input.nodeId ?? SUBAGENT_NODE_ID,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.handoff ? { handoff: input.handoff } : {}),
    })
  }

  /**
   * 派发后立即返回。执行完毕后由 `complete` 写入终态并发送回执。
   *
   * controller **不关联任何 run 的信号**：子 agent 的生命期跟随会话，
   * 只有三处能停止它：按会话停止、删除会话、服务退出，均经由运行表。
   */
  const start = async (
    target: SubagentTarget,
    task: string,
    at: DispatchAt & DispatchWanted,
  ): Promise<Awaited<ReturnType<DelegatePort['dispatch']>>> => {
    const nodeId = at.nodeId ?? SUBAGENT_NODE_ID
    /*
     * 未能启动同样是该节点的终态：不写入时卡片上该节点始终停留在等待，而工具已报告无法派发。
     * 图节点还须继续推进：该节点没有完成回调，不推进时整张图停滞于此，检查点回执不再发送。
     */
    const refuse = (
      state: { label: string; kind?: SubagentKind; subagentId?: ConversationId },
      error: string,
    ) => {
      note(at, nodeId)({ phase: 'failed', ...state, error })
      if (at.workflow) continueGraph(at.workflow.workflowId, at, { nodeId })
      deps.runs.announce(conversationId, 'latest')
      return { ok: false as const, error }
    }
    /*
     * 先登记再解析目标。解析需要 await，登记之前的停止无法到达本次派发：节点被写为中断，
     * 子 agent 随后照常启动，其回执在停止之后再发起一轮。子 agent id 在解析之后才确定，
     * 因此先以本次派发的临时键登记，解析完成后改用子 agent id，两次登记之间没有 await。
     */
    const controller = new AbortController()
    const dispatchKey = `dispatch_${crypto.randomUUID()}`
    deps.subagents.add(conversationId, dispatchKey, {
      name: targetLabel(target),
      kind: 'subagent' in target ? 'temp' : target.kind,
      controller,
    })
    deps.runs.announce(conversationId)
    let resolved: Awaited<ReturnType<typeof resolveTarget>>
    try {
      resolved = await resolveTarget(target, task, controller.signal, at)
    } catch (err) {
      // 解析期间账本读写抛出：与其他无法派发的原因同一出口（`refuse`），该节点以失败结束。
      resolved = { error: err instanceof Error ? err.message : String(err) }
    } finally {
      deps.subagents.remove(conversationId, dispatchKey, controller)
    }
    // 与执行中被停止的节点相同：写入中断，不推进图，不发送回执。
    if (controller.signal.aborted) {
      note(
        at,
        nodeId,
      )({
        phase: 'interrupted',
        label: targetLabel(target),
        ...('subagent' in target
          ? { subagentId: target.subagent as ConversationId }
          : { kind: target.kind }),
        error: '已停止',
      })
      deps.runs.announce(conversationId)
      return { ok: false as const, error: '已停止' }
    }
    if ('error' in resolved) {
      // 只提供子 agent id 时无法判定种类：该会话未能解析，无法取得记录。
      return refuse(
        { label: targetLabel(target), ...('subagent' in target ? {} : { kind: target.kind }) },
        resolved.error,
      )
    }

    const id = resolved.conversation.id
    const label = resolved.conversation.title
    const kindOf = resolved.conversation.source ? { kind: resolved.conversation.source } : {}
    const dispatchTask = resolved.prompt ?? task
    /*
     * 子会话与顶层会话使用同一个占位：同一会话同时只运行一轮。检查与占位在同一个同步块中完成，
     * 与解析目标之后的登记之间没有 await。不占位时，向运行中的子 agent 再次派发会在同一会话中
     * 启动第二个循环，两轮同时写入同一批文件。占位登记本次派发的 controller，按子会话停止时经由它中止；
     * 占位由 `perform` 在其 finally 中释放。
     */
    if (!deps.runs.reserve(id, controller)) {
      /*
       * 正在执行的内置子 agent：任务排入它自己的跟进队列，在它下一个 step 边界注入，与用户向顶层会话插入消息是同一条路径。
       * 不写入节点状态：子 agent 的状态按最后一次出现在卡片上的节点判定（`listSubagents`），本次调用不开始也不结束任何执行。
       * 外部 CLI 没有队列，图节点按节点推进，两者仍拒绝。
       */
      if (
        !deps.runs.updating &&
        !resolved.cli &&
        !at.workflow &&
        deps.subagents.listOf(conversationId).some((entry) => entry.subagentId === id)
      ) {
        const operator = ctx.operator?.()
        deps.runs.enqueue(id, {
          id: `rc_${crypto.randomUUID()}`,
          content: dispatchTask,
          ...(operator ? { operator } : {}),
          steer: true,
        })
        return {
          ok: true,
          subagentId: id,
          name: label,
          ...kindOf,
          created: false,
          injected: true,
          ...(resolved.note ? { note: resolved.note } : {}),
        }
      }
      return refuse(
        { label, ...kindOf, subagentId: id },
        deps.runs.updating
          ? '应用正在更新，请稍后再派发'
          : `子 agent ${label} 正在执行，回执返回后再派发`,
      )
    }

    const started = Date.now()
    // 占位之后紧接着调用 `perform`：登记运行表与写入「进行中」都在它的 try 中，任何一步抛出都释放占位。
    void perform(resolved, dispatchTask, at, controller)
      .then((outcome) => complete(resolved, at, outcome, controller, started))
      .catch((err) => {
        // `perform` 内部捕获异常、不抛出，到达此处的是完成回调中的意外异常：
        // **必须写入终态**，否则卡片上该节点停留在「进行中」，且之后没有任何路径会再处理它。
        complete(
          resolved,
          at,
          { phase: 'failed', output: '', error: err instanceof Error ? err.message : String(err) },
          controller,
          started,
        )
      })
      .catch((err) => unrecorded(at, label, err, resolved))

    return {
      ok: true,
      subagentId: id,
      name: label,
      ...kindOf,
      created: resolved.created,
      ...(resolved.note ? { note: resolved.note } : {}),
    }
  }

  /**
   * 实际启动执行。**不抛出异常**：失败以返回值表示，终态由 `complete` 统一写入。
   *
   * 调用前 `start` 已占用子会话，占位在本函数的 finally 中释放：占位之后的每一步（登记运行表、写入
   * 「进行中」、成员轮次、外部 CLI）都在同一个 try 中，任何一步抛出都不会留下占位。
   * 同步部分（直到第一个 await）在 `start` 返回之前执行，返回时节点已是「进行中」。
   *
   * 成员轮次以失败结束时不重新派发，失败回执立即交付给父会话：一次请求在轮内按 30 秒、2 分钟、5 分钟自动重发 3 次
   * （`RunInput.transientResend`），用尽后的报错列出各次不同的失败原因，父会话据此决定改用其他接口或模型，还是再次派发。
   * 不要在派发一侧另加重新派发：每次重新派发又含一整轮重发，父会话在整段时间内只能得到「仍在执行」。
   */
  const perform = async (
    resolved: Resolved,
    task: string,
    at: DispatchAt,
    controller: AbortController,
  ): Promise<Outcome> => {
    const { signal } = controller
    const { conversation, role, cli } = resolved
    const notes: string[] = resolved.note ? [resolved.note] : []
    const nodeId = at.nodeId ?? SUBAGENT_NODE_ID
    try {
      deps.subagents.add(conversationId, conversation.id, {
        name: conversation.title,
        kind: conversation.source ?? 'temp',
        controller,
      })
      note(
        at,
        nodeId,
      )({
        phase: 'working',
        label: conversation.title,
        ...(conversation.source ? { kind: conversation.source } : {}),
        subagentId: conversation.id,
      })
      if (cli) {
        // 外部 CLI 是本机的另一个进程，执行完毕之前写入的内容只能经由观察器推送获知。
        const stepId = at.stepId
        // 必须先打开观察窗口再启动进程：窗口起点之前写入的文件无法判定为该 CLI 新建。
        // 无法启动时关闭窗口：不关闭则该窗口始终排在最前，此后的窗口无法收到任何事件。
        const changeWindow = openChangeWindow(workspaceRoot, {
          reported,
          env: gitEnv(deps.config),
        })
        const r = await runCli(cli, {
          prompt: task,
          workspaceRoot,
          signal,
          ...(conversation.externalSession && cli.resumeArgs
            ? { resume: conversation.externalSession }
            : {}),
          ...(resolved.effort ? { effort: resolved.effort } : {}),
          // 外部 CLI 使用自身的 key 执行；QyWork 配置中的 key 对它没有用途，按值剥离。
          secrets: collectSecrets(deps.config),
          ...(stepId
            ? {
                onChunk: (delta: string) =>
                  deps.bus.publish(
                    { type: 'team.output', runId: at.runId as RunId, stepId, nodeId, delta },
                    conversationId,
                  ),
              }
            : {}),
          // 不终止 CLI：经回执的同一投递入口告知父会话，由它决定继续等待或停止（`stop_subagent`）。
          onIdle: () =>
            send(
              `[子 agent] ${SUBAGENT_KIND_LABEL[conversation.source ?? 'temp']} ${conversation.title}` +
                `（subagentId ${conversation.id}）仍在运行：连续 ${MAX_TIMEOUT_MS / 1000} 秒没有输出，` +
                '检查时它的进程树也没有占用 CPU、没有读写磁盘。需要时用 stop_subagent 停止，或继续等待。',
              'subagent',
            ),
        }).catch(async (e: unknown) => {
          await changeWindow.close()
          throw e
        })
        const watched = await changeWindow.close()
        for (const c of watched.changes) {
          if (c.changeType === 'deleted') reported.delete(c.path)
          else reported.add(c.path)
        }
        // 观察范围不完整时必须告知模型：不说明时，观察遗漏与确实没有改动无法区分。
        if (watched.incomplete) notes.push('工作区观察范围不完整，本次的文件改动清单可能有遗漏')
        // 无论成败均记录会话句柄：执行失败时更需要续接会话以确认中断位置。
        if (r.session) setConversationExternalSession(deps.store, conversation.id, r.session)
        else if (!conversation.externalSession) {
          notes.push('该 CLI 未提供会话号，再次派发时只能根据本会话保存的派发记录交接')
        }
        return {
          phase: r.ok ? 'done' : 'failed',
          output: r.output,
          ...(r.error ? { error: r.error } : {}),
          ...(notes.length ? { note: notes.join('；') } : {}),
          ...(watched.changes.length ? { fileChanges: watched.changes } : {}),
        }
      }

      const { rules } = await team()
      const res = await runBuiltinMember(
        {
          role: role ?? tempRole(conversation.title),
          prompt: task,
          signal,
          conversationId: conversation.id,
          ...(at.stepId ? { dispatch: { stepId: at.stepId as StepId, nodeId } } : {}),
          ...(resolved.effort ? { effort: resolved.effort } : {}),
        },
        {
          deps,
          workspaceRoot,
          operator: ctx.operator?.(),
          ...(rules.shared ? { shared: rules.shared } : {}),
          // 子会话的事件按**子会话自身的 id** 发布；图卡片的进度属于父会话，由上方的 `note` 发布。
          onEvent: (ev, cid) => deps.bus.publish(ev, cid),
        },
      )
      if (res.note) notes.push(res.note)
      return {
        phase: res.phase,
        output: res.output,
        ...(res.error ? { error: res.error } : {}),
        ...(notes.length ? { note: notes.join('；') } : {}),
        usage: res.usage,
      }
    } catch (err) {
      // 成员会话内部捕获异常、不抛出（`team-run.ts`），到达此处的是装配阶段的意外异常。
      return {
        phase: 'failed',
        output: '',
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      deps.runs.release(conversation.id)
    }
  }

  /** 派发结束或被父会话停止时清空成员队列；只有未处理的父会话指令需要返回。 */
  function takeUnreadInstructions(child: ConversationId): string[] {
    return deps.runs
      .takeMatching(child, () => true)
      .filter((f) => !f.origin)
      .map((f) => f.content)
  }

  /**
   * 子 agent 进入终态：写入节点状态、发送回执、继续派发图上的后续节点。
   *
   * **被中断的子 agent 不发送回执。** 停止该会话与服务退出的含义均为停止该会话的全部执行：
   * 投递回执会在停止后再启动一轮，与用户的操作相反，图也不再推进。
   * 父会话用 `stop_subagent` 停止单个子 agent 时，停止由父会话发起、工具结果已告知，同样不回执；
   * 但图须继续推进：其余节点照常执行，不推进时该节点若是最后一个在执行的节点，检查点回执不再到达。
   * 中断事实写入节点状态，模型下次被唤醒时可从快照中读取。
   * 用户在界面上单独停止一个子 agent 时（`subagent.stop`）按失败发送回执，图照常推进：父会话的模型没有发起这次停止，
   * 不回执时它无从得知。
   */
  const complete = (
    resolved: Resolved,
    at: DispatchAt,
    outcome: Outcome,
    controller: AbortController,
    started: number,
  ): void => {
    const id = resolved.conversation.id
    const label = resolved.conversation.title
    const kindOf = resolved.conversation.source ? { kind: resolved.conversation.source } : {}
    const nodeId = at.nodeId ?? SUBAGENT_NODE_ID
    const missed = takeUnreadInstructions(id)
    deps.subagents.remove(conversationId, id, controller)

    const phase = controller.signal.aborted ? 'interrupted' : outcome.phase
    const interrupted = phase === 'interrupted'
    const reason = controller.signal.reason as { source?: unknown; single?: unknown } | undefined
    const stoppedByParent = reason?.source === 'parent_agent'
    const stoppedByUser = reason?.single === true && reason.source === 'user'
    const output = interrupted ? '' : excerpt(at, nodeId, outcome.output)
    const error = interrupted
      ? stoppedByParent
        ? '已由当前会话停止'
        : stoppedByUser
          ? '已由用户停止'
          : '已停止'
      : outcome.error
    note(
      at,
      nodeId,
    )({
      phase,
      label,
      ...kindOf,
      subagentId: id,
      durationMs: Date.now() - started,
      ...(error ? { error } : {}),
      ...(output ? { output } : {}),
      ...(outcome.note ? { note: outcome.note } : {}),
      ...(outcome.fileChanges?.length ? { fileChanges: outcome.fileChanges } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    })
    // 回执可能同步启动父会话下一轮，须在投递后判定父会话是否结束。
    try {
      if (interrupted && !stoppedByUser) {
        if (stoppedByParent && at.workflow) {
          continueGraph(at.workflow.workflowId, at, { nodeId, stoppedByParent: true })
        }
        return
      }
      if (at.workflow) {
        continueGraph(at.workflow.workflowId, at, { nodeId })
        return
      }
      const unread = missed.length
        ? `以下 ${missed.length} 条补充指令在子 agent 结束前未送达，需要时再次派发：\n${missed.map((m) => `- ${m}`).join('\n')}`
        : ''
      send(
        [
          head(resolved, phase, error, outcome.usage),
          phase === 'awaiting_user' && outcome.note,
          output,
          unread,
        ]
          .filter(Boolean)
          .join('\n'),
        'subagent',
      )
    } finally {
      deps.runs.announce(conversationId, interrupted && !stoppedByUser ? undefined : 'latest')
    }
  }

  /** 回执首行：执行者、结果与用量。种类名称与界面、提示词使用同一张表。 */
  const head = (
    resolved: Resolved,
    phase: Outcome['phase'],
    error?: string,
    usage?: DispatchUsage,
  ): string => {
    const kind = resolved.conversation.source ?? 'temp'
    const who = `${SUBAGENT_KIND_LABEL[kind]} ${resolved.conversation.title}`
    const tail =
      phase === 'done'
        ? '已返回'
        : phase === 'awaiting_user'
          ? '等待用户回复'
          : `失败：${error ?? '未说明原因'}`
    const spent = usage ? `。${usageText(usage)}` : ''
    return `[子 agent 回执] ${who}（subagentId ${resolved.conversation.id}）${tail}${spent}`
  }

  /**
   * 节点终态未能写入账本（写入本身抛出）时的出口：记录日志并直接发送失败回执，不再写入账本。
   * 再次写入同样会失败；不处理时成为未处理的拒绝，服务进程随之退出。
   * 图节点按图回执的格式发送；单次派发按子 agent 回执的格式发送，需要 `resolved`。
   */
  const unrecorded = (
    at: DispatchAt,
    label: string,
    err: unknown,
    resolved: Resolved | null,
  ): void => {
    const nodeId = at.nodeId ?? SUBAGENT_NODE_ID
    const error = err instanceof Error ? err.message : String(err)
    log.error('team', `节点 ${nodeId} 的终态未能写入账本：${error}`, { conversationId })
    if (at.workflow) {
      send(
        `[workflow 回执] ${nodeId}（${label}）失败：${error}\nworkflowId=${at.workflow.workflowId}`,
        'workflow',
      )
    } else if (resolved) {
      send(head(resolved, 'failed', error), 'subagent')
    }
  }

  // ─────────────────────────── 图 ───────────────────────────

  /** 图节点产出摘录所占的份额（单份视图尺寸的 1/share）：同一条检查点回执中的各节点平分。 */
  const shareOf = (nodes: WorkflowNode[], nodeId: string): number => {
    const checkpoint = nodes.find(
      (node): node is WorkflowCheckpointNode =>
        node.kind === 'checkpoint' && node.needs.includes(nodeId),
    )
    if (!checkpoint) return 1
    const agents = checkpoint.needs.filter((id) =>
      nodes.some((node) => node.id === id && node.kind !== 'checkpoint'),
    )
    return Math.max(1, agents.length)
  }

  /** 将推进器本次的计算结果写入账本并执行：跳过、排队、待派发的节点与已到达的检查点。 */
  const applyAdvance = (
    result: AdvanceResult,
    projection: WorkflowProjection,
    at: { runId: string; stepId?: string },
  ): void => {
    for (const skipped of result.skipped) note(at, skipped.nodeId)(skipped.state)
    for (const queued of result.queued) note(at, queued.nodeId)(queued.state)
    for (const plan of result.dispatch) startNode(plan, projection, at)
    if (result.checkpoint) sendCheckpointReceipt(projection, result.checkpoint)
  }

  const startNode = (
    plan: NodeDispatch,
    projection: WorkflowProjection,
    at: { runId: string; stepId?: string },
  ): void => {
    /*
     * 先同步占用该节点，再解析目标。
     *
     * 解析需要 await（读取角色库、探测 CLI），期间另一节点执行完毕会再次推进，
     * 而此时该节点在账本中尚无状态，推进器会再次派发它，同一节点因此有两个子 agent。
     */
    const prior = projection.states[plan.nodeId]
    const label = prior?.label ?? targetLabel(plan.target)
    note(
      at,
      plan.nodeId,
    )({
      phase: 'working',
      label,
      ...(prior?.kind ? { kind: prior.kind } : {}),
    })
    const dispatchAt = {
      runId: at.runId,
      ...(at.stepId ? { stepId: at.stepId } : {}),
      nodeId: plan.nodeId,
      workflow: {
        workflowId: projection.workflowId,
        share: shareOf(projection.nodes, plan.nodeId),
      },
      ...(plan.provider ? { provider: plan.provider } : {}),
      ...(plan.model ? { model: plan.model } : {}),
      ...(plan.effort ? { effort: plan.effort } : {}),
    }
    // 无法派发的原因（含账本读取失败）由 `start` 写为该节点的失败终态；到达此处的拒绝只来自终态写入本身。
    void start(plan.target, plan.prompt, dispatchAt).catch((err) =>
      unrecorded(dispatchAt, label, err, null),
    )
  }

  /**
   * 节点执行完毕后继续推进该图：从账本重建投影，计算本次应派发的节点。
   *
   * **从账本重建，不在内存中保留图。** 任务派发通道每一轮新建，而节点执行完毕可能发生在若干轮
   * 之后；只有账本能跨轮记录图的执行进度。
   */
  const continueGraph = (
    workflowId: string,
    at: { runId: string; stepId?: string },
    just: { nodeId: string; stoppedByParent?: boolean },
  ): void => {
    let folded: ReturnType<typeof foldWorkflow>
    try {
      folded = foldWorkflow(listWorkflowRecords(deps.store, conversationId), workflowId)
    } catch (err) {
      // 读取图记录抛出（记录损坏、数据库错误）与折叠失败同一出口：发送回执，不再推进。
      folded = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (!folded.ok) {
      send(`[workflow 回执] ${workflowId} 的账本无法读取：${folded.error}`, 'workflow')
      return
    }
    const projection = folded.projection
    let result: AdvanceResult
    try {
      result = advance({
        plan: projection.nodes,
        goal: projection.goal,
        maxConcurrent: projection.maxConcurrent,
        states: projection.states,
        approvals: projection.approvals,
      })
    } catch (err) {
      send(
        `[workflow 回执] ${workflowId} 无法推进：${err instanceof Error ? err.message : String(err)}`,
        'workflow',
      )
      return
    }
    /*
     * 节点失败时先单独发送一条回执，其余节点照常执行：父会话无需等待整批执行完毕即可得知失败。
     * 只有检查点直接列出了该失败节点时才去重。经由被跳过的下游到达检查点时，
     * 检查点并不包含原失败节点，仍须单独回传其错误。
     * 父会话停止的节点不单独回执：停止由父会话发起，回执只会在其空闲时多唤醒一轮。
     */
    const includedInCheckpoint = projection.nodes.some(
      (node) =>
        node.kind === 'checkpoint' &&
        node.id === result.checkpoint &&
        node.needs.includes(just.nodeId),
    )
    const receipt = projection.results[just.nodeId]
    if (receipt?.status === 'awaiting_user') {
      const checkpoint = pendingCheckpoint(projection.nodes, projection.approvals)
      send(
        [
          `[workflow 回执] ${just.nodeId}（${receipt.label}）等待用户回复${receipt.usage ? `。${usageText(receipt.usage)}` : ''}`,
          receipt.note,
          receipt.output,
          `workflowId=${workflowId}，checkpointId=${checkpoint!.id}。条件满足后用 revise 续接节点 ${just.nodeId}。`,
        ]
          .filter(Boolean)
          .join('\n'),
        'workflow',
      )
    } else if (receipt?.status === 'failed' && !just.stoppedByParent && !includedInCheckpoint) {
      send(
        [
          `[workflow 回执] ${just.nodeId}（${receipt.label}）失败：${receipt.error ?? '未说明原因'}${receipt.usage ? `。${usageText(receipt.usage)}` : ''}`,
          `workflowId=${workflowId}`,
        ].join('\n'),
        'workflow',
      )
    }
    applyAdvance(result, projection, at)
  }

  /** 到达检查点：列出其每个上游节点的回执摘录，交由父会话决定 approve 或 revise。 */
  const sendCheckpointReceipt = (projection: WorkflowProjection, checkpointId: string): void => {
    const checkpoint = projection.nodes.find(
      (node): node is WorkflowCheckpointNode =>
        node.kind === 'checkpoint' && node.id === checkpointId,
    )
    if (!checkpoint) return
    const results = workflowResults(projection.nodes, projection.states)
    const cells = checkpoint.needs
      .map((id) => results[id])
      .filter((receipt): receipt is NonNullable<typeof receipt> => !!receipt)
      .map((receipt) => {
        const state =
          receipt.status === 'done' ? '已返回' : `失败：${receipt.error ?? receipt.status}`
        const body = [receipt.output, receipt.note].filter(Boolean).join('\n')
        const spent = receipt.usage ? `\n${usageText(receipt.usage)}` : ''
        return `### ${receipt.nodeId}（${receipt.label}）${state}${spent}\n${body || '无产出'}`
      })
    send(
      [
        `[workflow 回执] 检查点 ${checkpoint.label} 的上游已经全部返回`,
        ...cells,
        `workflowId=${projection.workflowId}，checkpointId=${checkpoint.id}`,
      ].join('\n\n'),
      'workflow',
    )
  }

  const port: DelegatePort = {
    resolveModel(name, provider) {
      const ref = resolveMemberModel(name, deps.config, provider)
      if ('error' in ref) return ref
      return { ...ref, effortLevels: effortLevelsOf(ref, deps.config) }
    },

    async targets() {
      const [{ roles }, clis] = await Promise.all([team(), detectClis()])
      return {
        roles: roles.map((r) => {
          // 接口与模型按派发时的同一规则（`memberModel`）求得：只写模型或只写接口的角色同样给出实际使用的模型。
          // 无法解析时给出 team.json 中的原值，派发时由同一规则报告原因。
          const pinned = r.provider || r.model ? memberModel(r, deps.config) : undefined
          const ref = pinned && !('error' in pinned) ? pinned : r
          return {
            id: r.id,
            name: r.name,
            description: r.description,
            ...(ref.provider ? { provider: ref.provider } : {}),
            ...(ref.model ? { model: ref.model } : {}),
            ...(r.effort ? { effort: r.effort } : {}),
          }
        }),
        clis: clis.map((c) => ({ id: c.id, vendor: c.vendor, connected: c.connected })),
      }
    },

    async subagents() {
      return listSubagents(deps, conversationId)
    },

    dispatch,

    inflight() {
      return deps.subagents.listOf(conversationId).map((entry) => ({ name: entry.name }))
    },

    /**
     * 回执经由 `deliver` 进入本会话的队列（本轮在运行，因此排入队列而不是另起一轮），子 agent 结束时从运行表移除；
     * 两者都会使队列或忙态变化（`RunManager.changed`），每次变化后重新判定。
     */
    async awaitReceipt(timeoutMs, signal) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const queue = deps.runs.queueOf(conversationId)
        if (queue.some((f) => f.origin)) return 'received'
        if (queue.some((f) => f.steer)) return 'message'
        if (!deps.subagents.listOf(conversationId).length) return 'idle'
        const left = deadline - Date.now()
        if (left <= 0 || !(await deps.runs.changed(conversationId, left, signal))) return 'timeout'
      }
    },

    async compact(subagentId, signal) {
      const child = getConversation(deps.store, subagentId as ConversationId)
      if (!child || child.parentConversationId !== conversationId)
        return { ok: false, message: `本会话中没有子 agent ${subagentId}` }
      if (child.source === 'cli')
        return { ok: false, message: '外部 CLI 自行管理会话上下文，不支持此压缩命令' }
      return ctx.compact(child.id, signal)
    },

    stop(subagentId) {
      // 注册表按本会话查找：其他会话的子 agent 在这里不可见，无法被停止。
      const name = deps.subagents.interrupt(conversationId, subagentId, 'parent_agent')
      if (name === null) {
        return { ok: false, error: `本会话中没有正在执行的子 agent ${subagentId}` }
      }
      // 停止由父会话发起、不发送回执，尚未读取的补充指令在停止的结果中返回给父会话，不在完成回调中静默丢弃。
      return { ok: true, name, dropped: takeUnreadInstructions(subagentId as ConversationId) }
    },

    /**
     * 推进工作流图。首次派发时校验并派发就绪的节点；审查动作先写入批准或修订，再派发下一批。
     * 两种调用均立即返回：节点执行完毕的回执与检查点回执由完成回调投递。
     */
    async runGraph(input) {
      const startedAt = Date.now()
      const [{ roles }, clis] = await Promise.all([team(), detectClis()])
      const listedAt = Date.now()
      const existing = children()
      const workflowId = input.call.kind === 'start' ? input.stepId : input.call.workflowId
      const at = { runId: input.runId, stepId: input.stepId }

      let projection: WorkflowProjection
      let review: OrchestratorReview | undefined
      if (input.call.kind === 'start') {
        projection = {
          workflowId,
          goal: input.call.goal,
          nodes: input.call.nodes,
          maxConcurrent: input.call.maxConcurrent,
          phase: 'running',
          results: {},
          states: {},
          approvals: {},
        }
      } else {
        // 排除本次调用的记录：其审查动作在下方直接应用，纳入折叠会导致应用两次。
        const folded = foldWorkflow(
          listWorkflowRecords(deps.store, conversationId, input.stepId as StepId),
          workflowId,
        )
        if (!folded.ok) return { ok: false, error: folded.error }
        projection = folded.projection
        /*
         * 此检查只拦截 approve。revise 对任意检查点均有效，包括已批准的与被中断的：
         * 若批准即解散子 agent，返工只能另行新建子 agent；被中断的图也依靠 revise 续接原有子 agent。
         */
        if (input.call.decision === 'approve') {
          if (projection.phase === 'failed') {
            return { ok: false, error: `工作流 ${workflowId} 已失败，请重新派发` }
          }
          if (projection.phase !== 'waiting_review') {
            return {
              ok: false,
              error: `工作流 ${workflowId} 当前不是待审查状态（${projection.phase}）`,
            }
          }
          if (projection.checkpointId !== input.call.checkpointId) {
            return {
              ok: false,
              error: `工作流 ${workflowId} 当前待审查的是 ${projection.checkpointId ?? '无'}，不是 ${input.call.checkpointId}`,
            }
          }
        }
        review = {
          checkpointId: input.call.checkpointId,
          decision: input.call.decision,
          note: input.call.note,
          revisions: input.call.revisions,
        }
      }

      // 实际运行中出现过工具开始执行数分钟后才写入第一个节点状态的情形，原因未明；开始执行前的耗时超过两秒时记录一条日志。
      const foldedAt = Date.now()
      if (foldedAt - startedAt > 2000) {
        log.warn('workflow', '开始执行前耗时过长', {
          totalMs: foldedAt - startedAt,
          listMs: listedAt - startedAt,
          foldMs: foldedAt - listedAt,
        })
      }

      let result: AdvanceResult
      try {
        // 图本身不合法（成环、悬空依赖、引用的目标不存在）与审查无效均在此处返回：
        // 这些是模型的参数错误，须原样告知模型，不能概括为「工具执行出错」。
        validatePlan(projection.nodes, {
          roles: new Set(roles.map((r) => r.id)),
          clis: new Set(clis.map((c) => c.id)),
          subagents: new Map(existing.map((c) => [c.id, c.title])),
        })
        result = advance({
          plan: projection.nodes,
          goal: projection.goal,
          maxConcurrent: projection.maxConcurrent,
          states: projection.states,
          approvals: projection.approvals,
          ...(review ? { review } : {}),
        })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }

      // 图开始运行时即将尚未派发的节点标为等待：刷新后界面显示全部节点，而不只是已运行的节点。
      if (input.call.kind === 'start') {
        const describe = describeWith(roles, clis, existing)
        for (const node of projection.nodes) {
          if (node.kind === 'checkpoint') continue
          const described = describe(node.target) ?? { label: targetLabel(node.target) }
          note(at, node.id)({ phase: 'waiting', ...described })
        }
      }
      applyAdvance(result, projection, at)

      const transition: WorkflowTransition = {
        workflowId,
        dispatched: result.dispatch.map((plan) => plan.nodeId),
        ...(result.review ? { review: result.review } : {}),
      }
      return { ok: true, transition, completed: result.completed }
    },
  }
  return port
}
