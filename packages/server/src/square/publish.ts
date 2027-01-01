/**
 * 发布到创作广场：按类型把本机已有的内容打包为快照，以 `@qywork/core` 的 `checkSquareSnapshot` 校验（与云端保存前相同），
 * 再上传到云端（`POST /v1/square/items`，或发布者条目的 `POST /v1/square/items/:id/versions`）。
 * 快照中的文件从磁盘按块上传，校验只读取大小与开头的字节，文件不整体读入内存；上传按进展计时，不设总时长。
 *
 * 不变量：
 * - 快照只取本机已有、已通过本机校验的内容：已安装的插件与技能、配置中的 MCP、宠物库中的宠物、当前的皮肤、
 *   当前项目中的画布与文件。
 * - 发布者的密钥不进入快照：MCP 的 `env` 与 `headers` 只保留键；画布中自行添加接口的模型与各模型的参数选择被删除，
 *   只保留云端型号（所有账号相同）。
 * - 画布不含生成记录与待取回的版本（`.task.json`）。
 */

import { readdir, rm } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { type MultipartField, multipartBody, UPLOAD_IDLE_MS } from '@qywork/ai'
import {
  artMediaRefs,
  type CanvasDoc,
  type CanvasGenerateNode,
  CLOUD_PROVIDER,
  canvasFilePaths,
  checkSquareSnapshot,
  imageSizeOf,
  isSquareKind,
  type McpServerSpec,
  parseCanvas,
  petFrameFiles,
  resolveArtRef,
  SQUARE_DEFINITION,
  SQUARE_HEAD_BYTES,
  SQUARE_ICON_KINDS,
  SQUARE_LIMITS,
  type SquareKind,
  type SquarePublishEvent,
  type SquarePublishSource,
  serializeCanvas,
  squareIconProblem,
  squareMediaMime,
  squareTextProblem,
  TASK_SUFFIX,
} from '@qywork/core'
import {
  collectSecrets,
  globalPluginsDir,
  loadScopedMcpConfig,
  type OfficeHost,
  personalizationDir,
  petsDir,
  type QyConfig,
  readPersonalization,
  readPet,
} from '@qywork/runtime'
import {
  officeRunDir,
  renderOfficePages,
  resolveInWorkspace,
  scanAllSkills,
  scopeRoots,
  treeFs,
} from '@qywork/tools'
import { readTextFile } from '../canvas/files.ts'
import type { CloudAccount } from '../cloud/account.ts'
import { scaleImageBytes } from '../media-jobs.ts'

export interface PublishInput {
  title: string
  summary: string
  source: SquarePublishSource
  /** 发布者已有的条目：给出时发布该条目的新版本。 */
  itemId?: string
  /**
   * 发布者提供的封面图片：作品与画布的自定义封面（PNG、JPEG 或 WebP，视频作品必填，其余可选），
   * 以及 `SQUARE_ICON_KINDS` 中类型的图标（缩小后经 `squareIconProblem` 校验）。
   * 宠物与皮肤的封面取自内容，给出时拒绝发布。
   */
  cover?: Uint8Array
}

export interface PublishOptions {
  signal?: AbortSignal
  onEvent?: (event: SquarePublishEvent) => void
}

export interface PublishContext {
  account: CloudAccount
  config: QyConfig
  workspaceRoot: string
  office: OfficeHost | undefined
}

/** 授权目录的素材预检只取大小。提交时由宿主交接原件，不能以授权标识读取私有目录。 */
interface PackedFile {
  path: string
  file: Blob | { treePath: string; size: number; mtimeMs: number }
}

async function projectMedia(abs: string): Promise<PackedFile['file']> {
  if (!treeFs.owns(abs)) return Bun.file(abs)
  const entry = await treeFs.stat(abs)
  if (entry.kind !== 'file') throw new Error('素材不是文件')
  return { treePath: abs, size: entry.size, mtimeMs: entry.mtimeMs }
}

