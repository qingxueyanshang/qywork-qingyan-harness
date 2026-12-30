/**
 * 编排中一个成员的运行方式：创建一条独立子会话，执行完毕后返回最终文本。
 *
 * 成员会话的事件按其自身的会话 id 广播，不归属于父会话：这些 runId 在父会话中不存在，
 * 归属于父会话时，前端会按未知的 runId 创建一条不存在的 run。
 * 父会话图卡上的进度只由 `team.member` 事件表达。
 *
 * 调用方是任务派发端口（`delegate.ts`）：`subagent` 派发一项任务、`workflow` 派发一张图，
 * 两条路径都汇入此处，不存在第三条路径。
 */

import { Ports, provide } from '@qywork/agent'
import { transmittableEffortLevels } from '@qywork/ai'
import type {
  AgentEvent,
  BackgroundCommand,
  ConversationId,
  DispatchUsage,
  EffortLevel,
  ErrorCode,
  FollowUp,
  RunId,
  StepId,
  StopReason,
} from '@qywork/core'
import {
  type ModelRef,
  modelLabel,
  modelSpecOf,
  NO_MODEL_MESSAGE,
  type QyConfig,
  Session,
} from '@qywork/runtime'
import { getConversation, settledToolEvents } from '@qywork/store'
import type { Role } from '@qywork/team'
import { BrowserPort, BrowserSearchPort, CanvasPort, CommandPort, DesktopPort } from '@qywork/tools'
import { artRenderOf, canvasPort } from './canvas/port.ts'
import { commandPortOf, settleAfterRound } from './command-tasks/table.ts'
import { builtinSkillPortOf, type CommandDeps, officePortsOf } from './deps.ts'

/**
 * 成员会话使用的「接口 × 模型」。优先级：角色指定 > 父会话当前的接口与模型 > 配置默认值。
 *
 * 父会话的接口与模型必须传入：模型是会话级属性（`store/repos/conversations.ts` 的 `setConversationModel`），
 * 用户在界面上切换到低价模型后派发任务，不继承时仍按 `config.active` 发送请求，
 * 而工具描述向模型承诺的是「当前模型」。
 *
 * 角色只指定模型而未指定接口时，先按配置反查并固定接口；未找到或重名时本地拒绝。
 * 不能把未知名称放到当前接口上尝试：多个写错的模型名会因此都请求同一家 provider，
 * 子会话账本中记录的接口也与实际请求的接口不一致。
 */
export function memberModel(
  role: Pick<Role, 'id' | 'provider' | 'model'>,
  config: QyConfig,
  pick?: { explicit?: ModelRef; inherit?: ModelRef },
): ModelRef | { error: string } {
  // 用户本次指定的模型优先于其他一切来源，包括角色固定的接口与模型：用户的意图正是本次换用其他模型运行。
  if (pick?.explicit) return pick.explicit
  if (role.provider) {
    // provider 指定的是使用哪一家的 key。指定不存在的接口时必须立即失败：
    // 静默回退到当前接口会使「用低价模型执行审查」这类配置失效，且费用记在另一个接口上。
    const pinned = config.providers[role.provider]
    if (!pinned) return { error: `角色 ${role.id} 指定的接口不存在：${role.provider}` }
    if (role.model && !pinned.models[role.model]) {
      return {
        error: `角色 ${role.id} 在接口 ${role.provider} 下指定了不存在的模型 ${role.model}。当前可用的是：${modelList(config)}`,
      }
    }
    const model = role.model ?? Object.keys(pinned.models)[0]
    if (!model) return { error: `角色 ${role.id} 指定的接口 ${role.provider} 没有配置模型` }
    return { provider: role.provider, model }
  }
  if (role.model) return resolveModel(role.model, config)
  // 角色未指定模型、父会话也未传入时才回退到默认值；默认值也不存在即全局未配置模型。
  return pick?.inherit ?? config.active ?? { error: NO_MODEL_MESSAGE }
}

/**
 * 将用户指定的模型解析为「接口 × 模型」。接口与模型始终分别传递。
 *
 * 同一个模型 id 配置在两个接口下时报错，不按枚举顺序选择：选错会同时更换端点、key
 * 与价目表，且不报错。
 */
