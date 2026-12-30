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

test('同版本补丁与界面修订分别显示，跨产品版本仍提示新版本', async () => {
  const { installedVersion, installationDetails, updatePresentation } = await import(
    './app-update.ts'
  )
  const value = {
    ...snapshot,
    currentBuild: 14,
    revision: 2,
    version: snapshot.currentVersion,
    channel: 'preview',
    kind: 'patch',
    build: 15,
    notes: '1.0.0 · 补丁 02\n\n本次改进',
    stage: 'available',
  } as const
  expect(installedVersion(value)).toBe('1.0.0')
  expect(installationDetails(value)).toBe('1.0.0 · 构建 14 · 界面 2')
  expect(updatePresentation(value).text).toBe('发现补丁 02')
  expect(updatePresentation({ ...value, build: 90001, stage: 'ready' }).text).toBe('补丁 02 已下载')
  expect(updatePresentation({ ...value, notes: '更新说明' }).text).toBe('发现补丁')
  expect(updatePresentation({ ...value, notes: '1.1.0 · 补丁 02' }).text).toBe('发现补丁')
  expect(updatePresentation({ ...value, version: '1.1.0' }).text).toBe('发现新版本 1.1.0')
  expect(
    updatePresentation({ ...value, kind: 'web', availableRevision: 3, stage: 'ready' }),
  ).toMatchObject({
    text: '界面补丁 02 已下载',
    label: '应用补丁',
    action: 'install',
  })
})

test('下载完成后的操作名称不承诺重启', async () => {
  const { updatePresentation } = await import('./app-update.ts')
  expect(updatePresentation({ ...snapshot, stage: 'ready' })).toMatchObject({
    text: '1.0.1 已下载',
    action: 'install',
    label: '安装更新',
  })
})
