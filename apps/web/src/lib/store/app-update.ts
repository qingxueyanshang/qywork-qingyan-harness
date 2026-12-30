import type { UpdateAction, UpdateSnapshot } from '@qywork/core'
import { createSignal } from 'solid-js'
import { androidHost } from '../devices/target.ts'
import { isDesktopShell, tauriInvoke } from './shell.ts'

declare const __QYWORK_UPDATE_ENDPOINT__: { base: string; token: string } | null
declare const __QYWORK_PATCH_TITLE__: string

const [snapshot, setSnapshot] = createSignal<UpdateSnapshot | null>(null)
export const appUpdate = snapshot
export const hasAppUpdate = () =>
  Boolean(
    snapshot()?.version &&
      ['available', 'downloading', 'ready', 'waiting'].includes(snapshot()!.stage),
  )

function sourceEndpoint() {
  return typeof __QYWORK_UPDATE_ENDPOINT__ === 'undefined' ? null : __QYWORK_UPDATE_ENDPOINT__
}

/** 安卓宿主的更新入口，只注入本机页面。操作其他设备的项目时，更新的仍是当前手机上的应用。 */
function androidUpdate() {
  if (!androidHost) return undefined
  return (
    globalThis as { __QYWORK_APP_UPDATE__?: (action: UpdateAction) => Promise<UpdateSnapshot> }
  ).__QYWORK_APP_UPDATE__
}

async function request(action: UpdateAction): Promise<UpdateSnapshot | null> {
  const endpoint = sourceEndpoint()
  if (endpoint) {
    const response = await fetch(`${endpoint.base}/${action}`, {
      method: action === 'status' ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`更新服务不可用（${response.status}）`)
    return (await response.json()) as UpdateSnapshot
  }
  if (isDesktopShell()) return tauriInvoke<UpdateSnapshot>('app_update', { action })
  return androidUpdate()?.(action) ?? null
}

export async function actOnUpdate(action: UpdateAction): Promise<void> {
  try {
    setSnapshot(await request(action))
  } catch (error) {
    const previous = snapshot()
    if (previous)
      setSnapshot({
        ...previous,
        stage: 'error',
        error: error instanceof Error ? error.message : String(error),
        retry: 'check',
      })
  }
}

/** 下载状态由发起下载的一方持有，界面卸载时不取消下载。 */
export function observeAppUpdate(): () => void {
  if (!sourceEndpoint() && !isDesktopShell() && !androidUpdate()) return () => {}
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async () => {
    try {
      const next = await request('status')
      if (!stopped) setSnapshot(next)
    } catch {
      /* 重启期间保留最后一份状态，连接恢复后继续读取。 */
    }
    if (!stopped) timer = setTimeout(() => void poll(), 1000)
  }
  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** 登记标题只用于显示。是否可安装仍由宿主按构建号和界面修订号判定。 */
function patchLabel(version: string, title: string): string | null {
  const prefix = `${version} · `
  if (!title.startsWith(prefix)) return null
  const label = title.slice(prefix.length)
  return /^补丁 (?:0[1-9]|[1-9]\d+)$/.test(label) ? label : null
}

export function installedVersion(value: UpdateSnapshot): string {
  const title = typeof __QYWORK_PATCH_TITLE__ === 'string' ? __QYWORK_PATCH_TITLE__ : ''
  return patchLabel(value.currentVersion, title) ? title : value.currentVersion
}

export function installationDetails(value: UpdateSnapshot): string {
  const build = value.currentBuild ? ` · 构建 ${value.currentBuild}` : ''
  const revision = value.revision ? ` · 界面 ${value.revision}` : ''
  return `${installedVersion(value)}${build}${revision}`
}

export function updatePresentation(value: UpdateSnapshot): {
  text: string
  action: UpdateAction
  label: string
  disabled: boolean
} {
  // 安卓由系统安装，完成后应用关闭，不自动重新打开。
  const installed = androidHost ? '安装更新' : '重启并更新'
  const ready = value.mode.startsWith('source') ? '更新源码并重启' : installed
  const sameVersion = value.version === value.currentVersion
  const label = sameVersion
    ? patchLabel(value.currentVersion, value.notes.split(/\r?\n/, 1)[0] ?? '')
    : null
  const patch =
    value.kind === 'web'
      ? `界面${label ?? '补丁'}`
      : value.kind === 'patch' && sameVersion
        ? (label ?? '补丁')
        : null
  const values: Record<UpdateSnapshot['stage'], [string, UpdateAction, string, boolean]> = {
    idle: ['尚未检查', 'check', '检查更新', false],
    checking: ['正在检查更新…', 'check', '检查中…', true],
    latest: ['已是最新版本', 'check', '检查更新', false],
    available: [`发现${patch ?? `新版本 ${value.version}`}`, 'download', '下载更新', false],
    downloading: [
      value.progress === null ? '正在下载…' : `正在下载 · ${Math.floor(value.progress)}%`,
      'cancel',
      '取消下载',
      false,
    ],
    ready: [
      `${patch ?? value.version} 已下载`,
      'install',
      value.kind === 'web' ? '应用补丁' : ready,
      false,
    ],
    waiting: ['等待任务结束', 'cancel', '取消等待', false],
    installing: ['正在更新…', 'install', '更新中…', true],
    error: [value.error ?? '更新失败', value.retry, '重试', false],
  }
  const [text, action, button, disabled] = values[value.stage]
  return { text, action, label: button, disabled }
}
