/**
 * 覆盖 `domain/compaction/idle-compaction.ts`：闲时压缩触发阈值的默认值、范围步长、
 * 取值解析与配置合法性判定。
 */

import { describe, expect, test } from 'bun:test'
import {
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
  IDLE_COMPACTION_MIN_TOKENS_MAX,
  IDLE_COMPACTION_MIN_TOKENS_MIN,
  IDLE_COMPACTION_MIN_TOKENS_STEP,
  idleCompactionMinTokensOf,
  idleCompactionMinTokensProblems,
  isIdleCompactionMinTokens,
} from './idle-compaction.ts'

describe('闲时压缩触发阈值', () => {
  test('默认为 20 万 token，缺省返回默认值，配置值原样返回', () => {
    expect(IDLE_COMPACTION_MIN_TOKENS_DEFAULT).toBe(200_000)
    expect(idleCompactionMinTokensOf(undefined)).toBe(200_000)
    expect(idleCompactionMinTokensOf(300_000)).toBe(300_000)
  })

  test('缺省与 10 万至 80 万之间 5 万的倍数合法', () => {
    expect(idleCompactionMinTokensProblems(undefined)).toEqual([])
    for (
      let v = IDLE_COMPACTION_MIN_TOKENS_MIN;
      v <= IDLE_COMPACTION_MIN_TOKENS_MAX;
      v += IDLE_COMPACTION_MIN_TOKENS_STEP
    ) {
      expect(isIdleCompactionMinTokens(v)).toBe(true)
      expect(idleCompactionMinTokensProblems(v)).toEqual([])
    }
  })

  test('越界、非步长倍数、小数、字符串与 null 均不合法', () => {
    expect(idleCompactionMinTokensProblems(50_000)[0]).toBe(
      'idleCompactionMinTokens 必须是 100000 至 800000 之间 50000 的倍数的整数，当前为 50000',
    )
    expect(idleCompactionMinTokensProblems(850_000)).toHaveLength(1)
    expect(idleCompactionMinTokensProblems(125_000)).toHaveLength(1)
    expect(idleCompactionMinTokensProblems(200_000.5)).toHaveLength(1)
    expect(idleCompactionMinTokensProblems('200000')[0]).toContain('当前为 "200000"')
    expect(idleCompactionMinTokensProblems(null)).toHaveLength(1)
  })
})
