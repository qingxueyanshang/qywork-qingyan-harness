/**
 * 上下文面板的投影。
 *
 * 面板按会话即时计算，而不是由事件携带：事件只在 run 运行期间推送，切换会话或刷新页
 * 面后面板即为空，而用户通常在事后查看上下文的占用构成。因此真源是账本，面板是
 * 账本的投影，任何时刻都可查询。
 *
 * 总数只使用一种计量口径，即运行中读数的口径。最近一次已发送请求带 usage 时，`total` 即
 * provider 真值（输入 + 输出）；尚未取得 usage 时读取该请求发出时记录的运行中读数
 * （`occupancyTokens`，即 `RunState.meter`：锚点真值加其后的本地增量，信封变化时只修正头部）。
 * 不要在此处另行推算：两处算式不同时，同一会话在运行中与事后查看会显示两个不同的数值。
 * 也不要使用 `max(全量估算, provider真值)`：两个数出自不同的计量口径，锚点失效时
 * 显示值会回到字符数上界。
 *
 * 没有当前路线与模型下带 usage 的请求时标为 `estimated`，此时运行中读数即本地估算。
 * 锚点后还有增量时标为 `projected`，只有最近请求本身有回执时才标为 `actual`。
 * 标签必须与读数一致：用户须能直接判断该读数可否作为决策依据。
 *
 * 锚点的接口、协议、模型必须与会话当前的一致。各家 tokenizer 与第三方接口的 usage
 * 口径都可能不同，跨路线复用即用 A 的计量口径判断 B 的窗口，且仍带有真值标签。
 * 运行中读数为空（摘要请求、迁移前旧行）或该请求不在当前路线上时，退回本地测得值。
 */

import {
  assembleMessages,
  breakdownOf,
  envelopeHashOf,
  mediaCapabilitiesOf,
  Ports,
  runDensity,
  softLimit,
  type ToolDefinitions,
  ToolRegistry,
  toolDefinitionsFor,
} from '@qywork/agent'
import {
  type ChatRequest,
  type ContentBlock,
  effortIsTransmittable,
  estimateJson,
  estimateMessage,
  estimateRequestForSpec,
  estimateSchemasForSpec,
  type LlmAdapter,
  type ModelSpec,
  modelContextPolicy,
  reasoningReplay,
  type TokenDensity,
  textFeatures,
  type WireMessage,
} from '@qywork/ai'
import type {
  Attachment,
  ContextBreakdown,
  ContextOmitted,
  ConversationId,
  ProviderRequest,
} from '@qywork/core'
import { CLOUD_PROVIDER, emptyBreakdown, emptyOmitted, reconcileBreakdown } from '@qywork/core'
import {
  conversationRejectsAudio,
  conversationRejectsImages,
  conversationRejectsVideos,
  getConversation,
  latestAnchoredProviderRequest,
  latestSentProviderRequest,
  type RouteCalibrationSample,
  recentRouteCalibrationSamples,
  type Store,
  workspaceOf,
} from '@qywork/store'
import { RuntimeCompaction } from './compaction.ts'
import type { QyConfig } from './config.ts'
import { withAttachments } from './session/attachments.ts'
import {
  buildSessionSystemPrompt,
  registerSessionBuiltinTools,
  workspaceSessionPorts,
} from './session.ts'
import { buildHistory } from './transcript.ts'

export interface ContextPanel {
  total: number
  limit: number
  /** 一位小数。1M 窗口下取整会把 2139 显示成 0%。 */
  percent: number
  source: 'actual' | 'projected' | 'estimated'
  /**
   * 最近一次已发送请求的**本地估算**占用。
   *
   * 与 `total` 是同一份内容的两种计量口径。压缩用它把估算口径的回收量折算到 `total`
   * 的口径上（`CompactionRunInput.estimatedOccupancy`）。`source` 为 `estimated`
   * 时两者相等；`projected` 时则是最近真值加上锚点后的本地增量。
   *
   * 不进入界面：界面只显示 `total`，同时显示两个数值时用户无法判断以哪个为准。
   */
  measured: number
  /**
   * 超过该值时在下一次发送前执行压缩。
   *
   * 取最近一次主请求写入的触发线（`ProviderRequestConfiguration.compactAt`），没有时调用 `softLimit`
   * 按当前设置计算。不要在此处复制其算式：两处各写一份时，只修改一处会使
   * 面板上的刻度指向不会触发压缩的位置，且不会报错。
   */
  compactAt: number
  breakdown: ContextBreakdown
  omitted: ContextOmitted
  freeSpace: number
}

