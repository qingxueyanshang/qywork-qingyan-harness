/**
 * 文件浏览与预览。
 *
 * 支持所有格式的实现策略是分类而非穷举：把文件归入若干渲染族
 * （文本/图片/PDF/音视频/表格/Office/归档/二进制），每族一种渲染器，具体扩展名只影响
 * 语法高亮语言或 Office 格式的选择。插件可以注册新的族或覆盖某扩展名所属的族：扩展名表
 * 无法穷举所有格式，而族的数量是有限的。
 */

import { mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, sep } from 'node:path'
import type { CanvasPixels } from '@qywork/core'
import { openZip } from '@qywork/ooxml/zip'
import { IGNORED_DIRS, type TreeEntry, treeFs } from '@qywork/tools'
import { rangeResponse } from './http-util.ts'
import { mediaSizeOf } from './media-size.ts'

export type PreviewKind =
  | 'text'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'tabular'
  | 'office'
  | 'archive'
  | 'binary'

/** Office 文档的格式，决定界面使用哪一种渲染器。 */
export type OfficeFormat = 'xlsx' | 'pptx' | 'docx'

export interface FileNode {
  name: string
  path: string
  kind: 'file' | 'dir'
  size: number
  mtime: number
  /** 仅目录有；懒加载，未展开时为 undefined。 */
  children?: FileNode[]
}

export interface PreviewResult {
  path: string
  kind: PreviewKind
  mime: string
  size: number
  /** 源文件修改时间。PDF、图片与音视频的字节另行获取（`openRaw`），界面据此判断是否重新获取。 */
  mtime: number
  /** 仅文本族有。 */
  content?: string
  /** 语法高亮语言标识。 */
  language?: string
  /** 仅 Office 族有。 */
  office?: OfficeFormat
  /** 仅 ZIP 结构的归档有：成员路径，按中央目录顺序，目录以 `/` 结尾。 */
  entries?: string[]
  /** 仅图片有，且只在文件头可读时给出：原图的像素宽高。界面据此按显示尺寸取缩小的版本（`/api/files/raw` 的 `w`）。 */
  pixels?: CanvasPixels
  truncated: boolean
  /** 无法内联时给出的说明，UI 直接显示。 */
  note?: string
}

/** 文本预览上限。超过即截断：把 5MB 的日志载入浏览器会使标签页无响应。 */
const MAX_TEXT_BYTES = 512 * 1024

/**
 * 列出 ZIP 成员的文件大小上限。`openZip` 需要整个文件的字节，而预览在每次磁盘改动后重新获取，
 * 超过上限的归档每次都整份读入内存。
 */
const MAX_ZIP_BYTES = 100 * 1024 * 1024
/** 返回的成员数上限，超过即截断。 */
const MAX_ZIP_ENTRIES = 2000
/** ZIP 本地文件头签名 `PK\x03\x04`。 */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04]

const EXT_LANGUAGE: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.scala': 'scala',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.env': 'bash',
  '.dockerfile': 'dockerfile',
  '.lua': 'lua',
  '.r': 'r',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.erl': 'erlang',
  '.hs': 'haskell',
  '.zig': 'zig',
  '.proto': 'protobuf',
  '.graphql': 'graphql',
}

const EXT_KIND: Record<string, PreviewKind> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.jfif': 'image',
  '.pjpeg': 'image',
  '.pjp': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.bmp': 'image',
  '.ico': 'image',
  '.avif': 'image',
  '.apng': 'image',
  '.svg': 'image',
  '.pdf': 'pdf',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
  '.oga': 'audio',
  '.opus': 'audio',
  '.flac': 'audio',
  '.m4a': 'audio',
  '.aac': 'audio',
  '.mka': 'audio',
  '.mp4': 'video',
  '.m4v': 'video',
  '.3gp': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.mkv': 'video',
  '.csv': 'tabular',
  '.tsv': 'tabular',
  '.zip': 'archive',
  '.tar': 'archive',
  '.gz': 'archive',
  '.7z': 'archive',
  '.rar': 'archive',
  '.xz': 'archive',
  '.whl': 'archive',
  '.jar': 'archive',
}

/**
 * Office 族的扩展名与格式。带宏的文件与模板的内部结构与对应格式相同，按对应格式预览：
 * 预览只解析，不执行宏。格式指渲染器而不是文件结构：.xls、.doc、.ppt 由 Excel、Word、PPT 渲染器按内容（CFB 中的二进制格式）解析。
 * 新增格式时在此登记扩展名，并在界面为该格式增加渲染器。
 */
