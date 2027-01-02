/** 单笔充值的最低金额（元）及赠送比例（整数百分比）。 */
export interface RechargeTier {
  minYuan: number
  percent: number
}

/** 按最高达标门槛选档，不依赖档位顺序，不叠加赠送。 */
export function rechargePercent(amount: number, tiers: readonly RechargeTier[]): number {
  let matched: RechargeTier | undefined
  for (const tier of tiers) {
    if (amount >= tier.minYuan && (!matched || tier.minYuan > matched.minYuan)) matched = tier
  }
  return matched?.percent ?? 0
}