/**
 * provider 回报的上下文占用。
 *
 * 四项相加而不是只取 `inputTokens`：QyWork 的三个适配器已将 `inputTokens`
 * 统一为排除缓存的口径（见 `openai-compat.ts` 中的相关注释），
 * 只取它会遗漏命中缓存的部分；冻结前缀设计下第二轮起的主要部分正是
 * cache_read，遗漏后 100k 的会话会显示为不到 1%。
 *
 * 加上 output 是因为这一轮的输出会成为下一轮输入的一部分，
 * 面板反映的是下一轮的剩余空间。
 */
export function anchorUsage(r: ProviderRequest): { prompt: number; tokens: number } {
  const steps = r.diagnostic?.inference
  if (steps) return { prompt: steps.firstInput, tokens: steps.endTokens }
  const prompt =
    (r.providerInputTokens ?? 0) + (r.providerCachedTokens ?? 0) + (r.providerCacheWriteTokens ?? 0)
  return { prompt, tokens: prompt + (r.providerOutputTokens ?? 0) }
}

type ContextModel = {
  id: string
  contextWindow: number
  providerName: string
  providerKind: Exclude<ProviderRequest['providerKind'], null>
}

function onRoute(r: ProviderRequest, model: ContextModel): boolean {
  return (
    r.model === model.id &&
    r.providerName === model.providerName &&
    r.providerKind === model.providerKind &&
    (!r.configuration || r.configuration.contextWindow === model.contextWindow)
  )
}

/**
 * 面板与新一轮启动共用的计量依据。压缩前的回执不再描述当前投影，即使压缩后的请求失败或
 * 没有 usage，也不能恢复它。manifest 的派生估算持续有效，直到收到压缩后的同路线真值。
 */
export function contextBasis(store: Store, conversationId: ConversationId, model: ContextModel) {
  const sent = latestSentProviderRequest(store, conversationId)
  const latest = latestAnchoredProviderRequest(store, conversationId)
  const manifest = getConversation(store, conversationId)?.compactionManifest
  const snapshot = manifest?.contextAfter as
    | (NonNullable<typeof manifest>['contextAfter'] &
        Partial<Pick<ContextModel, 'contextWindow' | 'providerName' | 'providerKind'>>)
    | undefined
  const sameSnapshot =
    snapshot &&
    snapshot.model === model.id &&
    (!snapshot.providerName || snapshot.providerName === model.providerName) &&
    (!snapshot.providerKind || snapshot.providerKind === model.providerKind) &&
    (!snapshot.contextWindow || snapshot.contextWindow === model.contextWindow)
  const currentProjection = (request: ProviderRequest) =>
    onRoute(request, model) &&
    (!manifest ||
      ((!snapshot?.basedOnProviderRequestId || request.id > snapshot.basedOnProviderRequestId) &&
        request.sentAt !== null &&
        request.sentAt >= manifest.createdAt))
  const anchored =
    latest && (!sent || onRoute(sent, model)) && currentProjection(latest) ? latest : null
  const compacted =
    !anchored &&
    sameSnapshot &&
    // 快照继承其来源请求的计量口径，不能跨接口复用。尚无回执时仅有本地估算。
    (!sent || onRoute(sent, model)) &&
    (latest ? onRoute(latest, model) : true)
      ? snapshot
      : null
  const staleProjection =
    snapshot && !compacted && !anchored && snapshot.basedOnProviderRequestId === (sent?.id ?? null)
  // 无用量的完整响应也结束首笔限制。后续失败不覆盖先前的完成记录。
  let pendingFirstAfterCompaction = compacted !== null
  if (compacted && sent && currentProjection(sent)) {
    const received =
      sent.status === 'received' && sent.completedAt !== null
        ? sent
        : latestSentProviderRequest(store, conversationId, 'received')
    pendingFirstAfterCompaction = !received || !currentProjection(received)
  }
  return { sent, anchored, compacted, staleProjection, pendingFirstAfterCompaction }
}

