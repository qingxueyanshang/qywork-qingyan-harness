import type {
  EffortLevel,
  SubagentKind,
  SubagentTarget,
  WorkflowCall,
  WorkflowTransition,
} from '@qywork/core'
import { definePort } from './key.ts'

/** 交接给同模型续作子 agent 的单个文件位置与版本声明。 */
export interface SubagentHandoffFile {
  /** 当前工作区内的文件路径。 */
  path: string
  /** 可选：关键行范围或区段说明（如 `120-185`）。 */
  lines?: string
  /** 可选：预期内容 SHA-256（完整或不少于 8 位前缀，允许带 `sha256:`）；省略时按父会话读取记录核对。 */
  version?: string
  /** 可选：父会话针对该文件已核实的要点；版本变化或无法核实时不传达。 */
  summary?: string
}

/**
 * 父会话向同模型接续子任务显式传递的交接信息。
 *
 * 仅在有意接续任务时由调用方显式填写 `mode: 'continuation'`；省略时不共享父会话结论。
 * 派发实现统一核对同模型、同工作区、非独立评审与磁盘版本，不另建状态库。
 */
export interface SubagentHandoff {
  mode: 'continuation'
  /** 父会话已核实的结论与约束要点。 */
  conclusions?: string[]
  /** 需要交接位置与版本的工作区文件清单。 */
  files?: SubagentHandoffFile[]
}

export interface SubagentSummary {
  id: string
  kind: SubagentKind
  name: string
  provider: string
  model: string
  /** 按其在卡片上最后一次出现时的状态判定：working = running，failed / interrupted = failed，其余为 idle。 */
  status: 'running' | 'idle' | 'failed'
  /**
   * 是否可直接续接原会话。外部 CLI 没有可续接的句柄时，只能将父会话保存的派发记录交接给独立的 CLI 会话。
   */
  resumable: boolean
}

/**
 * 派发端口：将一项任务交给一个子 agent（角色）或本机已安装的外部 agent CLI。
 *
 * **定义为端口。** 运行子会话需要 `Session` 与账本，二者在依赖图上均高于 tools，
 * 工具直接引用即构成反向边。接口定义在 agent 包：Agent Loop 在 end_turn 时读取 `inflight`。
 * 实现由装配方注入。
 *
 * **不注入时没有此工具。** 无法派发的派发工具没有任何降级形态，因此派发工具在 `requires`
 * 中声明本端口，装配方不注入时不注册这些工具（CLAUDE.md B5：没有真实数据源的功能不提供入口），
 * 而不是注册一个必然返回失败的工具。
 *
 * **子 agent 不得再派发任务。** 装配方只为顶层会话注入该端口。成员会话无法取得它，因此不会递归：
 * 递归派发没有终止条件，一次失控即会耗尽整台机器的进程资源。
 *
 * **派出即返回，完成以事件通知。** 端口上没有等待、没有汇合，也没有「本轮结束即停止子 agent」：
 * 子 agent 的生命周期跟随会话，回执由实现方作为一条消息投递回该会话。
 */
