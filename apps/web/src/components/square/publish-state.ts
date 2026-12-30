/**
 * 发布窗口的状态与封面管理控制器：把表单、旧版本回填、提交前预检、封面上传、
 * 画布候选封面读取、视频选帧与提交逻辑从组件闭包中分离，保持组件精简。
 */

import {
  type CanvasView,
  canvasFilePaths,
  type PetEntry,
  SQUARE_COVER_KINDS,
  SQUARE_ICON_KINDS,
  SQUARE_KIND_LABEL,
  SQUARE_LIMITS,
  type SquareKind,
  type SquarePublishSource,
} from '@qywork/core'
import { createEffect, createResource, createSignal, onCleanup } from 'solid-js'
import { createStore } from 'solid-js/store'
import { ApiError, rawFilePath, scaledFileUrl } from '../../lib/client.ts'
import { createFileSearch } from '../../lib/file-search.ts'
import { loaded } from '../../lib/resource.ts'
import { client } from '../../lib/store/client.ts'
import { targetFeatures } from '../../lib/store/devices.ts'
import { explainApiError, paintedPersonalization, petFrameUrl } from '../../lib/store/index.ts'
import {
  dismissSquarePublish,
  formatBytes,
  inspectSquareSource,
  publishTask,
  type SquarePublishInspect,
  squareDetail,
  squareFileUrl,
  startSquarePublish,
} from '../../lib/store/square.ts'
import { captureVideoFrame } from '../canvas/frame.ts'

/**
 * 可选的一项本机内容：`value` 为发布来源中的标识，`detail` 为名称下方的次要信息。
 * `cover` 为发布后在创作广场中的默认封面地址；没有默认封面的类型不给出。
 */
export interface Option {
  value: string
  label: string
  detail?: string
  cover?: string
}

export const VIDEO_RE = /\.(mp4|webm)$/i
export const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i
const SNAPSHOT_COVER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const ICON_COVER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const SNAPSHOT_COVER_EXT = /\.(png|jpe?g|webp)$/i
const ICON_COVER_EXT = /\.(png|jpe?g|webp|gif)$/i

/** 文件按文件名列出，所在目录作为次要信息。 */
export function fileOption(path: string): Option {
  const i = path.lastIndexOf('/')
  return { value: path, label: path.slice(i + 1), ...(i > 0 ? { detail: path.slice(0, i) } : {}) }
}

const SCOPE_LABEL: Record<string, string> = { project: '项目', global: '全局' }

/**
 * 各类型的内容区：名称与本机可发布的条目。`source` 为 null 的类型另有内容区：作品按名称搜索文件
 * （`createFileSearch`），皮肤为当前的皮肤。
 */
export const FORMS: Record<
  SquareKind,
  { label: string; source: (() => Promise<Option[]>) | null }
> = {
  work: { label: '文件', source: null },
  canvas: {
    label: '画布',
    source: async () =>
      (
        await client.api<{ matches: { path: string; kind: string }[] }>(
          '/api/files/find?q=.canvas.json',
        )
      ).matches
        .filter((m) => m.kind === 'file' && m.path.endsWith('.canvas.json'))
        .map((m) => fileOption(m.path)),
  },
  plugin: {
    label: '插件',
    source: async () =>
      (
        await client.api<{ plugins: { id: string; name: string; version: string }[] }>(
          '/api/plugins',
        )
      ).plugins.map((p) => ({ value: p.id, label: p.name, detail: p.version })),
  },
  skill: {
    label: '技能',
    source: async () =>
      (
        await client.api<{ skills: { name: string; dir: string; scope: string }[] }>('/api/skills')
      ).skills
        .filter((s) => s.scope === 'project' || s.scope === 'global')
        .map((s) => ({ value: s.dir, label: s.name, detail: SCOPE_LABEL[s.scope] ?? s.scope })),
  },
  mcp: {
    label: 'MCP 服务',
    source: async () =>
      (
        await client.api<{ configured: { name: string; pendingCommand?: string }[] }>('/api/mcp')
      ).configured
        .filter((s) => s.pendingCommand === undefined)
        .map((s) => ({ value: s.name, label: s.name })),
  },
  pet: {
    label: '宠物',
    // 封面取待机动画的第一帧，与 `checkSquareSnapshot` 对宠物封面的取法相同。
    source: async () =>
      (await client.api<{ pets: PetEntry[] }>('/api/pets')).pets.map((p) => {
        const frame = p.pack.states.idle.frames[0]
        return {
          value: p.id,
          label: p.pack.name,
          ...(frame ? { cover: petFrameUrl(p, frame) } : {}),
        }
      }),
  },
  skin: { label: '皮肤', source: null },
}

