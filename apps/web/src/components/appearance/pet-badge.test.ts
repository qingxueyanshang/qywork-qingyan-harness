import { expect, test } from 'bun:test'
import { PET_PAD } from '../../lib/pet-protocol.ts'
import { badgePosition } from './pet-badge.ts'

test('停靠角标跟随可见轮廓，跨过透明间隙，空帧沿用原位置', () => {
  const top = new Array<number>(144).fill(Infinity)
  expect(badgePosition(top, 80, 18, 18)).toBeNull()
  top.fill(70, 0, 25)
  top.fill(50, 115, 140)
  expect(badgePosition(top, 80, 18, 18)).toEqual({
    left: PET_PAD + 115 - 9,
    top: PET_PAD + 50 - 24,
  })
  expect(badgePosition(top, 20, 18, 18)).toEqual({ left: PET_PAD + 20 - 9, top: PET_PAD + 70 - 24 })
})

test('进度文字变宽时避开侧面的尖耳，角标不越出窗口', () => {
  const top = new Array<number>(48).fill(40)
  top[40] = 22
  expect(badgePosition(top, 24, 18, 18)?.top).toBe(PET_PAD + 40 - 24)
  expect(badgePosition(top, 24, 50, 18)?.top).toBe(PET_PAD + 22 - 24)
  top[47] = 0
  expect(badgePosition(top, 47, 50, 18)).toEqual({ left: 48 + PET_PAD * 2 - 50, top: 0 })
})
