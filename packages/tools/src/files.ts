/**
 * 文件工具：read / write / edit / list。
 *
 * 新建不覆盖。整份覆盖与全部替换校验会话记录的文件版本。
 * 局部替换以当前正文中唯一匹配的原文为准，保留其他位置的改动。
 */

import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  audioCause,
  audioMetaOf,
  chargeImage,
  chargeVideo,
  deliveryCap,
  firstPageCap,
  imageDecodable,
  mediaFileVersion,
  outcomeTokens,
  recordBatchSpent,
  recordCappedSpent,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
  tokensToMaxBytes,
  videoDelivery,
  videoMetaOf,
  videoRangeCause,
} from '@qywork/agent'
import type { FileChange } from '@qywork/core'
import { imageSizeOf, isInlineImage, isInlineVideo, mimeOf } from '@qywork/core'
import { badIntMessage, intArg } from './args.ts'
import { CanvasPort } from './canvas/port.ts'
import { cloudReadOnly, cloudTarget, listCloudDir, readCloudFile } from './cloud-skills/source.ts'
import { dominantEol, eolInsensitivePattern, fromLf, toLf } from './eol.ts'
import { withFileLocks } from './file-lock.ts'
import {
  decodeText,
  strictDecoder,
  UTF8,
  undecodableMessage,
  unencodableMessage,
} from './files/encoding.ts'
import { focusLength } from './files/focus-range.ts'
import { FileReadPort } from './files/port.ts'
import { matchQuoteStyle, quoteInsensitive, straightQuotes } from './files/quotes.ts'
import { parseReadRange, readRangeSchema } from './files/read-range.ts'
import { readTokens } from './files/read-size.ts'
import { fileInfo, fitBudget, readEntries, SCAN_LIMITS, truncationNote } from './files/scan.ts'
import { previousSearchLines } from './files/search-handoff.ts'
import { treeFs } from './files/tree-fs.ts'
import {
  downscaleNote,
  type ImageRegion,
  MAX_IMAGE_BYTES,
  shrinkImage,
  type ZoomedImage,
  zoomImage,
} from './image.ts'
import { OfficePort } from './office/port.ts'
import { readVideoFrames } from './office-worker.ts'
import {
  displayPath,
  IGNORED_DIRS,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
} from './paths.ts'
import { localCharset } from './process/decode.ts'
import { redactSecrets } from './secrets.ts'
import { deliverReadable, MIN_DELIVERY_BYTES } from './sink.ts'

/** 没有会话级 port 时的后备方案：把读取记录暂存在 run 内的临时存储中。 */
const READ_STATE_KEY = 'files.readHashes'

/**
 * 读取记录的访问入口。
 *
 * 生命周期由装配方决定，不由此处决定。提供了 `FileReadPort`（runtime 按会话写入账本）时
 * 为会话级；未接入时仅在当前 run 内有效。整份覆盖与全部替换不接受其他 run 的临时记录。
 */
export interface ReadHashes {
  get(path: string): string | null
  set(path: string, hash: string): void
}

/** `office` 使用同一个记录入口：已读取的 Office 文件按文件字节的 SHA-256 记录，写入前比对。 */
export function readHashes(ctx: ToolContext): ReadHashes {
  const port = ctx.port(FileReadPort)
  if (port) return { get: (p) => port.seen(p), set: (p, h) => port.mark(p, h) }
  let m = ctx.state.get(READ_STATE_KEY) as Map<string, string> | undefined
  if (!m) {
    m = new Map()
    ctx.state.set(READ_STATE_KEY, m)
  }
  const fallback = m
  return { get: (p) => fallback.get(p) ?? null, set: (p, h) => void fallback.set(p, h) }
}

/**
 * 读取记录的哈希：正文按 UTF-8 编码后的 SHA-256。
 *
 * 读取一侧边读取边计算（`scanLines`），写入与编辑一侧对整份正文计算，两侧必须使用同一个函数。
 * 不要换成只能一次性计算的哈希：流式读取时整份正文不在内存中。
 */
