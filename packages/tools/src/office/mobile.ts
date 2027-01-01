/** 移动端文档工具：授权目录与私有项目沿用文件工具的边界、版本和写入锁。 */
import type { ToolSpec } from '@qywork/agent'
import { withFileLocks } from '../file-lock.ts'
import { treeFs } from '../files/tree-fs.ts'
import { readHashes } from '../files.ts'
import {
  displayPath,
  fileResourceKeys,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
} from '../paths.ts'
import { deliverReadable } from '../sink.ts'
import { inspectDocument, writeDocument } from './mobile-document.ts'
import { commit, conflict, formatOf, load, sha } from './mobile-files.ts'
import { pdfSpec, viewSpec } from './mobile-page-specs.ts'
import { exportMobilePdf, viewMobile } from './mobile-render.ts'
import { guideSpec, mobileGuide, readSpec, savedDocument, writeSpec } from './mobile-specs.ts'
import { MobileOfficePort } from './port.ts'
import { RenderPort } from './render-port.ts'

type ToolFn = ToolSpec['fn']

function permitted(fn: ToolFn): ToolFn {
  return async (args, ctx) => {
    ctx.signal.throwIfAborted()
    if (!ctx.port(MobileOfficePort)?.enabled())
      return { status: 'failure', executed: false, message: '未启用移动文档读写' }
    return fn(args, ctx)
  }
}

const guide: ToolFn = async ({ format }, ctx) => {
  if (!ctx.port(RenderPort)) return mobileGuide(format)
  const view =
    ctx.vision === false ? '当前模型不接受图片，不能查看页面。' : '用 view_office 检查页面。'
  return mobileGuide(
    format,
    `${view}需要交付 PDF 时，用 export_office_pdf 导出图像型 PDF，不含可检索文字。`,
  )
}

const read: ToolFn = async ({ path, range }, ctx) => {
  const abs = await resolveInWorkspace(rootsOf(ctx), String(path), { mustExist: true })
  const format = formatOf(abs)
  const bytes = await load(abs)
  const digest = sha(bytes)
  const body = await inspectDocument(format, bytes, typeof range === 'string' ? range : undefined)
  if (treeFs.owns(abs)) await treeFs.stat(abs)
  ctx.signal.throwIfAborted()
  readHashes(ctx).set(abs, digest)
  const label = displayPath(ctx.workspaceRoot, abs)
  const head = `${label} · SHA-256 ${digest}\n`
  const data = { path: label, sha256: digest, format }
  return deliverReadable(ctx, {
    toolName: 'read_office',
    sourceType: 'office_read',
    body,
    whole: { message: head + body, data },
    partial: (part, note) => ({ message: head + part + note, data }),
  })
}

const write: ToolFn = async ({ path, ...args }, ctx) => {
  const edit = args.edits !== undefined
  const abs = await resolveWritablePath(rootsOf(ctx), String(path), {
    mustExist: edit,
    followFinalSymlink: edit,
  })
  const format = formatOf(abs)
  const label = displayPath(ctx.workspaceRoot, abs)
  return withFileLocks([abs], async () => {
    ctx.signal.throwIfAborted()
    const reads = readHashes(ctx)
    const expected = edit ? (reads.get(abs) ?? undefined) : undefined
    if (edit && !expected)
      return {
        status: 'failure',
        executed: false,
        message: `请先用 read_office 读取 ${label} 再修改`,
      }
    const source = edit ? await load(abs) : undefined
    if (source && sha(source) !== expected) throw conflict()
    const recalculation = { calculated: 0, skipped: 0 }
    const bytes = await writeDocument(format, args, source, recalculation)
    const digest = sha(bytes)
    try {
      await commit(ctx, abs, bytes, expected)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ESTALE') throw conflict()
      if (code === 'EEXIST')
        return {
          status: 'failure',
          executed: false,
          errorKind: 'file_exists',
          message: `${label} 已存在，新建不会覆盖。修改时先用 read_office 读取，再提交 edits。`,
        }
      throw e
    }
    const saved = await load(abs).catch(() => null)
    if (!saved || sha(saved) !== digest)
      return {
        status: 'failure',
        resultState: 'unknown',
        message: `已提交 ${label}，但无法确认保存的版本，请先读取原件`,
      }
    reads.set(abs, digest)
    return savedDocument(label, format, edit, digest, bytes.length, recalculation)
  })
}

export const mobileOfficeTools: ToolSpec[] = [
  {
    ...guideSpec,
    requires: [MobileOfficePort],
    deferred: { brief: '获取 Word / PPT / Excel 结构化制作与修改说明' },
    fn: permitted(guide),
  },
  {
    ...readSpec,
    requires: [MobileOfficePort],
    deferred: { brief: '读取 Word / PPT / Excel 文件的结构、内容和修改目标编号' },
    resourceKeys: fileResourceKeys,
    fn: permitted(read),
  },
  {
    ...writeSpec,
    requires: [MobileOfficePort],
    deferred: { brief: '用结构化参数新建或修改 Word / PPT / Excel，不执行脚本' },
    resourceKeys: fileResourceKeys,
    fn: permitted(write),
  },
  {
    ...viewSpec,
    deferred: { brief: '用本机渲染器查看 Word / PPT / Excel 的指定页面' },
    resourceKeys: fileResourceKeys,
    requires: [MobileOfficePort, RenderPort],
    fn: permitted(viewMobile),
  },
  {
    ...pdfSpec,
    deferred: { brief: '将本机渲染的文档页面导出为图像型 PDF，不含可检索文字' },
    resourceKeys: fileResourceKeys,
    requires: [MobileOfficePort, RenderPort],
    fn: permitted(exportMobilePdf),
  },
]
