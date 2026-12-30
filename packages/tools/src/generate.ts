/**
 * 生成：经生成端口调用已配置的生成模型（画布的 art 卡与文本生成卡为对话模型），产物写入工作区。
 *
 * `generateMedia` / `resumeMedia` 是唯一的执行路径：读取输入、调用端口、记录远端任务、落盘与收尾均在此完成，
 * 与 `read_file` / `write_file` 使用同一路径边界与可写判定。生成工具、取回工具与服务端画布服务均调用它们，
 * 工具只负责解析参数并把结果写成供模型读取的回执。选择模型、推断操作、校验参数与调用接口由端口实现负责。
 *
 * 结果只返回产物的工作区路径，不含字节：用户点击路径在右侧预览中查看，模型需要查看图片时自行调用 `read_file`。
 */

import { lstat, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import {
  mediaDurationOfFile,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from '@qywork/agent'
import {
  isImageResult,
  type MediaFile,
  type MediaImageResult,
  type MediaInput,
  taskPhase,
} from '@qywork/ai'
import {
  audioDurationOf,
  CHECK_SUBMISSION_NOTICE,
  downloadLabel,
  GENERATE_OUTPUTS,
  type GenerateOutput,
  imageSizeOf,
  isChatOutput,
  isInlineAudio,
  isInlineImage,
  isInlineVideo,
  type MediaDiagnostic,
  type MediaInputRole,
  type MediaOutput,
  type MediaSpend,
  mimeOf,
  modelMention,
  type RetryWait,
  retryAttemptText,
  retryCauseText,
  TASK_SUFFIX,
  taskPhaseLabel,
  videoMetadataOf,
} from '@qywork/core'
import { jsonArg } from './args.ts'
import { treeFs } from './files/tree-fs.ts'
import { type MediaCall, type MediaCallResult, MediaPort } from './generate/port.ts'
import {
  displayPath,
  type RootsInput,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
} from './paths.ts'
import { renameWithRetry, retryWhileBusy } from './rename.ts'
import { backgroundable } from './shell/detach.ts'

/** 未提供输出路径时写入该工作区目录。 */
const DEFAULT_DIR = 'generated'

const EXTENSION: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'application/x-subrip': '.srt',
  'text/plain': '.txt',
  'audio/wav': '.wav',
  'audio/ogg': '.opus',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/pcm': '.pcm',
  'text/html': '.html',
  'text/markdown': '.md',
}

/** 扩展名到格式的映射：`EXTENSION` 的反向映射，另含同一格式的别名。 */
const MIME_OF_EXTENSION: Record<string, string> = {
  ...Object.fromEntries(Object.entries(EXTENSION).map(([mime, ext]) => [ext, mime])),
  '.jpeg': 'image/jpeg',
}

/**
 * 产物实际落盘的路径。未写扩展名时按实际格式补全；写了与实际格式不符的已知扩展名
 * （如请求 `.mp3` 而接口返回 WAV）时改为实际格式的扩展名，否则文件名与内容不一致，播放器按错误的格式解析。
 * 无法识别的扩展名原样保留。
 */
function landingPath(target: string, mime: string): string {
  const actual = EXTENSION[mime]
  const { ext } = parse(target)
  if (!actual) return target
  if (!ext) return `${target}${actual}`
  const declared = MIME_OF_EXTENSION[ext.toLowerCase()]
  return declared && declared !== mime ? `${target.slice(0, -ext.length)}${actual}` : target
}

/** 默认文件名的时间戳：`YYYYMMDD-HHmmss`，本地时间。 */
function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  )
}

async function occupied(abs: string): Promise<boolean> {
  return (treeFs.owns(abs) ? treeFs.stat(abs) : lstat(abs)).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false
      throw err
    },
  )
}

function workspaceOf(roots: RootsInput): string {
  return typeof roots === 'string' ? roots : roots.workspaceRoot
}

/** 写入工作区的产物。`path` 是工作区相对路径（正斜杠）。 */
export interface GeneratedFile {
  path: string
  mime: string
  bytes: number
  /** 授权目录的音视频按交付的字节取得时长，项目标识不是可直接打开的文件路径。 */
  duration?: number
}

/**
 * 产物的写入位置：`target` 按实际格式确定扩展名（`landingPath`）后，从第 `first` 个编号起查找第一个未被占用的位置
 * （第 1 个不加编号，之后加 `-2`、`-3`），返回绝对路径。已存在的文件不覆盖。
 */
export async function freeLandingPath(
  roots: RootsInput,
  target: string,
  mime: string,
  first = 1,
): Promise<string> {
  const base = landingPath(target, mime)
  const { dir, name, ext } = parse(base)
  for (let suffix = first; ; suffix++) {
    const candidate = suffix === 1 ? base : join(dir, `${name}-${suffix}${ext}`)
    const abs = await resolveWritablePath(roots, candidate, { followFinalSymlink: false })
    if (!(await occupied(abs))) return abs
  }
}

/** 独占新建。仅名称冲突时允许选择下一个编号，拒绝访问和写入失败必须原样报告。 */
async function createExclusive(abs: string, content: string | Uint8Array): Promise<boolean> {
  const tree = treeFs.owns(abs)
  if (tree) await treeFs.mkdir(dirname(abs), true)
  else await mkdir(dirname(abs), { recursive: true })
  try {
    if (tree) await treeFs.write(abs, content)
    else await writeFile(abs, content, { flag: 'wx' })
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
}

/** 本机产物先写入独占的 `.part` 再重命名，授权目录由宿主独占创建并清理未完成的文件。 */
async function saveFile(abs: string, bytes: Uint8Array): Promise<boolean> {
  if (treeFs.owns(abs)) return createExclusive(abs, bytes)
  await mkdir(dirname(abs), { recursive: true })
  const part = `${abs}.part`
  const handle = await retryWhileBusy(() => open(part, 'wx')).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') return null
      throw err
    },
  )
  if (!handle) return false
  let renamed = false
  try {
    try {
      // 另一任务可能在查询名称与占用之间完成保存，此时继续选择名称，不能覆盖它的结果。
      if (await occupied(abs)) return false
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
    await renameWithRetry(part, abs)
    renamed = true
    return true
  } finally {
    if (!renamed) await rm(part, { force: true })
  }
}