function hash(content: string | Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

/** PDF 解析时须将整份文件读入内存。 */
const MAX_PDF_BYTES = 20 * 1024 * 1024

/** PDF 提取结果的 run 内缓存。键包含指纹，文件修改后缓存即失效。 */
const PDF_STATE_KEY = 'files.pdfText'

/**
 * 提取 PDF 正文，同一文件在一个 run 内只提取一次。
 *
 * 不缓存时 offset/limit 分页读取是 O(n²)：提取一页必须先解析整份文档，
 * 而翻页正是模型收到「已截断」之后必然执行的操作（实测一页约 550 ms，
 * 两百页的文档每翻一页都要付出解析整份文档的开销）。
 *
 * 本机文件以 `mtimeMs:size` 为指纹。授权目录的提供方不一定报告修改时间，按实际字节的摘要判定。
 */
async function pdfText(
  ctx: ToolContext,
  abs: string,
  stamp: string,
  source?: Uint8Array,
): Promise<string> {
  let cache = ctx.state.get(PDF_STATE_KEY) as Map<string, string> | undefined
  if (!cache) {
    cache = new Map()
    ctx.state.set(PDF_STATE_KEY, cache)
  }
  const key = `${abs}|${stamp}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit

  // 动态 import：`unpdf` 大小为 2.4 MB，绝大多数会话不读取任何 PDF，
  // 顶层引入会使每次启动进程都付出一次解析开销。
  const { extractText, getDocumentProxy } = await import('unpdf')
  const bytes = new Uint8Array(source ?? (await readFile(abs)))
  const doc = await getDocumentProxy(bytes)
  // `mergePages: true` 时返回单个字符串；类型上仍是联合类型，此处收窄一次。
  const { text } = await extractText(doc, { mergePages: true })
  const out = String(text)
  cache.set(key, out)
  return out
}

/**
 * 二进制检测：NUL 字节。
 *
 * 使用转义写法，不要把控制字符直接嵌入正则字面量：后者在编辑器和 diff 中不可见，
 * 修改者无法看出该行匹配的内容。
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 有意匹配 NUL，这是判断文件是否为二进制的标准做法
const BINARY_SNIFF = /\x00/

/** 一次按行读取的结果：请求范围内保留下来的行、文件总行数、整份正文的 UTF-8 字节数、范围内的行是否全部保留、整份正文的哈希。 */
interface LineScan {
  lines: string[]
  total: number
  bytes: number
  complete: boolean
  digest: string
}

/**
 * 按行读取正文：只保留从第 `offset` 行起至多 `limit` 行、累计不超过 `keepBytes` 的行（至少一行），
 * 同时统计总行数并计算整份正文的哈希。行按 LF 切分并去除行尾的 CR，结果与先 `toLf` 再按 `\n` 切分相同。
 *
 * 开头 4096 个字符中有 NUL 即判定为二进制，不再继续读取。
 * 不要改为把整份文件读入内存再切分：数百 MB 的日志放入一个字符串即占用数百 MB 的 UTF-16 内存，
 * 而一次最多只能投递一个上下文窗口的量。
 */
async function scanLines(
  chunks: AsyncIterable<string>,
  offset: number,
  limit: number,
  keepBytes: number,
): Promise<LineScan | 'binary'> {
  const hasher = new Bun.CryptoHasher('sha256')
  const lines: string[] = []
  let kept = 0
  let total = 0
  let bytes = 0
  let complete = true
  let pending = ''
  let sniffed = false
  const take = (line: string) => {
    total++
    if (total < offset || total - offset >= limit) return
    if (lines.length > 0 && kept >= keepBytes) {
      complete = false
      return
    }
    lines.push(line)
    kept += Buffer.byteLength(line) + 1
  }
  for await (const text of chunks) {
    hasher.update(text)
    bytes += Buffer.byteLength(text)
    const buf = pending + text
    if (!sniffed && buf.length >= 4096) {
      if (BINARY_SNIFF.test(buf.slice(0, 4096))) return 'binary'
      sniffed = true
    }
    let start = 0
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n', start)) {
      take(
        buf.charCodeAt(nl - 1) === 13 && nl > start
          ? buf.slice(start, nl - 1)
          : buf.slice(start, nl),
      )
      start = nl + 1
    }
    pending = buf.slice(start)
  }
  if (!sniffed && BINARY_SNIFF.test(pending.slice(0, 4096))) return 'binary'
  take(pending)
  return { lines, total, bytes, complete, digest: hasher.digest('hex') }
}

/** 分行 JSON 的预览只省略单独占一行的长字符串值；相邻字段、行号与原文位置保持不变。 */
function previewJsonLines(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      if (line.length < 1024) return line
      const key = /^\d+\t[ \t]*"(?:[^"\\]|\\.)*"[ \t]*:[ \t]*(?=")/.exec(line.slice(0, 512))?.[0]
      if (!key || line.length - key.length < 1024) return line
      const literal = line.slice(key.length).trimEnd().replace(/,$/, '')
      try {
        // 同一行还有其他字段时不省略，避免同时隐藏它们的值。
        if (typeof JSON.parse(literal) !== 'string') return line
      } catch {
        return line
      }
      return `${key}[长字符串未展开]`
    })
    .join('\n')
}

/** 估算的 token 数：1 万及以上折算为「万」并保留一位小数，与运行上下文中上下文占用的单位一致。 */
function approxTokens(tokens: number): string {
  return tokens >= 10_000
    ? `约 ${Math.round(tokens / 1000) / 10} 万 token`
    : `约 ${Math.max(1, Math.round(tokens / 100)) * 100} token`
}

/**
 * 把文件正文按 UTF-8 流式解码为字符串片段，`invalid.found` 记录是否遇到非法序列。
 *
 * 使用 `StringDecoder` 而不是 `TextDecoder`：前者与 `readFile(abs, 'utf8')` 规则相同（保留 BOM、
 * 非法字节的替换方式相同），与 `decodeText` 的有损解码一致；两侧解码不一致时会始终判定为读取之后已被修改。
 */
async function* decodeFile(abs: string, invalid: { found: boolean }): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8')
  const strict = strictDecoder('utf-8')
  for await (const chunk of createReadStream(abs)) {
    if (!invalid.found) {
      try {
        strict.decode(chunk as Buffer, { stream: true })
      } catch {
        invalid.found = true
      }
    }
    const text = decoder.write(chunk as Buffer)
    if (text) yield text
  }
  if (!invalid.found) {
    try {
      strict.decode()
    } catch {
      invalid.found = true
    }
  }
  const rest = decoder.end()
  if (rest) yield rest
}

/** 按代码页严格解码的流式版本，遇到非法序列即抛出异常。判定顺序见 `decodeText`。 */
async function* decodeCodePage(abs: string, charset: string): AsyncGenerator<string> {
  const decoder = strictDecoder(charset)
  for await (const chunk of createReadStream(abs)) {
    const text = decoder.decode(chunk as Buffer, { stream: true })
    if (text) yield text
  }
  const rest = decoder.decode()
  if (rest) yield rest
}

/** 把已在内存中的正文（PDF 提取结果）作为一个片段交给 `scanLines`。 */
async function* oneChunk(text: string): AsyncGenerator<string> {
  yield text
}

/**
 * 无法作为文本读取的文件的回执。
 *
 * 必须给出下一步，并明确说明不要再次读取。只返回「无法作为文本读取」时，模型只能更换
 * 参数再读取一次，而每次都会失败。音视频在此之前单独分派。
 */
function notText(path: string, office: boolean): { status: 'failure'; message: string } {
  if (office && OFFICE_FILE.test(path)) {
    return {
      status: 'failure',
      message: `${path} 是 Office 文件，read_file 无法读取其内容。用 read_office 读取其结构与文字。`,
    }
  }
  return {
    status: 'failure',
    message:
      `${path} 不是文本文件，无法读取内容。不要再读取该文件：` +
      `如需其中的信息，用 run_command 调用外部工具处理，或请用户描述。`,
  }
}

/** 视频读取的区间（秒）。不合法时返回给模型的原因说明。 */
function timeRange(args: Record<string, unknown>): { start?: number; end?: number } | string {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const start = num(args.start)
  const end = num(args.end)
  if (start !== undefined && start < 0) return 'start 不能小于 0'
  if (start !== undefined && end !== undefined && end <= start) return 'end 必须大于 start'
  return { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) }
}

/** `office` 工具处理的文件类型。 */
const OFFICE_FILE = /\.(docx|dotx|xlsx|xltx|pptx|potx)$/i

/**
 * 计算磁盘文件的内容版本哈希（十六进制 SHA-256），与 `read_file`、`edit_file`、`write_file`
 * 及 `read_office` 写入 `file_reads` 的规则一致，供写入校验与同模型父子交接共用。
 */
export async function fileVersionHash(abs: string): Promise<string> {
  const office = OFFICE_FILE.test(abs)
  return treeFs.owns(abs)
    ? treeFs.withFile(abs, (file) => localVersionHash(file, office))
    : localVersionHash(abs, office)
}

async function byteHash(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256')
  for await (const chunk of createReadStream(file)) hasher.update(chunk as Buffer)
  return hasher.digest('hex')
}

async function localVersionHash(abs: string, office: boolean): Promise<string> {
  if (office) return byteHash(abs)
  const hashStream = async (chunks: AsyncIterable<string>): Promise<string> => {
    const hasher = new Bun.CryptoHasher('sha256')
    for await (const text of chunks) hasher.update(text)
    return hasher.digest('hex')
  }
  const invalid = { found: false }
  const digest = await hashStream(decodeFile(abs, invalid))
  const charset = localCharset()
  if (invalid.found && charset !== 'utf-8') {
    const again = await hashStream(decodeCodePage(abs, charset)).catch(() => null)
    if (again !== null) return again
  }
  return digest
}

/**
 * 读取音视频。使用原生视频还是抽帧由 `agent` 的 `videoDelivery` 按本轮密度（`ctx.density.video`）判定，与发送时使用同一判据：
 * 原生时返回路径引用，由请求装配在发出前内联或上传（`videosOf` 与 `materialize`），
 * 按时长与画面尺寸扣除投递额度（`chargeVideo`）。
 *
 * 抽帧时经 Office 的 Python worker 按时间取帧，帧作为图片返回（`readVideoFrames`），
 * `start` / `end` 指定区间。无法读取时在此处直接拒绝并说明下一步：若返回路径，
 * 发送时会被替换为一句说明，本次读取没有产出，而回执显示成功。
 */
async function readMedia(
  ctx: ToolContext,
  abs: string,
  info: Awaited<ReturnType<typeof fileInfo>>,
  args: Record<string, unknown>,
  source: string,
): Promise<ToolOutcome> {
  const shown = displayPath(ctx.workspaceRoot, abs)
  const mime = mimeOf(abs)
  // 交接文件仅在本次读取期间存在。发送前按原路径重新核对同一份字节摘要。
  const version = async () =>
    'kind' in info ? `sha256:${await byteHash(source)}` : mediaFileVersion(info)
  if (!isInlineVideo(abs)) {
    const rule = ctx.density.audio
    const meta = rule ? audioMetaOf(source, mime) : null
    const cause = audioCause(meta, mime, rule)
    if (cause) return { status: 'failure', message: `${shown} 未发送音频内容：${cause}。` }
    const result = {
      status: 'success' as const,
      message: `读取 ${shown}（音频）`,
      data: { audios: [{ path: abs, mime, meta, version: await version() }] },
    }
    recordBatchSpent(ctx, outcomeTokens(result, ctx.density))
    return result
  }
  const meta = videoMetaOf(source) ?? { bytes: info.size, seconds: null, size: null, audio: false }
  const rule = ctx.density.video
  if (videoDelivery(meta, rule, ctx.videoUploadAbove) === 'frames') {
    // 模型接受原生视频、但该视频超出原生发送范围或接口拒绝过视频时同样抽帧，并写明原因。
    const cause = ctx.videosRejected
      ? '接口拒绝了本轮的视频输入'
      : rule && videoRangeCause(meta, rule.accepts)
    if (ctx.vision === false) {
      return {
        status: 'failure',
        message:
          `${cause ? `${cause}，` : ''}当前模型既不接受视频也不接受图片，${shown} 无法读取内容。` +
          `不要再读取该文件：更换支持图片或视频的模型，或请用户描述视频内容。`,
      }
    }
    const office = ctx.port(OfficePort)
    if (!office) {
      return {
        status: 'failure',
        message:
          `${cause || '当前模型不接受原生视频'}，按时间抽帧需要 Office 的 Python 运行环境，` +
          `当前没有可用的环境，${shown} 无法读取内容。不要再读取该文件：更换支持视频的模型，或请用户描述视频内容。`,
      }
    }
    const range = timeRange(args)
    if (typeof range === 'string') return { status: 'failure', message: range }
    const read = await readVideoFrames(ctx, office, source, shown, range)
    return cause && read.status === 'success'
      ? { ...read, message: `${cause}，改为按时间抽帧。\n${read.message}` }
      : read
  }
  const record = { path: abs, mime, meta, version: await version() }
  chargeVideo(ctx, meta)
  return {
    status: 'success',
    message: `读取 ${shown}（视频）`,
    data: { videos: [record] },
  }
}

/**
 * `region` 参数：按比例给出的局部，与 `view_office` 的 region 同义。未提供时为 null，不合法时返回说明。
 *
 * 不合法时拒绝而不是改读整图：模型要查看的是局部细节，不经说明改为整图会使它把无法看清的细节判为不存在。
 */
function regionArg(v: unknown): ImageRegion | null | string {
  if (v === undefined || v === null) return null
  if (typeof v !== 'object') return 'region 应为 {left, top, width, height}，取值 0 到 1'
  const r = v as Record<string, unknown>
  const out = {
    left: Number(r.left),
    top: Number(r.top),
    width: Number(r.width),
    height: Number(r.height),
  }
  if (
    !(out.left >= 0 && out.left < 1 && out.top >= 0 && out.top < 1) ||
    !(out.width > 0 && out.width <= 1 && out.height > 0 && out.height <= 1)
  ) {
    return 'region 使用比例，不填像素。left、width 除以图宽，top、height 除以图高；起点范围为 [0, 1)，宽高范围为 (0, 1]。'
  }
  return out
}

/**
 * 工具行显示的对象（结果的 `subject`），执行后才能确定。
 * 不要改为由界面按工具名推断：界面只显示记录，开头、动词与对象都由工具写入。
 */
function withSubject(
  spec: ToolSpec,
  subject: (args: Record<string, unknown>, out: ToolOutcome) => string | undefined,
): ToolSpec {
  return {
    ...spec,
    fn: async (args, ctx) => {
      const out = await spec.fn(args, ctx)
      const shown = subject(args, out)
      return shown ? { ...out, subject: shown } : out
    },
  }
}

/**
 * 分段读取时在路径后写明实际交付的行号范围（`src/a.ts:395-448`）：同一文件分段读取时，不带范围的各行
 * 显示同一路径，与重复读取无法区分。读取整个文件、或起始行超出文件末尾（结果为 0 行）时不写。
 */
function readRangeSubject(args: Record<string, unknown>, out: ToolOutcome): string | undefined {
  const d = out.data as { startLine?: unknown; endLine?: unknown; totalLines?: unknown } | undefined
  if (typeof args.path !== 'string') return undefined
  if (
    typeof d?.startLine !== 'number' ||
    typeof d.endLine !== 'number' ||
    typeof d.totalLines !== 'number'
  ) {
    return undefined
  }
  if (d.endLine < d.startLine || (d.startLine <= 1 && d.endLine >= d.totalLines)) return undefined
  return `${args.path}:${d.startLine}-${d.endLine}`
}

/** 冲突时改名写入（`on_conflict: rename`）的实际路径；与参数中的路径相同时不写。 */
function writtenPathSubject(args: Record<string, unknown>, out: ToolOutcome): string | undefined {
  const actual = out.status === 'success' ? out.fileChanges?.[0]?.path : undefined
  return actual && actual !== args.path ? actual : undefined
}

export const readFileTool: ToolSpec = withSubject(
  {
    name: 'read_file',
    description:
      '读取工作区文件。默认只传 path，文本沿用上一批检索的位置，并列候选返回行号供选择，否则从开头按页读取。指定范围时只填一种 range：定位用 range.line，指定行段用 range.offset 和 range.limit。' +
      'PNG/JPG/GIF/WebP 按图片返回，长边超过 1568 时缩小并报告原图与发送尺寸。查看细线、小字或圈选处时，用 range.region 从原图截取放大，四项均填 0 到 1 的比例，不填像素。' +
      'MP4/MOV/WebM/MKV 在模型支持时按视频返回，否则抽帧并列出已查看时间点与未查看区间，按 range.start、range.end（秒）续读。' +
      'WAV、MP3、M4A、OGG 和 Ogg Opus 在模型支持时按音频返回。' +
      'PDF 只提取正文，无文字层则失败；不保留版式，中文可能同形异码，不宜逐字匹配。' +
      '读取文本区间即可登记文件版本，供整份覆盖和全部替换校验。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区相对路径' },
        range: readRangeSchema,
      },
      required: ['path'],
      additionalProperties: false,
    },
    verb: '读取',
    category: 'files',
    facet: '读写',
    summary: '读取文件',
    targetExtractor: (a) => (typeof a.path === 'string' ? a.path : null),
    permissionEffect: 'read',
    // 读操作互不干扰，可以并行；资源键使同一文件的读写不会进入同一批。
    parallelSafe: true,
    resourceKeys: (a) => (typeof a.path === 'string' ? [`file:${a.path}`] : []),
    async fn(args, ctx) {
      const parsed = parseReadRange(args)
      if ('status' in parsed) return parsed
      const selection = parsed.value
      const focus = selection.line as number | undefined
      const cloud = cloudTarget(ctx, args.path)
      if (cloud) return 'status' in cloud ? cloud : readCloudFile(ctx, cloud, selection)
      const abs = await resolveInWorkspace(rootsOf(ctx), String(args.path), { mustExist: true })
      const info = await fileInfo(abs)
      if (info.isDirectory()) {
        return { status: 'failure', message: `${args.path} 是目录，请用 list_dir` }
      }

      /*
       * 图片与 PDF 在二进制检测之前分派：它们开头的字节中有 NUL，放在按行读取之后会先被判定为
       * 二进制而拒绝。这两类各有上限。
       */
      const tree = treeFs.owns(abs)
      const audio = mimeOf(abs).startsWith('audio/')
      const region = regionArg(selection.region)
      if (typeof region === 'string') {
        return { status: 'failure', executed: false, message: region, errorKind: 'invalid_args' }
      }
      if (region && !isInlineImage(abs)) {
        return {
          status: 'failure',
          executed: false,
          message: `region 只对图片有效，${displayPath(ctx.workspaceRoot, abs)} 不是图片`,
          errorKind: 'invalid_args',
        }
      }
      if (isInlineImage(abs)) {
        /*
         * 当前模型不接受图片：在读取字节之前即拒绝，并完整说明原因。
         *
         * 判据只接受 `false`（约定见 `ai` 的 `ModelSpec.vision`）。此处拒绝的操作
         * 重试必然失败，因此消息中必须给出下一步操作：只说明
         * 「读取失败」时，模型只能原样再读取一次，而每次都会失败。
         */
        if (ctx.vision === false) {
          return {
            status: 'failure',
            message:
              `当前模型不接受图片输入，${displayPath(ctx.workspaceRoot, abs)} 无法读取内容。` +
              `不要再读取该文件：更换支持图片的模型，或请用户描述图片内容。`,
          }
        }
        if (ctx.imagesRejected) {
          return {
            status: 'failure',
            message: `本轮含图请求被拒绝，${displayPath(ctx.workspaceRoot, abs)} 未读取。下一轮可重新读取。`,
          }
        }
        if (info.size > MAX_IMAGE_BYTES) {
          return {
            status: 'failure',
            message: `图片过大（${Math.round(info.size / 1024 / 1024)} MB），上限 10 MB`,
          }
        }
        /*
         * 记录一次读取，且只在图像确实返回时记录。图片不经过下方文本分支的 `readHashes(...).set`，
         * 此处不记录时，模型读取图片后对同一路径执行 `write_file` 会被拒绝为「尚未读取」，
         * 按提示重新读取后仍被拒绝，该提示即为错误陈述。
         *
         * 按 `decodeText` 解码后再计算哈希，不按原始字节计算。判据是与校验方计算的值是否相同：
         * `write_file` 一侧按 `decodeText` 解码。对二进制而言该解码有损，但它是确定性的，两侧计算结果一致即可。
         */
        const raw = tree
          ? await treeFs.read(abs, 0, MAX_IMAGE_BYTES + 1)
          : new Uint8Array(await readFile(abs))
        if (tree && raw.length > MAX_IMAGE_BYTES) {
          return { status: 'failure', message: '图片过大，上限 10 MB' }
        }
        const shown = displayPath(ctx.workspaceRoot, abs)
        if (!(await imageDecodable(raw))) {
          return {
            status: 'failure',
            errorKind: 'invalid_image',
            message: `${shown} 图片不完整或无法解码，未发送。请检查文件是否已写完。`,
          }
        }
        /*
         * 超出上限时才缩放，在上限内原样通过，不要读取图像后无条件重编码：
         * 一张 1440×900 的网页截图重编码后体积增大到 2.4 倍（实测，见 `image.ts`）。
         */
        if (region) {
          let zoom: ZoomedImage
          try {
            zoom = await zoomImage(raw, region)
          } catch {
            return { status: 'failure', message: `${shown} 无法解码，不能截取局部` }
          }
          const { box, source, size } = zoom
          readHashes(ctx).set(abs, hash(decodeText(raw).text))
          chargeImage(ctx, size)
          return {
            status: 'success',
            message:
              `读取 ${shown} 的局部（原图 ${source.width}×${source.height}，` +
              `截取 x ${box.x}–${box.x + box.width}、y ${box.y}–${box.y + box.height}，` +
              `${zoom.scale > 1.01 ? `放大 ${zoom.scale.toFixed(1)} 倍` : zoom.scale < 0.99 ? `缩小到 ${zoom.scale.toFixed(2)} 倍` : '原尺寸'}发送为 ${size.width}×${size.height}）`,
            data: {
              images: [{ data: Buffer.from(zoom.bytes).toString('base64'), mime: zoom.mime }],
            },
          }
        }
        const fit = await shrinkImage(raw, mimeOf(abs))
        readHashes(ctx).set(abs, hash(decodeText(raw).text))
        const shrunk = { data: Buffer.from(fit.bytes).toString('base64'), mime: fit.mime }
        chargeImage(ctx, imageSizeOf(fit.bytes))
        return {
          status: 'success',
          message: `读取 ${shown}（图片${downscaleNote(imageSizeOf(raw), imageSizeOf(fit.bytes))}）`,
          /*
           * 字节在读取时固定保存，不返回路径。
           *
           * 一次读取是一次观察，观察结果应保留在执行记录中，与本工具读取
           * 文本、`run_command` 保留 stdout 相同。
           *
           * 返回路径时，记录中保存的是查看位置而不是观察到的内容，而该位置的内容
           * 会变化：模型修改页面后重新截图覆盖同名文件（对比修改前后的
           * 常规操作），历史中的原图像无法再取回。捕获必须发生在观察时，
           * 事后无法补救。
           *
           * 附件不经过此处，由 `runtime` 的 `withAttachments` 在每次发送前按路径编码：
           * 附件是用户自己的文件，无需复制。判据是这是一次观察还是一个引用。
           */
          data: { images: [shrunk] },
        }
      }

      if (isInlineVideo(abs) || audio) {
        const read = (source: string) => readMedia(ctx, abs, info, selection, source)
        return tree ? treeFs.withFile(abs, read) : read(abs)
      }

      let pdf: string | null = null
      if (abs.toLowerCase().endsWith('.pdf')) {
        if (info.size > MAX_PDF_BYTES) {
          return {
            status: 'failure',
            message: `PDF 过大（${Math.round(info.size / 1024 / 1024)} MB），上限 20 MB`,
          }
        }
        const raw = tree ? await treeFs.read(abs, 0, MAX_PDF_BYTES + 1) : undefined
        if (raw && raw.length > MAX_PDF_BYTES) {
          return { status: 'failure', message: 'PDF 过大，上限 20 MB' }
        }
        const stamp = raw ? hash(raw) : `${Math.trunc(info.mtimeMs)}:${info.size}`
        pdf = await pdfText(ctx, abs, stamp, raw).catch(() => null)
        if (pdf === null) {
          return { status: 'failure', message: `${args.path} 解析失败，可能不是有效的 PDF` }
        }
        // 没有文字层（扫描件、纯图片页）时返回空正文会被理解为该 PDF 没有内容。
        // 下一步只指向本轮实际可用的能力：office 未启用或模型不接受图片时，指向它必然导致一次失败的调用。
        if (!pdf.trim()) {
          return {
            status: 'failure',
            message:
              ctx.port(OfficePort)?.enabled() === true && ctx.vision !== false
                ? `${args.path} 没有文字层（扫描件或纯图片页），read_file 无法读取内容。用 view_office 按页查看。`
                : `${args.path} 没有文字层（扫描件或纯图片页），read_file 无法读取内容，当前也没有查看 PDF 页面的工具。`,
          }
        }
      }

      // 无法解析为整数时在此处终止。`Math.max` 是下界钳位（`offset: 0` 取 1），无法拦截 NaN：
      // `Math.max(1, NaN)` 仍为 NaN，继续执行会得到一次「成功读取 0 行」。
      const rawOffset = intArg(selection.offset, 1)
      const rawLimit = intArg(selection.limit, Number.MAX_SAFE_INTEGER)
      if (rawOffset === null || rawLimit === null) {
        const bad = rawOffset === null ? 'offset' : 'limit'
        return {
          status: 'failure',
          message: badIntMessage(bad, selection[bad]),
          errorKind: 'invalid_args',
        }
      }
      const locations =
        pdf === null && focus == null && selection.offset == null && selection.limit == null
          ? previousSearchLines(ctx, abs, info)
          : []
      if (locations.length > 1) {
        const fit = fitBudget(
          ctx,
          locations.map((r) => `${r.line}:${r.text}`),
        )
        return {
          status: 'success',
          message: `${args.path}：上一批检索有 ${locations.length} 个并列位置，尚未读取正文；用 range.line 核对所需位置，或指定 range.offset 和 range.limit。`,
          data: {
            matches: fit.items,
            total: locations.length,
            truncated: fit.trimmed,
            preview: true,
          },
        }
      }
      let anchor = locations[0]
      let offset = focus ?? anchor?.line ?? Math.max(1, rawOffset)
      const limit = Math.max(1, rawLimit)

      // 只保留本轮额度能容纳的行：保留量取余量折算为字节后的上界，计量后不超额度的前缀必然在其范围内。
      const cap = deliveryCap(ctx)
      const defaultPage = focus == null && selection.offset == null && selection.limit == null
      const defaultInlineCap = defaultPage || focus != null ? firstPageCap(ctx) : cap
      const keepBytes = Math.max(MIN_DELIVERY_BYTES, tokensToMaxBytes(defaultInlineCap))
      const scanRange = async (file: string) => {
        const invalid = { found: false }
        const result = await scanLines(
          pdf === null ? decodeFile(file, invalid) : oneChunk(pdf),
          offset,
          limit,
          keepBytes,
        )
        const charset = localCharset()
        if (result !== 'binary' && invalid.found && charset !== 'utf-8') {
          const again = await scanLines(
            decodeCodePage(file, charset),
            offset,
            limit,
            keepBytes,
          ).catch(() => null)
          if (again !== null && again !== 'binary')
            return { scan: again, encodingNote: `，${charset} 编码` }
        }
        return { scan: result, encodingNote: '' } as const
      }
      const readRange = () =>
        pdf === null && tree ? treeFs.withFile(abs, scanRange) : scanRange(abs)
      let { scan, encodingNote } = await readRange()
      // 在搜索与读取之间变化的文件不能继续沿用已经失效的位置。
      if (anchor && (scan === 'binary' || scan.lines[0]?.trim() !== anchor.text)) {
        anchor = undefined
        offset = 1
        ;({ scan, encodingNote } = await readRange())
      }
      if (scan === 'binary') return notText(String(args.path), ctx.port(OfficePort) !== null)
      if (focus != null && focus > scan.total)
        return {
          status: 'failure',
          errorKind: 'invalid_args',
          message: `第 ${focus} 行超出文件范围（共 ${scan.total} 行），请重新检索。`,
        }
      const focusLine = focus ?? anchor?.line
      const slice =
        focusLine != null ? scan.lines.slice(0, focusLength(abs, scan.lines, !!anchor)) : scan.lines
      const totalLines = scan.total
      const shown = displayPath(ctx.workspaceRoot, abs)
      const secrets = ctx.secrets ?? EMPTY_SECRETS

      /*
       * 全文的估算 token 数（`readTokens`，以本次保留的行为样本）。只写入没有整份返回的结果，
       * 模型据此与上下文剩余空间比较，决定分段读取、检索或委派；字符构成不均时偏差随之增大，因此表述为「约」。
       * 只在需要时计算一次，二分查找中的各次结果使用同一个值。
       */
      let fileTokens: number | null = null
      const sizeNote = (): string => {
        fileTokens ??= readTokens(slice, scan.bytes, totalLines, ctx.density)
        return fileTokens > 0 ? `，全文${approxTokens(fileTokens)}` : ''
      }

      /*
       * 由所请求范围的前 n 行组成的结果。
       *
       * 正文经过脱敏处理。该路径不接入凭证保护时，`read_file` 会把磁盘上的字节直接交给模型：
       * 工作区中的 `.env`、误提交的私钥、`config/*.local.json` 中的 token，读取一次即进入上下文
       * 并随下一次请求发送给 provider，且无法撤回。模型无法取得 `cat .env` 的输出，却能经由 `read_file`
       * 取得时，拦截即失效。脱敏只作用于交给模型的文本，磁盘上的文件不做任何修改；
       * 文件版本按磁盘原文计算。
       */
      const firstLines = (
        n: number,
        opening = false,
      ): { message: string; data: Record<string, unknown> } => {
        const numbered = slice
          .slice(0, n)
          .map((l, i) => `${offset + i}\t${l}`)
          .join('\n')
        const end = offset - 1 + n
        const complete = n === slice.length && (scan.complete || slice.length < scan.lines.length)
        const range = complete
          ? end < totalLines
            ? '指定范围已完整返回'
            : ''
          : opening
            ? '先返回开头部分'
            : '超出上下文剩余空间'
        return {
          message: `读取 ${shown}${encodingNote}${anchor ? `；按上一批检索定位返回第 ${offset}–${end} 行，从头读取请指定 range.offset=1` : focus != null ? `；定位第 ${focus} 行，本段返回 ${offset}–${end} 行` : ''}${range ? `；${range}${sizeNote()}` : ''}`,
          data: {
            content: redactSecrets(numbered, secrets),
            startLine: offset,
            ...(focusLine != null ? { focusLine } : {}),
            endLine: end,
            totalLines,
            truncated: !complete,
            ...(end < totalLines ? { nextOffset: end + 1 } : {}),
          },
        }
      }

      // 哈希按磁盘原文计算：它表示磁盘上的当前内容；改用归一后的文本时，
      // 无法检测到文件行尾被他人修改。只有交给模型的正文经过归一。
      // 只有返回正文的读取才能登记版本。
      const markRead = () => readHashes(ctx).set(abs, scan.digest)

      /*
       * 投递：所请求的范围能够整份容纳时整份返回；否则返回可容纳的最长行前缀与下一行的 offset，
       * 不拒绝。拒绝的回合不产出正文，模型只能按建议再读取一次。
       * 未指定 offset 与 limit 时前缀不超过 `firstPageCap`：这一段不记为触及上限，不触发收纳，留在上下文中；
       * 指定其中任一项时按 `deliveryCap` 读满。
       *
       * 行数用二分法按实际结果计量，不要按平均行长估算：行长不均时估算出的行数会超出额度。
       */
      const opening = defaultInlineCap < cap
      const whole = firstLines(slice.length, opening)
      // 在原分页范围内预览，不把省出的空间重新填入更多行。显式行段仍走原文读取路径。
      const mayPreview = defaultPage && abs.toLowerCase().endsWith('.json')
      const preview = (part: ReturnType<typeof firstLines>): ToolOutcome | null => {
        const original = String(part.data.content)
        const content = previewJsonLines(original)
        if (content === original) return null
        const result = {
          status: 'success' as const,
          message: `读取 ${shown}${encodingNote}（JSON 预览${sizeNote()}；长字符串未展开，用 range.offset 指定该行、range.limit=1 读取原文）`,
          data: { ...part.data, content, truncated: true, preview: true },
        }
        const tokens = outcomeTokens(result, ctx.density)
        if (tokens > defaultInlineCap || tokens >= outcomeTokens(part, ctx.density)) return null
        recordBatchSpent(ctx, tokens)
        // 预览不登记原文哈希，不能据此覆盖未读取的正文。
        return result
      }
      // 余量连一段都无法容纳时仍返回 `MIN_DELIVERY_BYTES` 以内的整行，不报告失败。
      const fits = (n: number) => {
        const part = firstLines(n, opening)
        return (
          outcomeTokens(part, ctx.density) <= defaultInlineCap ||
          (!opening && Buffer.byteLength(String(part.data.content)) <= MIN_DELIVERY_BYTES)
        )
      }
      if (fits(slice.length)) {
        const compact = !scan.complete && mayPreview && preview(whole)
        if (compact) return compact
        const tokens = outcomeTokens(whole, ctx.density)
        if (opening || (scan.complete && tokens <= cap)) recordBatchSpent(ctx, tokens)
        else recordCappedSpent(ctx, tokens)
        markRead()
        return { status: 'success', ...whole }
      }
      let fit = 0
      let over = slice.length
      while (over - fit > 1) {
        const mid = (fit + over) >> 1
        if (fits(mid)) fit = mid
        else over = mid
      }
      if (fit > 0) {
        const part = firstLines(fit, opening)
        if (mayPreview) {
          const compact = preview(part)
          if (compact) return compact
          // 原分页可能恰好停在第一个长字段之前；此时也要给出该字段的原文位置。
          if (slice[fit] && slice[fit]!.length >= 1024) {
            const next = preview(firstLines(fit + 1, opening))
            if (next) return next
          }
        }
        if (opening) recordBatchSpent(ctx, outcomeTokens(part, ctx.density))
        else recordCappedSpent(ctx, outcomeTokens(part, ctx.density))
        markRead()
        return { status: 'success', ...part }
      }

      if (mayPreview) {
        const compact = preview(firstLines(1, opening))
        if (compact) return compact
      }
      // 第一行即超出额度：行偏移无法定位到行中间，因此把该行保存一次，按字节续读。
      const line = redactSecrets(slice[0] ?? '', secrets)
      const message = `读取 ${shown} 第 ${offset} 行（共 ${totalLines} 行）`
      const nextLine = offset < totalLines ? offset + 1 : null
      const more = nextLine === null ? {} : { nextOffset: nextLine }
      const result = deliverReadable(ctx, {
        toolName: 'read_file',
        sourceType: 'file:line',
        ...(opening ? { defaultInlineCap } : {}),
        whole: {
          message,
          data: {
            content: `${offset}\t${line}`,
            startLine: offset,
            endLine: offset,
            totalLines,
            truncated: true,
            ...more,
          },
        },
        body: line,
        partial: (head, note) => ({
          message: `${message}，该行只投递了开头部分${nextLine === null ? '' : `，下一行从 range.offset=${nextLine} 用 read_file 读取`}。${note}`,
          data: {
            content: `${offset}\t${head}`,
            startLine: offset,
            endLine: offset,
            totalLines,
            truncated: true,
            ...more,
          },
        }),
      })
      if (result.status === 'success') markRead()
      return result
    },
  },
  readRangeSubject,
)