type PanelModel = ContextModel & {
  contextWindow: number
}

export interface ContextPanelOptions {
  /**
   * 仅在界面面板查询切换后的新路线估算时启用同路线近期样本校准。
   * 默认关闭，确保轮次提示词快照与压缩触发依据不受校准系数影响。
   */
  calibrateSwitchedEstimate?: boolean
}

const MIN_CALIBRATION_SAMPLES = 3
const MIN_CALIBRATION_RATIO = 0.5
const MAX_CALIBRATION_RATIO = 2.5
const MAX_CALIBRATION_IQR_RATIO = 1.35

/**
 * 根据同一路线近期成功锚定请求的「实报输入 / 本地未校准测量」比值中位数计算面板校准系数。
 *
 * 样本来自目标型号相同的系统指令与工具定义；长度不相近的请求不用于推算本次历史。
 */
export function routeEstimateFactor(
  samples: readonly Pick<RouteCalibrationSample, 'measuredInputTokens' | 'actualInputTokens'>[],
  measured: number,
): number | null {
  const ratios: number[] = []
  for (const s of samples) {
    if (s.measuredInputTokens <= 0 || s.actualInputTokens <= 0) continue
    const ratio = s.actualInputTokens / s.measuredInputTokens
    if (!(ratio >= MIN_CALIBRATION_RATIO && ratio <= MAX_CALIBRATION_RATIO)) continue
    if (s.measuredInputTokens >= measured / 2 && s.measuredInputTokens <= measured * 2)
      ratios.push(ratio)
  }
  if (ratios.length < MIN_CALIBRATION_SAMPLES) return null
  ratios.sort((a, b) => a - b)
  const quantile = (p: number) =>
    ratios[Math.min(ratios.length - 1, Math.floor((ratios.length - 1) * p))]!
  const q25 = quantile(0.25)
  const q50 = quantile(0.5)
  const q75 = quantile(0.75)
  if (q75 / q25 > MAX_CALIBRATION_IQR_RATIO) return null
  return q50
}

/**
 * 换入目标型号时历史工具调用相对本地估算的差额，只用于首报前的面板读数。
 * 调用封装按消息计，参数按估算值缩放，工具结果按正文中的数字与连续标点段计。
 */
export function switchHistoryDelta(
  messages: readonly WireMessage[],
  profile: NonNullable<ModelSpec['cloudSwitchInput']>,
  density: TokenDensity,
): number {
  const rates = profile.historyCall
  const text = profile.historyText
  let delta = 0
  for (const m of messages) {
    if (m.role === 'assistant') {
      const calls = m.toolCalls ?? []
      if (rates && calls.length > 0)
        delta +=
          calls.length === 1
            ? rates.single
            : calls.length * rates.parallel + (rates.parallelBatch ?? 0)
      if (text)
        for (const call of calls)
          delta += estimateJson(call.arguments, density) * (text.argumentScale - 1)
    } else if (m.role === 'tool' && text) {
      const blocks: readonly ContentBlock[] =
        typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
      for (const b of blocks) {
        if (b.type !== 'text') continue
        const f = b.features ?? textFeatures(b.text)
        delta += f.digit * text.resultDigit + f.punctRun * text.resultPunctRun
      }
    }
  }
  return Math.round(delta)
}

/** 系统与工具正文不在账本中。由会话装配方提供当前角色实际使用的信封，不以旧路线的计数换算。 */
export type CurrentEnvelope = Pick<ChatRequest, 'system' | 'tools'> & {
  adapter: Pick<LlmAdapter, 'spec' | 'transmits' | 'kind'>
  providerName: string
  fingerprint: string
  /** 与 `tools` 同源的按需工具完整定义，加载回执之后附带的定义按它计入。 */
  definitions: ToolDefinitions
  pruneOldTurnReasoning?: boolean
}

