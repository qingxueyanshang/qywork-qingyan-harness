/** 安卓本机页面的更新：操作交给宿主执行，状态由宿主给出。覆盖 `app-update.ts` 与 `release-notes.ts` 的安卓分支。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { UpdateAction, UpdateSnapshot } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { HOME, installPage, requests, uninstallPage } from '../devices/page.test-helper.ts'

const actions: UpdateAction[] = []
let snapshot: UpdateSnapshot
let failure: Error | null = null

beforeAll(() => {
  snapshot = {
    mode: 'installed',
    currentVersion: '1.0.0',
    stage: 'available',
    version: '1.0.1',
    notes: '说明',
    progress: null,
    checkedAt: 1,
    error: null,
    retry: 'check',
  }
  installPage(`${HOME}/?android=1#t=local-token`, {
    globals: {
      __QYWORK_ANDROID__: true,
      __QYWORK_APP_UPDATE__: async (action: UpdateAction) => {
        actions.push(action)
        if (failure) throw failure
        return snapshot
      },
    },
  })
})
afterAll(uninstallPage)

test('状态取自宿主，停止观察后不再读取', async () => {
  const { appUpdate, hasAppUpdate, observeAppUpdate } = await import('./app-update.ts')
  const stop = observeAppUpdate()
  await until(() => appUpdate() !== null, '取得更新状态')
  stop()
  expect(appUpdate()).toEqual(snapshot)
  expect(hasAppUpdate()).toBe(true)
  expect(new Set(actions)).toEqual(new Set(['status']))
})

test('操作交给宿主，不经本机服务', async () => {
  const { actOnUpdate, appUpdate } = await import('./app-update.ts')
  actions.length = 0
  snapshot = { ...snapshot, stage: 'downloading', progress: 41.6 }
  await actOnUpdate('download')
  expect(actions).toEqual(['download'])
  expect(appUpdate()?.stage).toBe('downloading')
  expect(requests.filter((r) => r.path.includes('app-update'))).toEqual([])
})

test('宿主拒绝操作时显示原因并可重试', async () => {
  const { actOnUpdate, appUpdate } = await import('./app-update.ts')
  failure = new Error('更新操作无效')
  await actOnUpdate('install')
  failure = null
  expect(appUpdate()).toMatchObject({ stage: 'error', error: '更新操作无效', retry: 'check' })
})

test('不弹出按桌面版本编写的本版说明', async () => {
  const { releaseNotesShown, showReleaseNotesOnce } = await import('./release-notes.ts')
  await showReleaseNotesOnce('1.0.0')
  expect(releaseNotesShown()).toBeNull()
  expect(requests.filter((r) => r.path.includes('release-notes'))).toEqual([])
})

test('下载完成后的操作名称不承诺重启', async () => {
  const { updatePresentation } = await import('./app-update.ts')
  expect(updatePresentation({ ...snapshot, stage: 'ready' })).toMatchObject({
    text: '1.0.1 已下载',
    action: 'install',
    label: '安装更新',
  })
})
