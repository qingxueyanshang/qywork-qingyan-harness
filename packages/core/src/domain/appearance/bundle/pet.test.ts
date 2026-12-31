/** 覆盖当前宠物包的尺寸、帧次序、清单边界与版本字段。 */
import { expect, test } from 'bun:test'
import { accountPreferencesEntry, parseAccountPreferencesEntry } from '../account-settings.ts'
import { encodePetBundle, PET_IMAGE_MAX_BYTES, parsePetBundle, petBundleIndex } from './pet.ts'

const pose = { frames: ['one.png', 'two.webp', 'one.png'], fps: 3 }
const pack = {
  name: '鲸鱼',
  size: 110,
  states: {
    desktop: pose,
    idle: pose,
    working: pose,
    failed: pose,
    done: pose,
    perch: { frames: ['三.png'], fps: 1 },
  },
}
const entry = { id: 'whale', updatedAt: 501.0123, pack }
const frames = [new Uint8Array([22]), new Uint8Array([1, 0]), new Uint8Array([20, 1, 3])]

test('重复帧只存一份，保留趴姿与小数修改时间，按范围读取与整包一致', () => {
  const bundle = encodePetBundle(entry, frames)
  const data = new Uint8Array(bundle.length + 6)
  data.set(bundle, 3)
  expect(parsePetBundle(data.subarray(3, -3))).toEqual({ entry, frames })
  const head = petBundleIndex(bundle.subarray(0, -6), bundle.length)!
  expect(head.ranges.map(({ start, end }) => bundle.slice(start, end))).toEqual(frames)
})

test('拒绝不完整、夹带数据、路径、帧数不符或单帧超限的宠物包', () => {
  const bundle = encodePetBundle(entry, frames)
  for (const bad of [
    bundle.subarray(0, 3),
    bundle.subarray(0, 70),
    bundle.subarray(0, -1),
    new Uint8Array([...bundle, 0]),
  ])
    expect(parsePetBundle(bad)).toBeNull()
  expect(() => encodePetBundle({ ...entry, id: '../x' }, frames)).toThrow()
  expect(() => encodePetBundle(entry, frames.slice(1))).toThrow()
  expect(() =>
    encodePetBundle(entry, [new Uint8Array(PET_IMAGE_MAX_BYTES + 1), ...frames.slice(1)]),
  ).toThrow()
  new DataView(bundle.buffer).setUint32(0, 0xffffffff)
  expect(parsePetBundle(bundle)).toBeNull()
})

test('同步版本只接受已选宠物的有效修改时间或等待上传的空值', () => {
  const value = accountPreferencesEntry({ petId: entry.id }, 7, true)
  for (const petVersion of [entry.updatedAt, null]) {
    const next = { ...value, petVersion }
    expect(parseAccountPreferencesEntry(next)).toEqual({ ok: true, value: next })
  }
  for (const petVersion of [-1, 0, Number.NaN, '1'])
    expect(parseAccountPreferencesEntry({ ...value, petVersion }).ok).toBe(false)
  expect(
    parseAccountPreferencesEntry({ ...value, settings: { petId: null }, petVersion: 1 }).ok,
  ).toBe(false)
})
