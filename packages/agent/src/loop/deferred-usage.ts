/** 异步核对原响应。待回报的估算不进入累计用量，也不作为上下文锚点。 */
import type { ProviderEvent, ProviderUsage } from '@qywork/ai'
import { type AgentEvent, USAGE_LOOKUP_MS, waitOrAbort } from '@qywork/core'
import { EventQueue } from '../event-queue.ts'
import { CloudUsagePort } from '../ports/usage.ts'
import { mergeUsage } from './request.ts'
import type { RunState } from './run-state.ts'

type Lookup = NonNullable<Extract<ProviderEvent, { type: 'usage' }>['lookup']>
interface Pending {
  lookup: Lookup
  fallback: ProviderUsage
  index: number
  at: number
  cost?: number
  estimated?: boolean
  work?: Promise<void>
  result?: ProviderUsage | null
}

export class DeferredUsage {
  private readonly pending = new Map<string, Pending>()
  private readonly signal = new EventQueue()
  private readonly stop = new AbortController()
  private changed = false
  private read: typeof CloudUsagePort.type

  add(run: RunState, requestId: string, fallback: ProviderUsage, lookup: Lookup) {
    run.persist.recordRequestDiagnostic(requestId, {
      usageResponseId: lookup.responseId,
      usagePending: true,
    })
    const at = Date.now()
    this.pending.set(requestId, { lookup, fallback, index: run.requestTurn, at })
    if (!run.cloud) return
    this.read = run.ctx.port(CloudUsagePort) ?? undefined
    // 仅保存估量明细，回查结束前不计入合计。轮次结束或进程退出后仍可按尝试编号核对。
    run.usage.turns.push({
      cloudAttemptId: requestId,
      turnIndex: run.requestTurn,
      at,
      input: fallback.inputTokens,
      output: fallback.outputTokens,
      cached: fallback.cachedTokens,
      cacheWrite: fallback.cacheWriteTokens,
      reasoning: fallback.reasoningTokens,
      source: 'estimated',
      usageStatus: 'pending',
      costUsd: null,
    })
    run.persist.saveUsage(run.input.runId, run.usage)
    this.changed = true
    this.resume(run.input.signal)
  }

  resume(signal: AbortSignal) {
    for (const [id, item] of this.pending) {
      if (item.work || item.result !== undefined || signal.aborted) continue
      item.work = this.query(id, item, signal).finally(() => {
        delete item.work
      })
    }
  }

  private async query(id: string, item: Pending, signal: AbortSignal) {
    const read = this.read
    if (!read) {
      const until = AbortSignal.any([signal, AbortSignal.timeout(6000)])
      const result = await item.lookup.read(until).catch(() => 'pending' as const)
      if (result !== 'pending') {
        item.result = result
        this.signal.poke()
      }
      return
    }
    const stop = AbortSignal.any([signal, this.stop.signal])
    for (let delay = 1000; !stop.aborted; delay = Math.min(10000, delay * 2)) {
      const left = item.at + USAGE_LOOKUP_MS - Date.now()
      if (left > 0) await waitOrAbort(Math.min(delay, left), stop).catch(() => {})
      if (stop.aborted) return
      const final = Date.now() >= item.at + USAGE_LOOKUP_MS
      const receipt = await read(id, AbortSignal.any([stop, AbortSignal.timeout(6000)])).catch(
        () => undefined,
      )
      if (receipt) {
        item.result = receipt.usage
        item.cost = receipt.cost
        if (receipt.estimated !== undefined) item.estimated = receipt.estimated
        this.signal.poke()
        return
      }
      if (final) {
        item.result = null
        this.signal.poke()
        return
      }
    }
  }

  /** 等待模型、工具或压缩时均可交付迟报。累计用量在交付时快照，避免异步等待期间的旧值覆盖实报。 */
  async *deliver(
    run: RunState,
    events: AsyncGenerator<AgentEvent, void, unknown>,
  ): AsyncGenerator<AgentEvent> {
    try {
      for (;;) {
        const next = events.next()
        const step = this.pending.size ? yield* this.wait(run, next) : await next
        if (this.changed) {
          this.changed = false
          yield { type: 'usage', runId: run.input.runId, usage: structuredClone(run.usage) }
        }
        if (step.done) return
        const event = step.value
        yield event.type === 'usage' ? { ...event, usage: structuredClone(event.usage) } : event
      }
    } finally {
      this.stop.abort()
      await events.return()
    }
  }

  /** 一次只等待一个循环事件。查询只唤醒消费者，记账与投递均在消费端串行执行。 */
  private async *wait<T>(run: RunState, work: Promise<T>): AsyncGenerator<AgentEvent, T> {
    let done = false
    const end = () => {
      done = true
      this.signal.poke()
    }
    void work.then(end, end)
    do {
      await this.signal.wait()
      yield* this.collect(run)
    } while (!done)
    return await work
  }

  private *collect(run: RunState, final = false): Generator<AgentEvent> {
    for (const [requestId, item] of this.pending) {
      if (item.result === undefined && !final) continue
      this.pending.delete(requestId)
      const { usage, input, adapter, persist } = run
      if (run.cloud) usage.turns = usage.turns.filter((t) => t.cloudAttemptId !== requestId)
      mergeUsage(
        usage,
        item.result ?? item.fallback,
        adapter,
        item.index,
        run.cloud ? requestId : undefined,
        item.at,
      )
      const turn = usage.turns.at(-1)!
      if (item.cost !== undefined) {
        turn.costUsd = item.cost
        if (item.estimated !== undefined) turn.chargeEstimated = item.estimated
        usage.cost = Math.round((usage.cost + item.cost) * 1e6) / 1e6
      } else if (run.cloud && !item.result) {
        turn.usageStatus = 'partial'
        turn.cacheReadMissing = true
      }
      // 迟报可晚于后续请求；状态栏始终取请求顺序中的最后一笔。
      if ((usage.turns.at(-2)?.turnIndex ?? -1) >= item.index) {
        usage.turns.sort((a, b) => a.turnIndex - b.turnIndex || a.at - b.at)
      }
      persist.saveUsage(input.runId, usage, {
        requestId,
        responseId: item.lookup.responseId,
        turn,
        inference: item.result?.inference,
      })
      yield { type: 'usage', runId: input.runId, usage: structuredClone(usage) }
    }
  }

  async *finish(run: RunState): AsyncGenerator<AgentEvent> {
    if (!this.pending.size) return
    if (run.cloud) {
      this.stop.abort()
      yield* this.collect(run)
      return
    }
    const tasks = () => Promise.all([...this.pending.values()].map((item) => item.work))
    yield* this.wait(run, tasks())
    this.resume(run.input.signal)
    yield* this.wait(run, tasks())
    yield* this.collect(run, true)
  }
}
