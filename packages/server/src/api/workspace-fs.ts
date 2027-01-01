/**
 * 文件树、按名称搜索、预览与原始字节、新建 / 重命名 / 删除。
 * 右侧面板的各标签页均从此处取数。
 *
 * 写入磁盘的是 create / rename / delete 三个接口，它们使用同一套口径：
 * 入参不合法返回 422 且不落盘，目标已存在返回 409 且不覆盖，路径越界转换为 422
 * （这是入参问题，不应以 500 的形式出现在界面上）。各接口的特殊之处写在各自的注释中。
 *
 * 路径一律按 `literal` 解析，并把解析结果交给 `files.ts` 读写：查询参数已由
 * `URLSearchParams` 解码一次，请求体中的路径是字面值，再解码一次会把文件名中的
 * `%20` 等内容当作转义。create / rename / delete 操作的是目录项本身，使用
 * `followFinalSymlink: false`：跟随末段符号链接时，删除与重命名会作用于链接指向的目标。
 */

import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { CANVAS_FILE_KINDS, canvasFileKind } from '@qywork/core'
import { treeFs } from '@qywork/tools'
import {
  classify,
  createEntry,
  deleteEntry,
  EntryExistsError,
  findByName,
  listTree,
  OFFICE_FORMATS,
  openRaw,
  preview,
  renameEntry,
} from '../files.ts'
import { bytesResponse } from '../http-util.ts'
import { scaledImage, scaleImageBytes } from '../media-jobs.ts'
import { frameClipOf } from '../video/frame-clip.ts'
import { videoPreview } from '../video/preview.ts'
import { resolvePanelPath, resolvePreviewFile, treeFileError } from './preview-file.ts'
import { protectedRemoteFile } from './remote-file.ts'
import { type ApiHandler, json } from './types.ts'

/** `/api/files/raw` 的 `w` 可缩小的位图类型；GIF 只取第一帧，SVG 无需缩小，均原样返回。 */
const SCALABLE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp'])
/** `w` 的上限：界面请求的宽度不超过画布解码档位的上限（4096）与图片预览的显示宽度。 */
const MAX_SCALED_WIDTH = 16384

/**
 * 解析后的目标是否为项目根目录本身。`.`、`./`、`a/..` 都解析为根目录；仅检查输入是否为空串时，这些写法均可通过。
 * 比较方式与 `resolveInWorkspace` 在 `followFinalSymlink: false` 下相同：父目录取 realpath，末段保留原名。
 */
async function isWorkspaceRoot(root: string, abs: string): Promise<boolean> {
  const literal = resolve(root)
  if (treeFs.owns(root)) return relative(literal, abs) === ''
  const parent = await realpath(dirname(literal)).catch(() => dirname(literal))
  return relative(resolve(parent, basename(literal)), abs) === ''
}

export const handleWorkspaceFsApi: ApiHandler = async (url, req, d) => {
  if (!url.pathname.startsWith('/api/files/')) return null
  // 未指定项目时派发器可给出最近的私有项目。安卓文件操作不能因此改用该项目。
  if (process.platform === 'android') {
    const ids = url.searchParams.getAll('ws')
    if (ids.length !== 1 || ids[0] !== d.workspaceId)
      return json({ error: 'not_found', message: '项目不存在' }, 404)
  }
  const response = handleFiles(url, req, d)
  return treeFs.owns(d.workspaceRoot) ? response.catch(treeFileError) : response
}

