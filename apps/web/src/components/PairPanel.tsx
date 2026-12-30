import {
  createEffect,
  createResource,
  createSignal,
  Match,
  onCleanup,
  Show,
  Switch,
} from 'solid-js'
import { loaded, suspendUntil } from '../lib/resource.ts'
import { cloudState, verifyDevice } from '../lib/store/cloud.ts'
import { homeClient as client, refreshDevices } from '../lib/store/devices.ts'
import { explainApiError } from '../lib/store/index.ts'

type TunnelStatus =
  | { state: 'connecting' }
  | { state: 'online' }
  | { state: 'offline'; message: string | null }
  | { state: 'outdated' }
  | { state: 'revoked' }
  | { state: 'replaced' }

export interface RemoteInfo {
  /** 已登录云端账号；未登录时没有远程访问的路径，本节不出现。 */
  available: boolean
  enabled: boolean
  tunnel: TunnelStatus | null
}

/** 连接中与重连期间读取状态的间隔。 */
const POLL_MS = 2000

const offlineMessage = (t: TunnelStatus | null) => (t?.state === 'offline' ? t.message : null)

/** 开关左侧的状态：圆点加一行文字，过长时截断，完整内容见悬停提示。 */
function Status(props: { tone: 'success' | 'muted' | 'danger' | 'warning'; text: string }) {
  return (
    <span class={`pair-status pair-status-${props.tone}`} data-tip={props.text}>
      {props.text}
    </span>
  )
}

/** 本机作为控制端时需要本人验证，不要求开放入站访问。 */
function VerifyDevice() {
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  let password!: HTMLInputElement
  const verify = async (event: SubmitEvent) => {
    event.preventDefault()
    if (!password.value || busy()) return
    setError('')
    setBusy(true)
    try {
      await verifyDevice(password.value)
    } catch (err) {
      setError(explainApiError(err, '验证失败'))
    } finally {
      password.value = ''
      setBusy(false)
    }
  }
  return (
    <form class="pair-verify" onSubmit={verify}>
      <input
        class="account-input"
        type="password"
        autocomplete="current-password"
        required
        disabled={busy()}
        ref={password}
        placeholder="输入账号密码以访问其他设备"
        aria-label="账号密码"
      />
      <button type="submit" class="btn-ghost sm" disabled={busy()}>
        验证身份
      </button>
      <Show when={error()}>
        {(message) => (
          <span role="alert" data-tip={message()}>
            {message()}
          </span>
        )}
      </Show>
    </form>
  )
}

/**
 * 远程访问：开启后，其他经过同一账号授权的客户端可以打开本机项目。
 * 它是账号窗口中的一节（远程访问依赖账号），整节由本组件输出，未登录时不出现。
 */
export default function PairPanel() {
  const needsVerification = () => {
    const state = cloudState()
    return state?.state === 'signed_in' && state.verifyDevice
  }
  const [info, { refetch, mutate }] = createResource(() => client.api<RemoteInfo>('/api/pairing'))
  // 首次读取完成之前挂起账号窗口的 Suspense：本节在读取后才出现，窗口打开后高度不应再变化。
  suspendUntil(() => !info.loading)
  const [busy, setBusy] = createSignal(false)
  const [toggleError, setToggleError] = createSignal<string | null>(null)

  createEffect(() => {
    const state = loaded(info)?.tunnel?.state
    if (state !== 'connecting' && state !== 'offline') return
    const timer = setInterval(() => void refetch(), POLL_MS)
    onCleanup(() => clearInterval(timer))
  })

  /**
   * 失败时重新读取并把勾选框改回实际状态：勾选框已随点击改变，而读取的值未变时 Solid 不会重设该属性。
   */
  const toggle = async (input: HTMLInputElement) => {
    const enabled = input.checked
    setBusy(true)
    setToggleError(null)
    try {
      mutate(
        await client.api<RemoteInfo>('/api/pairing/remote', {
          method: 'POST',
          body: JSON.stringify({ enabled }),
        }),
      )
      void refreshDevices()
    } catch (e) {
      setToggleError(explainApiError(e, enabled ? '无法开启远程访问' : '无法关闭远程访问'))
      await refetch()
      input.checked = loaded(info)?.enabled ?? !enabled
    } finally {
      setBusy(false)
    }
  }

  /** 被另一个进程替换后重新连接；对方若仍在线，被替换的是对方。 */
  const reconnect = async (e: MouseEvent) => {
    // 按钮位于 label 内：不阻止默认行为时，点击会同时切换开关。
    e.preventDefault()
    setBusy(true)
    setToggleError(null)
    try {
      mutate(await client.api<RemoteInfo>('/api/pairing/reconnect', { method: 'POST' }))
    } catch (err) {
      setToggleError(explainApiError(err, '无法重新连接'))
    } finally {
      setBusy(false)
    }
  }

  // 使用 `loaded()` 而不是 `info()`：后者出错时会 `throw`，且每次重新读取都会挂起外层的 Suspense。
  return (
    <Show when={loaded(info)?.available || info.error}>
      <section class="pair-section">
        <h3 class="account-section">远程访问</h3>
        <Show when={needsVerification()}>
          <VerifyDevice />
        </Show>
        <Show
          when={loaded(info)}
          fallback={<p class="pair-hint">{explainApiError(info.error, '无法读取接入信息')}</p>}
        >
          {(d) => (
            // 状态与开关同在一行：开关切换不改变本节高度，下方各节不随之移动。
            <label class="pair-toggle">
              <span class="pair-label">允许其他设备和网页访问本机项目</span>
              <Switch>
                <Match when={toggleError()}>{(m) => <Status tone="danger" text={m()} />}</Match>
                <Match when={d().tunnel?.state === 'online'}>
                  <Status tone="success" text="已连接" />
                </Match>
                <Match when={d().tunnel?.state === 'connecting'}>
                  <Status tone="muted" text="连接中" />
                </Match>
                <Match when={offlineMessage(d().tunnel)}>
                  {(m) => <Status tone="danger" text={m()} />}
                </Match>
                <Match when={d().tunnel?.state === 'offline'}>
                  <Status tone="muted" text="正在重新连接服务器…" />
                </Match>
                <Match when={d().tunnel?.state === 'outdated'}>
                  <Status tone="warning" text="需要更新应用" />
                </Match>
                <Match when={d().tunnel?.state === 'replaced'}>
                  <Status tone="warning" text="已由另一个 QyWork 进程接管" />
                  <button
                    type="button"
                    class="btn-ghost sm"
                    disabled={busy()}
                    onClick={(e) => void reconnect(e)}
                  >
                    重新连接
                  </button>
                </Match>
              </Switch>
              <input
                class="switch"
                type="checkbox"
                role="switch"
                aria-checked={d().enabled}
                checked={d().enabled}
                disabled={busy()}
                onChange={(e) => void toggle(e.currentTarget)}
              />
            </label>
          )}
        </Show>
      </section>
    </Show>
  )
}
