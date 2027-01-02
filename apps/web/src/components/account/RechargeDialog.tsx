import {
  type CloudRechargeOffer,
  type CloudRechargeOrder,
  type CloudRechargeStatus,
  type RechargeTier,
  rechargePercent,
} from '@qywork/core'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from 'solid-js'
import { encode, renderSVG } from 'uqr'
import { closeOnBack } from '../../lib/back-stack.ts'
import { ApiError } from '../../lib/client.ts'
import { touchPrimary } from '../../lib/long-press.ts'
import {
  cloudState,
  createRecharge,
  fetchRechargeOffer,
  fetchRechargeStatus,
  refreshCloudState,
} from '../../lib/store/cloud.ts'
import { explainApiError } from '../../lib/store/index.ts'
import { IconCheck, IconX } from '../Icons.tsx'
import { formatCredits } from './format.ts'

/** 单笔金额的范围（元），与云端相同；超出时云端拒绝并返回原因。 */
const MIN_YUAN = 1
const MAX_YUAN = 10_000
const PRESETS = [10, 50, 100, 200, 500, 1000] as const

/** 先以百分之一积分计算，避免相加产生浮点尾数。 */
function quote(amount: number, tiers: readonly RechargeTier[]) {
  if (!tiers.length) return { amount, percent: 0, bonusCredits: 0, totalCredits: amount }
  const percent = rechargePercent(amount, tiers)
  const bonus = amount * percent
  return { amount, percent, bonusCredits: bonus / 100, totalCredits: (amount * 100 + bonus) / 100 }
}