export interface DelegatePort {
  /** 当前项目可派发的目标：角色库中的角色，以及本机识别到的外部 CLI。 */
  targets(): Promise<{
    roles: {
      id: string
      name: string
      description: string
      provider?: string
      model?: string
      effort?: EffortLevel
    }[]
    clis: { id: string; vendor: string; connected: boolean }[]
  }>
  /** 本会话已有的子 agent。 */
  subagents(): Promise<SubagentSummary[]>
  /**
   * 把模型名解析为配置中真实存在的「接口 × 模型」。
   *
   * 创建角色与实际派发任务必须使用同一套校验：前者若只接收一段自由文本，错误名称会先被
   * 写入 team.json，再在每次派发任务时重复请求 provider 并失败。失败时返回可用列表，使调用方
   * 在产生子会话与外部请求之前纠正。
   */
  resolveModel(
    name: string,
    provider?: string,
  ): { provider: string; model: string; effortLevels: EffortLevel[] } | { error: string }
  /**
   * 本会话当前正在运行的子 agent。仅报告事实，不等待它们：循环在 end_turn 时读取该列表，
   * 清单未完成而任务由这些子 agent 执行时，本轮正常结束。
   */
  inflight(): { name: string }[]
  /**
   * 在本轮内等待下一条子 agent 或工作流回执进入本会话的投递队列，最长 `timeoutMs`；`signal` 中止时以中止原因拒绝。
   * 只报告等待结果，不返回回执内容：回执仍经由队列在下一个 step 边界送达，同一条回执只有这一条投递路径。
   * 用户的「调整方向」消息同样结束等待（`message`，下一个 step 边界送达）；「排队」的消息不结束等待，
   * 它在本轮结束后送达。`idle` 表示没有正在执行的子 agent，也没有待送达的回执。
   */
  awaitReceipt(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<'received' | 'message' | 'timeout' | 'idle'>
  /** 对本会话已有的内置子 agent 执行压缩并等待结果，不向子会话投递任务。 */
  compact(
    subagentId: string,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; phase: 'done' | 'skipped'; runId: string; reasonCode?: string }
    | { ok: false; message: string; runId?: string; reasonCode?: string }
  >
  /** 只停止该成员当前执行；dropped 是一并撤销的补充指令。 */
  stop(
    subagentId: string,
  ): { ok: true; name: string; dropped: string[] } | { ok: false; error: string }
  /**
   * 派出一个子 agent，**立即返回**。目标是新建（按种类）还是已有（按 id）由 `target` 决定；
   * 无法派发时通过返回值报告，不抛出异常：模型须按原因改用其他做法。
   *
   * **产出不经由此方法返回。** 子 agent 完成之后，实现方将回执作为一条消息投入该会话
   * （忙碌时在下一个 step 边界注入，空闲时立即开始新一轮）；需要在本轮内等待时调用 `awaitReceipt`。
   * 目标是正在执行的内置子 agent 时，任务作为补充指令送入它正在执行的一轮，不另起一轮。
   *
   * `stepId` 是本次调用所属卡片的 id，实现方据此广播进度；`nodeId` 是图中的节点，
   * 只派发一项任务时省略，实现方使用单节点的固定 id。
   */
  dispatch(input: {
    target: SubagentTarget
    task: string
    /** 仅在新建时生效：仅当用户指定了模型时提供。 */
    provider?: string
    model?: string
    /** 本次派发的思考档位，新建与续接均生效；实现方按子 agent 实际使用的模型校验。 */
    effort?: EffortLevel
    /** 仅用于同模型有意接续当前任务的显式交接信息；独立评审、其他模型与外部 CLI 禁止传入。 */
    handoff?: SubagentHandoff
    runId: string
    stepId?: string
    nodeId?: string
  }): Promise<{
    ok: boolean
    /** 无法派发的原因：目标不存在、外部 CLI 未安装、模型指定不合法。 */
    error?: string
    /** 派发对象。记录未能建立时省略。 */
    subagentId?: string
    name?: string
    /** 派发对象的子 agent 种类。文案据此选择称呼；记录未能建立时省略。 */
    kind?: SubagentKind
    /** 本次派发是否新建了该子 agent。 */
    created?: boolean
    /** 目标正在执行：任务已作为补充指令送入它正在执行的一轮，没有开始新的执行。 */
    injected?: boolean
    /** 本次派发中模型应知道的事实，例如续接时未能接续会话、角色已不存在。原样返回给模型。 */
    note?: string
  }>
  /**
   * 推进整张图：一次说明拆分为哪些任务、由谁执行、任务之间的依赖关系。
   *
   * **调度由实现方完成**：依赖就绪后启动、并发上限均由实现方的推进器按图计算。
   * 规则与 `dispatch` 相同：派发当前就绪的节点后即返回，节点执行完毕的回执、
   * 到达检查点的回执均作为消息送到该会话。
   *
   * `stepId` 是本次工具调用的卡片 id，实现方据此广播进度，前端据此认领对应的图卡。
   */
  runGraph(input: { call: WorkflowCall; runId: string; stepId: string }): Promise<{
    ok: boolean
    error?: string
    transition?: WorkflowTransition
    /** 本次推进之后整张图是否已全部处于终态且全部批准。 */
    completed?: boolean
  }>
}

export const DelegatePort = definePort<DelegatePort>('delegate')
