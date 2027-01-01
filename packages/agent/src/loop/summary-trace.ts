/** 自动与手动压缩共用的摘要请求记账。 */
import {
  type ChatRequest,
  estimateRequestForSpec,
  type LlmAdapter,
  type ProviderUsage,
} from '@qywork/ai/text'
import {
  CLOUD_PROVIDER,
  emptyBreakdown,
  emptyOmitted,
  type ProviderRequestContentKind,
  type ProviderRequestDiagnostic,
  type RunId,
  type RunUsage,
} from '@qywork/core'
import type { SummaryTrace } from '../compaction.ts'
import { envelopeHashOf, mergeUsage, payloadSnapshotOf, requestConfiguration } from './request.ts'
import type { LoopPersistence } from './types.ts'

type SummaryPersistence = Pick<
  LoopPersistence,
  | 'openRequest'
  | 'markRequestSent'
  | 'markRequestHeaders'
  | 'markRequestFirstEvent'
  | 'markRequestContent'
  | 'recordRequestDiagnostic'
  | 'settleRequest'
  | 'saveUsage'
>

export function createSummaryTrace(
  persist: SummaryPersistence,
  runId: RunId,
  turnIndex: number,
  adapter: LlmAdapter,
  usage: RunUsage,
  providerName?: string,
): SummaryTrace & { opened: number; merged: boolean } {
  let requestAdapter = adapter
  const requestTurns = new Map<string, number>()
  const trace = {
    /**
     * 已登记的摘要请求数。一次压缩可以发出多次摘要请求（合并旧块与写新块），每次占用一个 turnIndex 编号，
     * 从 `turnIndex` 起依次递增；共用一个编号时第二次登记违反请求行的唯一约束。
     */
    opened: 0,
    merged: false,
    cloud: providerName === CLOUD_PROVIDER,
    open: (req: ChatRequest, actualAdapter = adapter, retryIndex = 0): string => {
      requestAdapter = actualAdapter
      // 重发沿用上一次登记的编号：同一份摘要请求的各次尝试是同一个 turnIndex 下的不同 retryIndex。
      if (retryIndex === 0) trace.opened++
      const index = turnIndex + trace.opened - 1
      const payload = payloadSnapshotOf(req)
      const id = persist.openRequest({
        runId,
        turnIndex: index,
        retryIndex,
        purpose: 'summary',
        ...(providerName ? { providerName } : {}),
        providerKind: actualAdapter.kind,
        model: req.model,
        configuration: requestConfiguration(req, actualAdapter),
        measuredInputTokens: estimateRequestForSpec(req, actualAdapter.spec),
        sentCategories: emptyBreakdown(),
        omittedCategories: emptyOmitted(),
        payloadHash: payload.hash,
        requestBytes: payload.bytes,
        cacheRouteFingerprint: envelopeHashOf(req, actualAdapter.spec),
      })
      requestTurns.set(id, index)
      return id
    },
    sent: (requestId: string): void => persist.markRequestSent(requestId),
    headers: (requestId: string, at: number, cloudRequestId: string | null): void =>
      persist.markRequestHeaders(requestId, at, cloudRequestId),
    firstEvent: (requestId: string): void => persist.markRequestFirstEvent(requestId),
    content: (requestId: string, at: number, kind?: ProviderRequestContentKind): void =>
      persist.markRequestContent(requestId, at, kind, false),
    diagnostic: (requestId: string, diagnostic: ProviderRequestDiagnostic): void =>
      persist.recordRequestDiagnostic(requestId, diagnostic),
    settle: (
      requestId: string,
      status: 'received' | 'uncertain' | 'rejected',
      u: ProviderUsage | null,
      errorCode: string | null,
      finishReason?: string,
      errorMessage?: string | null,
      summaryTextTokens?: number | null,
    ): void => {
      const settledTurn = requestTurns.get(requestId) ?? turnIndex
      requestTurns.delete(requestId)
      if (u) {
        mergeUsage(usage, u, requestAdapter, settledTurn, trace.cloud ? requestId : undefined)
        persist.saveUsage(runId, usage)
        trace.merged = true
      }
      persist.settleRequest(
        requestId,
        status,
        u,
        errorCode,
        finishReason,
        errorMessage,
        undefined,
        undefined,
        summaryTextTokens,
      )
    },
  }
  return trace
}