/** `cleanup` 删除打包时生成的临时文件，在上传结束之后调用。 */
type Packed =
  | { ok: true; meta: unknown; files: PackedFile[]; cleanup?: () => Promise<void> }
  | { ok: false; error: string }

const generated = (path: string, content: string | Uint8Array): PackedFile => ({
  path,
  file: new Blob([content]),
})
/** 打包目录时跳过的目录：缓存与版本库。 */
const SKIPPED_DIRS = new Set(['__pycache__', '.pytest_cache', '.git'])

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })

/** 目录中的全部普通文件，路径相对 `root`、以 `/` 分隔。符号链接与 `SKIPPED_DIRS` 不计入。 */
async function readTree(root: string, dir = root): Promise<PackedFile[]> {
  const out: PackedFile[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...(await readTree(root, full)))
    } else if (entry.isFile()) {
      out.push({ path: relative(root, full).split(sep).join('/'), file: Bun.file(full) })
    }
  }
  return out
}

/** 删除自行添加接口的模型（卡片与各版本的生成记录）、各模型的参数选择与待取回的版本。 */
function publishable(node: CanvasGenerateNode): CanvasGenerateNode {
  const {
    provider: _provider,
    model: _model,
    paramsByModel: _byModel,
    current: _current,
    ...rest
  } = node
  const versions = node.versions
    .filter((v) => !v.path.endsWith(TASK_SUFFIX))
    .map((v) =>
      v.made.provider === CLOUD_PROVIDER
        ? v
        : { ...v, made: { ...v.made, provider: '', model: '' } },
    )
  const current = versions.some((v) => v.id === node.current) ? node.current : versions.at(-1)?.id
  return {
    ...rest,
    versions,
    ...(current ? { current } : {}),
    ...(node.provider === CLOUD_PROVIDER && node.model
      ? { provider: node.provider, model: node.model }
      : {}),
  }
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const VIDEO_EXT = new Set(['.mp4', '.webm'])
/** 自定义封面在快照中的扩展名，按文件头的类型；`checkSquareSnapshot` 只接受这三种。 */
const COVER_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}
/** 图标缩小后的长边（像素）：界面中的图标至多 48 像素，按 2 倍以上的像素密度取值。 */
const ICON_EDGE = 128
/** 进度事件的最短发送间隔（毫秒），避免按小块传输时频繁刷新。 */
const PROGRESS_INTERVAL_MS = 40

/** 把自定义封面打包为快照根目录中的 `cover.<ext>`；格式或大小不合法时返回原因。 */
function packCover(bytes: Uint8Array, label: string): PackedFile | { ok: false; error: string } {
  const coverExt = COVER_EXT[squareMediaMime(bytes.subarray(0, SQUARE_HEAD_BYTES)) ?? '']
  if (!coverExt) return fail(`${label}须为 PNG、JPEG 或 WebP 图片`)
  if (bytes.byteLength > SQUARE_LIMITS.image) {
    return fail(`${label}超过 ${SQUARE_LIMITS.image / 1024 / 1024} MB`)
  }
  return generated(`cover${coverExt}`, bytes)
}

type Packers = {
  [K in SquareKind]: (
    src: Extract<SquarePublishSource, { kind: K }>,
    ctx: PublishContext,
    input: PublishInput,
    opts?: PublishOptions,
  ) => Promise<Packed>
}

