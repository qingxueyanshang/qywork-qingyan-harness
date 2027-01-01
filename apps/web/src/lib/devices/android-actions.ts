/** 安卓原生主页面的系统操作。只提交用户本次填写的内容，确认和文件选择均由宿主完成。 */
import { createEffect, createSignal, onCleanup } from 'solid-js'
import { cloudState } from '../store/cloud.ts'
import { isLocalExecution, switchingDevice } from '../store/devices.ts'
import { state } from '../store/state.ts'
import { workspace } from '../store/ui.ts'
import { androidHost } from './target.ts'

type Action =
  | { action: 'open'; url: string }
  | { action: 'shareText'; text: string }
  | { action: 'shareFile' }
interface AndroidHost {
  __QYWORK_ANDROID__?: boolean
  __QYWORK_ANDROID_ACTION__?: (
    command: Action & { requestId: string },
  ) => Promise<{ requestId: string; status: string }>
  __QYWORK_ANDROID_REVOKE__?: (requestId: string) => Promise<boolean>
  __QYWORK_ANDROID_RESET__?: () => Promise<void>
}

const page = globalThis as AndroidHost

/** 切换设备、账号、项目或会话时撤回原生交互；已提交的普通会话任务继续运行。 */
export function watchAndroidInteraction() {
  if (!androidHost || page.__QYWORK_ANDROID__ !== true || !page.__QYWORK_ANDROID_RESET__) return
  const reset = () => {
    void page.__QYWORK_ANDROID_RESET__?.().catch(() => {})
  }
  createEffect((previous: string | null) => {
    const account = cloudState()
    const target =
      !switchingDevice() && state.connection === 'ready'
        ? JSON.stringify([
            account?.state,
            account?.state === 'signed_in' && [account.accountId, account.deviceId],
            workspace()?.id,
            state.activeConversation,
          ])
        : null
    if (previous && target !== previous) reset()
    return target
  }, null)
  onCleanup(reset)
}

/** 地址参数不是原生授权，旧宿主缺少撤销能力时也不提供入口。 */
export function androidActionTarget(): string | null {
  if (
    !androidHost ||
    !isLocalExecution() ||
    page.__QYWORK_ANDROID__ !== true ||
    window.top !== window ||
    typeof page.__QYWORK_ANDROID_ACTION__ !== 'function' ||
    typeof page.__QYWORK_ANDROID_REVOKE__ !== 'function' ||
    state.connection !== 'ready' ||
    switchingDevice()
  )
    return null
  const account = cloudState()
  const project = workspace()
  const item = state.conversations.find((c) => c.id === state.activeConversation)
  if (
    account?.state !== 'signed_in' ||
    !account.accountId?.trim() ||
    !project ||
    !item ||
    item.workspaceId !== project.id ||
    item.parentConversationId ||
    item.source
  )
    return null
  return JSON.stringify([account.deviceId, account.accountId, project.id, item.id])
}

function allowedLink(value: string): boolean {
  if (/^geo:-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?(?:\?[^\s#]*)?$/.test(value)) return true
  if (!value.startsWith('https://') || /[\s\\]/.test(value)) return false
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.+$/, '')
    return (
      !url.username &&
      !url.password &&
      !!host &&
      host !== 'localhost' &&
      !host.endsWith('.localhost') &&
      !host.startsWith('127.') &&
      host !== '[::1]' &&
      host !== '0.0.0.0'
    )
  } catch {
    return false
  }
}

/** 顶栏按目标重建，卸载只撤销本次挂载发出的请求。 */
export function createAndroidActions(owner: string) {
  const [opened, setOpened] = createSignal(false)
  const [kind, setKind] = createSignal<Action['action']>('open')
  const [value, setValue] = createSignal('')
  const [status, setStatus] = createSignal('')
  const [pending, setPending] = createSignal<string | null>(null)

  const close = () => {
    const id = pending()
    setPending(null)
    setOpened(false)
    setValue('')
    setStatus('')
    setKind('open')
    if (id) void page.__QYWORK_ANDROID_REVOKE__?.(id).catch(() => {})
  }
  // 原生接管会结束当前通话。旧通话的迟到通知与系统选择器暂时遮住页面都不撤销本次分享。
  let session: string | undefined
  const voice = (event: Event) => {
    const detail = (event as CustomEvent<{ session: string; kind: string }>).detail
    if (!detail?.session) return
    if (detail.kind === 'ready') session = detail.session
    if (detail.session !== session) return
    if (detail.kind === 'handoff') session = undefined
    if (detail.kind === 'ended' || detail.kind === 'error') {
      session = undefined
      close()
    }
  }
  window.addEventListener('pagehide', close)
  window.addEventListener('qywork-voice', voice)
  onCleanup(() => {
    window.removeEventListener('pagehide', close)
    window.removeEventListener('qywork-voice', voice)
    close()
  })

  const edit = (text: string) => {
    if (pending()) return
    setValue(text)
    setStatus('')
  }
  const choose = (action: string) => {
    if (pending() || (action !== 'open' && action !== 'shareText' && action !== 'shareFile')) return
    setKind(action)
    edit('')
  }
  const submit = async () => {
    const send = page.__QYWORK_ANDROID_ACTION__
    if (!opened() || owner !== androidActionTarget() || !send || pending()) return
    const action = kind()
    const text = value()
    if (action === 'open' && !allowedLink(text.trim()))
      return setStatus('请输入 HTTPS 或 geo 地图链接')
    if (action === 'shareText' && !text.trim()) return setStatus('请输入分享文字')
    const command: Action =
      action === 'open'
        ? { action, url: text.trim() }
        : action === 'shareText'
          ? { action, text }
          : { action }
    const requestId = crypto.randomUUID()
    setPending(requestId)
    setStatus('等待系统确认')
    const current = () => pending() === requestId && owner === androidActionTarget()
    try {
      const reply = await send({ requestId, ...command })
      if (!current()) return
      if (reply?.requestId !== requestId) return setStatus('系统处理结果未知')
      if (reply.status === 'launched' && action === 'open') setStatus('已交给系统打开')
      else if (reply.status === 'selected' && action !== 'open') setStatus('已选择接收应用')
      else if (reply.status === 'cancelled') setStatus('已取消')
      else if (reply.status === 'revoked') setStatus('请求已撤销')
      else setStatus('系统处理结果未知')
    } catch (error) {
      if (current()) setStatus(error instanceof Error ? error.message : '系统处理结果未知')
    } finally {
      if (pending() === requestId) setPending(null)
    }
  }
  return {
    opened,
    open: () => setOpened(true),
    close,
    kind,
    choose,
    value,
    edit,
    pending,
    status,
    submit,
  }
}