function durationOfBytes({ bytes, mime }: MediaFile): number | null {
  if (mime.startsWith('video/') || mime === 'audio/mp4')
    return videoMetadataOf(bytes)?.duration ?? null
  return mime.startsWith('audio/') ? audioDurationOf(bytes) : null
}

/**
 * 把产物写入工作区。
 *
 * 多张时自第二张起追加 `-2`、`-3`，重名时序号继续递增（`freeLandingPath`）。
 */
export async function landFiles(
  roots: RootsInput,
  files: MediaFile[],
  target: string,
): Promise<GeneratedFile[]> {
  const landed: GeneratedFile[] = []
  for (const [index, file] of files.entries()) {
    for (let suffix = index + 1; ; suffix++) {
      const abs = await freeLandingPath(roots, target, file.mime, suffix)
      if (!(await saveFile(abs, file.bytes))) continue
      const duration = treeFs.owns(abs) ? durationOfBytes(file) : null
      landed.push({
        path: displayPath(workspaceOf(roots), abs),
        mime: file.mime,
        bytes: file.bytes.length,
        ...(duration === null ? {} : { duration }),
      })
      break
    }
  }
  return landed
}

/**
 * 本进程中已被占用、产物尚未落盘的默认输出位置（绝对路径）。
 * 默认名称精确到秒，同一秒内的两次生成（如在画布上连续点击两张卡片）依靠它区分，否则会共用同一份任务记录。
 */
const reserved = new Set<string>()

/** 占用一个默认输出位置：`generated/<时间>`；已被占用或已有同名任务记录时依次追加 `-2`、`-3`。 */
async function reserveDefault(roots: RootsInput): Promise<{ target: string; release(): void }> {
  const base = join(DEFAULT_DIR, stamp())
  for (let n = 1; ; n++) {
    const target = n === 1 ? base : `${base}-${n}`
    const abs = await resolveWritablePath(roots, target, { followFinalSymlink: false })
    if ((await occupied(`${abs}${TASK_SUFFIX}`)) || reserved.has(abs)) continue
    reserved.add(abs)
    return { target, release: () => reserved.delete(abs) }
  }
}

/**
 * 一次生成的任务记录，在提交之前写入，生成结束后删除。画布卡片的占位版本引用它，归属以此为准。
 * 适配器返回任务号或图片来源（异步图片）后写入对应字段，此后可以取回，不重新提交生成，不按类别区分：
 * 经由云端的图片与音频同样有任务号。两者都没有时（直连的同步生成、视频尚未取得任务号）没有可取回的结果。
 */
interface TaskRecord {
  /**
   * 生成的类别，取回时按它选择模型。早于该字段写入的记录没有它：其中有图片来源的是图片，有任务号的是视频，
   * 不要删除这一推断，否则这些记录中已提交的任务无法取回。
   */
  type?: GenerateOutput
  /** 提交时卡片选定的接口与模型；使用默认模型时在取得任务号或结果之后写入。 */
  provider?: string
  model?: string
  taskId?: string
  imageResult?: MediaImageResult
  /** 提交时的参数。取回时原样传给端口：按提交时长计费的视频据此计量。 */
  params?: Record<string, unknown>
  /** 产物的目标工作区路径（可以不含扩展名，落盘时补全）。 */
  output: string
  submittedAt: string
  /** 正在等待该任务的进程：写入记录与开始取回时写入本进程的 pid，由 `taskHeldElsewhere` 判定。 */
  ownerPid?: number
  /** 产物已落盘而使用方未能接收时写入（见 `Attach`）：取回时直接交付这些产物，不再查询与下载。 */
  landed?: { files: GeneratedFile[]; warning?: string }
}

/** 授权目录中的改写与清理只针对本次创建或开始取回时确认的文件版本。 */
interface RecordFile {
  path: string
  expected: string | null
}