const PACKERS: Packers = {
  async work(src, ctx, input, opts) {
    const abs = await resolveInWorkspace(ctx.workspaceRoot, src.path, {
      mustExist: true,
      literal: true,
    })
    const ext = extname(abs).toLowerCase()
    const meta = { ...(src.prompt?.trim() ? { prompt: src.prompt } : {}) }
    const file = await projectMedia(abs)
    if (IMAGE_EXT.has(ext)) {
      const cover = input.cover ? packCover(input.cover, '封面') : null
      if (cover && 'ok' in cover) return cover
      return {
        ok: true,
        meta: { ...meta, format: 'image' },
        files: [{ path: `image${ext}`, file }, ...(cover ? [cover] : [])],
      }
    }
    if (VIDEO_EXT.has(ext)) {
      if (!input.cover) return fail('缺少视频封面')
      const cover = packCover(input.cover, '视频封面')
      if ('ok' in cover) return cover
      return {
        ok: true,
        meta: { ...meta, format: 'video' },
        files: [{ path: `video${ext}`, file }, cover],
      }
    }
    if (ext !== '.pptx') return fail('作品只能是图片、mp4 或 webm 视频、PPTX 文件')
    const cover = input.cover ? packCover(input.cover, '封面') : null
    if (cover && 'ok' in cover) return cover
    const port = ctx.office?.port()
    if (!port || !port.apps.pptx.available) {
      return fail(
        `无法渲染 PPT 的页面：${port?.apps.pptx.reason ?? '本机没有可用的 Office 文档功能'}`,
      )
    }
    opts?.onEvent?.({ type: 'stage', stage: 'prepare', detail: '正在渲染演示文稿页面预览' })
    const scope = {
      workspaceRoot: ctx.workspaceRoot,
      conversationId: 'square',
      runId: crypto.randomUUID(),
      signal: opts?.signal ?? new AbortController().signal,
      secrets: collectSecrets(ctx.config),
    }
    const runDir = officeRunDir(scope.workspaceRoot, scope.conversationId, scope.runId)
    const cleanup = () => rm(runDir, { recursive: true, force: true })
    try {
      const pages = await renderOfficePages(
        scope,
        port,
        abs,
        SQUARE_LIMITS.pages,
        join(runDir, 'pages'),
      )
      if (!pages.ok) {
        await cleanup()
        return fail(`无法渲染 PPT 的页面：${pages.message}`)
      }
      return {
        ok: true,
        meta: { ...meta, format: 'pptx' },
        files: [
          { path: 'deck.pptx', file },
          ...pages.pages.map((page, i) => ({ path: `pages/${i + 1}.png`, file: Bun.file(page) })),
          ...(cover ? [cover] : []),
        ],
        cleanup,
      }
    } catch (err) {
      await cleanup()
      throw err
    }
  },

  async canvas(src, ctx, input) {
    const cover = input.cover ? packCover(input.cover, '画布封面') : null
    if (cover && 'ok' in cover) return cover
    const collected = await collectCanvasFiles(src.path, ctx.workspaceRoot)
    if (!collected.ok) return collected
    const files = cover ? [...collected.files, cover] : collected.files
    return { ok: true, meta: {}, files }
  },

  async plugin(src) {
    if (/[\\/]|\.\./.test(src.id)) return fail(`插件 id 不合法：${src.id}`)
    return { ok: true, meta: {}, files: await readTree(join(globalPluginsDir(), src.id)) }
  },

  async skill(src, ctx) {
    const local = (await scanAllSkills(scopeRoots(ctx.workspaceRoot), [])).map((x) => x.item.dir)
    if (!local.includes(src.dir)) return fail('只能发布本机已安装的项目技能或全局技能')
    return { ok: true, meta: {}, files: await readTree(src.dir) }
  },

  async mcp(src, ctx) {
    const config = await loadScopedMcpConfig(ctx.workspaceRoot)
    const spec = config.servers[src.name]
    if (!spec) return fail(`没有名为 ${src.name} 的 MCP`)
    const { enabled: _enabled, ...server } = spec
    const blank = (values: Record<string, string> | undefined) =>
      values ? Object.fromEntries(Object.keys(values).map((k) => [k, ''])) : undefined
    const shared: McpServerSpec =
      'url' in server
        ? {
            transport: 'http',
            url: server.url,
            ...(server.headers ? { headers: blank(server.headers)! } : {}),
          }
        : {
            command: server.command,
            ...(server.args ? { args: server.args } : {}),
            ...(server.env ? { env: blank(server.env)! } : {}),
          }
    return { ok: true, meta: { name: src.name, server: shared }, files: [] }
  },

  async pet(src) {
    const entry = await readPet(src.id)
    if (!entry) return fail(`宠物不存在：${src.id}`)
    const frames = petFrameFiles(entry.pack)
    return {
      ok: true,
      meta: {},
      files: [
        generated('pet.json', JSON.stringify(entry.pack)),
        ...frames.map((f) => ({ path: f, file: Bun.file(join(petsDir(), src.id, f)) })),
      ],
    }
  },

  async skin() {
    const read = await readPersonalization()
    if (!read.ok) return fail(read.error)
    const value = read.entry.personalization
    const files: PackedFile[] = [generated('skin.json', JSON.stringify(value))]
    if (value.background.kind === 'image') {
      const file = value.background.file
      files.push({ path: file, file: Bun.file(join(personalizationDir(), file)) })
    }
    return { ok: true, meta: {}, files }
  },
}

