/** 覆盖包入口导出的充值活动契约与选档规则。 */
import { expect, test } from 'bun:test'
import { type CloudRechargeOffer, type RechargeTier, rechargePercent } from '../../index.ts'

const tiers: readonly RechargeTier[] = Object.freeze([
  { minYuan: 200, percent: 8 },
  { minYuan: 50, percent: 10 },
  { minYuan: 500, percent: 15 },
])

test('无活动或未达到最低门槛时不赠送', () => {
  const offer: CloudRechargeOffer = {
    tiers: [],
    expiresAt: null,
    serverNow: new Date().toISOString(),
  }
  expect(rechargePercent(10000, offer.tiers)).toBe(0)
  expect(rechargePercent(49, tiers)).toBe(0)
})

test('门槛含本数，按最高达标金额而非最大比例选择，不修改档位顺序', () => {
  expect(rechargePercent(50, tiers)).toBe(10)
  expect(rechargePercent(199, tiers)).toBe(10)
  expect(rechargePercent(200, tiers)).toBe(8)
  expect(rechargePercent(499, tiers)).toBe(8)
  expect(rechargePercent(10000, tiers)).toBe(15)
})
