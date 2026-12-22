import { expect, test } from 'bun:test'
import { PET_PAD } from '../../lib/pet-protocol.ts'
import { petLayout } from './pet-badge.ts'

test('趴姿按可见尺寸留距，任务框紧邻角标；没有角标时紧邻轮廓', () => {
  const top = new Array<number>(144).fill(90)
  top[38] = 58
  top[102] = 65
  const shape = { top, center: 88, span: 133, wide: true }
  const { badge, trim } = petLayout(shape, 18, 18, 0)
  expect(badge).toEqual({ left: PET_PAD + 88 - 9, top: PET_PAD + 49 - 9 })
  const progress = petLayout(shape, 26, 18, 0)
  expect(progress.badge).toEqual({ left: badge!.left, top: PET_PAD + 45 - 9 })
  expect(badge!.top - trim + 8).toBe(11)
  const plain = petLayout(shape, 0, 0, 0)
  expect(plain.badge).toBeNull()
  expect(PET_PAD + 58 - plain.trim + 8).toBe(11)
})

test('站姿角标沿头部外侧下移，进度条固定左端，任务框不裁掉头顶', () => {
  const top = new Array<number>(144).fill(43)
  top[60] = 10
  top[87] = 29
  const shape = { top, center: 101, span: 126, wide: false }
  for (const width of [18, 26, 48]) {
    const { badge, trim } = petLayout(shape, width, 18, 0)
    expect(badge).toEqual({ left: PET_PAD + 101 - 9, top: PET_PAD + 12 - 9 })
    expect(badge!.top - trim + 8).toBe(11)
    expect(trim).toBeLessThan(PET_PAD + 10)
  }
})

test('单帧跳跃向上扩展窗口，进度文字变宽时避开侧面的尖耳', () => {
  const top = new Array<number>(48).fill(20)
  top[46] = 0
  const shape = { top, center: 24, span: 48, wide: false }
  const narrow = petLayout(shape, 18, 18, 0)
  expect(narrow.badge?.top).toBe(PET_PAD + 20 - 18 - 10)
  const wide = petLayout(shape, 50, 18, 0)
  expect(wide.badge?.top).toBeLessThan(narrow.badge!.top)
  const edge = petLayout({ ...shape, center: 47 }, 50, 18, 4)
  expect(edge.badge).toEqual({ left: 48 + PET_PAD * 2 - 50, top: PET_PAD - 4 - 18 - 10 })
  expect(edge.badge!.top - edge.trim).toBe(3)
})

test('分离轮廓取最近可见列，角标不落入凹口；极矮的宠物保留外壳最小高度', () => {
  const top = new Array<number>(144).fill(Infinity)
  top.fill(70, 0, 25)
  top.fill(50, 115, 140)
  const shape = { top, center: 80, span: 140, wide: true }
  expect(petLayout(shape, 18, 18, 0).badge).toEqual({
    left: PET_PAD + 115 - 9,
    top: PET_PAD + 50 - 18 - 12,
  })
  expect(petLayout({ ...shape, center: 20 }, 18, 18, 0).badge?.top).toBe(PET_PAD + 50 - 18)
  top.fill(142)
  expect(144 + PET_PAD - petLayout(shape, 0, 0, 0).trim).toBe(40)
})