export function resolveModel(
  name: string,
  config: QyConfig,
  provider?: string,
): ModelRef | { error: string } {
  if (provider) {
    const pinned = config.providers[provider]
    if (!pinned) return { error: `配置中没有接口 ${provider}。当前可用的是：${modelList(config)}` }
    if (!pinned.models[name]) {
      return {
        error: `接口 ${provider} 下没有模型 ${name}。当前可用的是：${modelList(config)}`,
      }
    }
    return { provider, model: name }
  }
  const hits = Object.entries(config.providers).filter(([, p]) => p.models[name])
  if (hits.length === 1) return { provider: hits[0]![0], model: name }
  if (hits.length > 1) {
    return {
      error: `${name} 同时配置在多个接口下（${hits.map(([n]) => n).join('、')}），请同时指定 provider 与 model`,
    }
  }
  return { error: `配置中没有模型 ${name}。当前可用的是：${modelList(config)}` }
}

/**
 * 成员本次运行的思考档位。优先级：本次派发指定 > 角色设定 > 不传入（由 `Session.ask` 取模型配置）。
 *
 * 角色的档位按角色的接口与模型校验后写入，因此只在子会话使用的正是该模型时采用；派发时另行指定了模型即不采用。
 * 档位不在实际模型可发送的档位中时拒绝派发，不要改为忽略后照常执行：忽略时指定的档位不生效，回执中也无从得知。
 */
export function memberEffort(
  ref: ModelRef,
  config: QyConfig,
  requested: EffortLevel | undefined,
  role: Pick<Role, 'id' | 'provider' | 'model' | 'effort'> | null,
): { effort?: EffortLevel } | { error: string } {
  const fromRole =
    role?.effort && role.model === ref.model && (!role.provider || role.provider === ref.provider)
      ? role.effort
      : undefined
  const effort = requested ?? fromRole
  if (!effort) return {}
  const levels = effortLevelsOf(ref, config)
  if (levels.includes(effort)) return { effort }
  const what = requested ? `思考强度 ${effort}` : `角色 ${role?.id} 的思考强度 ${effort}`
  const named = `「${modelLabel(config, ref)}」`
  return {
    error: levels.length
      ? `${what} 不在${named}可选的档位中：${levels.join('、')}`
      : `${named}无法调节思考强度，${what} 不能生效`,
  }
}

/** 「接口 × 模型」可选的思考档位。创建角色与派发时的校验共用，与模型列表接口的档位一致。 */
export function effortLevelsOf(ref: ModelRef, config: QyConfig): EffortLevel[] {
  const spec = modelSpecOf(config, ref)
  return spec ? transmittableEffortLevels(spec) : []
}

/** 报错中列出的可用模型：名称在前，provider 与 model 是派发参数的取值。已下架的型号不列出，与运行快照的模型清单一致。 */
function modelList(config: QyConfig): string {
  return Object.entries(config.providers)
    .flatMap(([provider, stored]) =>
      Object.entries(stored.models)
        .filter(([, declared]) => !declared.delisted)
        .map(
          ([model]) =>
            `「${modelLabel(config, { provider, model })}」(provider=${JSON.stringify(provider)}, model=${JSON.stringify(model)})`,
        ),
    )
    .join('、')
}

/**
 * 子 agent 未执行到自然结束时的原因，原样返回给父会话，父会话据此决定更换做法还是拆分后再派发。
 * 压缩为一句「未完成」时，模型只能原样重新派发，而重新派发必然再次遇到同一个问题。
 */
const CUT_SHORT: Partial<Record<StopReason, string>> = {
  no_progress: '连续三轮没有任何进展，已自动停止',
  process_exit: '进程退出',
  output_truncated: '产出被模型的单次长度上限截断',
  provider_error: '模型服务出错',
  internal_guard: '上一轮在工具执行期间中断，本轮结果不可信',
}

/**
 * 成员的浏览器控制所属的工作区：读取派发该成员的顶层会话行。
 *
 * 未查到时返回 `null`，调用方据此不创建端口，本轮不注册浏览器工具。
 * 不要改为读取成员会话自身的行：其工作区与顶层会话不一定相同，按它创建的页面会位于另一个
 * 工作区。也不要传空字符串：宿主会以「缺少工作区」拒绝，失败出现在每一次工具调用上。
 */
export function ownerWorkspace(
  store: CommandDeps['store'],
  ownerConversation: ConversationId,
): string | null {
  return getConversation(store, ownerConversation)?.workspaceId ?? null
}