const EXT_OFFICE: Record<string, OfficeFormat> = {
  '.xls': 'xlsx',
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsx',
  '.xltx': 'xlsx',
  '.ppt': 'pptx',
  '.pptx': 'pptx',
  '.pptm': 'pptx',
  '.potx': 'pptx',
  '.doc': 'docx',
  '.docx': 'docx',
  '.docm': 'docx',
  '.dotx': 'docx',
}

/** 已登记的 Office 格式，供接口校验参数。 */
export const OFFICE_FORMATS: ReadonlySet<string> = new Set(Object.values(EXT_OFFICE))

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.apng': 'image/apng',
  // `<img>` 只按 `image/svg+xml` 渲染 SVG，以 `text/plain` 或 `application/octet-stream` 返回时加载失败。
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.srt': 'application/x-subrip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mka': 'audio/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.3gp': 'video/3gpp',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
}

export function classify(path: string): {
  kind: PreviewKind
  mime: string
  language?: string
  office?: OfficeFormat
} {
  const ext = extname(path).toLowerCase()
  const office = EXT_OFFICE[ext]
  const kind = office ? 'office' : (EXT_KIND[ext] ?? 'text')
  const mime = EXT_MIME[ext] ?? (kind === 'text' ? 'text/plain' : 'application/octet-stream')
  const language = EXT_LANGUAGE[ext]
  return { kind, mime, ...(language ? { language } : {}), ...(office ? { office } : {}) }
}

/**
 * 界面文件树。磁盘上存在的条目全部列出，不做任何过滤。
 *
 * 不跳过 `node_modules` / `.git` / 构建产物，也不跳过以点开头的条目。该树是用户
 * 的文件浏览器，回答的问题是「工作区中有什么」。按名称隐藏部分条目，
 * 在界面上等同于它们不存在，而 `preview` 仍可读取、模型仍可修改。
 *
 * 模型侧的 `list_dir` / `glob` / `grep` 仍按 `IGNORED_DIRS` 跳过噪音目录，
 * 原因是 token 预算，而不是「该目录不存在」。两侧不一致时只允许一个方向：
 * 界面比模型显示得多。反之（界面隐藏、模型列出），用户无法核对模型的陈述。
 *
 * 按 depth 懒加载展开，因此全部列出不等于一次遍历整棵树：`node_modules` 同样只在展开时
 * 读取下一层。
 *
 * 本文件的读写函数均接收调用方已按工作区边界解析过的绝对路径，另接收一份用于显示的
 * 相对路径。不要在此处用 `join(workspaceRoot, rel)` 重新拼接：边界判定针对的是解析结果，
 * 重新拼接得到的是另一个路径。节点路径由相对路径段拼接，不对解析结果取 `relative`，
 * 因为解析结果已解析软链接，工作区根本身是软链接或 junction 时两者不同根。
 */
export async function listTree(dir: string, relPath: string, depth: number): Promise<FileNode[]> {
  return walk(dir, relPath, depth)
}

/** 同批提交文件属性查询，避免逐项等待线程调度。子目录在本批完成后展开，并发量不随目录深度增长。 */
const TREE_STAT_BATCH = 128

/** 宿主一次枚举已包含属性，不逐项往返。拒绝无法按单一名称定位的条目，不能将其解释为相对路径。 */
async function entriesOf(dir: string): Promise<(TreeEntry | Pick<TreeEntry, 'name' | 'kind'>)[]> {
  if (treeFs.owns(dir)) {
    const entries = await treeFs.list(dir)
    const names = new Set<string>()
    for (const { name, kind, size, mtimeMs } of entries) {
      if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name))
        throw Object.assign(new Error('文件名无效'), { code: 'EINVAL' })
      if (
        (kind !== 'file' && kind !== 'dir') ||
        !Number.isSafeInteger(size) ||
        !Number.isFinite(mtimeMs)
      )
        throw Object.assign(new Error('缺少授权目录条目的属性'), { code: 'EIO' })
      if (names.has(name)) throw Object.assign(new Error('目录中存在同名条目'), { code: 'EEXIST' })
      names.add(name)
    }
    return entries
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.map(
    (e): Pick<TreeEntry, 'name' | 'kind'> => ({
      name: e.name,
      kind: e.isDirectory() ? 'dir' : 'file',
    }),
  )
}

function nodeOf(info: TreeEntry, path: string): FileNode {
  return {
    name: info.name,
    path: toPosix(path),
    kind: info.kind,
    size: info.size,
    mtime: info.mtimeMs,
  }
}

