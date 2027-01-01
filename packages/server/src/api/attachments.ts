/** 会话附件：接收原始字节，完整写入后在同目录原子提交。对话删除时回收整个目录。 */
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isOutsideRelative } from '@qywork/agent'
import {
  type Attachment,
  attachmentTypeOf,
  type ConversationId,
  isInlineImage,
  mimeOf,
  toPosixPath,
} from '@qywork/core'
import { configDir } from '@qywork/runtime'
import { getWorkspace, type Store, workspaceOf } from '@qywork/store'
import { syncAndroidPath, type TreeEntry, treeFs } from '@qywork/tools'
import { treeResponse } from '../files.ts'
import { resolvePanelPath, treeFileError } from './preview-file.ts'
import { protectedRemoteFile } from './remote-file.ts'
import { type ApiHandler, type ApiRequestDeps, json } from './types.ts'

/** 仅限制缩略图的浏览器内存，不限制上传或另存原件。 */
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024

export function attachmentsDirOf(conversationId: string): string {
  return join(configDir(), 'attachments', conversationId)
}

/** 网页不能以自报的平台取得本机桌面选择器的路径权限。 */
export function scopedAttachments(remote: boolean | undefined): boolean {
  return remote === true || process.platform === 'android'
}

function safeConversationId(raw: string | null): raw is ConversationId {
  return !!raw && /^[a-zA-Z0-9_-]+$/.test(raw)
}

/** 存储名为 UUID 加安全文件名，按 Unicode 码点从尾部保留扩展名，最多占用 253 个 UTF-8 字节。 */
function safeName(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '')
  return Array.from(cleaned).slice(-54).join('') || 'attachment'
}

/** 允许配置目录本身经符号链接指定；其下的附件目录与会话目录不能被重定向。 */
async function sessionDirectory(id: ConversationId, create: boolean): Promise<string | null> {
  const home = await realpath(configDir())
  const parent = join(home, 'attachments')
  const dir = join(parent, id)
  for (const path of [parent, dir]) {
    if (create) await mkdir(path, { recursive: true })
    if (!(await lstat(path)).isDirectory()) return null
  }
  return dir
}

/** 上传目录与项目树是两种来源。即使项目包含数据目录，也不能把别的会话的附件作为项目文件提交。 */
async function scopedFile(root: string, id: ConversationId, path: string) {
  if (!path || path.includes('\0') || (process.platform !== 'win32' && path.includes('\\')))
    return null
  const abs = resolve(root, path)
  // 树上的相对名称只指向原件。上传回执使用当前会话目录中的绝对路径。
  const tree = treeFs.owns(root)
  if (tree && (!isAbsolute(path) || treeFs.owns(abs))) {
    const source = await resolvePanelPath(root, path)
    if (await protectedRemoteFile(source, 'read')) return null
    const info = await treeFs.stat(source)
    return info.kind === 'file' ? { source, info, uploaded: false } : null
  }
  const home = await realpath(configDir())
  const uploads = join(home, 'attachments')
  const own = attachmentsDirOf(id)
  const file = basename(abs)
  if (!relative(dirname(abs), own) || !relative(dirname(abs), join(uploads, id))) {
    if (file.startsWith('.')) return null
    const dir = await sessionDirectory(id, false)
    if (!dir) return null
    const source = join(dir, file)
    const info = await lstat(source)
    return info.isFile() ? { source, info, uploaded: true } : null
  }
  if (
    tree ||
    (isOutsideRelative(relative(root, abs)) &&
      isOutsideRelative(relative(await realpath(root), abs)))
  )
    return null
  const source = await resolvePanelPath(root, abs, { mustExist: true })
  if (await protectedRemoteFile(source, 'read')) return null
  const info = await stat(source)
  return info.isFile() ? { source, info, uploaded: false } : null
}

/** 重新按目标会话验证路径，包括队列编辑或刷新后重新提交的附件。只将核准的真实路径交给运行时。 */
export async function checkedAttachments(
  store: Store,
  id: ConversationId,
  input: Attachment[],
): Promise<Attachment[] | null> {
  if (!Array.isArray(input) || !input.length || !safeConversationId(id)) return null
  const ws = workspaceOf(store, id)
  if (!ws || !getWorkspace(store, ws.id, 'listed')) return null
  const result: Attachment[] = []
  for (const a of input) {
    if (
      !a ||
      typeof a.path !== 'string' ||
      typeof a.name !== 'string' ||
      !a.name ||
      /[/\\]/.test(a.name) ||
      typeof a.mime !== 'string' ||
      !Number.isSafeInteger(a.size) ||
      a.size < 0
    )
      return null
    const file = await scopedFile(ws.rootPath, id, a.path).catch(() => null)
    if (!file || !file.info.size || ((file.uploaded || a.size > 0) && a.size !== file.info.size))
      return null
    const type = attachmentTypeOf(file.source)
    if (a.type !== type) return null
    result.push({
      type,
      path: toPosixPath(file.source),
      name: a.name,
      mime: a.mime,
      size: file.info.size,
    })
  }
  return workspaceOf(store, id)?.id === ws.id && getWorkspace(store, ws.id, 'listed')
    ? result
    : null
}