/** 没有配置任何 secret 时使用的空集合。按格式脱敏与它无关，照常生效。 */
const EMPTY_SECRETS = { values: [] }

export const writeFileTool: ToolSpec = withSubject(
  {
    name: 'write_file',
    description:
      '写入整个文件，必须用 mode 明确区分新建与覆盖修改。' +
      'create 只新建，不覆盖已有文件；重名时自动追加 -2、-3 等后缀，写入未占用的名称，无需重新生成，后续操作使用回执中的实际 path。' +
      '用户明确要求必须使用原文件名时传 on_conflict=error，重名即失败、不写入。' +
      'overwrite 仅覆盖本会话已读取或创建且版本未变的文件；局部修改用 edit_file。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区相对路径' },
        mode: {
          type: 'string',
          enum: ['create', 'overwrite'],
          description: 'create 新建独立文件；overwrite 覆盖已有文件。',
        },
        on_conflict: {
          type: 'string',
          enum: ['error', 'rename'],
          description:
            '新建重名时的处理，默认 rename：自动追加 -2、-3 等后缀。error：重名即失败，用于用户明确要求必须使用原文件名的情况。覆盖修改不能使用 rename。',
        },
        content: { type: 'string', description: '文件完整内容' },
      },
      required: ['path', 'mode', 'content'],
      additionalProperties: false,
    },
    verb: (args) => (args.mode === 'overwrite' ? '覆盖' : '创建'),
    category: 'files',
    facet: '读写',
    summary: '写入整个文件',
    targetExtractor: (a) => (typeof a.path === 'string' ? a.path : null),
    permissionEffect: 'write',
    async fn(args, ctx) {
      const mode = args.mode
      const conflict = args.on_conflict ?? (mode === 'create' ? 'rename' : 'error')
      if (
        (mode !== 'create' && mode !== 'overwrite') ||
        (conflict !== 'error' && conflict !== 'rename') ||
        (mode === 'overwrite' && conflict === 'rename')
      ) {
        return {
          status: 'failure',
          executed: false,
          message:
            'mode 必须为 create 或 overwrite；on_conflict 必须为 error 或 rename，rename 仅用于新建文件。',
          errorKind: 'invalid_tool_arguments',
        }
      }
      return writeWholeFile(ctx, String(args.path), String(args.content), mode, conflict)
    },
  },
  writtenPathSubject,
)

