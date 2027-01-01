/**
 * 创作广场：弹窗状态、本机服务 `/api/square/*` 调用、后台发布任务与全局通知。
 * 文件地址只用作本界面中 `<img>` 与 `<video>` 的 `src`：查询串带本机服务的令牌，不要在右侧面板或内置浏览器中打开。
 */

import type {
  SquareDetail,
  SquareInstallEvent,
  SquareKind,
  SquareLocal,
  SquareMineItem,
  SquarePublishEvent,
  SquarePublishSource,
  SquarePublishStage,
} from '@qywork/core'
import { createSignal } from 'solid-js'
import { ApiError } from '../client.ts'
import { sessionSignal } from '../session.ts'
import { client } from './client.ts'
import { cloudState } from './cloud.ts'
import { awaitingDevice, isLocalExecution, targetFeatures } from './devices.ts'
import { explainApiError } from './settings.ts'
import { workspace } from './ui.ts'

/** 创作广场弹窗是否打开。与账号弹窗相同，整页刷新后恢复。 */
export const [squareOpen, setSquareOpen] = sessionSignal<boolean>('qywork.square.open', false)

/** 刷新恢复弹窗与侧栏入口使用相同的执行端判断。 */
export const squareSupported = () => !awaitingDevice() && targetFeatures().square

/** 创作广场可以打开：已登录。未登录时入口打开登录窗口，弹窗不显示。 */
export function squareAvailable(): boolean {
  return squareSupported() && cloudState()?.state === 'signed_in'
}

/** 浏览不依赖本机程序。安装、卸载及发布需要执行端支持对应条目。 */
export function squareActionAvailable(kind: SquareKind): boolean {
  if (!squareSupported()) return false
  if (kind === 'plugin') return targetFeatures().extensions
  if (kind === 'mcp') return targetFeatures().mcpHttp && targetFeatures().mcpStdio
  if (kind === 'pet') return targetFeatures().pet
  return true
}

/** 宠物发布需要读取仅在本机开放的宠物库。 */
export const canPublishSquare = (kind: SquareKind) =>
  squareActionAvailable(kind) && (kind !== 'pet' || isLocalExecution())

export interface SquarePage {
  items: SquareLocal[]
  /** 下一页的起点；没有更多时为 null。 */
  next: string | null
}

/** 把字节数格式化为紧凑的容量文本。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** 把秒数格式化为 `m:ss`。 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const whole = Math.floor(seconds)
  const m = Math.floor(whole / 60)
  const s = whole % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** 判断异常是否为调用方主动取消。 */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError'
}

/** 读取 NDJSON 事件流；逐行解析并回调 `onEvent`，返回最后一个事件。 */
async function readNdjson<E extends { type: string }>(
  res: Response,
  onEvent?: (event: E) => void,
): Promise<E | null> {
  const body = res.body
  if (!body) {
    const text = await res.text()
    let last: E | null = null
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const ev = JSON.parse(trimmed) as E
      onEvent?.(ev)
      last = ev
    }
    return last
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let last: E | null = null
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        const ev = JSON.parse(line) as E
        onEvent?.(ev)
        last = ev
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail) {
      const ev = JSON.parse(tail) as E
      onEvent?.(ev)
      last = ev
    }
  } finally {
    reader.releaseLock()
  }
  return last
}

export function listSquare(
  kind: SquareKind,
  q: string,
  before: string | null,
): Promise<SquarePage> {
  const query = new URLSearchParams({ kind, ...(q ? { q } : {}), ...(before ? { before } : {}) })
  return client.api<SquarePage>(`/api/square/items?${query}`)
}

export function squareDetail(id: string): Promise<SquareLocal<SquareDetail>> {
  return client.api<SquareLocal<SquareDetail>>(`/api/square/items/${encodeURIComponent(id)}`)
}

export function mySquareItems(): Promise<SquareMineItem[]> {
  return client.api<SquareMineItem[]>('/api/square/mine')
}

