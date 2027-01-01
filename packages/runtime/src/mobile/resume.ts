/** 以同一路线的实际用量和最新压缩投影恢复跨轮计量。 */
import { type LlmAdapter, wirePrefixRouteKey } from '@qywork/ai/text'
import { type ConversationId, envelopeHeadTokens, type ProviderRequest } from '@qywork/core'
import {
  compactionForRevision,
  getConversation,
  getRun,
  latestAnchoredProviderRequest,
  latestSentProviderRequest,
  type Store,
} from '@qywork/store/mobile'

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

export type ContextModel = {
  id: string
  contextWindow: number
  providerName: string
  providerKind: Exclude<ProviderRequest['providerKind'], null>
}

export function onRoute(r: ProviderRequest, model: ContextModel): boolean {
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
  // 摘要失败后保留收纳结果的计量基准，但不对其施加成功压缩的首笔限制。
  if (pendingFirstAfterCompaction && manifest) {
    const record = compactionForRevision(store, conversationId, manifest.revision)
    if (record?.reasonCode) pendingFirstAfterCompaction = false
  }
  return { sent, anchored, compacted, staleProjection, pendingFirstAfterCompaction }
}

export function resumeHistory(
  store: Store,
  conversationId: ConversationId,
  adapter: LlmAdapter,
  providerName: string,
) {
  /*
   * 与面板共用账本基准：当前投影的真值回执，或压缩后的派生估算。
   *
   * 覆盖边界取该回执所属 run 的消息高水位：其后的历史消息未计入锚点。
   * 压缩会使此前的真值失效；首个有效新回执到达前按 manifest 的估算推进。
   * 没有可用基准时，loop 回退到本地估算并标记 `estimated`。
   *
   * 真值锚点属于「接口 × 协议 × 模型」这一路线，不只属于模型名。
   * 同一 model id 配置在两个第三方接口上时，usage 统计口径与实际 tokenizer 都可能不同；
   * 只有完整路线匹配的数据才可复用。迁移前缺少接口或协议的旧行仍保留用于诊断，
   * 但不能参与当前上下文的裁决。
   */
  const {
    sent: latestSent,
    anchored,
    compacted,
    pendingFirstAfterCompaction,
  } = contextBasis(store, conversationId, {
    id: adapter.spec.id,
    contextWindow: adapter.spec.contextWindow,
    providerName,
    providerKind: adapter.kind,
  })
  const anchorRun = anchored ? getRun(store, anchored.runId) : null
  const anchor = anchored
    ? {
        ...anchorUsage(anchored),
        throughMessageId: anchorRun?.messageIdUpperBound ?? null,
        model: anchored.model,
        headTokens: envelopeHeadTokens(anchored.sentCategories),
        // 指纹不匹配时由 loop 替换头部（切换模型时才失效）：只有装配完成后才能确定本轮的信封。
        envelopeFingerprint: anchored.cacheRouteFingerprint,
        measured: anchored.measuredInputTokens,
      }
    : null
  const previousWirePrefix = latestSent?.diagnostic?.prefix
    ? {
        requestId: latestSent.id,
        routeKey: wirePrefixRouteKey(
          latestSent.providerName,
          latestSent.providerKind,
          latestSent.model,
        ),
        fingerprint: latestSent.diagnostic.prefix.fingerprint,
      }
    : null
  return {
    compacted,
    pendingFirstAfterCompaction,
    anchor,
    previousWirePrefix,
  }
}