/** 由当前会话已装配好的注册表与适配器构造重估信封，与 `makeLoop` 保持同一套系统提示与工具表。 */
export function envelopeFromRegistry(
  registry: ToolRegistry,
  adapter: CurrentEnvelope['adapter'],
  providerName: string,
  extraSystem?: string,
): CurrentEnvelope {
  const text = buildSessionSystemPrompt(registry, adapter.spec, extraSystem)
  const system: ChatRequest['system'] = [{ text, cacheBreakpoint: true }]
  const tools = registry.schemas()
  return {
    system,
    tools,
    adapter,
    providerName,
    fingerprint: envelopeHashOf({ model: adapter.spec.id, system, tools }, adapter.spec),
    definitions: toolDefinitionsFor(adapter.spec, registry),
    pruneOldTurnReasoning: modelContextPolicy(adapter.spec).reasoning.prunableOnRebuild,
  }
}

/**
 * 在不创建运行期 Session、也不要求配置 API key 的情况下，按配置与规格构造用于上下文面板重估的信封。
 * 工具筛选与 `Session` 构造函数同源。
 */
export function panelEnvelopeFor(opts: {
  config: QyConfig
  spec: ModelSpec
  kind: LlmAdapter['kind']
  providerName: string
  workspaceRoot?: string
  ports?: Ports
  allowedTools?: readonly string[]
  member?: boolean
  extraSystem?: string
}): CurrentEnvelope {
  const registry = new ToolRegistry()
  const ports = opts.workspaceRoot
    ? workspaceSessionPorts(opts.workspaceRoot, opts.ports)
    : (opts.ports ?? new Ports())
  registerSessionBuiltinTools(registry, ports, {
    config: opts.config,
    ...(opts.allowedTools !== undefined ? { allowedTools: opts.allowedTools } : {}),
    ...(opts.member !== undefined ? { member: opts.member } : {}),
  })
  const adapter: CurrentEnvelope['adapter'] = {
    kind: opts.kind,
    spec: opts.spec,
    transmits: {
      effort: effortIsTransmittable(opts.spec),
      ...(opts.kind === 'openai_chat_completions' ? { video: opts.spec.video } : {}),
      ...(opts.kind === 'openai_responses' && opts.spec.audio ? { audio: true } : {}),
      ...(opts.kind === 'openai_responses' &&
      opts.spec.density.video &&
      'referenceTokens' in opts.spec.density.video
        ? { video: true, mediaPaths: true, mediaUploadAbove: 0 }
        : {}),
    },
  }
  return envelopeFromRegistry(registry, adapter, opts.providerName, opts.extraSystem)
}