async function walk(dir: string, rel: string, depth: number): Promise<FileNode[]> {
  const entries = await entriesOf(dir)
  const out: FileNode[] = []

  for (let i = 0; i < entries.length; i += TREE_STAT_BATCH) {
    const batch = entries.slice(i, i + TREE_STAT_BATCH)
    const stats = await Promise.all(
      batch.map((e) => ('mtimeMs' in e ? e : stat(join(dir, e.name)).catch(() => null))),
    )
    for (const [j, e] of batch.entries()) {
      const info = stats[j]
      if (!info) continue
      const path = toPosix(join(rel, e.name))
      const node: FileNode = {
        name: e.name,
        path,
        kind: e.kind,
        size: info.size,
        mtime: info.mtimeMs,
      }
      if (e.kind === 'dir' && depth > 1) {
        node.children = await walk(join(dir, e.name), path, depth - 1)
      }
      out.push(node)
    }
  }

  // 目录在前，同类按名称排序，与资源管理器、编辑器的惯例一致。
  out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
  return out
}

/** 目标已存在。调用方须将其转换为 409：不覆盖是该接口的硬性约定。 */
export class EntryExistsError extends Error {
  constructor(readonly relPath: string) {
    super(`${relPath} 已存在`)
    this.name = 'EntryExistsError'
  }
}

/**
 * 新建文件或目录。创建空文件、空目录，不带模板。
 *
 * 先判定是否存在再写入：`mkdir` 的 `recursive` 对已存在的目录静默成功，依赖它判定
 * 会使「新建」与「未做任何操作」返回同一结果。文件分支另加 `wx`，
 * 拦截判定与写入之间被其他进程抢先创建的情形。
 *
 * 中间目录一并创建（`docs/a/b.md` 中的 `docs/a`）：这是用户在输入框中
 * 输入的路径，缺少中间目录即报错等于要求用户逐层创建。
 */
export async function createEntry(
  abs: string,
  relPath: string,
  kind: 'file' | 'dir',
): Promise<FileNode> {
  if (treeFs.owns(abs)) {
    await treeFs.mkdir(dirname(abs), true)
    if (kind === 'dir') await treeFs.mkdir(abs)
    else await treeFs.write(abs, '')
    return nodeOf(await treeFs.stat(abs), relPath)
  }
  const taken = await stat(abs).catch(() => null)
  if (taken) throw new EntryExistsError(relPath)

  if (kind === 'dir') await mkdir(abs, { recursive: true })
  else {
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, '', { flag: 'wx' })
  }

  const info = await stat(abs)
  return {
    name: basename(abs),
    path: toPosix(relPath),
    kind,
    size: info.size,
    mtime: info.mtimeMs,
  }
}

/**
 * 改名。只更改名称，不移动位置：目标始终是同一父目录下的另一个名称。
 *
 * 名称合法性由调用方预先判定（不能含分隔符、不能是 `.` / `..`）：那是入参校验，
 * 属于边界层。此处只处理「新名称已被占用」这一种情形，与 `createEntry` 规则相同。
 */
export async function renameEntry(abs: string, relPath: string, name: string): Promise<FileNode> {
  const nextRel = toPosix(join(dirname(relPath), name))
  const nextAbs = join(dirname(abs), name)
  if (treeFs.owns(abs)) {
    if (nextAbs !== abs) await treeFs.rename(abs, nextAbs)
    return nodeOf(await treeFs.stat(nextAbs), nextRel)
  }

  const taken = await stat(nextAbs).catch(() => null)
  // 改名前后可能指向同一目标：Windows 上不区分大小写，`a.ts` → `A.ts` 会被
  // 判定为「已存在」而拒绝，因此只有目标确实改变时才算冲突。
  if (taken && nextAbs !== abs) throw new EntryExistsError(nextRel)

  await rename(abs, nextAbs)
  const info = await stat(nextAbs)
  return {
    name,
    path: nextRel,
    kind: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    mtime: info.mtimeMs,
  }
}

/**
 * 删除。删除目录时一并删除其内容。
 *
 * `force: false` 是有意设置：不存在时必须抛出，使上层返回 404。`force: true` 会把
 * 「已删除」与「原本不存在」视为同一结果，而用户执行删除操作后需要确认是否已删除。
 */
export async function deleteEntry(abs: string): Promise<void> {
  if (treeFs.owns(abs)) return treeFs.remove(abs)
  await rm(abs, { recursive: true, force: false })
}

export interface FindHit {
  path: string
  kind: 'file' | 'dir'
}