/**
 * 内置后端：用本进程的 agent 运行一个编排成员。
 *
 * `qy` 本身是完整的 agent，作为后端使用时无需新增实现，只需一个独立会话；
 * 未安装 codex / claude 的用户因此同样能够执行编排。
 *
 * 每个成员使用独立会话，不共用。成员之间的上下文必须隔离：「审查者」角色读取「实现者」的
 * 完整思考过程后便不再是独立视角，而独立视角是多角色的意义所在。节点之间需传递的内容由编排器
 * 显式拼入 prompt（`needs` 的产出），不依赖共享上下文。
 *
 * 内层事件按子会话自身的 id 发送，不归属于父会话。成员会话有自己的 runId，
 * 以父会话的 id 广播时，前端会按该未知 runId 创建一条不存在的 run。
 * 归属写在帧上之后，两件事各自成立：右侧页面订阅子会话 id 即可实时查看其执行过程，
 * 父会话的订阅者则因按会话隔离而无法收到这些事件（`bus.ts` 的 `visibleTo`）。
 * 父会话图卡上的进度仍由 `team.member` 表达，该通道专为此设计。
 */
export async function runBuiltinMember(
  input: {
    /** 运行约束：角色的提示词与工具集；临时子 agent 两者均为空。 */
    role: Role
    prompt: string
    signal: AbortSignal
    /** 子 agent 的会话。任务派发端口在派发之前已创建该会话，接口与模型都记录在该会话行上。 */
    conversationId: ConversationId
    /** 派发来源：哪张卡片的哪个节点。没有卡片（调用不带 stepId）时不存在。 */
    dispatch?: { stepId: StepId; nodeId: string }
    /** 本次运行的思考档位，已由 `memberEffort` 校验；不传入时取模型配置。 */
    effort?: EffortLevel
  },
  ctx: {
    // 不含 `ws`：任务派发端口（`delegate.ts`）在没有 WebSocket 的场景下也会调用此函数。
    deps: Omit<CommandDeps, 'ws'>
    /** 父会话所在的项目目录。成员会话运行在同一根目录下：一轮编排不跨项目。 */
    workspaceRoot: string
    operator?: FollowUp['operator']
    /** team.json 中追加给所有内置子 agent 的公共约束。 */
    shared?: string
    /** 子会话的每一条事件，附带其自身的会话 id。见本文件头部说明。 */
    onEvent?: (event: AgentEvent, conversationId: ConversationId) => void
  },
): Promise<
  MemberOutcome & {
    output: string
    /** 本轮 `run.error` 的失败码；没有报错时为 null。派发方据此判定是否属于暂时故障。 */
    code: ErrorCode | null
    /** 本次派发各轮 `run.finished` 用量的合计，随回执告知父会话。 */
    usage: DispatchUsage
  }