/**
 * 整份写入一个文件。`write_file` 与 `run_command` 的 `files` 都经由本函数写入：路径判定（根目录、受保护目录、凭证文件）、
 * 覆盖前的读取校验、重名处理、读取记录与变更明细只有这一份实现。
 *
 * `conflict` 为 `overwrite` 时，新建遇到已存在的路径即按覆盖修改执行，校验与 `mode: 'overwrite'` 相同。
 * 路径越界等判定以带 `errorKind` 的异常抛出，与其他文件工具相同。
 */
export async function writeWholeFile(
  ctx: ToolContext,
  requested: string,
  content: string,
  mode: 'create' | 'overwrite',
  conflict: 'error' | 'rename' | 'overwrite',
): Promise<ToolOutcome> {
  const cloud = cloudTarget(ctx, requested)
  if (cloud) return 'status' in cloud ? cloud : cloudReadOnly(cloud)
  let abs = ''
  /** 已独占创建；为 false 时按覆盖修改执行。 */
  let created = false
  /** 原名已被占用，已改用带后缀的名称。 */
  let renamed = false
  if (mode === 'create') {
    const { dir, name, ext } = parse(requested)
    for (let suffix = 1; ; suffix++) {
      ctx.signal.throwIfAborted()
      const candidate = suffix === 1 ? requested : join(dir, `${name}-${suffix}${ext}`)
      abs = await resolveWritablePath(rootsOf(ctx), candidate, { followFinalSymlink: false })
      const tree = treeFs.owns(abs)
      if (tree) {
        if (abs === resolve(ctx.workspaceRoot))
          return { status: 'failure', message: '不能覆盖项目根目录' }
        await treeFs.mkdir(dirname(abs), true)
      } else await mkdir(dirname(abs), { recursive: true })
      // 悬空符号链接同样占用名称，不能只依赖 wx 对目标存在性的检查。
      const occupied =
        !tree &&
        (await lstat(abs).then(
          () => true,
          (err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT') return false
            throw err
          },
        ))
      if (!occupied) {
        try {
          // 独占创建（`wx`）处理检查名称之后被其他创建者占用的情况；内容在本次调用内复用。
          if (tree) {
            await withFileLocks([abs], async () => {
              ctx.signal.throwIfAborted()
              await treeFs.write(abs, content)
            })
          } else if (platform() === 'android') {
            // 新文件的内容和目录项都同步后才可向远端报告创建成功。
            const file = await open(abs, 'wx')
            try {
              await file.writeFile(content, 'utf8')
              await file.sync()
            } finally {
              await file.close()
            }
            await syncAndroidPath(dirname(abs))
          } else await writeFile(abs, content, { encoding: 'utf8', flag: 'wx' })
          created = true
          renamed = suffix > 1
          break
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      if (conflict === 'rename') continue
      if (conflict === 'overwrite') break
      const parent = await resolveWritablePath(rootsOf(ctx), dirname(requested))
      return {
        status: 'failure',
        executed: false,
        message:
          `${requested} 已存在，新建不会覆盖。先 list_dir ${JSON.stringify({ path: displayPath(ctx.workspaceRoot, parent) })} ` +
          '核对目录中的文件名，再选择未占用的路径；若必须使用该名称，请先确认已有文件应如何处理。',
        errorKind: 'file_exists',
      }
    }
  }
  if (!created) return modifyExisting(ctx, requested, content)
  readHashes(ctx).set(abs, hash(content))
  const change: FileChange = {
    path: displayPath(ctx.workspaceRoot, abs),
    changeType: 'created',
    ...countDiff('', toLf(content)),
  }
  return {
    status: 'success',
    message:
      (renamed ? `${requested} 已存在，已创建 ${change.path}` : `创建 ${change.path}`) +
      (await canvasNote(ctx, change.path)),
    data: { path: change.path },
    fileChanges: [change],
  }
}

/**
 * 写入 .md / .txt 之后，引用它的画布卡片与其中已不成立的引用（文本卡引用，见画布工具说明），每项一行。
 * 改动会进入这些卡下次发送的提示词；标题改名或删除使引用失效时在此当场指出，不等到运行时才发现。
 */
async function canvasNote(ctx: ToolContext, path: string): Promise<string> {
  const canvas = ctx.port(CanvasPort)
  if (!canvas || !/\.(md|txt)$/i.test(path)) return ''
  const lines = await canvas.textReferences(path).catch(() => [])
  return lines.length ? `\n${lines.join('\n')}` : ''
}

/** 安卓私有目录中的文件或目录项提交后，同步至设备存储。 */
export async function syncAndroidPath(path: string): Promise<void> {
  if (platform() !== 'android') return
  const file = await open(path, 'r')
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

export const editFileTool: ToolSpec = {
  name: 'edit_file',
  description:
    '按顺序替换文件中的原文。同一文件的多处修改合并到一次调用的 edits 中。' +
    '局部替换时，已有准确原文即可直接修改，无须重复读取。old_string 须包含足以唯一定位的上下文。' +
    '每项以此前各项替换后的正文为准，未匹配或匹配多处时仅跳过该项。只重新提交未写入的项。' +
    '仅在需要替换全部匹配项时使用 replace_all=true，须先通过 read_file 核对文件版本。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '工作区相对路径' },
      edits: {
        type: 'array',
        description: '按顺序执行的替换',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string', description: '要被替换的原文，需含足够上下文以保证唯一' },
            new_string: {
              type: 'string',
              description: '替换后的文本，必须显式提供；空字符串表示删除命中的原文',
            },
            replace_all: { type: 'boolean', description: '为 true 时替换全部出现处' },
          },
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    required: ['path', 'edits'],
    additionalProperties: false,
  },
  verb: '修改',
  category: 'files',
  facet: '读写',
  summary: '按精确字符串替换修改一个文件',
  targetExtractor: (a) => (typeof a.path === 'string' ? a.path : null),
  permissionEffect: 'write',
  async fn(args, ctx) {
    const cloud = cloudTarget(ctx, args.path)
    if (cloud) return 'status' in cloud ? cloud : cloudReadOnly(cloud)
    const edits = Array.isArray(args.edits) ? (args.edits as Record<string, unknown>[]) : []
    if (edits.length === 0) {
      return { status: 'failure', message: 'edits 不能为空', errorKind: 'invalid_tool_arguments' }
    }
    return modifyExisting(ctx, String(args.path), edits)
  },
}

/** 同一宿主内的文件修改按真实路径串行执行。整份覆盖和全部替换共用会话版本校验。 */
async function modifyExisting(
  ctx: ToolContext,
  requested: string,
  update: string | Record<string, unknown>[],
): Promise<ToolOutcome> {
  const abs = await resolveWritablePath(rootsOf(ctx), requested, { mustExist: true })
  return withFileLocks([abs], async (): Promise<ToolOutcome> => {
    ctx.signal.throwIfAborted()
    const tree = treeFs.owns(abs)
    const source = tree ? await treeFs.read(abs) : await readFile(abs)
    const { text: current, codec } = decodeText(source)
    const reads = readHashes(ctx)
    const seen = reads.get(abs)
    const versionError =
      seen === null
        ? '本会话尚未登记文件版本，请使用 read_file 读取文件。'
        : seen !== hash(current)
          ? '文件内容已发生变化，请使用 read_file 重新读取并核对。'
          : null
    if (typeof update === 'string' && versionError) {
      return {
        status: 'failure',
        executed: false,
        errorKind: 'stale_write',
        message: `${requested} 本次未写入：${versionError}`,
      }
    }
    if (!codec && typeof update !== 'string') {
      return {
        status: 'failure',
        message: undecodableMessage(requested),
        errorKind: 'unsupported_encoding',
      }
    }
    const prepared =
      typeof update === 'string'
        ? { next: fromLf(update, dominantEol(current)), skipped: [] }
        : applyEdits(current, update, versionError)
    const { next, skipped } = prepared
    const notes = skipped.map((s) => `第 ${s.index + 1} 项未写入：${s.message}`)
    const first = skipped[0]
    if (first && skipped.length === update.length) {
      return { status: 'failure', message: notes.join('\n'), errorKind: first.errorKind }
    }
    // 仅整份覆盖可将无法无损解码的文件改写为 UTF-8。
    const encoding = codec ?? UTF8
    const encoded = encoding.encode(next)
    if (!(encoded instanceof Uint8Array)) {
      return {
        status: 'failure',
        message: unencodableMessage(requested, encoding.charset, encoded.unencodable),
        errorKind: 'unencodable_text',
      }
    }
    // 外部程序不受进程内锁约束，提交前核对实际字节。宿主在原文件描述符上校验字节摘要。
    const stale = (): ToolOutcome => ({
      status: 'failure',
      executed: false,
      errorKind: 'stale_write',
      message: `${requested} 在写入前发生变化，本次未写入。请使用 read_file 重新核对相关内容。`,
    })
    if (tree) {
      ctx.signal.throwIfAborted()
      try {
        await treeFs.write(abs, encoded, hash(source))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESTALE') return stale()
        throw err
      }
    } else {
      // r+ 不会重建已删除的文件。
      const file = await open(abs, 'r+')
      try {
        if (!source.equals(await file.readFile())) return stale()
        ctx.signal.throwIfAborted()
        for (let offset = 0; offset < encoded.length; ) {
          const { bytesWritten } = await file.write(
            encoded,
            offset,
            encoded.length - offset,
            offset,
          )
          if (!bytesWritten) throw new Error(`无法继续写入 ${requested}`)
          offset += bytesWritten
        }
        await file.truncate(encoded.length)
        if (platform() === 'android') await file.sync()
      } finally {
        await file.close()
      }
    }
    // 局部匹配不能证明会话已读取其余内容，只有已核对的版本可随写入更新。
    if (!versionError) reads.set(abs, hash(next))
    const change: FileChange = {
      path: displayPath(ctx.workspaceRoot, abs),
      changeType: 'modified',
      ...countDiff(toLf(current), toLf(next)),
    }
    const note = await canvasNote(ctx, change.path)
    if (typeof update === 'string') {
      return {
        status: 'success',
        message: `写入 ${change.path}${note}`,
        data: { path: change.path },
        fileChanges: [change],
      }
    }
    if (first) {
      const written = update.flatMap((_, i) => (skipped.some((s) => s.index === i) ? [] : [i + 1]))
      const message = `编辑 ${change.path}：已写入第 ${written.join('、')} 项，共 ${update.length} 项${note}`
      return {
        status: 'failure',
        message: [message, ...notes].join('\n'),
        errorKind: first.errorKind,
        fileChanges: [change],
      }
    }
    return {
      status: 'success',
      message: `编辑 ${change.path}（${update.length}/${update.length} 项已写入）${note}`,
      fileChanges: [change],
    }
  })
}

function applyEdits(
  current: string,
  edits: Record<string, unknown>[],
  versionError: string | null,
) {
  /*
   * 定位时不区分行尾，在原文上执行。
   *
   * 模型看到的正文经过归一（`read_file` 返回时去除了 CR），它复述的
   * `old_string` 必然是 LF；而 CRLF 文件中各行之间是 `\r\n`。用原串精确匹配时，
   * 跨行的 old_string 在 CRLF 文件上始终无法匹配，而目标仓库的行尾不受本仓库控制。
   *
   * 只替换命中的片段，其余字节原样保留：混合行尾的文件不会因一次单行编辑
   * 被整份重写。
   *
   * 定位时同样不区分直双引号与弯双引号，替换文本按命中原文的引号写法改写（`files/quotes.ts`）。
   *
   * 各项逐一生效，未命中的项跳过。不要改为整组不写入：一项未命中即须重发全部项。
   */
  const eol = dominantEol(current)
  let next = current
  const skipped: {
    index: number
    message: string
    errorKind: 'no_match' | 'ambiguous_match' | 'invalid_tool_arguments' | 'stale_write'
  }[] = []
  edits.forEach((edit, index) => {
    const oldStr = edit?.old_string
    const newStr = edit?.new_string
    if (typeof oldStr !== 'string' || oldStr.length === 0 || typeof newStr !== 'string') {
      skipped.push({
        index,
        message:
          typeof oldStr !== 'string' || oldStr.length === 0
            ? '必须提供非空字符串 old_string'
            : '必须提供字符串 new_string；删除原文时请显式传入空字符串',
        errorKind: 'invalid_tool_arguments',
      })
      return
    }
    const replaceAll = edit.replace_all === true
    if (replaceAll && versionError) {
      skipped.push({ index, message: versionError, errorKind: 'stale_write' })
      return
    }
    const pattern = new RegExp(quoteInsensitive(eolInsensitivePattern(oldStr)), 'g')
    const hits: { at: number; text: string }[] = []
    let count = 0
    for (let m = pattern.exec(next); m; m = pattern.exec(next)) {
      count++
      if (replaceAll || count === 1) hits.push({ at: m.index, text: m[0] })
      // 局部定位须计入重叠命中；行首的 CRLF 只算一个换行。
      if (!replaceAll) pattern.lastIndex = m.index + (m[0].startsWith('\r\n') ? 2 : 1)
    }
    if (hits.length === 0) {
      skipped.push({
        index,
        message: `未找到待替换的原文，请重新读取相关内容后修改${mismatchAt(next, oldStr)}。`,
        errorKind: 'no_match',
      })
      return
    }
    if (count > 1 && !replaceAll) {
      skipped.push({
        index,
        message: `待替换的原文匹配 ${count} 处，请补充上下文以明确修改位置。`,
        errorKind: 'ambiguous_match',
      })
      return
    }
    // 替换片段按文件的主导行尾编码。从后向前拼接：从前向后拼接时，前一次替换会使后续下标全部偏移。
    const replacement = fromLf(newStr, eol)
    for (let i = (replaceAll ? hits.length : 1) - 1; i >= 0; i--) {
      const hit = hits[i]
      if (!hit) continue
      next =
        next.slice(0, hit.at) +
        matchQuoteStyle(replacement, oldStr, hit.text) +
        next.slice(hit.at + hit.text.length)
    }
  })

  return { next, skipped }
}

export const listDirTool: ToolSpec = {
  name: 'list_dir',
  description:
    '列出一个目录下的条目。默认跳过 node_modules/.git/dist 等噪声目录。' +
    '用于了解项目结构；查找具体文件用 glob，查找文件内容用 grep。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '工作区相对路径，默认为工作区根' },
    },
    additionalProperties: false,
  },
  verb: '列出',
  category: 'files',
  facet: '检索',
  summary: '列出一个目录下的条目',
  targetExtractor: (a) => (typeof a.path === 'string' ? a.path : '.'),
  permissionEffect: 'read',
  parallelSafe: true,
  async fn(args, ctx) {
    const cloud = cloudTarget(ctx, args.path)
    if (cloud) return 'status' in cloud ? cloud : listCloudDir(cloud)
    const abs = await resolveInWorkspace(rootsOf(ctx), String(args.path ?? '.'), {
      mustExist: true,
    })
    // 一次 readdir 读取整个目录，无法中途停止；条数上限限制的是返回量，读取之后检查停止信号。
    const entries = await readEntries(abs)
    ctx.signal.throwIfAborted()
    const rows = entries
      .filter((e) => !(e.isDirectory() && IGNORED_DIRS.has(e.name)))
      .filter((e) => !e.name.startsWith('.') || e.name === '.env.example')
      .sort((a, b) =>
        a.isDirectory() === b.isDirectory()
          ? a.name.localeCompare(b.name)
          : a.isDirectory()
            ? -1
            : 1,
      )
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    const over = rows.length > SCAN_LIMITS.entries
    const fit = fitBudget(ctx, rows.slice(0, SCAN_LIMITS.entries))
    const truncated = over || fit.trimmed

    return {
      status: 'success',
      message:
        `${displayPath(ctx.workspaceRoot, abs)}：${rows.length} 项` +
        truncationNote(
          over ? 'limit' : null,
          fit.trimmed,
          SCAN_LIMITS.entries,
          '用 glob 按名称模式查找其余条目',
        ),
      data: { entries: fit.items, ...(truncated ? { truncated } : {}) },
    }
  },
}

