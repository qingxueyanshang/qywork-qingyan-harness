/** 设备目录的合并、排序、同名区分与初始选择。 */
import { expect, test } from 'bun:test'
import {
  compareProjects,
  type Device,
  deviceKind,
  deviceLabel,
  mergeDirectory,
  pickInitial,
} from './directory.ts'

const project = (id: string, extra: object = {}) => ({ id, name: id, createdAt: 1, ...extra })
const device = (id: string, extra: Partial<Device> = {}): Device => ({
  id,
  name: '手机',
  platform: 'android',
  online: true,
  projects: [project('p')],
  ...extra,
})

/** 没有返回项目目录的设备。 */
const unlisted = (id: string, extra: Partial<Device> = {}): Device => {
  const { projects: _, ...rest } = device(id, extra)
  return rest
}

test('离线或未返回目录的设备沿用上一次的项目并标记为不可打开，关闭远程访问的设备不保留', () => {
  const previous = [device('a'), device('b'), device('c')]
  const merged = mergeDirectory(previous, [
    unlisted('a', { online: false }),
    unlisted('b', { remote: false }),
  ])
  expect(merged.map((d) => [d.id, d.online, d.projects?.length])).toEqual([
    ['a', false, 1],
    ['b', true, 0],
  ])
  // 曾关闭远程访问的设备重新开启后，不恢复关闭之前的项目。
  const reopened = mergeDirectory(merged, [unlisted('b')])
  expect(reopened[0]?.projects ?? []).toEqual([])
})

test('空目录表示没有项目，不沿用上一次的项目', () => {
  expect(mergeDirectory([device('a')], [device('a', { projects: [] })])[0]?.projects).toEqual([])
})

test('置顶在前，后置顶的先列；其余按添加时间，时间相同时按设备排列', () => {
  const rows = [
    { deviceId: 'b', id: '1', createdAt: 1 },
    { deviceId: null, id: '2', createdAt: 1 },
    { deviceId: 'a', id: '3', createdAt: 9, pinnedAt: 1 },
    { deviceId: 'a', id: '4', createdAt: 9, pinnedAt: 2 },
    { deviceId: 'a', id: '5', createdAt: 0 },
  ]
  expect(rows.sort(compareProjects).map((r) => r.id)).toEqual(['4', '3', '5', '2', '1'])
})

test('只有同名设备附加标识末段；未知平台不按电脑或手机显示', () => {
  const all = [device('dev_1111'), device('dev_2222'), device('dev_3333', { name: '电脑' })]
  expect(all.map((d) => deviceLabel(d, all))).toEqual(['手机（1111）', '手机（2222）', '电脑'])
  expect(['win32', 'ios', 'plan9'].map(deviceKind)).toEqual(['computer', 'phone', 'unknown'])
})

test('首次打开沿用上次的项目；该项目不可用时选择第一个可用项目', () => {
  const devices = [
    device('a', { projects: [project('x', { createdAt: 5 })] }),
    device('b', { projects: [project('x', { createdAt: 3 })] }),
    device('c', { online: false, projects: [project('y', { createdAt: 0 })] }),
  ]
  expect(pickInitial(devices, { deviceId: 'a', projectId: 'x' })?.device.id).toBe('a')
  expect(pickInitial(devices, { deviceId: 'c', projectId: 'y' })?.device.id).toBe('b')
  expect(pickInitial([device('a', { projects: [] })], null)).toBeNull()
})