const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** 请求中的来源；字段不合法时返回原因。 */
export function parsePublishSource(raw: unknown): SquarePublishSource | string {
  const o = (raw ?? {}) as Record<string, unknown>
  if (!isSquareKind(o.kind)) return '类型不合法'
  switch (o.kind) {
    case 'work':
      return str(o.path)
        ? {
            kind: 'work',
            path: o.path,
            ...(typeof o.prompt === 'string' ? { prompt: o.prompt } : {}),
          }
        : '缺少作品文件'
    case 'canvas':
      return str(o.path) ? { kind: 'canvas', path: o.path } : '缺少画布文件'
    case 'plugin':
      return str(o.id) ? { kind: 'plugin', id: o.id } : '缺少插件'
    case 'skill':
      return str(o.dir) ? { kind: 'skill', dir: o.dir } : '缺少技能'
    case 'mcp':
      return str(o.name) ? { kind: 'mcp', name: o.name } : '缺少 MCP'
    case 'pet':
      return str(o.id) ? { kind: 'pet', id: o.id } : '缺少宠物'
    case 'skin':
      return { kind: 'skin' }
  }
}

/** 解析画布并收集快照文件与可作封面的图片路径，供打包与提交前预检共用。 */
async function collectCanvasFiles(
  canvasPath: string,
  workspaceRoot: string,
): Promise<{ ok: true; files: PackedFile[]; images: string[] } | { ok: false; error: string }> {
  const abs = await resolveInWorkspace(workspaceRoot, canvasPath, {
    mustExist: true,
    literal: true,
  }).catch(() => null)
  if (!abs) return fail(`画布文件不存在：${canvasPath}`)
  const parsed = parseCanvas(await readTextFile(abs))
  if (!parsed.ok) return fail(parsed.error)
  const { runs: _runs, ...rest } = parsed.doc
  const doc: CanvasDoc = {
    ...rest,
    nodes: parsed.doc.nodes.map((n) => (n.type === 'generate' ? publishable(n) : n)),
  }
  const primaryRefs = canvasFilePaths(doc)
  const refs = new Set(primaryRefs)
  // 各版本生成时的输入文件：存在时一并打包，导入后版本记录中的输入仍可打开；已删除的不计入。
  const inputs = doc.nodes.flatMap((n) =>
    n.type === 'generate' ? n.versions.flatMap((v) => v.made.inputs.map((i) => i.path)) : [],
  )
  for (const path of inputs) {
    if (
      await resolveInWorkspace(workspaceRoot, path, { mustExist: true, literal: true }).catch(
        () => null,
      )
    ) {
      refs.add(path)
    }
  }
  for (const ref of [...refs]) {
    if (!ref.toLowerCase().endsWith('.html')) continue
    const page = await resolveInWorkspace(workspaceRoot, ref, {
      mustExist: true,
      literal: true,
    }).catch(() => null)
    const html = page ? await readTextFile(page).catch(() => null) : null
    if (html === null) continue
    for (const rel of artMediaRefs(html)) {
      const target = resolveArtRef(ref, rel)
      if (target) refs.add(target)
    }
  }
  const files: PackedFile[] = [generated('canvas.json', serializeCanvas(doc))]
  for (const ref of refs) {
    const file = await resolveInWorkspace(workspaceRoot, ref, {
      mustExist: true,
      literal: true,
    }).catch(() => null)
    if (!file) return fail(`画布引用的文件不存在：${ref}`)
    files.push({ path: `files/${ref}`, file: await projectMedia(file) })
  }
  const images = primaryRefs.filter((r) => IMAGE_EXT.has(extname(r).toLowerCase()))
  return { ok: true, files, images }
}