/** 指出不一致位置所需的最短一致前缀；更短的前缀在文件中多处出现的可能大，给出的位置不可靠。 */
const MISMATCH_MIN_PREFIX = 10

/**
 * old_string 未命中时，指出它与原文从哪里开始不一致。模型复述数百字的原文时常有一至两个字的出入，
 * 回执只写未找到时，它无从得知差异所在，会带着同一处出入重发。
 * 取 old_string 在文件中能找到的最长前缀；前缀过短或在文件中不止一处时不给出位置，返回空串。
 */
function mismatchAt(content: string, oldStr: string): string {
  // 比较时引号统一为直引号，与定位的规则一致；引号写法不同不是不一致之处。显示时取原文。
  const raw = toLf(content)
  const rawOld = toLf(oldStr)
  const text = straightQuotes(raw)
  const old = straightQuotes(rawOld)
  let lo = 0
  let hi = old.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (text.includes(old.slice(0, mid))) lo = mid
    else hi = mid - 1
  }
  const prefix = old.slice(0, lo)
  const at = text.indexOf(prefix)
  if (lo < MISMATCH_MIN_PREFIX || text.indexOf(prefix, at + 1) >= 0) return ''
  const line = text.slice(0, at + lo).split('\n').length
  const quote = (t: string) => JSON.stringify(t.slice(0, 24))
  return `。前 ${lo} 字与原文一致，第 ${line} 行此后的原文为 ${quote(raw.slice(at + lo))}，old_string 为 ${quote(rawOld.slice(lo))}`
}

