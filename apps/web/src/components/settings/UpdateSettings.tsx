import type { UpdatePreferences } from '@qywork/core'
import { createResource, Show } from 'solid-js'
import { sessionSignal } from '../../lib/session.ts'
import {
  actOnUpdate,
  appUpdate,
  installationDetails,
  installedVersion,
  updatePresentation,
} from '../../lib/store/app-update.ts'
import { saveAccountSettings } from '../../lib/store/appearance/preferences/changes.ts'
import { homeClient, isRemoteWorkspace } from '../../lib/store/devices.ts'
import {
  loadServerConfig,
  type RedactedConfig,
  saveServerConfig,
} from '../../lib/store/settings.ts'
import { config, replaceConfig } from './configStore.ts'
import { LoadState } from './LoadState.tsx'

const MODES = {
  installed: '安装版',
  'source-desktop': '源码版',
  'source-web': '源码版',
  manual: '手动更新',
}

export function UpdateSettings() {
  const [notes, showNotes] = sessionSignal('qywork.settings.update.notes', false)
  // 更新作用于当前安装的客户端，不能把更新偏好写到正在操作的设备。
  const [local, { refetch }] = createResource<
    UpdatePreferences,
    boolean,
    (current: RedactedConfig) => RedactedConfig
  >(
    () => isRemoteWorkspace() && !!appUpdate(),
    async (_, { refetching }) => {
      const save = saveAccountSettings
      const current = await loadServerConfig(homeClient)
      if (typeof refetching !== 'function')
        return current.config.updates ?? { autoCheck: true, autoDownload: true }
      const next = refetching(current.config)
      if (save !== saveAccountSettings)
        return current.config.updates ?? { autoCheck: true, autoDownload: true }
      const saved = await saveServerConfig(next, current.version, undefined, homeClient)
      for (const field of ['autoCheck', 'autoDownload'] as const) {
        if ((current.config.updates?.[field] ?? true) !== next.updates?.[field])
          save?.({ [field]: next.updates![field] })
      }
      return saved.config.updates!
    },
  )
  const preferences = () =>
    (isRemoteWorkspace() ? local.latest : config()?.updates) ?? {
      autoCheck: true,
      autoDownload: true,
    }
  const disabled = () => (isRemoteWorkspace() ? local.loading : !config())
  const toggle = (field: 'autoCheck' | 'autoDownload', value: boolean) => {
    const edit = (cur: RedactedConfig) => ({
      ...cur,
      updates: { autoCheck: true, autoDownload: true, ...cur.updates, [field]: value },
    })
    if (isRemoteWorkspace()) void refetch(edit)
    else void replaceConfig(edit)
  }
  return (
    <Show when={appUpdate()}>
      {(value) => {
        const view = () => updatePresentation(value())
        return (
          <section class="settings-block app-update-section" aria-label="更新">
            <div class="settings-block-head app-update-heading">
              <h3>更新</h3>
              <div class="app-update-version" data-tip={installationDetails(value())}>
                <span class="truncate">{installedVersion(value())}</span>
                <span>{value().channel === 'preview' ? '内测版' : MODES[value().mode]}</span>
              </div>
            </div>
            <Show
              when={value().mode !== 'manual'}
              fallback={
                <a class="app-update-notes-link" href="https://qywork.io/#download">
                  下载新版本
                </a>
              }
            >
              <Show
                when={local.error}
                fallback={
                  <div class="setting-rows">
                    <label class="setting-row">
                      <span class="setting-row-label">自动检查更新</span>
                      <input
                        class="switch"
                        type="checkbox"
                        role="switch"
                        aria-checked={preferences().autoCheck}
                        checked={preferences().autoCheck}
                        disabled={disabled()}
                        onChange={(e) => toggle('autoCheck', e.currentTarget.checked)}
                      />
                    </label>
                    <label class="setting-row">
                      <span class="setting-row-label">自动下载更新</span>
                      <input
                        class="switch"
                        type="checkbox"
                        role="switch"
                        aria-checked={preferences().autoDownload}
                        checked={preferences().autoDownload}
                        disabled={disabled()}
                        onChange={(e) => toggle('autoDownload', e.currentTarget.checked)}
                      />
                    </label>
                  </div>
                }
              >
                <LoadState error={local.error} onRetry={() => void refetch()} />
              </Show>
              <div class="app-update-status-row">
                <span
                  class="app-update-status"
                  classList={{ bad: value().stage === 'error' }}
                  data-tip={view().text}
                  aria-live="polite"
                >
                  {view().text}
                </span>
                <Show when={value().notes && ['available', 'ready'].includes(value().stage)}>
                  <button
                    class="app-update-notes-link"
                    type="button"
                    onClick={() => showNotes(true)}
                  >
                    更新说明
                  </button>
                </Show>
                <Show when={value().stage === 'downloading' && value().progress !== null}>
                  <progress
                    class="app-update-progress"
                    max="100"
                    value={value().progress ?? 0}
                    aria-label="更新下载进度"
                  />
                </Show>
                <button
                  class="app-update-action sm"
                  classList={{
                    'btn-primary': ['available', 'ready'].includes(value().stage),
                    'btn-ghost': !['available', 'ready'].includes(value().stage),
                  }}
                  type="button"
                  disabled={view().disabled}
                  onClick={() => void actOnUpdate(view().action)}
                >
                  {view().label}
                </button>
              </div>
            </Show>
            <Show when={notes()}>
              <div
                class="app-update-notes"
                role="dialog"
                aria-label="更新说明"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    showNotes(false)
                  }
                }}
              >
                <div class="app-update-notes-heading">
                  <h3>{value().version} 更新说明</h3>
                  <button
                    class="btn-ghost sm"
                    type="button"
                    ref={(element) => queueMicrotask(() => element.focus())}
                    onClick={() => showNotes(false)}
                  >
                    返回
                  </button>
                </div>
                <pre>{value().notes}</pre>
              </div>
            </Show>
          </section>
        )
      }}
    </Show>
  )
}
