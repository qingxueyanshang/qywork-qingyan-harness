import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import './review.css'

type Point = { x: number; y: number }
interface Rect extends Point {
  w: number
  h: number
}

/** 选区向内取整，遮蔽向外取整。输出只含重新编码后的所选像素。 */
export function region(start: Point, end: Point, mask: boolean): Rect | null {
  const low = mask ? Math.floor : Math.ceil
  const high = mask ? Math.ceil : Math.floor
  const x = low(Math.min(start.x, end.x)),
    y = low(Math.min(start.y, end.y))
  const w = high(Math.max(start.x, end.x)) - x,
    h = high(Math.max(start.y, end.y)) - y
  return w > 0 && h > 0 ? { x, y, w, h } : null
}

export function ImageReview(props: {
  source: Blob | undefined
  target: string
  call: boolean
  screen: () => void
  cancel: () => void
  accept: (file: File, call: boolean) => void
}) {
  let panel!: HTMLDialogElement
  let canvas!: HTMLCanvasElement
  let picker!: HTMLInputElement
  const [ready, setReady] = createSignal(false)
  const [error, setError] = createSignal('')
  const [mask, setMask] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  let active = true
  let original: ImageBitmap | undefined
  let selection: Rect
  let masks: Rect[] = []
  let drag: { id: number; start: Point } | undefined
  let version = 0
  function draw() {
    if (!original) return
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('当前设备无法绘制图片')
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(original, 0, 0)
    ctx.fillStyle = '#000'
    for (const r of masks) ctx.fillRect(r.x, r.y, r.w, r.h)
  }
  const reset = () => {
    masks = []
    selection = { x: 0, y: 0, w: canvas.width, h: canvas.height }
    draw()
  }
  const load = async (blob: Blob) => {
    const ticket = ++version
    setError('')
    setReady(false)
    try {
      const bitmap = await createImageBitmap(blob)
      if (!active || version !== ticket) {
        bitmap.close()
        return
      }
      original?.close()
      original = bitmap
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      reset()
      setReady(true)
    } catch {
      if (active && version === ticket) setError('图片无法读取')
    }
  }
  const position = (event: PointerEvent) => {
    const bounds = canvas.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * canvas.width,
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) * canvas.height,
    }
  }
  const shade = (rect: Rect) => {
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = 'rgba(0,0,0,0.68)'
    ctx.fillRect(0, 0, canvas.width, rect.y)
    ctx.fillRect(0, rect.y + rect.h, canvas.width, canvas.height - rect.y - rect.h)
    ctx.fillRect(0, rect.y, rect.x, rect.h)
    ctx.fillRect(rect.x + rect.w, rect.y, canvas.width - rect.x - rect.w, rect.h)
  }
  const move = (event: PointerEvent, final: boolean) => {
    if (!drag || event.pointerId !== drag.id) return
    const rect = region(drag.start, position(event), mask())
    if (final) drag = undefined
    if (rect && mask() && final) masks.push(rect)
    if (rect && !mask() && final) selection = rect
    draw()
    if (rect && mask() && !final) canvas.getContext('2d')!.fillRect(rect.x, rect.y, rect.w, rect.h)
    shade(rect && !mask() ? rect : selection)
  }
  const confirm = (call: boolean) => {
    if (!active || !ready() || drag || saving()) return
    setSaving(true)
    const { x, y, w, h } = selection
    const output = document.createElement('canvas')
    output.width = w
    output.height = h
    const ctx = output.getContext('2d')
    if (!ctx) {
      setError('图片无法导出')
      setSaving(false)
      return
    }
    ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h)
    output.toBlob((data) => {
      output.width = 0
      if (!active) return
      setSaving(false)
      if (!data) return setError('图片无法导出')
      props.accept(new File([data], `画面-${crypto.randomUUID()}.png`, { type: 'image/png' }), call)
    }, 'image/png')
  }
  onMount(() => {
    panel.showModal()
    if (props.source) void load(props.source)
    const hide = () => {
      // 选择器遮住页面时尚未持有图片；选定后即使仍在解码也须释放。
      if (document.hidden && version > 0) props.cancel()
    }
    document.addEventListener('visibilitychange', hide)
    onCleanup(() => document.removeEventListener('visibilitychange', hide))
  })
  onCleanup(() => {
    active = false
    original?.close()
    canvas.width = 0
    panel.close()
  })
  return (
    <Portal>
      <dialog ref={panel} class="voice-review" aria-label="共享画面" onCancel={props.cancel}>
        <div class="voice-review-target">{props.target}</div>
        <Show when={!ready()}>
          <div class="voice-review-source">
            <button type="button" onClick={props.screen}>
              选择共享范围
            </button>
            <button type="button" onClick={() => picker.click()}>
              选择截图
            </button>
            <input
              ref={picker}
              hidden
              type="file"
              accept="image/*"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                if (file) void load(file)
              }}
            />
          </div>
        </Show>
        <div class="voice-review-image" hidden={!ready()}>
          <canvas
            ref={canvas}
            aria-label="图片选区"
            onPointerDown={(e) => {
              if (!e.isPrimary || saving()) return
              canvas.setPointerCapture(e.pointerId)
              drag = { id: e.pointerId, start: position(e) }
            }}
            onPointerMove={(e) => move(e, false)}
            onPointerUp={(e) => move(e, true)}
            onPointerCancel={() => {
              drag = undefined
              draw()
              shade(selection)
            }}
          />
        </div>
        <Show when={error()}>
          <span class="voice-error">{error()}</span>
        </Show>
        <Show when={ready()}>
          <div class="voice-review-actions">
            <button type="button" aria-pressed={!mask()} onClick={() => setMask(false)}>
              拖动裁剪
            </button>
            <button type="button" aria-pressed={mask()} onClick={() => setMask(true)}>
              拖动遮蔽
            </button>
            <button type="button" onClick={reset}>
              重置
            </button>
          </div>
        </Show>
        <div class="voice-review-actions">
          <button type="button" onClick={props.cancel}>
            取消
          </button>
          <Show when={ready()}>
            <button type="button" disabled={saving()} onClick={() => confirm(false)}>
              上传至草稿
            </button>
            <Show when={props.call}>
              <button type="button" disabled={saving()} onClick={() => confirm(true)}>
                上传供下句使用
              </button>
            </Show>
          </Show>
        </div>
      </dialog>
    </Portal>
  )
}