/**
 * 单次比对的最大编辑距离。超过时按上限报告：差异达到该程度基本等同于整份替换。
 *
 * 复杂度为 O(D²)，实测 D=4000 约 55ms、D=10000 约 350ms，更大时达到分钟级：
 * 数万行的生成文件被整份覆盖时，不设上限会使本次工具调用长时间阻塞。
 * 不要在此处退回其他算法：同一字段混用两套统计口径，危害大于数值偏大。
 */
const MAX_EDIT = 4000

/**
 * 行级增删统计，供 UI 的「+x −y」展示。
 *
 * 必须按位置比较，不能按该行是否在旧文件中出现过比较。后者会把空行、`}`、
 * 注释框架行，以及旧文件中其他位置恰好存在相同内容的任何一行都计为未新增，整块移动更会
 * 直接计为 0：实测本仓库 128 个文件对少报 24.7%，其中三分之二是空行、括号和注释框架。
 *
 * 使用 Myers 贪心算法，只求编辑距离而不还原路径：D = 增 + 删，而增 − 删 = 新行数 − 旧行数，
 * 由两式解出两个数。先裁剪公共前后缀：实际改动裁剪后通常只剩数十行，这是该算法速度快的
 * 全部原因；不裁剪时每次编辑都按整个文件长度计算。
 */
