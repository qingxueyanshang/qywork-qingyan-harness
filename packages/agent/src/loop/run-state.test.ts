/**
 * 覆盖 `loop/run-state.ts` 的 `RunState`：信封变化时锚点只替换头部、更换模型时作废，
 * 无进展判据在第二次重复时向模型发出提示、第三次重复时停止，以及执行事实的记录与追加。
 */

import { describe, expect, test } from 'bun:test'
import type { ChatRequest } from '@qywork/ai'
import { emptyBreakdown } from '@qywork/core'
import { ToolRegistry } from '../registry.ts'
import { baseCtx, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'
import { envelopeHashOf } from './request.ts'
import { RunState } from './run-state.ts'

function state(anchor?: { model: string; headTokens: number; envelopeFingerprint: string }) {
  return new RunState(
    {
      adapter: fakeAdapter([]),
      registry: new ToolRegistry(),
      systemPrompt: 's',
      persist: noopPersistence(),
      makeToolContext: (runId) => baseCtx(runId),
    },
    {
      compactPercent: 80,
      runId: 'rn_state' as never,
      history: [],
      signal: new AbortController().signal,
      ...(anchor
        ? {
            anchor: {
              tokens: 10_000,
              prompt: 9_000,
              measured: 9_000,
              throughMessageId: null,
              ...anchor,
            },
          }
        : {}),
    },
  )
}

function request(model: string, system: string): ChatRequest {
  return { model, system: [{ text: system }], messages: [], tools: [] } as unknown as ChatRequest
}

describe('锚点的信封修正', () => {
  const breakdown = { ...emptyBreakdown(), systemPrompt: 300, systemTools: 200 }

  test('信封未变化时锚点保持原值', () => {
    const req = request('m', 'a')
    const run = state({ model: 'm', headTokens: 400, envelopeFingerprint: envelopeHashOf(req) })
    run.rebaseAnchor(req, breakdown)
    expect(run.anchor).toMatchObject({ tokens: 10_000, headTokens: 400 })
  })

  test('同一模型下信封变化时，只按头部差额修正', () => {
    const run = state({ model: 'm', headTokens: 400, envelopeFingerprint: 'old' })
    const req = request('m', 'b')
    run.rebaseAnchor(req, breakdown)
    expect(run.anchor).toMatchObject({
      tokens: 10_000 - 400 + 500,
      headTokens: 500,
      prompt: 9_000 - 400 + 500,
      measured: 9_000,
      envelope: envelopeHashOf(req),
    })
  })

  test('更换模型时锚点作废', () => {
    const run = state({ model: 'other', headTokens: 400, envelopeFingerprint: 'old' })
    run.rebaseAnchor(request('m', 'b'), breakdown)
    expect(run.anchor).toBeNull()
  })
})

describe('压缩后的估算基准', () => {
  test('按已发送请求的本地差额递增，真实回执优先，更换模型后不沿用', () => {
    const run = state()
    run.contextEstimate = {
      basedOnProviderRequestId: null,
      model: run.adapter.spec.id,
      total: 184_162,
      measured: 252_957,
    }
    expect(run.meter(253_561)).toEqual({ tokens: 184_766, source: 'estimated' })
    expect(run.meter(254_561)).toEqual({ tokens: 185_766, source: 'estimated' })
    run.anchor = {
      tokens: 181_413,
      uncovered: 0,
      transcriptIndex: 0,
      model: run.adapter.spec.id,
      headTokens: 0,
      prompt: 0,
      measured: 0,
      envelope: null,
    }
    expect(run.meter(253_561)).toEqual({ tokens: 181_413, source: 'actual' })
    run.anchor = null
    run.contextEstimate.model = 'other'
    expect(run.meter(253_561)).toEqual({ tokens: 253_561, source: 'estimated' })
  })
})

describe('无进展判据', () => {
  test('第二次重复时发出提示，第三次重复时停止', () => {
    const run = state()
    const same = { cycle: 'c', noProgress: true }
    run.progress.push(same)
    expect(run.stalled()).toBe(false)
    expect(run.transcript).toEqual([])
    run.progress.push(same)
    expect(run.stalled()).toBe(false)
    expect(run.transcript).toHaveLength(1)
    run.progress.push(same)
    expect(run.stalled()).toBe(true)
  })
})

describe('执行事实', () => {
  /**
   * 提示必须写入账本并保留在 transcript 中：若只附在下一次请求末尾，再下一次请求的前缀
   * 与产生该轮响应时不同，该轮之后的思考块会被 provider 作废。
   */
  test('写入一条带 notice 标记的用户 step，并以运行上下文分组追加到 transcript', () => {
    const landed: unknown[] = []
    const persist = {
      ...noopPersistence(),
      landUserStep: (_r: unknown, _s: unknown, input: unknown) => {
        landed.push(input)
        return 'st_notice'
      },
    }
    const run = new RunState(
      {
        adapter: fakeAdapter([]),
        registry: new ToolRegistry(),
        systemPrompt: 's',
        persist,
        makeToolContext: (runId) => baseCtx(runId),
      },
      {
        compactPercent: 80,
        runId: 'rn_notice' as never,
        history: [],
        signal: new AbortController().signal,
      },
    )
    run.notify('本轮未结束。')
    expect(landed).toEqual([{ text: '本轮未结束。', notice: true }])
    expect(run.transcript).toEqual([
      {
        role: 'user',
        content: '本轮未结束。',
        _group: 'workspaceState',
        _step: expect.any(String),
      },
    ])
  })
})