export function removeSquareItem(id: string): Promise<void> {
  return client.api(`/api/square/items/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export interface SquarePublishInspect {
  files: number
  bytes: number
  note?: string
  images?: string[]
}

/** 提交前预检：取得待上传文件数、总大小与画布可选封面图。 */
export function inspectSquareSource(source: SquarePublishSource): Promise<SquarePublishInspect> {
  return client.api<SquarePublishInspect>('/api/square/inspect', {
    method: 'POST',
    body: JSON.stringify({ source }),
  })
}

/** 安装一个条目；按流上报阶段与进度，画布导入时返回导入的画布文件路径。 */
export async function installSquareItem(
  id: string,
  opts?: { signal?: AbortSignal; onEvent?: (event: SquareInstallEvent) => void },
): Promise<{ message: string; canvas?: string }> {
  const path = '/api/square/install'
  const res = await client.raw(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
  const last = await readNdjson<SquareInstallEvent>(res, opts?.onEvent)
  if (last?.type === 'done') {
    return {
      message: last.message,
      ...(last.canvas ? { canvas: last.canvas } : {}),
    }
  }
  if (last?.type === 'error') {
    throw new ApiError(last.status, path, JSON.stringify({ message: last.message }))
  }
  throw new ApiError(0, path, '')
}

/** 卸载插件、技能或 MCP 条目在本机的同名项。 */
export function uninstallSquareItem(id: string): Promise<{ message: string }> {
  return client.api<{ message: string }>('/api/square/uninstall', {
    method: 'POST',
    body: JSON.stringify({ id }),
  })
}

export interface SquarePublishRequest {
  title: string
  summary: string
  source: SquarePublishSource
  /** 本人已有的条目：给出时发布该条目的新版本。 */
  itemId?: string
}

/**
 * 发布到创作广场；`cover` 为作品与画布的自定义封面，或插件、技能与 MCP 的图标（类型由服务端按文件头判定）。
 * 按流上报阶段与上传进度，返回云端的条目与版本。
 */
export async function publishSquare(
  manifest: SquarePublishRequest,
  cover?: Blob,
  opts?: { signal?: AbortSignal; onEvent?: (event: SquarePublishEvent) => void },
): Promise<{ id: string; version: number; status: string }> {
  const form = new FormData()
  form.set('manifest', JSON.stringify(manifest))
  if (cover) form.set('cover', cover, 'cover')
  const path = '/api/square/publish'
  const res = await client.raw(path, {
    method: 'POST',
    body: form,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
  const last = await readNdjson<SquarePublishEvent>(res, opts?.onEvent)
  if (last?.type === 'done') {
    return { id: last.id, version: last.version, status: last.status }
  }
  if (last?.type === 'error') {
    throw new ApiError(last.status, path, JSON.stringify({ message: last.message }))
  }
  throw new ApiError(0, path, '')
}

export function squareFileUrl(hash: string): string {
  const id = workspace()?.id
  return client.assetUrl(`/api/square/files/${hash}${id ? `?ws=${encodeURIComponent(id)}` : ''}`)
}

/** 文件的正文，用于查看技能与插件中的文本文件。 */
export async function squareFileText(hash: string): Promise<string> {
  const res = await client.raw(`/api/square/files/${hash}`)
  if (!res.ok) throw new Error(`读取失败：${res.status}`)
  return res.text()
}

// ── 全局通知：只用于创作广场弹窗关闭时完成的操作 ──
//
// 弹窗打开时，操作结果只显示在发起它的位置（行内状态带、发布窗口、左栏任务卡、发布记录），
// 不再另弹通知：同一结果在界面上只出现一次。

export type SquareNoticeTone = 'accent' | 'success' | 'warning' | 'danger'

export interface SquareNotice {
  id: number
  tone: SquareNoticeTone
  title: string
  detail?: string
  actionLabel?: string
  onAction?: () => void
}

const [squareNotices, setSquareNotices] = createSignal<SquareNotice[]>([])
export { squareNotices }

let nextNoticeId = 1
const noticeTimers = new Map<number, ReturnType<typeof setTimeout>>()

export function dismissSquareNotice(id: number): void {
  const timer = noticeTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    noticeTimers.delete(id)
  }
  setSquareNotices((list) => list.filter((n) => n.id !== id))
}

export function pushSquareNotice(
  notice: Omit<SquareNotice, 'id'>,
  durationMs = notice.tone === 'danger' || notice.tone === 'warning' ? 7000 : 5000,
): number {
  const id = nextNoticeId++
  setSquareNotices((list) => [...list.slice(-2), { id, ...notice }])
  if (durationMs > 0) {
    noticeTimers.set(
      id,
      setTimeout(() => dismissSquareNotice(id), durationMs),
    )
  }
  return id
}

export function clearSquareNotices(): void {
  for (const timer of noticeTimers.values()) clearTimeout(timer)
  noticeTimers.clear()
  setSquareNotices([])
}

// ── 发布任务与发布记录摘要（位于组件之外，弹窗关闭或转入后台后仍继续运行） ──

export interface SquarePublishTask {
  id: number
  kind: SquareKind
  title: string
  itemId?: string
  thumb?: string
  phase: 'running' | 'done' | 'error'
  stage: SquarePublishStage
  detail: string
  loaded: number
  total: number
  speed: number
  minimized: boolean
  result?: { id: string; version: number; status: string }
  error?: string
}

const [publishTask, setPublishTask] = createSignal<SquarePublishTask | null>(null)
const [mineRevision, setMineRevision] = createSignal(0)
const [mineHighlight, setMineHighlight] = createSignal<string | null>(null)
const [mineSummary, setMineSummary] = createSignal<{ pending: number; rejected: number } | null>(
  null,
)
/** 请求创作广场切换到指定视图（例如从全局通知跳转到发布记录）；消费后清空。 */
const [pendingSquareView, setPendingSquareView] = createSignal<'mine' | null>(null)

export {
  mineHighlight,
  mineRevision,
  mineSummary,
  pendingSquareView,
  publishTask,
  setMineHighlight,
  setMineSummary,
  setPendingSquareView,
}

let nextPublishTaskId = 1
let activePublishAbort: AbortController | null = null
/** 当前挂载的创作广场弹窗计数：区分弹窗内展示与关窗后后台完成，不依赖 sessionSignal。 */
let squareDialogCount = 0
/** 当前挂载的发布窗口计数：弹窗已关闭时任务结果直接走全局通知。 */
let publishDialogCount = 0

export function enterSquareDialog(): () => void {
  squareDialogCount += 1
  return () => {
    squareDialogCount = Math.max(0, squareDialogCount - 1)
  }
}

export function isSquareDialogOpen(): boolean {
  return squareDialogCount > 0
}

export function enterPublishDialog(): () => void {
  publishDialogCount += 1
  return () => {
    publishDialogCount = Math.max(0, publishDialogCount - 1)
  }
}

/**
 * 发起一次发布并跟踪阶段、字节进度与速率；支持转入后台与中止。
 * 结果送到用户所在的位置：发布窗口打开时显示在窗口内；已转入后台但创作广场打开时显示在左栏任务卡；
 * 创作广场已关闭时才发全局通知。
 */
export function startSquarePublish(params: {
  manifest: SquarePublishRequest
  cover?: Blob
  thumb?: string
}): Promise<
  | { ok: true; id: string; version: number; status: string }
  | { ok: false; aborted: boolean; error: string }
> {
  activePublishAbort?.abort()
  const abort = new AbortController()
  activePublishAbort = abort
  const id = nextPublishTaskId++
  const title = params.manifest.title.trim()
  let lastLoaded = 0
  let lastAt = Date.now()
  let smoothSpeed = 0

  const update = (fn: (cur: SquarePublishTask) => SquarePublishTask) => {
    setPublishTask((cur) => (cur && cur.id === id ? fn(cur) : cur))
  }
  /** 结果的显示位置：发布窗口、创作广场左栏，或两者都未打开时的全局通知。 */
  const shownIn = (): 'publish' | 'square' | 'notice' => {
    const current = publishTask()
    if (!current || current.id !== id) return 'notice'
    if (!current.minimized && publishDialogCount > 0) return 'publish'
    return squareDialogCount > 0 ? 'square' : 'notice'
  }

  setPublishTask({
    id,
    kind: params.manifest.source.kind,
    title,
    ...(params.manifest.itemId ? { itemId: params.manifest.itemId } : {}),
    ...(params.thumb ? { thumb: params.thumb } : {}),
    phase: 'running',
    stage: 'prepare',
    detail: '正在整理快照并校验文件',
    loaded: 0,
    total: 0,
    speed: 0,
    minimized: false,
  })

  return publishSquare(params.manifest, params.cover, {
    signal: abort.signal,
    onEvent: (ev) => {
      if (ev.type === 'stage') {
        const detail =
          ev.detail ??
          (ev.stage === 'prepare'
            ? '正在整理快照并校验文件'
            : ev.stage === 'upload'
              ? '正在上传快照文件'
              : '正在核验并写入审核队列')
        update((cur) => ({ ...cur, stage: ev.stage, detail }))
      } else if (ev.type === 'progress') {
        const now = Date.now()
        const dt = (now - lastAt) / 1000
        if (dt >= 0.25 && ev.loaded >= lastLoaded) {
          const instant = (ev.loaded - lastLoaded) / dt
          smoothSpeed = smoothSpeed > 0 ? smoothSpeed * 0.65 + instant * 0.35 : instant
          lastLoaded = ev.loaded
          lastAt = now
        }
        update((cur) => ({
          ...cur,
          stage: 'upload',
          loaded: ev.loaded,
          total: ev.total,
          speed: smoothSpeed,
        }))
      }
    },
  }).then(
    (res) => {
      if (activePublishAbort === abort) activePublishAbort = null
      setMineRevision((n) => n + 1)
      setMineHighlight(res.id)
      setMineSummary((prev) =>
        prev ? { ...prev, pending: prev.pending + 1 } : { pending: 1, rejected: 0 },
      )
      const place = shownIn()
      if (place === 'notice') {
        setPublishTask((cur) => (cur?.id === id ? null : cur))
        pushSquareNotice({
          tone: 'accent',
          title: `「${title}」已提交审核`,
          detail: `版本 ${res.version} · 审核通过后自动上架`,
          actionLabel: '查看发布记录',
          onAction: () => {
            setPendingSquareView('mine')
            setSquareOpen(true)
          },
        })
      } else {
        update((cur) => ({
          ...cur,
          phase: 'done',
          stage: 'finalize',
          loaded: cur.total,
          result: res,
          minimized: place === 'square',
        }))
      }
      return { ok: true as const, ...res }
    },
    (err: unknown) => {
      if (activePublishAbort === abort) activePublishAbort = null
      // 取消由用户在发布窗口中确认发起，窗口随即回到表单，不再另发通知。
      if (isAbortError(err) || abort.signal.aborted) {
        setPublishTask((cur) => (cur?.id === id ? null : cur))
        return { ok: false as const, aborted: true, error: '已取消发布' }
      }
      const message = explainApiError(err, '发布失败')
      const place = shownIn()
      if (place === 'notice') {
        setPublishTask((cur) => (cur?.id === id ? null : cur))
        pushSquareNotice({
          tone: 'danger',
          title: `发布「${title}」失败`,
          detail: message,
        })
      } else {
        update((cur) => ({
          ...cur,
          phase: 'error',
          error: message,
          minimized: place === 'square',
        }))
      }
      return { ok: false as const, aborted: false, error: message }
    },
  )
}

export function minimizeSquarePublish(): void {
  setPublishTask((cur) => (cur?.phase === 'running' ? { ...cur, minimized: true } : cur))
}

export function reopenSquarePublish(): void {
  setPublishTask((cur) => (cur ? { ...cur, minimized: false } : cur))
}

export function cancelSquarePublish(): void {
  const abort = activePublishAbort
  activePublishAbort = null
  setPublishTask(null)
  abort?.abort()
}

export function dismissSquarePublish(): void {
  setPublishTask((cur) => (cur && cur.phase !== 'running' ? null : cur))
}

/** 清空当前发布任务、通知与摘要状态，供测试隔离。 */
export function resetSquareState(): void {
  activePublishAbort?.abort()
  activePublishAbort = null
  setPublishTask(null)
  setMineRevision(0)
  setMineHighlight(null)
  setMineSummary(null)
  setPendingSquareView(null)
  clearSquareNotices()
}
