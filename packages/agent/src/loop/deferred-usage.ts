/** 工具结果交回后异步查询原响应。待回报的估算不进入累计用量，也不作为上下文锚点。 */
import type { ProviderEvent, ProviderUsage } from '@qywork/ai'
import type { AgentEvent } from '@qywork/core'
import { mergeUsage } from './request.ts'
import type { RunState } from './run-state.ts'

type Lookup = NonNullable<Extract<ProviderEvent, { type: 'usage' }>['lookup']>
interface Pending {
  lookup: Lookup
  fallback: ProviderUsage
  index: number
  at: number
  work?: Promise<void>
  result?: ProviderUsage | null
}

export class DeferredUsage {
  private readonly pending = new Map<string, Pending>()
  private ready = false

  add(run: RunState, requestId: string, fallback: ProviderUsage, lookup: Lookup) {
    run.persist.recordRequestDiagnostic(requestId, {
      usageResponseId: lookup.responseId,
      usagePending: true,
    })
    this.pending.set(requestId, { lookup, fallback, index: run.requestTurn, at: Date.now() })
  }

  resume(signal: AbortSignal) {
    for (const item of this.pending.values()) {
      if (item.work || item.result !== undefined || signal.aborted) continue
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)])
      item.work = item.lookup
        .read(deadline)
        .then((result) => {
          if (result !== 'pending') {
            item.result = result
            this.ready = true
          }
        })
        .catch(() => {
          // 查询失败不是推理失败。收尾时仍可再次核对，不能触发重发。
        })
        .finally(() => {
          delete item.work
        })
    }
  }

  *collect(run: RunState, final = false): Generator<AgentEvent> {
    if (!this.ready && !final) return
    this.ready = false
    for (const [requestId, item] of this.pending) {
      if (item.result === undefined && !final) continue
      this.pending.delete(requestId)
      const { usage, input, adapter, persist } = run
      mergeUsage(usage, item.result ?? item.fallback, adapter, item.index, item.at)
      const turn = usage.turns.at(-1)!
      // 迟报可晚于后续请求；状态栏始终取请求顺序中的最后一笔。
      if ((usage.turns.at(-2)?.turnIndex ?? -1) > item.index) {
        usage.turns.sort((a, b) => a.turnIndex - b.turnIndex)
      }
      persist.saveUsage(input.runId, usage, { requestId, responseId: item.lookup.responseId, turn })
      yield { type: 'usage', runId: input.runId, usage: structuredClone(usage) }
    }
  }

  async *finish(run: RunState): AsyncGenerator<AgentEvent> {
    if (!this.pending.size) return
    const tasks = () => Promise.all([...this.pending.values()].map((item) => item.work))
    await tasks()
    this.resume(run.input.signal)
    await tasks()
    yield* this.collect(run, true)
  }
}