/** 单次搜索最多返回的命中数与最多遍历的条目数。达到任一上限即视为截断。 */
const FIND_MAX_HITS = 300
const FIND_MAX_ENTRIES = 20_000

/**
 * 搜索时同时进行的 `readdir` 数。逐个等待时耗时由目录数决定：含二十万个条目的工作区在 Windows 上遍历一次约 10 秒，
 * 并发 32 时约 1.6 秒（2026-11-29 实测）。不设上限时同一层的数千个目录同时打开，可能超出进程的文件描述符上限，
 * 而读取失败的目录按空目录处理，其中的命中会被静默遗漏。
 */
const FIND_CONCURRENCY = 32

/**
 * 按名称查找文件。子串匹配，不区分大小写。
 *
 * 此处跳过 `IGNORED_DIRS`，与文件树不同，理由是搜索结果必须可用：文件树不过滤，
 * 因此工作区第一层即有 `node_modules`；按字典序遍历时预算会在依赖树中
 * 耗尽，用户搜索 `launch` 无法取得任何命中。界面必须说明该边界
 * （空结果所在行），否则空结果会被理解为文件不存在。
 *
 * 广度优先：浅层结果先返回。用户查找的文件通常位于前两至三层，而深层的同名文件
 * 排在前面会占满结果列表。同一层的目录按 `FIND_CONCURRENCY` 分批并发读取，条目仍按目录顺序处理，
 * 结果顺序与截断位置与逐个读取时相同。
 *
 * 只调用 `readdir` 不调用 `stat`：命中列表不显示大小与时间，为两万个条目各取一次元数据
 * 会额外耗费数百毫秒。
 *
 * 提供 `accept`（工作区相对路径 → 是否接受）时只返回其接受的文件、不返回目录；此时查询
 * 允许为空，返回其接受的全部文件，同样受两个上限约束。
 *
 * `skip` 是不进入的目录（工作区相对路径，斜杠分隔），目录本身仍可以是命中。
 */
export async function findByName(
  workspaceRoot: string,
  query: string,
  limits: { hits: number; entries: number } = { hits: FIND_MAX_HITS, entries: FIND_MAX_ENTRIES },
  accept?: (path: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): Promise<{ matches: FindHit[]; truncated: boolean }> {
  // 没有 `accept` 时空查询返回空结果，判定放在此处而不是调用方：空字符串表示「匹配全部」，
  // 若由 HTTP 层拦截，新接入的其他调用方会取得整棵树。
  const needle = query.trim().toLowerCase()
  if (!needle && !accept) return { matches: [], truncated: false }

  const matches: FindHit[] = []
  let scanned = 0
  // 待读取的目录，记作工作区相对路径（斜杠分隔，工作区根为空串），条目路径由它拼接，不逐条调用 `relative`。
  let level: string[] = ['']

  while (level.length > 0) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += FIND_CONCURRENCY) {
      const dirs = level.slice(i, i + FIND_CONCURRENCY)
      const listed = await Promise.all(dirs.map((dir) => entriesOf(join(workspaceRoot, dir))))
      for (const [j, entries] of listed.entries()) {
        const dir = dirs[j]!
        for (const e of entries) {
          if (matches.length >= limits.hits || scanned >= limits.entries) {
            return { matches, truncated: true }
          }
          scanned++
          const path = dir ? `${dir}/${e.name}` : e.name
          const named = e.name.toLowerCase().includes(needle)
          const kept = !accept || (e.kind === 'file' && accept(path))
          if (named && kept) matches.push('mtimeMs' in e ? nodeOf(e, path) : { path, kind: e.kind })
          if (e.kind === 'dir' && !IGNORED_DIRS.has(e.name) && !skip.has(path)) next.push(path)
        }
      }
    }
    level = next
  }
  return { matches, truncated: false }
}