const handleFiles: ApiHandler = async (url, req, d) => {
  const p = url.pathname
  const q = url.searchParams
  const forbidden = () => json({ error: 'forbidden', message: '文件不可远程访问' }, 403)
  // 原目录中可能同时存在带空格和不带空格的名称，写操作不能改动目标名称。
  const literal = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) return ''
    return treeFs.owns(d.workspaceRoot) ? value : value.trim()
  }
  const displayPath = (abs: string, rel: string) =>
    treeFs.owns(abs) ? relative(d.workspaceRoot, abs) : rel

  if (p === '/api/files/tree') {
    const rel = q.get('path') ?? '.'
    // 使用同一套路径约束：HTTP 入口与工具入口不能有两套安全策略。
    let dir: string
    try {
      dir = await resolvePanelPath(d.workspaceRoot, rel, { mustExist: true })
    } catch (error) {
      if (treeFs.owns(d.workspaceRoot)) throw error
      return json({ error: 'invalid', message: '项目目录不可用' }, 422)
    }
    if (d.remoteClient && (await protectedRemoteFile(dir, 'read'))) return forbidden()
    const depth = Math.min(6, Math.max(1, Number(q.get('depth') ?? 2)))
    const path = displayPath(dir, rel === '.' ? '' : rel)
    return json({ nodes: await listTree(dir, path, depth) })
  }

  if (p === '/api/files/find') {
    // 空查询由 `findByName` 判定（返回空结果，不返回整棵树），此处不重复判定。
    // 带筛选参数时只返回该类文件，查询允许为空：选择文件的对话框打开时即列出文件。两种筛选只能给出一个：
    // `kinds`（逗号分隔的画布文件类别）按 `canvasFileKind` 判定；`office`（Office 格式）按预览分类 `classify` 判定。
    const query = q.get('q') ?? ''
    const kinds = q.get('kinds')
    const office = q.get('office')
    if (office !== null) {
      if (kinds !== null) {
        return json({ error: 'invalid', message: '筛选参数 kinds 与 office 不能同时给出' }, 422)
      }
      if (!OFFICE_FORMATS.has(office)) {
        return json({ error: 'invalid', message: `格式不合法：${office}` }, 422)
      }
      const accept = (path: string) => classify(path).office === office
      return json(await findByName(d.workspaceRoot, query, undefined, accept))
    }
    if (kinds === null) {
      const result = await findByName(d.workspaceRoot, query)
      if (treeFs.owns(d.workspaceRoot)) return json(result)
      // 搜索结果与文件树共用另存菜单。只为命中文件取属性，不遍历其余文件的元数据。
      const matches = await Promise.all(
        result.matches.map(async (hit) => {
          if (hit.kind !== 'file') return hit
          const info = await lstat(join(d.workspaceRoot, hit.path)).catch(() => null)
          return info?.isFile()
            ? { ...hit, name: basename(hit.path), size: info.size, mtime: info.mtimeMs }
            : null
        }),
      )
      return json({ matches: matches.filter(Boolean), truncated: result.truncated })
    }
    const wanted = new Set(kinds.split(','))
    if (![...wanted].every((k) => (CANVAS_FILE_KINDS as readonly string[]).includes(k))) {
      return json({ error: 'invalid', message: `类别不合法：${kinds}` }, 422)
    }
    const accept = (path: string) => {
      const kind = canvasFileKind(path)
      return kind !== null && wanted.has(kind)
    }
    return json(await findByName(d.workspaceRoot, query, undefined, accept))
  }

  /*
   * 新建文件或目录，是面板一侧唯一的写入口。
   *
   * 三条硬性口径：不合法不落盘（422）、已存在不覆盖（409）、路径越界由
   * `resolveInWorkspace` 拦截。越界转换为 422 而不是抛出为 500：这是入参问题，
   * 界面应显示路径不在项目中，而不是服务器错误。
   */
  if (p === '/api/files/create' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { path?: string; kind?: string } | null
    const rel = literal(body?.path)
    const kind = body?.kind
    if (!rel || (kind !== 'file' && kind !== 'dir')) {
      return json({ error: 'invalid', message: '缺少路径或类型' }, 422)
    }
    let abs: string
    try {
      abs = await resolvePanelPath(d.workspaceRoot, rel, { followFinalSymlink: false })
    } catch (error) {
      if (treeFs.owns(d.workspaceRoot)) throw error
      return json({ error: 'invalid', message: `${rel} 不在当前项目中` }, 422)
    }
    try {
      if (treeFs.owns(d.workspaceRoot) && (await isWorkspaceRoot(d.workspaceRoot, abs)))
        return json({ error: 'invalid', message: '不能新建项目根目录' }, 422)
      if (d.remoteClient && (await protectedRemoteFile(abs, 'modify'))) return forbidden()
      return json({ node: await createEntry(abs, displayPath(abs, rel), kind) })
    } catch (err) {
      if (err instanceof EntryExistsError)
        return json({ error: 'exists', message: err.message }, 409)
      throw err
    }
  }

  /*
   * 重命名。新名称只能是单个名称：带分隔符即为移动，而菜单项写的是「重命名」；
   * 两种操作合并为一个接口时，用户在输入框中输入 `../x` 即可把文件移出当前目录。
   */
  if (p === '/api/files/rename' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { path?: string; name?: string } | null
    const rel = literal(body?.path)
    const name = literal(body?.name)
    if (!rel || !name) return json({ error: 'invalid', message: '缺少路径或新名称' }, 422)
    if (/[/\\\0]/.test(name) || name === '.' || name === '..') {
      return json({ error: 'invalid', message: '名称中不能包含路径分隔符' }, 422)
    }
    let abs: string
    try {
      abs = await resolvePanelPath(d.workspaceRoot, rel, {
        mustExist: true,
        followFinalSymlink: false,
      })
    } catch (error) {
      if (treeFs.owns(d.workspaceRoot)) throw error
      return json({ error: 'invalid', message: `${rel} 不在当前项目中` }, 422)
    }
    // 根目录改名即把整个项目文件夹移到别处。
    if (await isWorkspaceRoot(d.workspaceRoot, abs)) {
      return json({ error: 'invalid', message: '不能重命名项目根目录' }, 422)
    }
    try {
      if (
        d.remoteClient &&
        ((await protectedRemoteFile(abs, 'modify')) ||
          (await protectedRemoteFile(join(dirname(abs), name), 'modify')))
      )
        return forbidden()
      return json({ node: await renameEntry(abs, displayPath(abs, rel), name) })
    } catch (err) {
      if (err instanceof EntryExistsError)
        return json({ error: 'exists', message: err.message }, 409)
      throw err
    }
  }

  /*
   * 删除。目录连同其内容一并删除；确认在界面一侧完成（`ConfirmDialog`），
   * 此处不再确认。解析后的目标是项目根目录时拒绝，否则删除整个项目。
   */
  if (p === '/api/files/delete' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { path?: string } | null
    const rel = literal(body?.path)
    if (!rel) return json({ error: 'invalid', message: '缺少要删除的路径' }, 422)
    let abs: string
    try {
      abs = await resolvePanelPath(d.workspaceRoot, rel, {
        mustExist: true,
        followFinalSymlink: false,
      })
    } catch (error) {
      if (treeFs.owns(d.workspaceRoot)) throw error
      return json({ error: 'invalid', message: `${rel} 不在当前项目中` }, 422)
    }
    if (await isWorkspaceRoot(d.workspaceRoot, abs)) {
      return json({ error: 'invalid', message: '不能删除项目根目录' }, 422)
    }
    if (d.remoteClient && (await protectedRemoteFile(abs, 'modify'))) return forbidden()
    await deleteEntry(abs)
    return json({ ok: true })
  }

  if (p === '/api/files/preview') {
    const rel = q.get('path')
    if (!rel) return json({ error: 'path required', message: '缺少路径' }, 400)
    const source = await resolvePreviewFile(d, rel)
    if (source instanceof Response) return source
    if (treeFs.owns(source.abs))
      return json(await preview(source.abs, relative(source.root, source.abs)))
    const result = await preview(source.abs, rel)
    return json(isAbsolute(rel) ? { ...result, root: source.root } : result)
  }

  /*
   * 授权文件每次都要检查授权，不能使用不可变缓存。普通文件带非空的版本 `v` 时地址随内容变化，按一年缓存并标为不可变：
   * 远程访问时再次打开同一文件不再经隧道传输。不带版本时同一地址在文件改写后对应另一份内容，禁止浏览器缓存。
   * 带宽度 `w` 的位图返回缩小到该宽度的版本（`scaledImage`，在计算线程中执行并缓存），界面按显示尺寸取图，原图只在放大查看时传输。
   * 带时刻 `frame`（秒）的视频返回呈现该时刻所需的帧组成的 MP4（`frameClipOf`），画布卡片的封面据此解码，不载入原视频；
   * 无法裁出时答复 415。同时指定 `w` 时只请求缩小的静态帧；本机不能解码时答复 204，不传输原视频。
   */
  if (p === '/api/files/raw') {
    const rel = q.get('path')
    if (!rel) return json({ error: 'path required', message: '缺少路径' }, 400)
    const width = q.has('w') ? Number(q.get('w')) : null
    if (width !== null && !(Number.isInteger(width) && width > 0 && width <= MAX_SCALED_WIDTH)) {
      return json({ error: 'invalid', message: '宽度不合法' }, 422)
    }
    const frame = q.has('frame') ? Number(q.get('frame')) : null
    if (frame !== null && !(Number.isFinite(frame) && frame >= 0)) {
      return json({ error: 'invalid', message: '时刻不合法' }, 422)
    }
    const source = await resolvePreviewFile(d, rel)
    if (source instanceof Response) return source
    const { abs } = source
    const raw = await openRaw(abs, rel, req)
    if (!raw) return json({ error: 'not_found', message: '文件不存在' }, 404)
    const tree = treeFs.owns(abs)
    // 预览的 v 也可能是画布修订号。只有另存原件明确按选择时的文件修改时间校验。
    const download = q.get('download') === '1'
    if (download && q.get('v') !== String(raw.mtime))
      return json({ error: 'conflict', message: '原文件已发生变化，请刷新后重新保存' }, 409)
    const cache =
      q.get('v') && !tree && !download ? 'private, max-age=31536000, immutable' : 'no-store'
    const withSource = <T>(use: (path: string) => Promise<T>) =>
      tree ? treeFs.withFile(abs, use) : use(abs)
    if (frame !== null) {
      if (width !== null && raw.mime.startsWith('video/')) {
        const port = d.office?.port()
        const preview = port?.videoDecoder
          ? await withSource((path) =>
              videoPreview(port, source.root, path, frame, width, req.signal),
            )
          : null
        if (!preview)
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
        return new Response(preview.jpeg, {
          headers: {
            'content-type': 'image/jpeg',
            'cache-control': cache,
            'x-video-duration': String(preview.duration ?? 0),
          },
        })
      }
      const clip = raw.mime.startsWith('video/')
        ? await withSource((path) => frameClipOf(path, frame))
        : null
      if (!clip) return json({ error: 'unsupported', message: '无法从该文件取帧' }, 415)
      return bytesResponse(req, clip, { 'content-type': 'video/mp4', 'cache-control': cache })
    }
    if (width !== null && SCALABLE.has(raw.mime)) {
      const out = tree
        ? await scaleImageBytes(await treeFs.read(abs), raw.mime, width)
        : await scaledImage(abs, raw.mime, width)
      return new Response(out.bytes, {
        headers: { 'content-type': out.mime, 'cache-control': cache },
      })
    }
    const response = raw.body
    response.headers.set('cache-control', cache)
    return response
  }

  return null
}
