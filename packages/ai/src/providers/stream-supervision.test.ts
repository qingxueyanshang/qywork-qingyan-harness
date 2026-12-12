/**
 * 覆盖范围：`../transport.ts` 的响应体监督经三个适配器
 * （`openai-responses.ts`、`openai-compat.ts`、`anthropic.ts`）在真实 HTTP 连接上的行为；
 * 故障形态与三种协议的驱动由 `fault-server.test-helper.ts` 提供。
 *
 * 三条断言各对应响应头到达之后的一种情形：非 2xx 的正文不结束时，须在诊断上限内
 * 报告状态码与 Retry-After；2xx 的正文中途静默时，不得被判定为断流，读完后只有一份请求；
 * 对端重置连接时，立即报告连接错误。
 *
 * 协议终态与流内错误由 `stream-terminal.test.ts` 覆盖，两者判据不同。
 */

import { expect, spyOn, test } from 'bun:test'
import { ProviderError } from '../errors.ts'
import { ERROR_BODY_TIMEOUT_MS } from '../transport.ts'
import { drainAdapter, FAULT_PROTOCOLS, PAUSE_MS, withFault } from './fault-server.test-helper.ts'

for (const { kind, model } of FAULT_PROTOCOLS) {
  test(`${kind} 503 错误正文永不结束：在诊断上限内报告状态码与 Retry-After`, async () => {
    // 诊断读取时限缩短为 100 毫秒，其余计时器保持原值。
    const original = globalThis.setTimeout
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => original(fn, ms === ERROR_BODY_TIMEOUT_MS ? 100 : ms)) as typeof setTimeout)
    let result: Awaited<ReturnType<typeof drainAdapter>>
    try {
      result = await withFault('hung_error_body', async (fault) => {
        fault.retryAfterSeconds = 60
        return await drainAdapter({ fault, kind, model })
      })
    } finally {
      timers.mockRestore()
    }
    expect(result.err).toBeInstanceOf(ProviderError)
    const pe = result.err as ProviderError
    expect(pe.code).toBe('provider_unavailable')
    expect(pe.status).toBe(503)
    expect(pe.retryAfterMs).toBe(60_000)
    expect(pe.transport?.status).toBe(503)
    // 非 2xx 时，响应头到达时刻只能经传输读数传出适配器，请求账的对应列取自该值。
    expect(pe.transport?.headersAt).not.toBeNull()
    expect(result.elapsedMs).toBeLessThan(ERROR_BODY_TIMEOUT_MS)
  }, 20_000)

  test(`${kind} 正文中途静默后继续：不判定为断流，正常完成，对端只收到一份请求`, async () => {
    const result = await withFault('pause_then_ok', async (fault) => ({
      ...(await drainAdapter({ fault, kind, model })),
      receipts: fault.receipts.length,
    }))
    expect(result.err).toBeNull()
    const usage = result.events.find((ev) => ev.type === 'usage')
    expect(usage?.type === 'usage' && usage.usage.inputTokens).toBe(11)
    expect(result.events.some((ev) => ev.type === 'done')).toBe(true)
    // 静默确实发生在读取期间：耗时短于静默时长时，本用例只验证了一次普通读取。
    expect(result.elapsedMs).toBeGreaterThanOrEqual(PAUSE_MS * 0.9)
    expect(result.receipts).toBe(1)
  }, 20_000)

  test(`${kind} 响应头之后对端重置连接：立即报告 network_error 并附带读数`, async () => {
    const result = await withFault('headers_then_reset', (fault) =>
      drainAdapter({ fault, kind, model }),
    )
    expect(result.err).toBeInstanceOf(ProviderError)
    const pe = result.err as ProviderError
    expect(pe.code).toBe('network_error')
    expect(pe.message).toBe('网络连接中断')
    expect(pe.timedOut).toBe(false)
    expect(pe.rejected).toBe(false)
    expect(pe.transport?.status).toBe(200)
    expect(result.elapsedMs).toBeLessThan(2_000)
  }, 20_000)
}