function countDiff(before: string, after: string): { additions: number; deletions: number } {
  const a = before ? before.split('\n') : []
  const b = after ? after.split('\n') : []
  // 为空的一侧不进入循环：结果可直接得出，而 Myers 需要完整迭代一轮才收敛。
  if (a.length === 0) return { additions: b.length, deletions: 0 }
  if (b.length === 0) return { additions: 0, deletions: a.length }

  let lo = 0
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++
  let endA = a.length
  let endB = b.length
  while (endA > lo && endB > lo && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - lo
  const m = endB - lo
  if (n === 0) return { additions: m, deletions: 0 }
  if (m === 0) return { additions: 0, deletions: n }

  // v[k] = 对角线 k 上能到达的最远 x。max 是下标偏移，使 k 为负时下标仍在数组范围内。
  const max = n + m
  const v = new Int32Array(2 * max + 1)
  const limit = Math.min(max, MAX_EDIT)
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      // k = ±max 时这两个下标会超出数组范围，取 0 正是该情况所需的值（尚未前进过）。
      const down = v[k + 1 + max] ?? 0
      const right = v[k - 1 + max] ?? 0
      let x = k === -d || (k !== d && right < down) ? down : right + 1
      let y = x - k
      while (x < n && y < m && a[lo + x] === b[lo + y]) {
        x++
        y++
      }
      v[k + max] = x
      if (x >= n && y >= m) {
        const deletions = (d + n - m) / 2
        return { additions: d - deletions, deletions }
      }
    }
  }
  return { additions: m, deletions: n }
}
