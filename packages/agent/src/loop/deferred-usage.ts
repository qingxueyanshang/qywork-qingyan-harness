/** 工具结果交回后异步查询原响应。待回报的估算不进入累计用量，也不作为上下文锚点。 */
import type { ProviderEvent, ProviderUsage } from '@qywork/ai'
import type { AgentEvent } from '@qywork/core'
import { EventQueue } from '../event-queue.ts'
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
  private readonly signal = new EventQueue()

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
            this.signal.poke()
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

  /** 等待模型、工具或压缩时均可交付迟报。累计用量在交付时快照，避免异步等待期间的旧值覆盖实报。 */
  async *deliver(
    run: RunState,
    events: AsyncGenerator<AgentEvent, void, unknown>,
  ): AsyncGenerator<AgentEvent> {
    try {
      for (;;) {
        const next = events.next()
        const step = this.pending.size ? yield* this.wait(run, next) : await next
        if (step.done) return
        const event = step.value
        yield event.type === 'usage' ? { ...event, usage: structuredClone(event.usage) } : event
      }
    } finally {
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
      mergeUsage(
        usage,
        item.result ?? item.fallback,
        adapter,
        item.index,
        run.cloud ? requestId : undefined,
        item.at,
      )
      const turn = usage.turns.at(-1)!
      // 迟报可晚于后续请求；状态栏始终取请求顺序中的最后一笔。
      if ((usage.turns.at(-2)?.turnIndex ?? -1) > item.index) {
        usage.turns.sort((a, b) => a.turnIndex - b.turnIndex)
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
    const tasks = () => Promise.all([...this.pending.values()].map((item) => item.work))
    yield* this.wait(run, tasks())
    this.resume(run.input.signal)
    yield* this.wait(run, tasks())
    yield* this.collect(run, true)
  }
}