/** 由表单得出发布的来源；内容缺失时为 null。 */
export function sourceOf(
  kind: SquareKind,
  f: { picked: string; prompt: string },
): SquarePublishSource | null {
  if (kind === 'skin') return { kind }
  if (!f.picked) return null
  if (kind === 'work')
    return { kind, path: f.picked, ...(f.prompt.trim() ? { prompt: f.prompt } : {}) }
  if (kind === 'canvas') return { kind, path: f.picked }
  if (kind === 'skill') return { kind, dir: f.picked }
  if (kind === 'mcp') return { kind, name: f.picked }
  return { kind, id: f.picked }
}

/** 类型名称以字母开头时与前面的汉字之间留一个空格（「发布 MCP」）。 */
export const titleOf = (kind: SquareKind) => {
  const label = SQUARE_KIND_LABEL[kind]
  return /^[A-Za-z]/.test(label) ? `发布 ${label}` : `发布${label}`
}

export interface CustomCover {
  file: File
  url: string
  name: string
}

export interface PublishControllerProps {
  kind: SquareKind
  itemId?: string
  initialTitle?: string
}

type InspectOutcome = { ok: true; info: SquarePublishInspect } | { ok: false; error: string } | null

export function createPublishController(props: PublishControllerProps) {
  const spec = FORMS[props.kind]
  const isIconKind = SQUARE_ICON_KINDS.includes(props.kind)
  const isCoverKind = SQUARE_COVER_KINDS.includes(props.kind)

  const [form, setForm] = createStore({
    title: props.initialTitle ?? '',
    summary: '',
    picked: '',
    prompt: '',
    videoTime: 0,
    videoDuration: 0,
  })
  let titleTouched = Boolean(props.initialTitle)
  let summaryTouched = false

  const [localError, setLocalError] = createSignal('')
  const [preparingCover, setPreparingCover] = createSignal(false)
  const [customCover, setCustomCover] = createSignal<CustomCover | null>(null)
  const [canvasCoverPath, setCanvasCoverPath] = createSignal<string | null>(null)
  const [workQuery, setWorkQuery] = createSignal('')
  const [workReady, setWorkReady] = createSignal(false)
  const [confirmCancel, setConfirmCancel] = createSignal(false)

  const [options] = createResource(() => spec.source?.() ?? Promise.resolve([] as Option[]))

  // 发布新版本时尝试读取已有上架详情，回填简介与旧封面/图标预览（未上架条目返回 404 时静默忽略）。
  const [existingDetail] = createResource(
    () => props.itemId ?? null,
    async (id) => {
      try {
        return await squareDetail(id)
      } catch {
        return null
      }
    },
  )

  createEffect(() => {
    const detail = loaded(existingDetail)
    if (!detail) return
    if (!titleTouched && !form.title && detail.title) {
      setForm('title', detail.title)
    }
    if (!summaryTouched && !form.summary && detail.summary) {
      setForm('summary', detail.summary)
    }
  })

  const existingIconUrl = () => {
    const hash = loaded(existingDetail)?.icon
    return hash ? squareFileUrl(hash) : null
  }
  const existingCoverUrl = () => {
    const hash = loaded(existingDetail)?.cover
    return hash ? squareFileUrl(hash) : null
  }

  // 选中内容后执行一次提交前预检，取得待上传文件数、总大小与画布可选封面图。
  const [inspect] = createResource(
    () => {
      const src = sourceOf(props.kind, { picked: form.picked, prompt: '' })
      return src ? JSON.stringify(src) : null
    },
    async (key): Promise<InspectOutcome> => {
      const src = JSON.parse(key) as SquarePublishSource
      try {
        const info = await inspectSquareSource(src)
        return { ok: true, info }
      } catch (err) {
        if (err instanceof ApiError && err.status === 422) {
          return { ok: false, error: explainApiError(err, '内容校验未通过') }
        }
        // 兼容未提供预检接口的环境：画布退回直接读取文档以列出候选图片。
        if (src.kind === 'canvas') {
          try {
            const view = await client.api<CanvasView>(
              `/api/canvas?path=${encodeURIComponent(src.path)}`,
            )
            const images = canvasFilePaths(view.doc).filter((p) => IMAGE_RE.test(p))
            return { ok: true, info: { files: 1 + images.length, bytes: 0, images } }
          } catch {
            return null
          }
        }
        return null
      }
    },
  )

  const canvasImages = (): string[] => {
    const res = loaded(inspect)
    return res?.ok ? (res.info.images ?? []) : []
  }

  const inspectError = (): string => {
    const res = loaded(inspect)
    return res && !res.ok ? res.error : ''
  }

  createEffect(() => {
    if (props.kind !== 'canvas') return
    const imgs = canvasImages()
    if (imgs.length === 0) {
      setCanvasCoverPath(null)
      return
    }
    setCanvasCoverPath((cur) => (cur && imgs.includes(cur) ? cur : (imgs[0] ?? null)))
  })

  const media = createFileSearch(() => ({ kinds: ['image', 'video'] }))
  const decks = createFileSearch(() => ({ office: 'pptx' }))
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  const searchWork = (text: string) => {
    setWorkQuery(text)
    setWorkReady(false)
    media.search(text)
    if (targetFeatures().office) decks.search(text)
    clearTimeout(readyTimer)
    readyTimer = setTimeout(() => setWorkReady(true), 220)
  }
  onCleanup(() => clearTimeout(readyTimer))

  const setCover = (next: CustomCover | null) => {
    const prev = customCover()
    if (prev) URL.revokeObjectURL(prev.url)
    setCustomCover(next)
  }
  onCleanup(() => setCover(null))

  const clearErrors = () => {
    setLocalError('')
    if (publishTask()?.phase === 'error') dismissSquarePublish()
  }

  const setTitle = (value: string) => {
    titleTouched = true
    clearErrors()
    setForm('title', value)
  }

  const setSummary = (value: string) => {
    summaryTouched = true
    clearErrors()
    setForm('summary', value)
  }

  const pickCoverFile = (file: File | undefined) => {
    if (!file) return
    const allowedTypes = isIconKind ? ICON_COVER_TYPES : SNAPSHOT_COVER_TYPES
    const allowedExt = isIconKind ? ICON_COVER_EXT : SNAPSHOT_COVER_EXT
    const typeOk = file.type ? allowedTypes.has(file.type) : allowedExt.test(file.name)
    if (!typeOk) {
      setLocalError(
        isIconKind ? '图标须为 PNG、JPEG、WebP 或 GIF 图片' : '封面须为 PNG、JPEG 或 WebP 图片',
      )
      return
    }
    if (file.size > SQUARE_LIMITS.image) {
      setLocalError(`封面超过 ${SQUARE_LIMITS.image / 1024 / 1024} MB`)
      return
    }
    clearErrors()
    setCover({ file, url: URL.createObjectURL(file), name: file.name })
  }

  const clearCustomCover = () => {
    clearErrors()
    setCover(null)
  }

  const selectCanvasCover = (path: string) => {
    clearErrors()
    setCover(null)
    setCanvasCoverPath(path)
  }

  const pickSource = (value: string) => {
    clearErrors()
    setForm({ picked: value, videoTime: 0, videoDuration: 0 })
    if (props.kind === 'canvas') setCanvasCoverPath(null)
  }

  const setVideoTime = (seconds: number) => {
    if (customCover()) setCover(null)
    setForm('videoTime', seconds)
  }

  const pickedOptionCover = () => loaded(options)?.find((o) => o.value === form.picked)?.cover

  /** 待上传文件数与总大小摘要；无内容或未取得时为 null。 */
  const uploadSummary = (): string | null => {
    const res = loaded(inspect)
    if (!res?.ok) return null
    const info = res.info
    const extra = customCover()
    const isVideo = props.kind === 'work' && VIDEO_RE.test(form.picked)
    const files = info.files + (isVideo ? 1 : extra ? 1 : 0)
    const bytes = info.bytes + (extra ? extra.file.size : 0)
    if (files === 0) return info.note ?? '仅上传配置'
    const sizePart = bytes > 0 ? ` · ${formatBytes(bytes)}` : ''
    const notePart = info.note ? ` · ${info.note}` : ''
    return `待上传 ${files} 个文件${sizePart}${notePart}`
  }

  /** 尚未填完的必填项提示，供提交前核对。 */
  const missingHint = (): string => {
    const missingTitle = !form.title.trim()
    const missingSource = !sourceOf(props.kind, form)
    if (missingTitle && missingSource) return `填写标题并选择${spec.label}后即可发布`
    if (missingTitle) return '还差：填写标题'
    if (missingSource) return `还差：选择${spec.label}`
    return ''
  }

  /** 提交时附带的缩略图预览地址，供进度卡显示。 */
  const previewThumb = (): string | undefined => {
    const custom = customCover()
    if (custom) return custom.url
    if (props.kind === 'canvas') {
      const p = canvasCoverPath()
      return p ? scaledFileUrl(client.fileUrl(p, ''), 240) : undefined
    }
    if (props.kind === 'work' && form.picked && IMAGE_RE.test(form.picked)) {
      return scaledFileUrl(client.fileUrl(form.picked, ''), 240)
    }
    if (props.kind === 'skin') return paintedPersonalization()?.imageUrl ?? undefined
    return pickedOptionCover() ?? existingIconUrl() ?? undefined
  }

  /** 为本次提交准备封面二进制：自定义上传、画布指定参考图或视频指定时刻截帧。 */
  const resolveCover = async (source: SquarePublishSource): Promise<Blob | undefined> => {
    const custom = customCover()
    if (custom) return custom.file
    if (source.kind === 'work' && VIDEO_RE.test(source.path)) {
      return captureVideoFrame(client.fileUrl(source.path, Date.now()), form.videoTime)
    }
    if (source.kind === 'canvas') {
      const chosen = canvasCoverPath()
      const first = canvasImages()[0]
      if (chosen && chosen !== first) {
        const res = await client.raw(rawFilePath(chosen, ''))
        if (!res.ok) throw new Error('读取所选画布封面失败')
        return res.blob()
      }
    }
    return undefined
  }

  const submit = async (e: Event) => {
    e.preventDefault()
    if (preparingCover() || publishTask()?.phase === 'running') return
    clearErrors()
    if (!form.title.trim()) {
      setLocalError('请填写标题')
      return
    }
    const source = sourceOf(props.kind, form)
    if (!source) {
      setLocalError(`请选择${spec.label}`)
      return
    }
    const preflightErr = inspectError()
    if (preflightErr) {
      setLocalError(preflightErr)
      return
    }
    setPreparingCover(true)
    let cover: Blob | undefined
    try {
      cover = await resolveCover(source)
    } catch (err) {
      setLocalError(explainApiError(err, '准备封面失败'))
      setPreparingCover(false)
      return
    }
    setPreparingCover(false)
    const thumb = previewThumb()
    void startSquarePublish({
      manifest: {
        title: form.title,
        summary: form.summary,
        source,
        ...(props.itemId ? { itemId: props.itemId } : {}),
      },
      ...(cover ? { cover } : {}),
      ...(thumb ? { thumb } : {}),
    })
  }

  const activeError = () => {
    if (localError()) return localError()
    if (inspectError()) return inspectError()
    const task = publishTask()
    return task?.phase === 'error' ? (task.error ?? '') : ''
  }

  return {
    spec,
    isIconKind,
    isCoverKind,
    form,
    setForm,
    setTitle,
    setSummary,
    setVideoTime,
    options,
    inspect,
    inspectError,
    uploadSummary,
    missingHint,
    canvasImages,
    canvasCoverPath,
    customCover,
    existingIconUrl,
    existingCoverUrl,
    pickedOptionCover,
    media,
    decks,
    workQuery,
    workReady,
    preparingCover,
    confirmCancel,
    setConfirmCancel,
    activeError,
    clearErrors,
    pickCoverFile,
    clearCustomCover,
    selectCanvasCover,
    pickSource,
    searchWork,
    submit,
  }
}

export type PublishController = ReturnType<typeof createPublishController>