export async function preview(abs: string, relPath: string): Promise<PreviewResult> {
  const info = treeFs.owns(abs) ? await treeFs.stat(abs) : await stat(abs)
  if ('kind' in info && info.kind !== 'file')
    throw Object.assign(new Error('不能预览目录'), { code: 'EISDIR' })
  const { kind, mime, language, office } = classify(relPath)

  const base = {
    path: toPosix(relPath),
    kind,
    mime,
    size: info.size,
    mtime: info.mtimeMs,
    truncated: false,
    ...(office ? { office } : {}),
  }

  /*
   * PDF、图片、音视频与 Office 文档不内联，字节由 `openRaw` 另行提供。不要改为 data URI：桌面端 CSP 的
   * `frame-src` 只允许 `blob:`，data URI 的 iframe 在打包版中显示空白；内联还需把整份文件以
   * base64 写入该 JSON 响应，生成的 4K 图片与视频常超过数 MB，只能截断而无法显示。
   */
  if (kind === 'image') {
    const pixels = await mediaSizeOf(abs)
    return pixels ? { ...base, pixels } : base
  }
  if (kind === 'pdf' || kind === 'audio' || kind === 'video' || kind === 'office') return base

  if (kind === 'text' || kind === 'tabular') {
    // 只读取上限以内的字节：整文件读入后再截断，内存占用会随文件大小增长。
    const text = new TextDecoder('utf-8', { fatal: false }).decode(
      await readHead(abs, MAX_TEXT_BYTES),
    )
    if (looksBinary(text)) {
      return { ...base, kind: 'binary', truncated: false, note: '二进制内容，无法以文本预览' }
    }
    return {
      ...base,
      ...(language ? { language } : {}),
      content: text,
      truncated: info.size > MAX_TEXT_BYTES,
    }
  }

  if (kind === 'archive') return { ...base, ...(await archiveEntries(abs, info.size)) }
  return { ...base, note: '二进制文件' }
}

/**
 * 归档的成员列表。按内容判定：以 ZIP 本地文件头开始的文件交给 `openZip`，jar、whl 同为 ZIP 结构。
 * 7z、rar、tar 等没有解压实现，与超过 `MAX_ZIP_BYTES` 的 ZIP 一样只给出说明。
 */
async function archiveEntries(
  abs: string,
  size: number,
): Promise<Partial<Pick<PreviewResult, 'entries' | 'truncated' | 'note'>>> {
  const head = await readHead(abs, ZIP_SIGNATURE.length)
  if (size > MAX_ZIP_BYTES || !ZIP_SIGNATURE.every((b, i) => head[i] === b)) {
    return { note: '归档文件' }
  }
  const zip = openZip(treeFs.owns(abs) ? await treeFs.read(abs) : await Bun.file(abs).bytes())
  if (!zip.ok) return { note: zip.failure.kind === 'encrypted' ? '归档已加密' : '归档已损坏' }
  const { paths } = zip.value
  return { entries: paths.slice(0, MAX_ZIP_ENTRIES), truncated: paths.length > MAX_ZIP_ENTRIES }
}

/** 按需交接单个字节段，避免大文件整体进入内存或返回已失效的交接文件路径。 */
export function treeResponse(
  abs: string,
  source: Pick<TreeEntry, 'size' | 'mtimeMs'>,
  req: Request | undefined,
  headers: Record<string, string>,
): Response {
  return rangeResponse(
    req,
    source.size,
    (start, end) => {
      let offset = start
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          req?.signal.throwIfAborted()
          if (offset === end) return controller.close()
          const length = Math.min(4 * 1024 * 1024, end - offset)
          const bytes = await treeFs.read(abs, offset, length, source)
          req?.signal.throwIfAborted()
          if (bytes.length !== length) throw new Error('原文件大小已变化')
          offset += bytes.length
          controller.enqueue(bytes)
        },
      })
    },
    { ...headers, 'cache-control': 'no-store' },
  )
}

/** 只在请求原件时打开字节流，缩略图与视频帧请求只使用文件类型。 */
export async function openRaw(abs: string, relPath: string, req?: Request) {
  const tree = treeFs.owns(abs)
  const info = tree ? await treeFs.stat(abs) : await stat(abs)
  if ('kind' in info ? info.kind !== 'file' : !info.isFile()) return null
  const mime = classify(relPath).mime
  return {
    mime,
    mtime: info.mtimeMs,
    get body() {
      const headers = { 'content-type': mime }
      return tree ? treeResponse(abs, info, req, headers) : new Response(Bun.file(abs), { headers })
    },
  }
}

async function readHead(abs: string, limit: number): Promise<Uint8Array> {
  if (treeFs.owns(abs)) return treeFs.read(abs, 0, limit)
  const handle = await open(abs, 'r')
  try {
    const buf = new Uint8Array(limit)
    const { bytesRead } = await handle.read(buf, 0, limit, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** 按控制字符密度判定。比嗅探魔数更通用，覆盖所有未登记的格式。 */
function looksBinary(sample: string): boolean {
  if (!sample) return false
  let control = 0
  const n = Math.min(sample.length, 4096)
  for (let i = 0; i < n; i++) {
    const c = sample.charCodeAt(i)
    if (c === 0) return true
    if (c < 9 || (c > 13 && c < 32)) control++
  }
  return control / n > 0.1
}

const toPosix = (p: string) => p.split(sep).join('/')