export type PublishInspectResult =
  | { ok: true; files: number; bytes: number; note?: string; images?: string[] }
  | { ok: false; error: string }

/** 提交前预检：统计待上传文件数与总字节，不执行耗时的 PPT 渲染，也不读取大文件正文。 */
export async function inspectPublishSource(
  source: SquarePublishSource,
  ctx: Pick<PublishContext, 'config' | 'workspaceRoot'>,
): Promise<PublishInspectResult> {
  const summarize = (
    files: readonly PackedFile[],
    extra?: { note?: string; images?: string[] },
  ): PublishInspectResult => {
    if (files.length > SQUARE_LIMITS.files) return fail(`文件超过 ${SQUARE_LIMITS.files} 个`)
    const bytes = files.reduce((sum, f) => sum + f.file.size, 0)
    if (bytes > SQUARE_LIMITS.total) {
      return fail(`文件合计超过 ${SQUARE_LIMITS.total / 1024 ** 3} GB`)
    }
    return { ok: true, files: files.length, bytes, ...extra }
  }
  switch (source.kind) {
    case 'work': {
      const abs = await resolveInWorkspace(ctx.workspaceRoot, source.path, {
        mustExist: true,
        literal: true,
      }).catch(() => null)
      if (!abs) return fail(`作品文件不存在：${source.path}`)
      const ext = extname(abs).toLowerCase()
      const file = await projectMedia(abs)
      if (IMAGE_EXT.has(ext)) {
        if (file.size > SQUARE_LIMITS.image) {
          return fail(`图片超过 ${SQUARE_LIMITS.image / 1024 / 1024} MB`)
        }
        return { ok: true, files: 1, bytes: file.size }
      }
      if (VIDEO_EXT.has(ext)) {
        if (file.size > SQUARE_LIMITS.video) {
          return fail(`视频超过 ${SQUARE_LIMITS.video / 1024 ** 3} GB`)
        }
        return { ok: true, files: 1, bytes: file.size, note: '提交时附带视频封面' }
      }
      if (ext === '.pptx') {
        if (file.size > SQUARE_LIMITS.pptx) {
          return fail(`演示文稿超过 ${SQUARE_LIMITS.pptx / 1024 / 1024} MB`)
        }
        return { ok: true, files: 1, bytes: file.size, note: '提交时自动生成页面预览' }
      }
      return fail('作品只能是图片、mp4 或 webm 视频、PPTX 文件')
    }
    case 'canvas': {
      const collected = await collectCanvasFiles(source.path, ctx.workspaceRoot)
      if (!collected.ok) return collected
      return summarize(collected.files, { images: collected.images })
    }
    case 'plugin': {
      if (/[\\/]|\.\./.test(source.id)) return fail(`插件 id 不合法：${source.id}`)
      const files = await readTree(join(globalPluginsDir(), source.id)).catch(() => null)
      if (!files) return fail(`插件不存在：${source.id}`)
      return summarize(files)
    }
    case 'skill': {
      const local = (await scanAllSkills(scopeRoots(ctx.workspaceRoot), [])).map((x) => x.item.dir)
      if (!local.includes(source.dir)) return fail('只能发布本机已安装的项目技能或全局技能')
      return summarize(await readTree(source.dir))
    }
    case 'mcp': {
      const config = await loadScopedMcpConfig(ctx.workspaceRoot)
      if (!config.servers[source.name]) return fail(`没有名为 ${source.name} 的 MCP`)
      return { ok: true, files: 0, bytes: 0, note: '仅上传配置（已自动清空密钥）' }
    }
    case 'pet': {
      const entry = await readPet(source.id)
      if (!entry) return fail(`宠物不存在：${source.id}`)
      const frames = petFrameFiles(entry.pack)
      return summarize([
        generated('pet.json', JSON.stringify(entry.pack)),
        ...frames.map((f) => ({ path: f, file: Bun.file(join(petsDir(), source.id, f)) })),
      ])
    }
    case 'skin': {
      const read = await readPersonalization()
      if (!read.ok) return fail(read.error)
      const value = read.entry.personalization
      const files: PackedFile[] = [generated('skin.json', JSON.stringify(value))]
      if (value.background.kind === 'image') {
        const file = value.background.file
        files.push({ path: file, file: Bun.file(join(personalizationDir(), file)) })
      }
      return summarize(files)
    }
  }
}

