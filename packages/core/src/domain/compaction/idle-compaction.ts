/**
 * 闲时自动压缩的触发阈值（token）：会话闲置超过缓存有效期且上下文占用超过该值时，
 * 在后台自动压缩；压后仍按 `COMPACTION_TARGET_TOKENS` 控制总量。
 *
 * 设置页的滑块范围、配置校验与运行侧的解析都取自本文件。不要在别处另写范围：两处分别定义时，
 * 设置页可以保存一个运行侧拒绝的值。
 */

/** 未配置闲时压缩触发阈值时的默认值（20 万 token）。 */
export const IDLE_COMPACTION_MIN_TOKENS_DEFAULT = 200_000

/** 可选的最小触发阈值（10 万 token，与压后总量目标一致）。 */
export const IDLE_COMPACTION_MIN_TOKENS_MIN = 100_000

/** 可选的最大触发阈值（80 万 token，与 1M 档自动压缩上限一致）。 */
export const IDLE_COMPACTION_MIN_TOKENS_MAX = 800_000

/** 可选阈值的步长（5 万 token）。 */
export const IDLE_COMPACTION_MIN_TOKENS_STEP = 50_000

/** 闲时压缩触发阈值是否可选：整数、步长的倍数、在范围内。 */
export function isIdleCompactionMinTokens(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value % IDLE_COMPACTION_MIN_TOKENS_STEP === 0 &&
    value >= IDLE_COMPACTION_MIN_TOKENS_MIN &&
    value <= IDLE_COMPACTION_MIN_TOKENS_MAX
  )
}

/** 配置值 `idleCompactionMinTokens` 的问题清单。空数组表示合法；缺省（undefined）合法。 */
export function idleCompactionMinTokensProblems(value: unknown): string[] {
  if (value === undefined) return []
  if (!isIdleCompactionMinTokens(value)) {
    return [
      `idleCompactionMinTokens 必须是 ${IDLE_COMPACTION_MIN_TOKENS_MIN} 至 ${IDLE_COMPACTION_MIN_TOKENS_MAX} 之间 ${IDLE_COMPACTION_MIN_TOKENS_STEP} 的倍数的整数，当前为 ${JSON.stringify(value)}`,
    ]
  }
  return []
}

/**
 * 解析后的闲时压缩触发阈值。不判定合法性：调用方先以 `idleCompactionMinTokensProblems` 校验，
 * 不合法时报错或跳过，不要改用缺省值。
 */
export function idleCompactionMinTokensOf(value: number | undefined): number {
  return value ?? IDLE_COMPACTION_MIN_TOKENS_DEFAULT
}