> {
  const { role } = input
  const { deps } = ctx
  const extraSystem = [role.systemPrompt, ctx.shared].filter(Boolean).join('\n\n')

  /*
   * 子会话必须进入与主会话相同的 RunManager 生命周期。
   *
   * 只把 `run.started`、正文与 `run.finished` 转发到事件总线而不登记子 run 时，
   * 握手与 `conversation.busy` 都无法反映子会话正在运行：用户在其开始运行后才打开时，
   * 前端能从账本读取正文，却没有权威忙态，因而不显示实时状态条，主会话与子会话的表现随之不一致。
   *
   * 派发方已占用该子会话（`runs.reserve`），登记的中止句柄即 `input.signal` 所属的 controller：
   * RunManager 统一的停止与关闭服务路径经由它中断该子 run。此处在 `run.started` 时补入 runId，
   * 结束时清除 runId；占位由派发方在本次派发结束时释放。
   */
  let text = ''
  let error: string | null = null
  const conversationId = input.conversationId
  let runId: RunId | null = null
  let stop: StopReason | null = null
  let detail: string | null = null
  let code: ErrorCode | null = null
  const usage: DispatchUsage = { promptTokens: 0, cachedTokens: 0, outputTokens: 0 }
  let session: Session | null = null
  const isCommandReceipt = (f: FollowUp) => f.origin === 'command'
  /** 本次派发结束时被停止的后台命令，写入返回给父会话的产出。 */
  let stopped: BackgroundCommand[] = []

  // 装配 Session 同样在 try 中：账本读取或装配抛出时以失败结束，由下方收尾。
  try {
    /*
     * 派发该成员的顶层会话。子会话的归属只在创建时写入，事后无法从其他来源推导，
     * 因此直接读取账本中的字段；没有父会话时（顶层会话自身运行）即为其自身。
     */
    const ownerConversation =
      getConversation(deps.store, input.conversationId)?.parentConversationId ??
      input.conversationId
    const workspaceId = ownerWorkspace(deps.store, ownerConversation)
    let operator = ctx.operator
    const officePorts = await officePortsOf(deps)

    session = new Session({
      store: deps.store,
      config: deps.config,
      content: deps.content,
      workspaceRoot: ctx.workspaceRoot,
      signal: input.signal,
      member: true,
      ...(extraSystem ? { extraSystem } : {}),
      ...(role.allowedTools ? { allowedTools: role.allowedTools } : {}),
      ports: new Ports([
        /*
         * 成员会话与顶层会话使用同一判定，并各自取得一份控制身份：控制槽按执行者分配，
         * 成员之间各自占用不同页面，访问同一页面时才返回 busy。不在此处提供时，
         * 这条入口默认不含浏览器，且无法给出原因。
         *
         * 控制归属记录的是派发该成员的顶层会话：界面上的「停止」发送
         * `conversation.interrupt`，该指令只接受顶层会话（并连带停止其名下的子 agent）。
         * 记录成员会话 id 时，该按钮无法停止任何一轮。
         */
        ...(deps.browser?.available() && workspaceId
          ? [
              provide(BrowserPort, deps.browser.portFor(ownerConversation, workspaceId)),
              provide(
                BrowserSearchPort,
                deps.browser.searchPortFor(ownerConversation, workspaceId),
              ),
            ]
          : []),
        /*
         * 成员会话与顶层会话使用同一判定，并各自取得一份执行者身份：撤销按执行者记录，
         * 父会话停止时成员的 Session 被 abort，撤销的只是成员名下的排队请求。
         *
         * 控制归属记录的是派发该成员的顶层会话，理由与浏览器相同：界面上的「停止」发送
         * `conversation.interrupt`，该指令只接受顶层会话。
         */
        ...(deps.desktop?.available()
          ? [provide(DesktopPort, deps.desktop.portFor(ownerConversation))]
          : []),
        // 成员会话与顶层会话使用同一判定：处理文档的成员同样需要 `office`。
        ...officePorts,
        // 内置技能按成员会话行上的接口判定，与顶层会话同一个函数。
        ...builtinSkillPortOf(
          deps,
          getConversation(deps.store, conversationId)?.provider,
          conversationId,
        ),
        // 画布与顶层会话使用同一个服务：成员修改的节点同样即时推送给界面。
        // 设计稿渲染使用内置浏览器的隐藏页，归属同上记为顶层会话；宿主不可用时画布端口不提供渲染。
        ...(deps.canvas && workspaceId
          ? [
              provide(
                CanvasPort,
                canvasPort(
                  deps.canvas,
                  {
                    id: workspaceId,
                    root: ctx.workspaceRoot,
                    ownerConversationId: ownerConversation,
                  },
                  deps.browser?.available()
                    ? artRenderOf(deps.browser, ownerConversation, workspaceId, ctx.workspaceRoot)
                    : undefined,
                ),
              ),
            ]
          : []),
        /*
         * 后台命令与顶层会话使用同一个任务表与端口：前台命令超过等待上限时转入后台，控制权交回成员。
         * 命令回执进入成员自己的跟进队列，不经由启动顶层会话的 `submitMessage`。
         */
        ...(deps.commands
          ? [
              provide(
                CommandPort,
                commandPortOf(deps.commands, deps.runs, conversationId, (f) =>
                  deps.runs.enqueue(conversationId, f),
                ),
              ),
            ]
          : []),
      ]),
      // 父会话的补充指令与命令回执按入队顺序在成员的工具步骤结束后注入。
      followUps: {
        takeSteered: (id) => {
          const taken = deps.runs.takeSteered(id)
          for (const item of taken) if (!item.origin) operator = item.operator
          return taken
        },
      },
    })

    // 会话已存在，接口与模型记录在该会话行上；此处不再传递模型名。
    let message = input.prompt
    let origin: { origin?: 'command' } = {}
    for (;;) {
      for await (const ev of session.ask(message, conversationId, {
        operator,
        ...(input.dispatch ? { dispatch: input.dispatch } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        transientResend: true,
        ...origin,
      })) {
        if (ev.type === 'run.started') {
          runId = ev.runId
          // 先补入 runId，再暴露子会话入口。用户取得入口后立即打开时，加载侧已能从
          // 同一张权威表取得当前轮次，不依赖是否恰好收到 run.started。
          deps.runs.register(conversationId, runId)
        } else if (ev.type === 'text.delta') text += ev.delta
        else if (ev.type === 'run.error') {
          error = `[${ev.code}] ${ev.message}`
          code = ev.code
        } else if (ev.type === 'run.finished') {
          stop = ev.stopReason
          detail = ev.stopDetail ?? null
          const u = ev.usage
          usage.promptTokens += u.inputTokens + (u.cachedTokens ?? 0) + (u.cacheWriteTokens ?? 0)
          usage.cachedTokens += u.cachedTokens ?? 0
          usage.outputTokens += u.outputTokens
        }
        ctx.onEvent?.(ev, conversationId)
      }
      // 停止时被收尾改写为终态的工具行，理由同 `run-control.ts`。
      if (runId) {
        for (const ev of settledToolEvents(deps.store, runId)) ctx.onEvent?.(ev, conversationId)
      }
      // 两轮之间没有进行中的轮次：等待后台命令期间不显示已结束的一轮。
      if (runId) deps.runs.register(conversationId, null)
      runId = null
      // 有失败待办时不以命令回执开启下一轮，避免覆盖本次派发的失败原因。
      if (!deps.commands || input.signal.aborted || error || stop !== 'completed' || detail) break
      stopped = await settleAfterRound(
        deps.commands,
        conversationId,
        () => deps.runs.queueOf(conversationId).some(isCommandReceipt),
        input.signal,
      )
      if (input.signal.aborted) break
      // 父会话的补充指令不作为命令回执另起一轮，未送达的指令由派发方收回。
      const receipts = deps.runs.takeMatching(conversationId, isCommandReceipt)
      if (!receipts.length) break
      message = receipts.map((r) => r.content).join(ROUND_SEPARATOR)
      origin = { origin: 'command' }
      if (text) text += ROUND_SEPARATOR
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  } finally {
    if (runId) deps.runs.register(conversationId, null)
    // 本次派发结束（含失败与中止）时仍在运行的命令一并停止：成员此后不再执行，没有人读取其输出与回执。
    const left = deps.commands?.listOf(conversationId) ?? []
    if (deps.commands && left.length > 0) {
      deps.commands.stopOf(conversationId)
      await Promise.all(left.map((c) => deps.commands?.ended(conversationId, c.id)))
      stopped = [...stopped, ...left]
    }
    await session?.dispose().catch((reason) => {
      error = `扩展关闭失败：${String(reason)}`
    })
  }

  const output = text.trim()
  const outcome = memberOutcome({ error, stop, detail, output })
  // 被停止的命令写在产出末尾，父会话据此得知；成败仍按本轮终态与正文判定。
  const notice = stopped.length
    ? `子 agent 结束时停止了仍在运行的后台命令：${stopped.map((c) => `${c.id}（${c.command}）`).join('、')}`
    : ''
  return {
    ...outcome,
    output: [output, notice].filter(Boolean).join(ROUND_SEPARATOR),
    code,
    usage,
  }
}

/** 多轮正文、多条回执与停止说明之间的分隔。 */
const ROUND_SEPARATOR = '\n\n'

export interface MemberOutcome {
  phase: 'done' | 'awaiting_user' | 'interrupted' | 'failed'
  error?: string
  note?: string
}

/**
 * 判定本次派发的结果。
 *
 * 权威依据是本轮的终态，而非是否产生文字。只依据文字时，原地循环或被中断的
 * 子 agent 因先前的输出仍在，会被报告为「已完成」，父会话据此继续执行。
 * 反之，没有报错但没有任何产出同样算失败：完成状态加空字符串会被下游理解为
 * 「已检查，无内容可报告」，这是另一种结果。
 */
export function memberOutcome(input: {
  error: string | null
  stop: StopReason | null
  /** 停止的具体依据（`RunFinishedEvent.stopDetail`），附加在文案后返回给父会话。 */
  detail?: string | null
  output: string
}): MemberOutcome {
  const { error, stop, output } = input
  if (stop === 'user_interrupt') return { phase: 'interrupted' }
  if (error) return { phase: 'failed', error }
  if (stop === 'awaiting_user') {
    return { phase: 'awaiting_user', ...(input.detail ? { note: input.detail } : {}) }
  }
  if (stop !== 'completed') {
    const text = (stop && CUT_SHORT[stop]) ?? `提前停止（${stop ?? '无终态'}）`
    return { phase: 'failed', error: input.detail ? `${text}：${input.detail}` : text }
  }
  // completed 表示执行循环结束，此时 stopDetail 只来自最终清单中的失败项。
  if (input.detail) return { phase: 'failed', error: input.detail }
  if (!output) return { phase: 'failed', error: '子 agent 没有产出任何内容' }
  return { phase: 'done' }
}
