import type { CloudState } from '@qywork/core'
import { Show } from 'solid-js'
import { announcementsUnread } from '../lib/store/announcements.ts'
import { hasAppUpdate } from '../lib/store/app-update.ts'
import { cloudState } from '../lib/store/cloud.ts'
import { hasLocalHost, hasOwnProjects } from '../lib/store/devices.ts'
import { accountOpen, openSettings, setAccountOpen, settingsPage } from '../lib/store/index.ts'
import { supportUnread } from '../lib/store/support.ts'
import { AccountAvatar } from './account/Avatar.tsx'
import { IconComputer, IconSettings, IconUser } from './Icons.tsx'

type SignedIn = Extract<CloudState, { state: 'signed_in' }>

/**
 * 左栏最底部一行：左侧是账号（头像与名称，点击打开账号弹窗），右侧是只有图标的系统设置。两者常驻，
 * 不按账号状态显示或隐藏；只在未配置云端服务时没有账号按钮，设置图标仍在原位。
 *
 * 选中底色设在整行上（`.foot-row.active`，账号弹窗显示期间），与上方各行等宽；设置弹窗显示期间只有设置图标保持 `.active`。
 * 网页工作区的设备管理使用网页登录态，不经目标设备转发。
 * 账号按钮上的圆点表示未读公告或客服回复（只在已登录时计入，都在账号窗口中查看），设置图标上的圆点表示有新版本。
 */
export function SettingsEntry() {
  const hasAccount = () =>
    hasLocalHost() ? cloudState()?.state !== 'unavailable' : signed() !== null
  const signed = () => {
    const s = cloudState()
    return s?.state === 'signed_in' ? (s as SignedIn) : null
  }
  const accountDot = () => signed() !== null && (supportUnread() || announcementsUnread())
  /** 账号状态尚未取得时显示「账号」，取得后为用户名（未设置时为邮箱）或「登录」。 */
  const accountLabel = () =>
    signed()
      ? signed()?.name || signed()?.email
      : cloudState()?.state === 'signed_out'
        ? '登录'
        : '账号'

  return (
    <li class="foot-row" classList={{ active: accountOpen() }}>
      <Show when={hasAccount()}>
        <button
          class="foot-account"
          type="button"
          data-tip={accountLabel()}
          data-tip-place="above"
          onClick={() => setAccountOpen(true)}
        >
          <Show when={signed()} fallback={<IconUser size={15} />}>
            {(s) => <AccountAvatar label={s().name || s().email} avatar={s().avatar} small />}
          </Show>
          <span class="foot-account-name truncate">{accountLabel()}</span>
          <Show when={accountDot()}>
            <span
              class="app-update-dot"
              role="img"
              aria-label={supportUnread() ? '有新消息' : '有新公告'}
            />
          </Show>
        </button>
      </Show>
      <Show when={!hasOwnProjects()}>
        <button
          class={hasAccount() ? 'icon-btn' : 'foot-account'}
          type="button"
          aria-label="设备管理"
          data-tip="设备管理"
          onClick={() => location.assign('/cloud/devices')}
        >
          <IconComputer size={15} />
          <Show when={!hasAccount()}>
            <span class="foot-account-name truncate">设备管理</span>
          </Show>
        </button>
      </Show>
      <button
        class="icon-btn foot-settings"
        classList={{ active: settingsPage() !== null }}
        type="button"
        aria-label="系统设置"
        data-tip="系统设置"
        data-tip-place="above"
        onClick={() => openSettings()}
      >
        <IconSettings size={15} />
        <Show when={hasAppUpdate()}>
          <span class="foot-settings-dot app-update-dot" role="img" aria-label="有新版本" />
        </Show>
      </button>
    </li>
  )
}
