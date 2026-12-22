/**
 * 主请求与摘要请求共用的账本边界，错误文本在此处脱敏。
 * 主请求的信封明细与请求行在同一事务中写入，任一写入失败时两者一并回滚并上抛。
 */
import type { LoopPersistence } from '@qywork/agent'
import {
  markProviderRequestContent,
  markProviderRequestFirstEvent,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  recordProviderRequestDiagnostic,
  type Store,
  saveRequestEnvelope,
  settleProviderRequest,
  updateRunUsage,
} from '@qywork/store'
import { redactSecrets } from '@qywork/tools'
import { collectSecrets, type QyConfig } from './config.ts'

export function requestPersistence(store: Store, config: QyConfig) {
  const clean = (value: string) => redactSecrets(value, collectSecrets(config))
  return {
    openRequest: ({ envelopeItems, ...input }) =>
      store.tx(() => {
        const id = openProviderRequest(store, input).id
        if (envelopeItems) saveRequestEnvelope(store, input.cacheRouteFingerprint, envelopeItems)
        return id
      }),
    saveUsage: (id, usage, receipt) => saveUsage(store, id, usage, receipt),
    markRequestSent: (id) => markProviderRequestSent(store, id as never),
    markRequestHeaders: (id, at, cloudRequestId) =>
      markProviderRequestHeaders(store, id as never, at, cloudRequestId),
    markRequestFirstEvent: (id) => markProviderRequestFirstEvent(store, id as never),
    markRequestContent: (id, at, kind, visible) =>
      markProviderRequestContent(store, id as never, at, kind, visible),
    settleRequest: (
      id,
      status,
      usage,
      errorCode,
      finishReason,
      errorMessage,
      anchored,
      discardOutput,
      summaryTextTokens,
    ) =>
      store.tx(() => {
        if (discardOutput) {
          store.db
            .query(`UPDATE steps SET status = 'failure'
            WHERE run_id = (SELECT run_id FROM provider_requests WHERE id = ?)
              AND provider_batch_id = ? AND kind IN ('thinking', 'text')`)
            .run(id, id)
        }
        settleProviderRequest(
          store,
          id as never,
          status,
          usage,
          errorCode,
          finishReason,
          errorMessage == null ? null : clean(errorMessage),
          anchored,
          summaryTextTokens ?? null,
        )
      }),
    recordRequestDiagnostic: (id, diagnostic) =>
      recordProviderRequestDiagnostic(store, id as never, {
        ...diagnostic,
        ...(diagnostic.provider
          ? {
              provider: {
                status: diagnostic.provider.status,
                code: diagnostic.provider.code === null ? null : clean(diagnostic.provider.code),
                type: diagnostic.provider.type === null ? null : clean(diagnostic.provider.type),
                param: diagnostic.provider.param === null ? null : clean(diagnostic.provider.param),
              },
            }
          : {}),
        ...(diagnostic.causes
          ? {
              causes: diagnostic.causes.map((cause) => ({
                name: clean(cause.name),
                code: cause.code === null ? null : clean(cause.code),
                message: clean(cause.message),
              })),
            }
          : {}),
      }),
  } satisfies Pick<
    LoopPersistence,
    | 'openRequest'
    | 'saveUsage'
    | 'markRequestSent'
    | 'markRequestHeaders'
    | 'markRequestFirstEvent'
    | 'markRequestContent'
    | 'settleRequest'
    | 'recordRequestDiagnostic'
  >
}

export function saveUsage(
  store: Store,
  ...[runId, usage, receipt]: Parameters<LoopPersistence['saveUsage']>
) {
  if (!receipt) return updateRunUsage(store, runId, usage)
  // 回查只更新原请求的用量。耗时、完成状态和上下文锚点保持原值。
  store.tx(() => {
    const { requestId, responseId, turn } = receipt
    const result = store.db
      .query(`UPDATE provider_requests SET
            provider_input_tokens = ?, provider_output_tokens = ?, provider_cached_tokens = ?,
            provider_cache_write_tokens = ?, diagnostic = json_set(diagnostic, '$.usagePending', json('false'),
              '$.cacheReadMissing', json(?), '$.inference', json(?), '$.usageEstimated', json(?))
          WHERE id = ? AND run_id = ? AND turn_index = ? AND status IN ('received','uncertain')
            AND json_extract(diagnostic, '$.usageResponseId') = ? AND json_extract(diagnostic, '$.usagePending') = 1`)
      .run(
        turn.input,
        turn.output,
        turn.cached,
        turn.cacheWrite,
        turn.cacheReadMissing ? 'true' : 'null',
        JSON.stringify(receipt.inference ?? null),
        turn.source === 'estimated' && turn.usageStatus !== 'partial' ? 'true' : 'null',
        requestId,
        runId,
        turn.turnIndex,
        responseId,
      )
    if (!result.changes) return
    updateRunUsage(store, runId, usage)
    // 轮次结束后回查与原行在同一事务中更新，不新增账目。
    store.db
      .query(`UPDATE usage_ledger SET input_tokens = ?, output_tokens = ?, cached_tokens = ?,
            cache_write_tokens = ?, reasoning_tokens = ?, cost = ? WHERE kind = 'run' AND run_id = ?`)
      .run(
        usage.inputTokens,
        usage.outputTokens,
        usage.cachedTokens,
        usage.cacheWriteTokens,
        usage.reasoningTokens,
        usage.cost,
        runId,
      )
  })
}