export type PublishResult =
  | { ok: true; id: string; version: number; status: string }
  | { ok: false; error: string }

/** 打包、校验并上传。校验不通过时不上传；`opts.signal` 中止时停止上传并清理临时文件。 */
export async function publishToSquare(
  input: PublishInput,
  ctx: PublishContext,
  opts?: PublishOptions,
): Promise<PublishResult> {
  opts?.signal?.throwIfAborted()
  const problem = squareTextProblem(input.title, input.summary)
  if (problem) return { ok: false, error: problem }
  const kind = input.source.kind
  opts?.onEvent?.({ type: 'stage', stage: 'prepare' })
  // 作品与画布的自定义封面由打包写入快照文件，其余类型的封面走条目图标字段。
  const icon =
    input.cover && kind !== 'work' && kind !== 'canvas' ? await iconOf(kind, input.cover) : null
  if (icon && !icon.ok) return icon
  const pack = PACKERS[kind] as (
    src: SquarePublishSource,
    ctx: PublishContext,
    input: PublishInput,
    opts?: PublishOptions,
  ) => Promise<Packed>
  const packed = await pack(input.source, ctx, input, opts)
  if (!packed.ok) return packed
  try {
    opts?.signal?.throwIfAborted()
    return await upload(input, ctx, packed.meta, packed.files, icon?.bytes ?? null, opts)
  } finally {
    await packed.cleanup?.()
  }
}

/** 上传的图标：可上传图标的类型先缩小到长边 `ICON_EDGE`，再按 `squareIconProblem` 校验。 */
async function iconOf(
  kind: SquareKind,
  bytes: Uint8Array,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  const scaled = SQUARE_ICON_KINDS.includes(kind) ? await shrinkIcon(bytes) : bytes
  const problem = squareIconProblem(kind, scaled.length, scaled.subarray(0, SQUARE_HEAD_BYTES))
  return problem ? { ok: false, error: problem } : { ok: true, bytes: scaled }
}

/** 长边超过 `ICON_EDGE` 的图片缩小到该长边；不是图片或无法读取尺寸时原样返回，由校验给出原因。 */
async function shrinkIcon(bytes: Uint8Array): Promise<Uint8Array> {
  const mime = squareMediaMime(bytes.subarray(0, SQUARE_HEAD_BYTES))
  const size = imageSizeOf(bytes)
  if (!mime?.startsWith('image/') || !size) return bytes
  const width =
    size.width >= size.height
      ? ICON_EDGE
      : Math.max(1, Math.round((ICON_EDGE * size.width) / size.height))
  return (await scaleImageBytes(bytes, mime, width)).bytes
}

/** 文件开头的 `SQUARE_HEAD_BYTES` 个字节（文件更短时为全部内容），只读取开头的一块。 */
async function headOf(file: Blob): Promise<Uint8Array> {
  const reader = file.stream().getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < SQUARE_HEAD_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
  } finally {
    await reader.cancel()
  }
  const head = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    head.set(c, at)
    at += c.byteLength
  }
  return head.subarray(0, SQUARE_HEAD_BYTES)
}