async function estimateNext(
  store: Store,
  conversationId: ConversationId,
  model: PanelModel,
  compactAt: number,
  head: CurrentEnvelope,
  calibrate: boolean,
): Promise<ContextPanel> {
  const { adapter } = head
  if (
    adapter.spec.id !== model.id ||
    adapter.kind !== model.providerKind ||
    head.providerName !== model.providerName ||
    adapter.spec.contextWindow !== model.contextWindow
  )
    throw new Error('请求信封与当前会话路线不一致')
  const workspace = workspaceOf(store, conversationId)
  if (!workspace) throw new Error('本会话未找到对应的项目目录')
  const preserveAssistantReasoning = adapter.spec.chatReasoningProtocol !== 'standard'
  const imagesRejected = conversationRejectsImages(
    store,
    conversationId,
    model.providerName,
    model.id,
  )
  const videosRejected = conversationRejectsVideos(
    store,
    conversationId,
    model.providerName,
    model.id,
  )
  const audioRejected =
    adapter.spec.audio === true &&
    conversationRejectsAudio(store, conversationId, model.providerName, model.id)
  const density = runDensity(adapter, videosRejected, audioRejected)
  const p = new RuntimeCompaction({
    store,
    conversationId,
    workspaceRoot: workspace.rootPath,
    messageIdUpperBound: null,
    preserveAssistantReasoning,
    ...(head.pruneOldTurnReasoning !== undefined
      ? { pruneOldTurnReasoning: head.pruneOldTurnReasoning }
      : {}),
    summarize: async () => {
      throw new Error('面板重估不生成摘要')
    },
  })
  const history = await buildHistory(
    store,
    conversationId,
    null,
    (text, files) => withAttachments(workspace.rootPath, text, files as Attachment[]),
    { preserveAssistantReasoning },
  )
  const { messages, projected } = assembleMessages(history, (raw) => p.project(raw), {
    caps: mediaCapabilitiesOf(adapter, { density, imagesRejected, videosRejected, audioRejected }),
    replay: reasoningReplay(adapter.spec),
    envelope: head.fingerprint,
    definitions: head.definitions,
  })
  const req = {
    model: model.id,
    system: head.system,
    tools: head.tools,
    messages,
    maxOutputTokens: null,
  }
  const spec = { ...adapter.spec, density }
  const measured = estimateRequestForSpec(req, spec)
  let total = measured
  const parts = breakdownOf(req, density, adapter.spec)
  if (calibrate) {
    const declared = model.providerName === CLOUD_PROVIDER ? spec.cloudSwitchInput : undefined
    const profile = declared?.protocol === model.providerKind ? declared : undefined
    const hasHeadProfile = profile?.fixedTokens !== undefined || profile?.toolScale !== undefined
    const factor = hasHeadProfile
      ? null
      : routeEstimateFactor(
          recentRouteCalibrationSamples(store, {
            providerName: model.providerName,
            providerKind: model.providerKind,
            model: model.id,
            fingerprint: head.fingerprint,
          }),
          measured,
        )
    if (factor !== null) {
      // 整笔实报已包含工具历史的协议开销，不再叠加分项校正。
      total = Math.max(1, Math.round(measured * factor))
    } else if (profile) {
      const toolDelta =
        profile.toolScale === undefined
          ? 0
          : estimateSchemasForSpec(req.tools, spec) * (profile.toolScale - 1)
      const historyDelta = switchHistoryDelta(messages, profile, density)
      parts.executionRecords = Math.max(0, parts.executionRecords + historyDelta)
      total = Math.max(
        1,
        Math.round(measured + (profile.fixedTokens ?? 0) + toolDelta + historyDelta),
      )
    }
  }
  const limit = model.contextWindow
  const omitted = emptyOmitted()
  for (const [list, sign] of [
    [history, 1],
    [projected, -1],
  ] as const) {
    for (const m of list)
      if (m._messageId)
        omitted[
          m.role === 'tool' || m._group === 'intermediateContent'
            ? 'intermediateOriginal'
            : 'historyOriginal'
        ] += sign * estimateMessage(m, density)
  }
  omitted.intermediateOriginal = Math.max(0, omitted.intermediateOriginal)
  omitted.historyOriginal = Math.max(0, omitted.historyOriginal)
  return {
    total,
    measured,
    limit,
    compactAt,
    source: 'estimated',
    percent: Math.round((total / limit) * 1000) / 10,
    freeSpace: Math.max(0, limit - total),
    breakdown: reconcileBreakdown(parts, total),
    omitted,
  }
}