function recordHash(content: string | Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

/** 写入任务记录，不覆盖已有记录（已有记录属于另一个尚未取回的任务）：重名时追加 `-2` 并依次递增。 */
async function writeRecord(
  roots: RootsInput,
  target: string,
  record: Omit<TaskRecord, 'ownerPid'>,
): Promise<RecordFile> {
  const text = `${JSON.stringify({ ...record, ownerPid: process.pid }, null, 2)}\n`
  for (let n = 1; ; n++) {
    const abs = await resolveWritablePath(
      roots,
      `${n === 1 ? target : `${target}-${n}`}${TASK_SUFFIX}`,
      { followFinalSymlink: false },
    )
    if (await createExclusive(abs, text)) {
      return { path: abs, expected: treeFs.owns(abs) ? recordHash(text) : null }
    }
  }
}

async function readRecord(abs: string) {
  const bytes = treeFs.owns(abs) ? await treeFs.read(abs) : await readFile(abs)
  const record = JSON.parse(bytes.toString('utf8')) as TaskRecord
  return { record, bytes }
}

async function removeRecord({ path, expected }: RecordFile): Promise<void> {
  if (expected === null) return rm(path, { force: true })
  try {
    if (recordHash(await treeFs.read(path)) !== expected) return
    await treeFs.remove(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** 改写任务记录中的字段，其余字段保留。 */
async function updateRecord(file: RecordFile, patch: Partial<TaskRecord>): Promise<void> {
  const { path: recordPath, expected } = file
  const { record } = await readRecord(recordPath)
  const text = `${JSON.stringify({ ...record, ...patch }, null, 2)}\n`
  if (expected !== null) {
    // 授权目录由宿主在同一文件描述符上核对原件版本并改写。
    await treeFs.write(recordPath, text, expected)
    file.expected = recordHash(text)
    return
  }
  // 同目录原子替换：中断写入不得截断已有的查询编号。
  const temp = `${recordPath}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temp, text, { flag: 'wx' })
    await renameWithRetry(temp, recordPath)
  } finally {
    await rm(temp, { force: true })
  }
}

/** 任务记录能否取回结果：已有任务号、图片来源或已落盘的产物。授权目录访问失败不能按任务已丢失处理。 */
async function retrievable({ path: recordPath }: RecordFile): Promise<boolean> {
  try {
    const { record } = await readRecord(recordPath)
    return !!(record.taskId || record.imageResult || record.landed?.files.length)
  } catch (err) {
    if (treeFs.owns(recordPath) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return false
  }
}

/**
 * 任务记录是否正由另一个仍在运行的进程等待。多个服务进程共用同一工作区时，启动恢复据此跳过该记录：
 * 两个进程各自取回同一任务会各记一次账、各下载一份文件。
 * 没有归属、归属为本进程或归属进程已退出时返回 false。pid 被系统复用时判为持有，该记录留待手动取回。
 */
export async function taskHeldElsewhere(recordPath: string): Promise<boolean> {
  let ownerPid: unknown
  try {
    ownerPid = (await readRecord(recordPath)).record.ownerPid
  } catch (err) {
    if (treeFs.owns(recordPath) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return false
  }
  if (!Number.isInteger(ownerPid) || (ownerPid as number) <= 0 || ownerPid === process.pid)
    return false
  try {
    // 信号 0 不投递信号，只检查进程是否存在。`EPERM` 表示存在但无权操作。
    process.kill(ownerPid as number, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 一次生成请求。输入只提供路径，读取字节与类型检查由 `generateMedia` 完成。 */
export interface GenerateRequest {
  roots: RootsInput
  media: MediaPort
  signal: AbortSignal
  type: GenerateOutput
  prompt: string
  inputs: { role: MediaInputRole; path: string }[]
  params: Record<string, unknown>
  pick?: { provider: string; model: string }
  /** 输出路径；已存在时在调用接口之前拒绝。未提供时写入 `generated/<时间>`。 */
  output?: string
  /**
   * 任务记录写入之后、提交生成之前回调，使用方（画布）在此登记引用该记录的占位版本。
   * 抛出异常时删除记录、不提交生成（未产生费用）：使用方没有登记时，生成结束后无法确定产物的归属。
   */
  onRecord?: (record: string) => Promise<void>
  /** 取得任务号或图片来源（异步图片）并写入任务记录后回调；只有图片来源时没有 `taskId`。 */
  onTask?: (task: {
    record: string
    taskId?: string
    provider: string
    model: string
  }) => void | Promise<void>
  onStatus?: (status: string) => void
  onSubmit?: () => void
  /** 请求被拒绝后的重试等待，见 `MediaCall.onRetry`。 */
  onRetry?: MediaCall['onRetry']
  /** 结果下载的进度，见 `MediaCall.onDownload`。 */
  onDownload?: MediaCall['onDownload']
  /** 取得结果时回报本次的花费。 */
  onSpend?: (spend: MediaSpend) => void
  /** 发起方的日志标识，见 `MediaCall.logFields`；任务记录的路径由 `generateMedia` 加上。 */
  logFields?: Record<string, string>
  attach?: Attach
}

/** 已落盘的产物。 */
export interface GenerateSuccess {
  ok: true
  /** 生成类别，回执按它取得模型的显示名称（`MediaPort.displayName`）。 */
  type: GenerateOutput
  provider: string
  model: string
  files: GeneratedFile[]
  warning?: string
}

/**
 * 产物落盘之后、删除任务记录之前调用，由使用方（画布）接收产物。返回 true 表示任务记录可以删除：已接收，或已确认没有使用方。
 * 返回 false 表示使用方存在但未能接收（画布无法读取或写入失败）：任务记录保留并写入已落盘的产物，
 * 按该记录取回时直接交付这些产物，不再查询与下载。
 * 不要改为落盘后立即删除记录：使用方未接收时卡片仍指向该记录，删除后结果与任务号一并无法取回。
 */
export type Attach = (landed: GenerateSuccess) => Promise<boolean>

/**
 * 生成的结果。失败时 `executed: false` 表示在调用接口之前已拒绝（未产生费用）；
 * `record` 表示远端任务仍存在且任务记录已保留，可按它取回。
 */
export type GenerateOutcome =
  | GenerateSuccess
  | {
      ok: false
      message: string
      executed: boolean
      errorKind?: string
      record?: string
      diagnostic?: MediaDiagnostic
    }

function refused(message: string, errorKind: string): GenerateOutcome {
  return { ok: false, message, executed: false, errorKind }
}

const HTML_RE = /\.html?$/i

/**
 * 读取输入文件。路径经过工作区边界检查；类型不符时在调用接口之前拒绝。
 * `art` 的参考输入还可以是 HTML：即要在其上修改的当前页面。
 */
async function readInputs(
  { roots, type, inputs }: GenerateRequest,
  files: AsyncDisposableStack,
): Promise<MediaInput[] | GenerateOutcome> {
  const read: MediaInput[] = []
  for (const { role, path } of inputs) {
    const abs = await resolveInWorkspace(roots, path, { mustExist: true })
    const page = type === 'art' && role === 'reference' && HTML_RE.test(abs)
    const ok =
      role === 'video'
        ? isInlineVideo(abs)
        : role === 'audio'
          ? isInlineAudio(abs, type === 'audio')
          : isInlineImage(abs) || page
    if (!ok) {
      const want =
        role === 'video'
          ? 'mp4 / mov / webm / mkv 视频'
          : role === 'audio'
            ? type === 'audio'
              ? 'wav / mp3 / ogg / opus 音频'
              : 'wav / mp3 音频'
            : 'png / jpg / gif / webp 图片'
      return refused(`${path} 不是 ${want}`, 'invalid_tool_arguments')
    }
    const mime = mimeOf(abs)
    // 上传与视频抽帧可能再次按路径读取，交接文件须保留到调用结束。页面引用图片须保留项目中的相对位置。
    const local = treeFs.owns(abs) ? await treeFs.stage(abs, files) : abs
    const source = isChatOutput(type) && role !== 'video' ? abs : local
    read.push({ role, bytes: new Uint8Array(await readFile(local)), mime, path: source })
  }
  return read
}

/**
 * 执行一次生成并落盘。提交之前写入任务记录（`onRecord` 在此登记），取得任务号或图片来源时写入记录；
 * 生成结束后按 `settle` 删除或保留记录。等待被中止且记录不能取回时删除记录：没有可取回的结果，保留则无人处理。
 */
export async function generateMedia(req: GenerateRequest): Promise<GenerateOutcome> {
  await using files = new AsyncDisposableStack()
  const inputs = await readInputs(req, files)
  if (!Array.isArray(inputs)) return inputs
  if (req.output !== undefined) {
    const abs = await resolveWritablePath(req.roots, req.output, { followFinalSymlink: false })
    // 生成按次计费：无法写入的调用必须在产生费用之前拒绝。
    if (await occupied(abs)) {
      return refused(`${req.output} 已存在，不会覆盖。更换输出路径，或省略 output`, 'file_exists')
    }
  }
  const slot =
    req.output !== undefined
      ? { target: req.output, release() {} }
      : await reserveDefault(req.roots)
  try {
    const target = await resolveWritablePath(req.roots, slot.target, { followFinalSymlink: false })
    const file = await writeRecord(req.roots, slot.target, {
      type: req.type,
      ...(req.pick ?? {}),
      params: req.params,
      output: slot.target,
      submittedAt: new Date().toISOString(),
    })
    const record = displayPath(workspaceOf(req.roots), file.path)
    try {
      await req.onRecord?.(record)
    } catch (err) {
      await removeRecord(file)
      return refused(
        `未能登记本次生成，未提交：${err instanceof Error ? err.message : String(err)}`,
        'record_unwritable',
      )
    }
    const call: MediaCall = {
      type: req.type,
      prompt: req.prompt,
      inputs,
      outputDir: dirname(target),
      workspaceRoot: workspaceOf(req.roots),
      params: req.params,
      ...(req.pick ?? {}),
      ...(req.onSpend ? { onSpend: req.onSpend } : {}),
      // 同一会话的一次执行中可能并行调用多次生成，任务记录的路径区分其中的每一次。
      logFields: { ...req.logFields, record },
    }
    if (req.type === 'image') {
      call.onImageResult = async (result, provider, model) => {
        await updateRecord(file, { provider, model, imageResult: result })
        await req.onTask?.({ record, provider, model })
      }
    }
    let acknowledged = false
    call.onTask = async ({ taskId, provider, model }) => {
      acknowledged = true
      await updateRecord(file, { provider, model, taskId })
      await req.onTask?.({ record, taskId, provider, model })
    }
    let unsent = false
    call.onSubmit = async (submission) => {
      if (submission) {
        unsent = true
        await updateRecord(file, submission)
      }
      req.signal.throwIfAborted()
      unsent = false
      req.onSubmit?.()
    }
    call.onRetry = (retry) => {
      // 云端回报的重试不影响已经保存的查询编号。
      if (retry && !acknowledged) unsent = true
      req.onRetry?.(retry)
    }
    if (req.onStatus) call.onStatus = req.onStatus
    if (req.onDownload) call.onDownload = req.onDownload
    let result: MediaCallResult
    try {
      result = await req.media.generate(call, req.signal)
    } catch (err) {
      if (unsent || !(await retrievable(file))) await removeRecord(file)
      throw err
    }
    return await settle(
      req.roots,
      req.type,
      result,
      slot.target,
      file,
      req.type === 'image' ? req.params : undefined,
      req.attach,
    )
  } finally {
    slot.release()
  }
}

/**
 * 为一个已提交的远端任务登记任务记录，返回记录路径，供 `resumeMedia` 取回。用于本地没有记录的任务（记录与画布版本已删除）。
 * 只写记录，不提交生成；产物写入新的默认位置，不覆盖已有文件。
 */
export async function recordTask(
  roots: RootsInput,
  task: { type: GenerateOutput; provider: string; model: string; taskId: string },
): Promise<string> {
  const slot = await reserveDefault(roots)
  try {
    const file = await writeRecord(roots, slot.target, {
      ...task,
      output: slot.target,
      submittedAt: new Date().toISOString(),
    })
    return displayPath(workspaceOf(roots), file.path)
  } finally {
    slot.release()
  }
}

/** 按任务记录取回：只查询与下载，不重新提交、不重复扣费。 */
export async function resumeMedia(req: {
  roots: RootsInput
  media: MediaPort
  signal: AbortSignal
  /** 任务记录的路径。 */
  record: string
  onStatus?: (status: string) => void
  /** 远端一侧的重试等待（经由云端的任务在云端被上游拒绝后重试），见 `MediaCall.onRetry`。 */
  onRetry?: MediaCall['onRetry']
  /** 结果下载的进度，见 `MediaCall.onDownload`。 */
  onDownload?: MediaCall['onDownload']
  onSpend?: (spend: MediaSpend) => void
  /** 发起方的日志标识，见 `GenerateRequest.logFields`。 */
  logFields?: Record<string, string>
  attach?: Attach
}): Promise<GenerateOutcome> {
  const recordPath = await resolveWritablePath(req.roots, req.record, { mustExist: true })
  let loaded: Awaited<ReturnType<typeof readRecord>>
  try {
    loaded = await readRecord(recordPath)
  } catch (err) {
    if (treeFs.owns(recordPath) && !(err instanceof SyntaxError)) throw err
    return refused(`${req.record} 不是任务记录`, 'invalid_tool_arguments')
  }
  const { record, bytes } = loaded
  const file = { path: recordPath, expected: treeFs.owns(recordPath) ? recordHash(bytes) : null }
  if (
    !record ||
    typeof record !== 'object' ||
    typeof record.output !== 'string' ||
    !record.output
  ) {
    return refused(`${req.record} 缺少输出路径`, 'invalid_tool_arguments')
  }
  const landed = record.landed
  const present = !!landed?.files.length && (await allPresent(req.roots, landed.files))
  const pending = record.imageResult !== undefined || record.taskId !== undefined
  // 没有任务号、图片来源，也没有仍在原位置的产物：提交之前写入的记录（同步生成或视频尚未取得任务号时应用退出
  // 或停止了等待），或已落盘的产物已被移走。没有可取回的结果，删除记录。
  if (!pending && !present) {
    await removeRecord(file)
    return {
      ok: false,
      executed: true,
      ...(!landed?.files.length ? { errorKind: 'media_unknown' } : {}),
      message: landed?.files.length
        ? `已保存的结果文件已被移动或删除（${landed.files.map((f) => f.path).join('、')}），该次生成没有任务号，无法重新取回`
        : '该次生成在应用退出或停止等待之前没有返回结果，也没有取得任务号；远端结果未知，没有可取回的结果',
    }
  }
  if (
    typeof record.provider !== 'string' ||
    !record.provider ||
    typeof record.model !== 'string' ||
    !record.model ||
    (record.type !== undefined && !GENERATE_OUTPUTS.includes(record.type)) ||
    (record.imageResult !== undefined
      ? !isImageResult(record.imageResult)
      : pending && (typeof record.taskId !== 'string' || !record.taskId))
  ) {
    return refused(`${req.record} 缺少任务号、接口或模型`, 'invalid_tool_arguments')
  }
  const { provider, model } = record
  const type = record.type ?? (record.imageResult ? 'image' : 'video')
  await updateRecord(file, { ownerPid: process.pid })
  if (present && landed) {
    return deliver(
      {
        ok: true,
        type,
        provider,
        model,
        files: landed.files,
        ...(landed.warning ? { warning: landed.warning } : {}),
      },
      file,
      req.attach,
    )
  }
  // 图片来源与任务号是两种取回方式，记录中有图片来源时按它重新下载，否则按任务号查询。
  const call: MediaCall = {
    type,
    prompt: '',
    inputs: [],
    params: record.params ?? {},
    provider,
    model,
    ...(record.imageResult
      ? { resumeImageResult: record.imageResult }
      : { resumeTaskId: record.taskId! }),
    ...(req.onSpend ? { onSpend: req.onSpend } : {}),
    ...(req.onRetry ? { onRetry: req.onRetry } : {}),
    logFields: { ...req.logFields, record: req.record },
  }
  if (req.onStatus) call.onStatus = req.onStatus
  if (req.onDownload) call.onDownload = req.onDownload
  const result = await req.media.generate(call, req.signal)
  return settle(req.roots, type, result, record.output, file, record.params, req.attach)
}

/**
 * 记录中的产物是否都仍在原位置。任一已被移走或删除时按任务号重新取回。
 * 按写入范围解析：产物经 `resolveWritablePath` 落盘，可能位于根目录之外，按读取范围解析会误判为已移走。
 */
async function allPresent(roots: RootsInput, files: GeneratedFile[]): Promise<boolean> {
  for (const file of files) {
    const abs = await resolveWritablePath(roots, file.path).catch((err) => {
      if (treeFs.owns(workspaceOf(roots))) throw err
      return null
    })
    if (!abs) return false
    if (treeFs.owns(abs)) {
      const info = await treeFs.stat(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null
        throw err
      })
      if (info?.kind !== 'file') return false
    } else if (!(await occupied(abs))) return false
  }
  return true
}

/**
 * 把已落盘的产物交给使用方：接收后删除任务记录；未能接收时在记录中写入产物并保留（见 `Attach`）。
 * 没有使用方时（生成工具直接回报路径）视为已接收。
 */
async function deliver(
  landed: GenerateSuccess,
  file: RecordFile,
  attach: Attach | undefined,
): Promise<GenerateSuccess> {
  const accepted = attach ? await attach(landed) : true
  if (accepted) {
    await removeRecord(file)
  } else {
    await updateRecord(file, {
      provider: landed.provider,
      model: landed.model,
      landed: { files: landed.files, ...(landed.warning ? { warning: landed.warning } : {}) },
    })
  }
  return landed
}

/**
 * 收尾：成功时落盘并交给使用方（`deliver`）；远端任务仍存在（`pendingTaskId`）等可以接续的失败、且记录能取回时保留记录；
 * 其余失败删除记录（包括提交之前就被拒绝、没有任务号的记录）。
 */
async function settle(
  roots: RootsInput,
  type: GenerateOutput,
  result: MediaCallResult,
  target: string,
  file: RecordFile,
  imageParams: Record<string, unknown> | undefined,
  attach: Attach | undefined,
): Promise<GenerateOutcome> {
  if (!result.ok) {
    if (
      (result.pendingTaskId || result.recoverable || result.executed === false) &&
      (await retrievable(file))
    ) {
      return {
        ok: false,
        executed: result.executed ?? true,
        message: result.message,
        record: displayPath(workspaceOf(roots), file.path),
        ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
      }
    }
    await removeRecord(file)
    return {
      ok: false,
      executed: result.executed ?? true,
      message: result.message,
      ...(result.cancelled ? { errorKind: 'media_cancelled' } : {}),
      ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
    }
  }
  const files = await landFiles(roots, result.files, target)
  const warning = [imageResultWarning(result.files, imageParams), result.warning]
    .filter(Boolean)
    .join('；')
  return deliver(
    {
      ok: true,
      type,
      provider: result.provider,
      model: result.model,
      files,
      ...(warning ? { warning } : {}),
    },
    file,
    attach,
  )
}

/** 按实际产物核对张数与明确指定的像素尺寸；接口少返回图片或降低分辨率时不视为完整成功。 */
function imageResultWarning(
  files: MediaFile[],
  params: Record<string, unknown> | undefined,
): string {
  if (!params) return ''
  const images = files.filter((f) => f.mime.startsWith('image/'))
  const warnings: string[] = []
  const requested = params.n
  if (typeof requested === 'number' && Number.isInteger(requested) && requested > images.length) {
    warnings.push(`请求 ${requested} 张，实际返回 ${images.length} 张`)
  }
  // auto、2K 等由模型决定具体边长的取值不做精确尺寸比较。
  const size = typeof params.size === 'string' ? /^(\d+)[x*](\d+)$/.exec(params.size) : null
  if (size) {
    const width = Number(size[1])
    const height = Number(size[2])
    const different = new Set<string>()
    for (const image of images) {
      const actual = imageSizeOf(image.bytes)
      if (
        actual &&
        actual.width > 0 &&
        actual.height > 0 &&
        (actual.width !== width || actual.height !== height)
      ) {
        different.add(`${actual.width}×${actual.height}`)
      }
    }
    if (different.size)
      warnings.push(`请求尺寸 ${width}×${height}，实际返回 ${[...different].join('、')}`)
  }
  return warnings.join('；')
}

// ── 工具 ──

/** 参数对象以 JSON 文本声明，解析规则见 `jsonArg`。 */
function parseParams(raw: unknown): Record<string, unknown> | string {
  const got = jsonArg(raw, 'object', 'params_json')
  if (!got.ok) return `${got.error}，例如 {"size":"1024x1536"}`
  return (got.value as Record<string, unknown> | undefined) ?? {}
}

function failure(message: string, errorKind?: string): ToolOutcome {
  return { status: 'failure', executed: false, message, ...(errorKind ? { errorKind } : {}) }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** 三个生成工具共有的参数：提示词、参数表、指定模型、输出路径。 */
function commonArgs(args: Record<string, unknown>):
  | {
      prompt: string
      params: Record<string, unknown>
      pick: { provider: string; model: string } | undefined
      output: string | undefined
    }
  | ToolOutcome {
  const params = parseParams(args.params_json)
  if (typeof params === 'string') return failure(params, 'invalid_tool_arguments')
  const prompt = text(args.prompt) ?? ''
  if (
    (args.prompt != null && typeof args.prompt !== 'string') ||
    (!prompt && Object.keys(params).length === 0)
  )
    return failure('须提供生成文本或 URL 参数', 'invalid_tool_arguments')
  const provider = text(args.provider)
  const model = text(args.model)
  if ((provider === undefined) !== (model === undefined)) {
    return failure('provider 与 model 须同时提供或同时省略', 'invalid_tool_arguments')
  }
  return {
    prompt,
    params,
    pick: provider && model ? { provider, model } : undefined,
    output: text(args.output),
  }
}

/** 路径参数：单个字符串或字符串数组，空值视为未提供。 */
function pathList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String)
  return raw === undefined || raw === null || raw === '' ? [] : [String(raw)]
}

/**
 * 把生成结果写成供模型读取的回执。音视频附上播放时长，本机按文件读取，授权目录使用写入时解析的时长：
 * 时长是验收音色、核对分镜的依据，不附时长时模型只能另写脚本读取文件头。
 */
function receipt(
  outcome: GenerateOutcome,
  noun: (count: number) => string,
  roots: RootsInput,
  media: MediaPort,
): ToolOutcome {
  if (!outcome.ok) {
    return {
      status: 'failure',
      executed: outcome.executed,
      message: outcome.record
        ? `${outcome.message}\n任务记录位于 ${outcome.record}，用 retrieve_media 的 path 传入该路径取回，不会重新提交。`
        : outcome.message,
      data: {
        ...(outcome.record ? { record: outcome.record } : {}),
        ...(outcome.diagnostic ? { diagnostic: outcome.diagnostic } : {}),
      },
      ...(outcome.diagnostic ? { errorKind: `media_${outcome.diagnostic.kind}` } : {}),
      ...(outcome.errorKind ? { errorKind: outcome.errorKind } : {}),
      ...(outcome.record ||
      outcome.errorKind === 'media_unknown' ||
      outcome.diagnostic?.outcome === 'unknown'
        ? { resultState: 'unknown' as const }
        : {}),
    }
  }
  const files = outcome.files.map((f) => {
    const abs = resolve(workspaceOf(roots), f.path)
    const duration = treeFs.owns(abs) ? (f.duration ?? null) : mediaDurationOfFile(abs)
    return {
      path: f.path,
      mime: f.mime,
      bytes: f.bytes,
      ...(duration === null ? {} : { duration }),
    }
  })
  const listed = files.map((f) =>
    f.duration === undefined ? f.path : `${f.path}（${Math.round(f.duration * 100) / 100} 秒）`,
  )
  const model = modelMention(
    outcome,
    media.displayName(outcome.type, outcome.provider, outcome.model),
  )
  return {
    status: 'success',
    message:
      `已生成${noun(outcome.files.length)}（${model}）：${listed.join('、')}` +
      (outcome.warning ? `\n${outcome.warning}` : ''),
    data: {
      provider: outcome.provider,
      model: outcome.model,
      files,
      ...(outcome.warning ? { warning: outcome.warning } : {}),
    },
    fileChanges: outcome.files.map((f) => ({
      path: f.path,
      changeType: 'created' as const,
      additions: 1,
      deletions: 0,
    })),
  }
}

/**
 * 生成工具在对话的工具卡片上显示的进度（`progress`）：远端任务的阶段与重试等待，写法与画布卡片相同
 * （`taskPhaseLabel`、`retryAttemptText`、`retryCauseText`），以及结果下载的已下载与总大小（`downloadLabel`）。
 * 无法识别的状态不输出；重试等待结束不输出。
 * 与上一行相同时不再输出：两个上游原词可能是同一阶段，经由云端的任务每次查询都回报正在进行的重试等待。
 */
function progressOf(ctx: ToolContext): {
  onStatus: (status: string) => void
  onRetry: (retry: RetryWait | null) => void
  onDownload: (received: number, total: number | null) => void
} {
  let last = ''
  /**
   * 下载进度以回车符开头、不换行，工具卡片在同一行原地改写（`collapseCarriageReturns`）。
   * 其后的状态行先换行：否则状态文字接在下载进度之后，显示为同一行。
   */
  let inPlace = false
  const line = (text: string) => {
    if (text === last) return
    last = text
    ctx.emit('progress', `${inPlace ? '\n' : ''}${text}\n`)
    inPlace = false
  }
  return {
    onStatus(status) {
      const phase = taskPhase(status)
      if (phase)
        line(
          phase === 'checking'
            ? `${taskPhaseLabel(phase)} · ${CHECK_SUBMISSION_NOTICE}`
            : taskPhaseLabel(phase),
        )
    },
    onRetry(retry) {
      if (retry) line(`${retryAttemptText(retry)} · ${retryCauseText(retry.reason)}`)
    },
    onDownload(received, total) {
      const text = downloadLabel(received, total)
      if (text === last) return
      last = text
      ctx.emit('progress', `\r${text}`)
      inPlace = true
    },
  }
}

/** 生成工具的日志标识（`GenerateRequest.logFields`）：工具调用所在的会话与执行，以及工具名。 */
function callFields(ctx: ToolContext, tool: string): Record<string, string> {
  return { conversation: ctx.conversationId, run: ctx.runId, tool }
}

/** 三个生成工具共用的参数说明。 */
const PARAMS_NOTE =
  'params_json 仅使用该类别模型参数表中所选模型列出的参数，取值依据用户要求或自行判断，无需设置的参数省略。' +
  '使用参数表标明的源文件 URL 时可省略生成文本。' +
  'provider 与 model 须取自该表的同一行；两者均省略时使用标为（默认）的模型；该类别没有标为（默认）的模型时须写明 provider 与 model。'

/**
 * 生成工具的按需声明：工具表中只放一句用途，完整定义与当前配置的模型参数表由 `load_tool` 一并读取
 * （`MediaPort.parameterTable`）。生成工具使用率低于 1%，参数表合计数千字，不随每次请求携带。
 */
function deferredMedia(output: MediaOutput, brief: string): NonNullable<ToolSpec['deferred']> {
  return { brief, detail: (ctx) => ctx.port(MediaPort)?.parameterTable(output) ?? null }
}

/**
 * 生成文件在会话中的唯一展示入口是回复中的路径链接，点击后由正文链接的处理逻辑交给右侧文件预览。
 * 不写明时模型会以 Markdown 图片嵌入（相对地址在会话中渲染为损坏的图片），或多次写出同一路径。
 */
const DISPLAY_NOTE =
  '回复中以 Markdown 链接写出生成文件的工作区路径，链接文字与地址均为该路径，例如 [generated/cover.png](generated/cover.png)，' +
  '用户点击链接即可在右侧面板预览；每个文件只引用一次，不得以 Markdown 图片形式嵌入。'

export const generateImageTool: ToolSpec = backgroundable(
  {
    name: 'generate_image',
    deferred: deferredMedia('image', '用已配置的图像模型生成或修改图片'),
    description:
      '调用已配置的图像生成模型执行文生图或图像编辑，生成的文件写入工作区，结果仅返回文件路径。' +
      '未提供 images 时按提示词生成；提供 images（工作区内的图片路径）时以这些图片为基础进行编辑或参考生成，编辑的部位与方式在 prompt 中说明；仅接受图片的任务省略 prompt。' +
      PARAMS_NOTE +
      '生成按次计费；结果未知时停止自动重新生成，下载失败时使用恢复记录取回，不能通过修改提示词或参数重发生成。' +
      DISPLAY_NOTE,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '生成内容的描述；编辑时说明修改的部位与方式' },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: '参考图或待编辑图片的工作区路径',
        },
        params_json: {
          type: 'string',
          description: '该模型的参数，JSON 对象，字段与取值见读取本工具定义时一并返回的参数表',
        },
        provider: { type: 'string', description: '接口名' },
        model: { type: 'string', description: '模型 id' },
        output: {
          type: 'string',
          description: `输出文件的工作区路径；生成多张时自第二张起追加 -2、-3 后缀；省略时写入 ${DEFAULT_DIR}/`,
        },
      },
      additionalProperties: false,
    },
    verb: '生成',
    object: (args) => (typeof args.output === 'string' ? args.output : '图片'),
    category: 'generate',
    facet: '生成',
    summary: '用图像生成模型生成或编辑图片',
    targetExtractor: (a) => (typeof a.output === 'string' ? a.output : null),
    permissionEffect: 'write',
    async fn(args, ctx) {
      const media = ctx.port(MediaPort)
      if (!media) return failure('当前执行不支持生成')
      const common = commonArgs(args)
      if ('status' in common) return common
      const outcome = await generateMedia({
        roots: rootsOf(ctx),
        media,
        signal: ctx.signal,
        type: 'image',
        prompt: common.prompt,
        inputs: pathList(args.images).map((path) => ({ role: 'reference' as const, path })),
        params: common.params,
        ...(common.pick ? { pick: common.pick } : {}),
        ...(common.output ? { output: common.output } : {}),
        ...progressOf(ctx),
        logFields: callFields(ctx, 'generate_image'),
      })
      return receipt(outcome, (n) => ` ${n} 张`, rootsOf(ctx), media)
    },
  },
  (args) => `生成图片${typeof args.output === 'string' ? ` ${args.output}` : ''}`,
)

export const generateVideoTool: ToolSpec = backgroundable(
  {
    name: 'generate_video',
    deferred: deferredMedia('video', '用已配置的视频模型生成视频'),
    description:
      '调用已配置的视频生成模型生成视频，生成的文件写入工作区，结果仅返回文件路径。远端任务需排队处理，通常耗时数分钟。' +
      '任务类型由输入决定：无素材时为文生视频；first_frame、last_frame 指定首帧、尾帧，images、videos、audios 分别指定参考图、参考视频、参考音频。' +
      '可用素材、数量、组合及参数条件由所选模型声明。以参考视频为输入时，编辑、延长或参考由该模型的参数指定，无对应参数时在 prompt 中说明。' +
      PARAMS_NOTE +
      '提交后在输出位置旁写入 .task.json 任务记录；等待中断后（停止、查询被拒绝或进程退出），用 retrieve_media 传入该记录路径取回结果，不会重新提交，也不会重复计费。' +
      DISPLAY_NOTE,
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '视频内容的描述；编辑或延长时说明修改内容或延长方向',
        },
        first_frame: { type: 'string', description: '首帧图片的工作区路径' },
        last_frame: {
          type: 'string',
          description: '尾帧图片的工作区路径，是否可单独提供由模型规格决定',
        },
        images: { type: 'array', items: { type: 'string' }, description: '参考图的工作区路径' },
        videos: { type: 'array', items: { type: 'string' }, description: '参考视频的工作区路径' },
        audios: {
          type: 'array',
          items: { type: 'string' },
          description: '参考音频的工作区路径，格式由模型规格决定',
        },
        params_json: {
          type: 'string',
          description: '该模型的参数，JSON 对象，字段与取值见读取本工具定义时一并返回的参数表',
        },
        provider: { type: 'string', description: '接口名' },
        model: { type: 'string', description: '模型 id' },
        output: {
          type: 'string',
          description: `输出文件的工作区路径；省略时写入 ${DEFAULT_DIR}/`,
        },
      },
      additionalProperties: false,
    },
    verb: '生成',
    object: (args) => (typeof args.output === 'string' ? args.output : '视频'),
    category: 'generate',
    facet: '生成',
    summary: '用视频生成模型生成、编辑或延长视频',
    targetExtractor: (a) => (typeof a.output === 'string' ? a.output : null),
    permissionEffect: 'write',
    async fn(args, ctx) {
      const media = ctx.port(MediaPort)
      if (!media) return failure('当前执行不支持生成')
      const common = commonArgs(args)
      if ('status' in common) return common
      const inputs = (
        [
          ['first_frame', 'first_frame'],
          ['last_frame', 'last_frame'],
          ['images', 'reference'],
          ['videos', 'video'],
          ['audios', 'audio'],
        ] as const
      ).flatMap(([key, role]) => pathList(args[key]).map((path) => ({ role, path })))
      const outcome = await generateMedia({
        roots: rootsOf(ctx),
        media,
        signal: ctx.signal,
        type: 'video',
        prompt: common.prompt,
        inputs,
        params: common.params,
        ...(common.pick ? { pick: common.pick } : {}),
        ...(common.output ? { output: common.output } : {}),
        onTask: ({ taskId, record }) =>
          ctx.emit('progress', `查询编号：${taskId}，记录位于 ${record}\n`),
        ...progressOf(ctx),
        logFields: callFields(ctx, 'generate_video'),
      })
      return receipt(outcome, () => '视频', rootsOf(ctx), media)
    },
  },
  (args) => `生成视频${typeof args.output === 'string' ? ` ${args.output}` : ''}`,
)

export const retrieveMediaTool: ToolSpec = backgroundable(
  {
    name: 'retrieve_media',
    deferred: { brief: '查询或取回已提交的远端生成任务，不重新提交、不重复计费' },
    description:
      '取回已提交生成任务的原结果，只查询与下载，不重新提交、不重复计费。' +
      `两种用法二选一：path 为 generate_image、generate_video 或 generate_audio 返回的 ${TASK_SUFFIX} 记录；` +
      '或给出 task（远端任务号）、type、provider 与 model，用于本地没有记录的任务（如画布版本已删除），' +
      '任务号与提交时的接口、型号取自 read_canvas 的生成记录。用户问远端任务的状态时用本工具查询，以回执为准；' +
      '未调用时不得声称已查询远端。任务仍在生成时等待结果，等待结束后记录保留，可用返回的记录路径再次取回。' +
      '结果写入新文件，不写回画布；画布中的待取回版本使用 retrieve_canvas。' +
      DISPLAY_NOTE,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: `待取回任务的记录文件路径（${TASK_SUFFIX}）` },
        task: { type: 'string', description: '远端任务号；与 path 二选一' },
        type: {
          type: 'string',
          enum: ['image', 'video', 'audio'],
          description: '任务的生成类别；给出 task 时必填',
        },
        provider: { type: 'string', description: '提交该任务的接口名；给出 task 时必填' },
        model: { type: 'string', description: '提交该任务的模型 id；给出 task 时必填' },
      },
      additionalProperties: false,
    },
    verb: '取回',
    category: 'generate',
    facet: '生成',
    summary: '取回已有的图片、视频或音频结果',
    targetExtractor: (a) => text(a.path) ?? text(a.task) ?? null,
    permissionEffect: 'write',
    async fn(args, ctx) {
      const media = ctx.port(MediaPort)
      if (!media) return failure('当前执行不支持生成')
      const path = text(args.path)
      const taskId = text(args.task)
      if (!path === !taskId) return failure('path 与 task 须给出其中一项', 'invalid_tool_arguments')
      let record = path
      if (taskId) {
        const type = text(args.type)
        const provider = text(args.provider)
        const model = text(args.model)
        if ((type !== 'image' && type !== 'video' && type !== 'audio') || !provider || !model)
          return failure('给出 task 时须同时给出 type、provider 与 model', 'invalid_tool_arguments')
        record = await recordTask(rootsOf(ctx), { type, provider, model, taskId })
        ctx.emit('progress', `已登记任务 ${taskId}，记录位于 ${record}\n`)
      }
      const outcome = await resumeMedia({
        roots: rootsOf(ctx),
        media,
        signal: ctx.signal,
        record: record!,
        ...progressOf(ctx),
        logFields: callFields(ctx, 'retrieve_media'),
      })
      return receipt(outcome, () => '产物', rootsOf(ctx), media)
    },
  },
  (args) => `取回生成结果${text(args.path) ? ` ${text(args.path)}` : ''}`,
)

export const generateAudioTool: ToolSpec = backgroundable(
  {
    name: 'generate_audio',
    deferred: deferredMedia('audio', '用已配置的音频模型生成语音、音乐等音频'),
    description:
      '调用已配置的音频模型生成语音、对话或音效，生成的文件写入工作区，结果仅返回文件路径。' +
      '音色、语种、语气等在 params_json 中设置；支持参考音频的模型可通过 audios 提供素材，按该模型声明的写法引用。' +
      PARAMS_NOTE +
      DISPLAY_NOTE,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            '待合成的文本或音频描述；Next 可用 @voice1、@voice2、@voice3 引用按顺序传入的音频',
        },
        audios: {
          type: 'array',
          items: { type: 'string' },
          description: '参考音频的工作区路径；数量与格式以模型限制为准',
        },
        params_json: {
          type: 'string',
          description: '该模型的参数，JSON 对象，字段与取值见读取本工具定义时一并返回的参数表',
        },
        provider: { type: 'string', description: '接口名' },
        model: { type: 'string', description: '模型 id' },
        output: {
          type: 'string',
          description: `输出文件的工作区路径；省略时写入 ${DEFAULT_DIR}/`,
        },
      },
      additionalProperties: false,
    },
    verb: '生成',
    object: (args) => (typeof args.output === 'string' ? args.output : '音频'),
    category: 'generate',
    facet: '生成',
    summary: '用音频模型生成语音、对话或音效',
    targetExtractor: (a) => (typeof a.output === 'string' ? a.output : null),
    permissionEffect: 'write',
    async fn(args, ctx) {
      const media = ctx.port(MediaPort)
      if (!media) return failure('当前执行不支持生成')
      const common = commonArgs({ ...args, prompt: args.text })
      if ('status' in common) return common
      const outcome = await generateMedia({
        roots: rootsOf(ctx),
        media,
        signal: ctx.signal,
        type: 'audio',
        prompt: common.prompt,
        inputs: pathList(args.audios).map((path) => ({ role: 'audio' as const, path })),
        params: common.params,
        ...(common.pick ? { pick: common.pick } : {}),
        ...(common.output ? { output: common.output } : {}),
        ...progressOf(ctx),
        logFields: callFields(ctx, 'generate_audio'),
      })
      return receipt(outcome, () => '音频', rootsOf(ctx), media)
    },
  },
  (args) => `生成音频${typeof args.output === 'string' ? ` ${args.output}` : ''}`,
)

/** 每个生成类别对应的工具。注册、本轮快照与会话中判断某一类别是否有工具均查询本表。 */
export const MEDIA_TOOLS: Record<MediaOutput, ToolSpec> = {
  image: generateImageTool,
  video: generateVideoTool,
  audio: generateAudioTool,
}