/**
 * 校验快照（只读取各文件的大小与开头的字节，定义文件读取全部内容）并按流上传。
 * `icon` 为已校验的图标，放在全部文件之后的 `icon` 字段中（`SquarePublishManifest`）。
 */
/** 统计请求体流出的字节并向调用方报告上传进度；流结束时转入云端核验阶段。 */
function trackUpload(
  body: ReadableStream<Uint8Array>,
  total: number,
  onEvent: (event: SquarePublishEvent) => void,
): ReadableStream<Uint8Array> {
  let loaded = 0
  let lastAt = 0
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded = Math.min(total, loaded + chunk.byteLength)
        const now = Date.now()
        if (loaded >= total || now - lastAt >= PROGRESS_INTERVAL_MS) {
          lastAt = now
          onEvent({ type: 'progress', loaded, total })
        }
        controller.enqueue(chunk)
      },
      flush() {
        if (loaded < total) onEvent({ type: 'progress', loaded: total, total })
        onEvent({ type: 'stage', stage: 'finalize' })
      },
    }),
  )
}

async function upload(
  input: PublishInput,
  ctx: PublishContext,
  meta: unknown,
  packed: readonly PackedFile[],
  icon: Uint8Array | null,
  opts?: PublishOptions,
): Promise<PublishResult> {
  const kind = input.source.kind
  await using transfer = new AsyncDisposableStack()
  const files: { path: string; file: Blob }[] = []
  for (const { path, file } of packed) {
    opts?.signal?.throwIfAborted()
    const blob =
      'treePath' in file
        ? Bun.file(await treeFs.stage(file.treePath, transfer, 0, undefined, file))
        : file
    files.push({ path, file: blob })
  }
  const snapshot = await Promise.all(
    files.map(async (f) => ({
      path: f.path,
      size: f.file.size,
      head: await headOf(f.file),
    })),
  )
  const defPath = SQUARE_DEFINITION[kind]
  const def = files.find((f) => f.path === defPath)
  // 超过上限的定义文件不读取：校验按大小拒绝，不使用其内容。
  const definition = def
    ? def.file.size <= SQUARE_LIMITS.definition
      ? new Uint8Array(await def.file.arrayBuffer())
      : new Uint8Array()
    : null
  const checked = checkSquareSnapshot(kind, meta, snapshot, definition)
  if (!checked.ok) return checked
  opts?.signal?.throwIfAborted()
  const fields: MultipartField[] = [
    {
      name: 'manifest',
      value: JSON.stringify({
        kind,
        title: input.title.trim(),
        summary: input.summary.trim(),
        meta,
        files: files.map((f) => ({ path: f.path })),
      }),
    },
    ...files.map((f, i) => ({
      name: `file:${i}`,
      filename: f.path.split('/').pop() as string,
      type: checked.mime[f.path] ?? 'application/octet-stream',
      file: f.file,
    })),
    ...(icon
      ? [
          {
            name: 'icon',
            filename: 'icon',
            type: squareMediaMime(icon.subarray(0, SQUARE_HEAD_BYTES)) as string,
            file: new Blob([icon]),
          },
        ]
      : []),
  ]
  const body = multipartBody(fields)
  const onEvent = opts?.onEvent
  if (onEvent) {
    onEvent({ type: 'stage', stage: 'upload' })
    onEvent({ type: 'progress', loaded: 0, total: body.length })
  }
  const tracked = onEvent ? trackUpload(body.body, body.length, onEvent) : body.body
  const path = input.itemId
    ? `/v1/square/items/${encodeURIComponent(input.itemId)}/versions`
    : '/v1/square/items'
  const res = await ctx.account.call<{ id: string; version: number; status: string }>(
    path,
    {
      method: 'POST',
      headers: { 'content-type': body.contentType, 'content-length': String(body.length) },
      body: tracked,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    },
    UPLOAD_IDLE_MS,
  )
  return { ok: true, ...res }
}