export function contextPanel(
  store: Store,
  conversationId: ConversationId,
  model: PanelModel,
  compactPercent: number,
): ContextPanel
export function contextPanel(
  store: Store,
  conversationId: ConversationId,
  model: PanelModel,
  compactPercent: number,
  prepare: () => CurrentEnvelope | Promise<CurrentEnvelope>,
  options?: ContextPanelOptions,
): ContextPanel | Promise<ContextPanel>
export function contextPanel(
  store: Store,
  conversationId: ConversationId,
  /**
   * 会话当前的模型。窗口与 id 必须出自同一份 spec：分子按 id 判定锚点、
   * 分母按窗口计算百分比，两者出自不同的 spec 时分子与分母不一致。
   */
  model: {
    id: string
    contextWindow: number
    /** 真值锚点必须与当前接口路线完全一致。 */
    providerName: string
    providerKind: Exclude<ProviderRequest['providerKind'], null>
  },
  /** 窗口所在档的触发比例，按当前设置解析（`compactPercentFor`）。只在没有可用的请求行触发线时使用。 */
  compactPercent: number,
  prepare?: () => CurrentEnvelope | Promise<CurrentEnvelope>,
  options?: ContextPanelOptions,
): ContextPanel | Promise<ContextPanel> {
  const limit = Math.max(1, model.contextWindow)

  // 分组明细取最近一次已发送的请求：它描述的是模型当前取得的上下文。
  const { sent, anchored, compacted, staleProjection } = contextBasis(store, conversationId, model)
  /*
   * 触发线优先取最近一次主请求写入的值：一轮之内触发线不变，运行中修改设置不改变本轮已显示的刻度，
   * 新设置在下一轮的请求行写入后显示。该请求不在当前路线或窗口不同（切换了模型或修改了窗口）时，
   * 它的触发线不描述当前模型，按当前设置计算。
   */
  const compactAt =
    (sent && onRoute(sent, model) && sent.configuration?.contextWindow === model.contextWindow
      ? sent.configuration.compactAt
      : undefined) ?? softLimit({ contextWindow: limit, compactPercent })
  /*
   * 手动压缩后没有紧随其后的 provider 请求，逐请求账仍是压缩前的数值。
   * manifest 上的派生快照只在它仍基于当前最后一次请求且模型未更换时生效；
   * 发出新请求后 request id 改变，下方逻辑自动回到逐请求账，客户端无需另存状态。
   */
  const currentCompaction =
    compacted &&
    compacted.model === model.id &&
    compacted.basedOnProviderRequestId === (sent?.id ?? null)
      ? compacted
      : null
  // 尚未发送请求的会话返回 0 / 窗口，而不是没有面板。
  // 不要返回 `available: false`：前端据此完全不渲染，新会话的上下文字段
  // 为空，界面显示为功能缺失而不是尚未占用。
  // 窗口是模型的属性，不是请求的属性：未发送任何请求时也能确定窗口大小。
  if (staleProjection || (sent && !onRoute(sent, model))) {
    if (!prepare)
      throw new Error('当前路线没有可用的上下文快照，重估需要本会话的系统提示词与工具定义')
    return Promise.resolve(prepare()).then((head) =>
      estimateNext(
        store,
        conversationId,
        model,
        compactAt,
        head,
        options?.calibrateSwitchedEstimate === true &&
          sent !== null &&
          (sent.model !== model.id ||
            sent.providerName !== model.providerName ||
            sent.providerKind !== model.providerKind),
      ),
    )
  }
  if (!sent) {
    const total = currentCompaction?.total ?? 0
    return {
      total,
      limit,
      percent: Math.round((total / limit) * 1000) / 10,
      source: 'estimated',
      measured: currentCompaction?.measured ?? 0,
      compactAt,
      breakdown: reconcileBreakdown(emptyBreakdown(), total),
      omitted: emptyOmitted(),
      freeSpace: Math.max(0, limit - total),
    }
  }

  if (currentCompaction) {
    const total = currentCompaction.total
    return {
      total,
      limit,
      percent: Math.round((total / limit) * 1000) / 10,
      // 压缩后的请求尚未发送给 provider 校准，该数值只能标为估算。
      source: 'estimated',
      measured: currentCompaction.measured,
      compactAt,
      breakdown: reconcileBreakdown(sent.sentCategories, total),
      omitted: sent.omittedCategories,
      freeSpace: Math.max(0, limit - total),
    }
  }

  // 锚点取最近一次带 usage 回报的请求，可能早于上方取得的请求。
  // 两者判据必须不同：超时或缺失 usage 的请求也属于已发送，
  // 以它作为锚点等于把锚点归零，会导致读数异常骤降。
  /*
   * 更换模型后没有锚点，不向前查找同模型的回执：更早的回执描述的是更短的
   * 上下文，是另一份内容的真值，其误差比估算更难察觉。此时退回估算口径，如实标为
   * `estimated`，下一轮回执到达后重新锚定。
   */
  const live = sent.occupancyTokens
  const { total, source } =
    anchored?.id === sent.id
      ? { total: anchorUsage(anchored).tokens, source: 'actual' as const }
      : live !== null
        ? { total: live, source: anchored ? ('projected' as const) : ('estimated' as const) }
        : { total: sent.measuredInputTokens, source: 'estimated' as const }

  return {
    total,
    limit,
    percent: Math.round((total / limit) * 1000) / 10,
    source,
    measured: sent.measuredInputTokens,
    compactAt,
    breakdown: reconcileBreakdown(sent.sentCategories, total),
    omitted: sent.omittedCategories,
    freeSpace: Math.max(0, limit - total),
  }
}