export const handleAttachmentsApi: ApiHandler = async (url, req, d) => {
  const upload = url.pathname === '/api/attachments' && req.method === 'POST'
  const raw = url.pathname === '/api/attachments/raw' && req.method === 'GET'
  if (!upload && !raw) return null
  const q = url.searchParams
  const scoped = scopedAttachments(d.remoteClient)
  const download = q.get('download') === '1'
  if (scoped && (q.getAll('ws').length !== 1 || q.get('ws') !== d.workspaceId)) return missing()
  const id = q.get('conversation')
  if (raw && !download && id === null) {
    if (!scoped) return serveRaw(req, q, d, null, false)
    // 仅带路径的缩略图请求必须指向本项目的会话上传目录。原件始终要求显式会话号。
    const dir = dirname(resolve(d.workspaceRoot, q.get('path') ?? ''))
    const owner = basename(dir)
    if (
      !safeConversationId(owner) ||
      relative(dir, attachmentsDirOf(owner)) ||
      workspaceOf(d.store, owner)?.id !== d.workspaceId
    )
      return missing()
    return serveRaw(req, q, d, owner, false)
  }
  if (!safeConversationId(id) || q.getAll('conversation').length !== 1) {
    return json({ error: 'invalid', message: '附件必须属于一个会话' }, 422)
  }
  if (workspaceOf(d.store, id)?.id !== d.workspaceId) return missing()
  if (raw) return serveRaw(req, q, d, id, download)

  const expected = q.get('size') ?? req.headers.get('content-length')
  if (
    !req.body ||
    (expected !== null && (!Number.isSafeInteger(Number(expected)) || Number(expected) <= 0)) ||
    (scoped && expected === null)
  ) {
    return json({ error: 'invalid', message: '文件大小无效' }, 422)
  }
  let name: string
  try {
    name =
      decodeURIComponent(req.headers.get('x-attachment-name') ?? '')
        .split(/[/\\]/)
        .pop() || 'attachment'
  } catch {
    return json({ error: 'invalid', message: '文件名无效' }, 422)
  }
  let pending: string | null = null
  try {
    const dir = await sessionDirectory(id, true)
    if (!dir) return missing()
    const uuid = crypto.randomUUID()
    const path = join(dir, `${uuid}-${safeName(name)}`)
    pending = join(dir, `.${uuid}.part`)
    const writer = createWriteStream(pending, { flags: 'wx' })
    // 直接传入 Web 流时，取消不会中止等待下一段字节的读取。
    await pipeline(Readable.fromWeb(req.body), writer, { signal: req.signal })
    const size = writer.bytesWritten
    if (!size || (expected !== null && size !== Number(expected))) {
      return json({ error: 'invalid', message: '附件上传不完整' }, 422)
    }
    if (
      workspaceOf(d.store, id)?.id !== d.workspaceId ||
      !getWorkspace(d.store, d.workspaceId as never, 'listed')
    )
      return missing()
    await syncAndroidPath(pending)
    req.signal.throwIfAborted()
    await rename(pending, path)
    pending = path
    await syncAndroidPath(dir)
    pending = null
    const attachment: Attachment = {
      type: attachmentTypeOf(name),
      name,
      mime: req.headers.get('content-type') ?? 'application/octet-stream',
      size,
      path: toPosixPath(path),
    }
    return json({ attachment })
  } catch (error) {
    if (req.signal.aborted) return json({ error: 'aborted', message: '上传已取消' }, 400)
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
      return json({ error: 'no_space', message: '设备存储空间不足' }, 507)
    return json({ error: 'upload_failed', message: '附件上传失败' }, 500)
  } finally {
    if (pending) await rm(pending, { force: true })
  }
}

function missing() {
  return json({ error: 'not_found', message: '附件或会话不存在' }, 404)
}

/** 本机桌面选择器的外部路径只供本机图片预览。另存为与远程读取共用归属校验。 */
async function serveRaw(
  req: Request,
  q: URLSearchParams,
  d: ApiRequestDeps,
  id: ConversationId | null,
  download: boolean,
) {
  const path = q.get('path')
  if (!path) return json({ error: 'invalid', message: '缺少要读取的路径' }, 422)
  if (!download && !isInlineImage(path))
    return json({ error: 'unsupported', message: '只能读取图片' }, 415)
  let abs: string
  let source: Pick<TreeEntry, 'size' | 'mtimeMs'>
  if (id && (download || scopedAttachments(d.remoteClient))) {
    const file = await scopedFile(d.workspaceRoot, id, path).catch((error) =>
      treeFs.owns(d.workspaceRoot) ? treeFileError(error) : null,
    )
    if (file instanceof Response) return file
    if (!file || workspaceOf(d.store, id)?.id !== d.workspaceId) return missing()
    abs = file.source
    source = file.info
  } else {
    abs = resolve(d.workspaceRoot, path)
    const info = await stat(abs).catch(() => null)
    if (!info?.isFile()) return missing()
    source = info
  }
  const { size } = source
  if (!download && size > MAX_PREVIEW_BYTES)
    return json({ error: 'too_large', message: '文件超出预览大小上限' }, 413)
  const headers = {
    'content-type': download ? 'application/octet-stream' : mimeOf(abs),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(download
      ? {
          'content-disposition': 'attachment',
          'x-attachment-size': String(size),
          'access-control-expose-headers': 'x-attachment-size',
        }
      : {}),
  }
  return treeFs.owns(abs)
    ? treeResponse(abs, source, req, headers)
    : new Response(Bun.file(abs), { headers })
}