/** 付款码的 data URL：二维码周围留 2 格空白，扫码时更容易识别。 */
function qrImage(codeUrl: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(codeUrl, { border: 2 }))}`
}

/**
 * 保存付款码：按与显示相同的模块（含 2 格空白）绘制 PNG 并下载。手机上无法扫描本机屏幕上的二维码，
 * 保存到相册后在微信中识别；显示用的 SVG 不能保存到相册。
 */
function saveQr(codeUrl: string): void {
  const { data } = encode(codeUrl, { border: 2 })
  const cell = 8
  const canvas = document.createElement('canvas')
  canvas.width = data.length * cell
  canvas.height = data.length * cell
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#000'
  data.forEach((row, y) => {
    row.forEach((on, x) => {
      if (on) ctx.fillRect(x * cell, y * cell, cell, cell)
    })
  })
  const link = document.createElement('a')
  link.href = canvas.toDataURL('image/png')
  link.download = 'qywork-付款码.png'
  link.click()
}

/** 剩余有效期，`分:秒`。 */
function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 选择金额时预览当前活动，生成付款码后只显示订单锁定的金额与到账积分。 */
export default function RechargeDialog(props: {
  onClose: () => void
  pollMs?: number
  preview?: { offer: CloudRechargeOffer; offset: number } | undefined
  onPreview?: (preview: { offer: CloudRechargeOffer; offset: number } | undefined) => void
}) {
  let dialog!: HTMLDialogElement
  const [picked, setPicked] = createSignal<number | null>(50)
  const [custom, setCustom] = createSignal('')
  const account = cloudState()
  const supportsOffers = account?.state === 'signed_in' && account.rechargeOffers === true
  const preview = supportsOffers ? props.preview : undefined
  let serverOffset = preview?.offset ?? 0
  const [offer, setOffer] = createSignal<CloudRechargeOffer | null>(preview?.offer ?? null)
  const ready = () => !supportsOffers || offer() !== null
  const [order, setOrder] = createSignal<CloudRechargeOrder | null>(null)
  const [status, setStatus] = createSignal<CloudRechargeStatus | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now() + serverOffset)
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const syncTime = () => setNow(Date.now() + serverOffset)

  // 选购页在活动到期时更新，付款页只按付款码倒计时。长活动分段等待，避免超过计时器上限。
  createEffect(() => {
    const time = now()
    const end = offer()?.expiresAt
    const delay = order() ? (status() === 'pending' ? 1000 : 0) : end ? Date.parse(end) - time : 0
    if (delay > 0) {
      const clock = setTimeout(syncTime, Math.min(delay, 2_147_483_647))
      onCleanup(() => clearTimeout(clock))
    }
  })

  const refreshOffer = async (notice: string | null = null) => {
    setError(null)
    if (!supportsOffers) return
    setBusy(true)
    if (notice || order()) setOffer(null)
    try {
      const current = await fetchRechargeOffer()
      if (disposed) return
      serverOffset = Date.parse(current.serverNow) - Date.now()
      syncTime()
      setOffer(current)
      props.onPreview?.(current.tiers.length ? { offer: current, offset: serverOffset } : undefined)
      setError(notice)
    } catch (err) {
      if (disposed) return
      setOffer(null)
      props.onPreview?.(undefined)
      setError(explainApiError(err, '无法读取充值信息'))
    } finally {
      setBusy(false)
    }
  }

  closeOnBack(
    () => true,
    () => props.onClose(),
  )
  const resume = () => {
    syncTime()
    if (!document.hidden && supportsOffers && !order() && !busy()) void refreshOffer()
  }
  onMount(() => {
    dialog.showModal()
    document.addEventListener('visibilitychange', resume)
    void refreshOffer()
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', resume)
    dialog.close()
  })

  const yuan = (): number | null => {
    const p = picked()
    if (p !== null) return p
    const n = /^\d+$/.test(custom().trim()) ? Number(custom().trim()) : Number.NaN
    return n >= MIN_YUAN && n <= MAX_YUAN ? n : null
  }

  const tiers = createMemo(() => {
    const current = offer()
    return current && (current.expiresAt === null || now() < Date.parse(current.expiresAt))
      ? current.tiers
      : []
  })
  const recommended = createMemo(() => {
    const active = tiers()
    if (!active.length) return
    return PRESETS.find((p) => p >= 200 && rechargePercent(p, active) > 0)
  })
  const confirming = () => status() === 'pending' && now() >= Date.parse(order()?.expiresAt ?? '')
  const selected = createMemo(() => {
    const amount = yuan()
    return ready() && amount !== null ? quote(amount, tiers()) : null
  })

  /**
   * 读取订单状态，待支付时排定下一次；到账与过期是终态，不再读取。
   * 读取失败时显示原因并继续读取：失败多为网络中断，恢复后状态即可更新。
   * 每次读取前核对订单号：重新生成或更换金额后，上一笔订单的读取结果不再写入。
   */
  const poll = (no: string) => {
    if (disposed) return
    timer = setTimeout(async () => {
      if (disposed || order()?.orderNo !== no) return
      try {
        const next = await fetchRechargeStatus(no)
        if (order()?.orderNo !== no) return
        setError(null)
        setStatus(next)
        if (next === 'paid') {
          void refreshCloudState().catch(() => {})
          return
        }
        if (next === 'expired') return
      } catch (e) {
        if (order()?.orderNo !== no) return
        setError(explainApiError(e, '无法读取支付状态'))
      }
      poll(no)
    }, props.pollMs ?? 2000)
  }

  const pay = async () => {
    if (busy()) return
    if (!ready()) return refreshOffer()
    const preview = selected()
    if (!preview) return
    setBusy(true)
    setError(null)
    try {
      const created = await createRecharge(
        preview.amount,
        supportsOffers ? preview.bonusCredits : undefined,
      )
      if (disposed) return
      if (created.serverNow) serverOffset = Date.parse(created.serverNow) - Date.now()
      syncTime()
      setStatus('pending')
      setOrder(created)
      poll(created.orderNo)
    } catch (err) {
      if (disposed) return
      if (supportsOffers && err instanceof ApiError && err.status === 409) {
        await refreshOffer('充值优惠已变更，请重新确认')
      } else {
        setError(explainApiError(err, '无法生成付款码'))
      }
    } finally {
      setBusy(false)
    }
  }

  const back = () => {
    clearTimeout(timer)
    void refreshOffer()
    setOrder(null)
    setStatus(null)
  }

  const balance = () => {
    const s = cloudState()
    return s?.state === 'signed_in' && s.credits !== null ? formatCredits(s.credits) : '—'
  }

  return (
    <dialog
      ref={dialog}
      class="recharge-dialog"
      aria-label="充值"
      onCancel={(e) => {
        e.preventDefault()
        props.onClose()
      }}
      onKeyDown={(e) => {
        // Escape 只关闭本窗口，不关闭下层的账号窗口。
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <header class="recharge-head">
        <h2 class="recharge-title">充值</h2>
        <span class="recharge-balance">余额 {balance()} 积分</span>
        <button
          class="icon-btn recharge-close"
          type="button"
          aria-label="关闭"
          onClick={() => props.onClose()}
        >
          <IconX size={15} />
        </button>
      </header>

      <Show
        when={order()}
        fallback={
          <form
            class="recharge-step"
            onSubmit={(e) => {
              e.preventDefault()
              void pay()
            }}
          >
            <div class="recharge-presets" classList={{ promoted: tiers().length > 0 }}>
              <For each={PRESETS}>
                {(p) => {
                  const item = createMemo(() => quote(p, tiers()))
                  return (
                    <button
                      type="button"
                      class="recharge-preset"
                      classList={{ active: picked() === p }}
                      aria-pressed={picked() === p}
                      disabled={busy()}
                      onClick={() => {
                        setPicked(p)
                        setCustom('')
                      }}
                    >
                      <Show when={p === recommended()}>
                        <span class="recharge-recommend">推荐</span>
                      </Show>
                      <Show when={item().percent > 0}>
                        <span class="recharge-bonus">送{item().percent}%</span>
                      </Show>
                      <span class="recharge-preset-yuan">¥{p}</span>
                      <span class="recharge-preset-credits">
                        <Show when={ready()}>到账 {item().totalCredits} 积分</Show>
                      </span>
                    </button>
                  )
                }}
              </For>
            </div>
            <label class="recharge-custom" classList={{ active: picked() === null }}>
              <input
                type="number"
                inputmode="numeric"
                aria-label="其他金额（元）"
                placeholder="其他金额（1–10000）"
                disabled={busy()}
                min={MIN_YUAN}
                max={MAX_YUAN}
                step={1}
                value={custom()}
                onFocus={() => setPicked(null)}
                onInput={(e) => {
                  setPicked(null)
                  setCustom(e.currentTarget.value)
                }}
              />
              <span>元</span>
            </label>
            <output class="recharge-summary">
              <Show when={selected()}>
                {(item) => (
                  <>
                    <span>
                      充值 {item().amount}
                      <Show when={item().bonusCredits > 0}> + 赠送 {item().bonusCredits}</Show>
                    </span>
                    <strong>合计 {item().totalCredits} 积分</strong>
                  </>
                )}
              </Show>
            </output>
            <p class="recharge-note">如有问题，请联系客服，微信：li1573i</p>
            <output class="recharge-error">{error() ?? ''}</output>
            <button
              type="submit"
              class="btn-primary recharge-submit"
              disabled={busy() || (ready() && !selected())}
            >
              <Show when={ready()} fallback={busy() ? '正在读取…' : '重新加载'}>
                {yuan() === null ? '微信支付' : `微信支付 ¥${yuan()}`}
              </Show>
            </button>
          </form>
        }
      >
        {(o) => (
          <div class="recharge-step">
            <div
              class="recharge-qr"
              classList={{ done: status() === 'expired', paid: status() === 'paid' }}
            >
              <Switch>
                <Match when={status() === 'paid'}>
                  <span class="recharge-paid-mark">
                    <IconCheck size={28} stroke={2.4} />
                  </span>
                </Match>
                <Match when={confirming()}>
                  <span class="recharge-qr-mask">正在核对支付结果</span>
                </Match>
                <Match when={true}>
                  <img src={qrImage(o().codeUrl)} alt="付款码" />
                  <Show when={status() === 'expired'}>
                    <span class="recharge-qr-mask">已过期</span>
                  </Show>
                </Match>
              </Switch>
            </div>
            <div class="recharge-amount">¥{o().amount.toFixed(2)}</div>
            <output
              class="recharge-line"
              classList={{ error: error() !== null, paid: !error() && status() === 'paid' }}
            >
              <Switch>
                <Match when={error()}>{(m) => m()}</Match>
                <Match when={status() === 'paid'}>
                  已到账 {o().totalCredits ?? o().amount} 积分
                </Match>
                <Match when={status() === 'expired'}>付款码已过期</Match>
                <Match when={confirming()}>预计到账 {o().totalCredits ?? o().amount} 积分</Match>
                <Match when={true}>
                  微信扫码支付 · 到账 {o().totalCredits ?? o().amount} 积分 ·{' '}
                  {countdown(Date.parse(o().expiresAt) - now())}
                </Match>
              </Switch>
            </output>
            <div class="recharge-actions">
              <Switch>
                <Match when={status() === 'paid'}>
                  <button type="button" class="btn-ghost" onClick={back}>
                    继续充值
                  </button>
                  <button type="button" class="btn-primary" onClick={() => props.onClose()}>
                    完成
                  </button>
                </Match>
                <Match when={status() === 'expired'}>
                  <button type="button" class="btn-primary" onClick={back}>
                    重新确认
                  </button>
                </Match>
                <Match when={!confirming()}>
                  <button type="button" class="btn-ghost" onClick={back}>
                    更换金额
                  </button>
                  <Show when={touchPrimary()}>
                    <button type="button" class="btn-primary" onClick={() => saveQr(o().codeUrl)}>
                      保存二维码
                    </button>
                  </Show>
                </Match>
              </Switch>
            </div>
          </div>
        )}
      </Show>
    </dialog>
  )
}
