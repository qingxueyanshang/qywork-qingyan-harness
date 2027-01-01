/** 本机文档使用项目文件桥和会话版本记录；原件修改由宿主在提交时再次核对版本。 */
import '../../../packages/tools/src/office/mobile-inflate.ts'
import type { ToolContext, ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import { imageSizeOfBase64 } from '@qywork/ai/text'
import { FileReadPort } from '@qywork/tools/file-reads'
import { chargeImage } from '../../../packages/agent/src/delivery.ts'
import { projectPath } from '../../../packages/runtime/src/mobile/search.ts'
import {
  inspectDocument,
  writeDocument,
} from '../../../packages/tools/src/office/mobile-document.ts'
import {
  pdfSpec,
  regionOf,
  viewSpec,
} from '../../../packages/tools/src/office/mobile-page-specs.ts'
import {
  guideSpec,
  mobileGuide,
  readSpec,
  savedDocument,
  writeSpec,
} from '../../../packages/tools/src/office/mobile-specs.ts'
import { file } from './native.ts'

function documentFormat(path: string) {
  const format = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (path.includes('.') && (format === 'docx' || format === 'pptx' || format === 'xlsx'))
    return format
  throw Object.assign(new Error('仅支持 .docx、.pptx 和 .xlsx'), {
    errorKind: 'invalid_tool_arguments',
  })
}

async function original(ctx: ToolContext, path: string) {
  const result = await file<{ bytes: number[]; version: string }>(
    'readBytes',
    { root: ctx.workspaceRoot, path },
    ctx.signal,
  )
  ctx.signal.throwIfAborted()
  if (!result || !Array.isArray(result.bytes) || !/^[0-9a-f]{64}$/.test(result.version))
    throw new Error('未取得文档原件及版本')
  return { bytes: new Uint8Array(result.bytes), version: result.version }
}

function stale(): ToolOutcome {
  return {
    status: 'failure',
    executed: false,
    errorKind: 'stale_write',
    message: '请先用 read_office 核对最新文件版本，再提交修改。',
  }
}

const read: ToolSpec['fn'] = async (args, ctx) => {
  const path = String(args.path)
  const format = documentFormat(path)
  const { bytes, version } = await original(ctx, path)
  const body = await inspectDocument(
    format,
    bytes,
    typeof args.range === 'string' ? args.range : undefined,
  )
  ctx.signal.throwIfAborted()
  ctx.port(FileReadPort)!.mark(path, version)
  return {
    status: 'success',
    message: `${path} · SHA-256 ${version}\n${body}`,
    data: { path, format, sha256: version },
  }
}

const write: ToolSpec['fn'] = async ({ path: raw, ...args }, ctx) => {
  const path = String(raw)
  const format = documentFormat(path)
  const versions = ctx.port(FileReadPort)!
  const edit = args.edits !== undefined
  const expected = edit ? versions.seen(path) : null
  let source: Uint8Array | undefined
  if (edit) {
    if (!expected) return stale()
    const current = await original(ctx, path)
    if (current.version !== expected) return stale()
    source = current.bytes
  }
  const summary = { calculated: 0, skipped: 0 }
  const bytes = await writeDocument(format, args, source, summary)
  ctx.signal.throwIfAborted()
  let saved: { path: string; version: string }
  try {
    saved = await file(
      'writeBytes',
      { root: ctx.workspaceRoot, path, bytes: Array.from(bytes), expected },
      ctx.signal,
    )
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ESTALE') return stale()
    if (code === 'EEXIST')
      return {
        status: 'failure',
        executed: false,
        errorKind: 'file_exists',
        message: `${path} 已存在，未覆盖。修改前请先用 read_office 读取原件。`,
      }
    throw error
  }
  if (saved?.path !== path || !/^[0-9a-f]{64}$/.test(saved.version))
    return {
      status: 'failure',
      resultState: 'unknown',
      message: `无法确认 ${path} 的保存结果，请先读取原件。`,
    }
  // 已收到提交成功的回执，后到的取消不能撤销文件或丢弃版本记录。
  versions.mark(path, saved.version)
  return savedDocument(path, format, edit, saved.version, bytes.length, summary)
}

interface RenderReceipt {
  version: string
  totalPages: number
  missingFonts: string[]
  unsupported?: string
  images?: { key: string; label: string; data: string; mime: string }[]
  saved?: string[]
  output?: string
  sha256?: string
  bytes?: number
}

function canView(ctx: ToolContext) {
  return ctx.vision !== false && !ctx.imagesRejected
}

function invalid(message: string): ToolOutcome {
  return { status: 'failure', executed: false, errorKind: 'invalid_tool_arguments', message }
}

function render(action: 'view' | 'pdf'): ToolSpec['fn'] {
  return async (args, ctx) => {
    ctx.signal.throwIfAborted()
    const path = String(args.path)
    documentFormat(path)
    if (!projectPath(path)) return invalid('请使用项目内的相对路径')
    const pdf = action === 'pdf'
    if (!pdf && !canView(ctx))
      return {
        status: 'failure',
        executed: false,
        message: '当前模型不接受图片输入，无法查看页面。',
      }
    const pages = Array.isArray(args.pages) ? args.pages.map((p) => String(p).trim()) : []
    const save = typeof args.save_to === 'string' ? args.save_to.trim() : undefined
    const output = pdf ? String(args.output ?? '').trim() || `${path.slice(0, -5)}.pdf` : undefined
    if (output !== undefined && (!projectPath(output) || !output.toLowerCase().endsWith('.pdf')))
      return invalid('output 须为项目内的 .pdf 路径')
    if (
      save !== undefined &&
      (!projectPath(save) || (pages.length > 1 && save.toLowerCase().endsWith('.png')))
    )
      return invalid('save_to 须为项目相对路径，保存多页请指定目录')
    const region = regionOf(args.region)
    if (
      args.region !== undefined &&
      (!region ||
        region.left >= 1 ||
        region.top >= 1 ||
        Object.values(args.region as Record<string, number>).some((n) => n < 0 || n > 1))
    )
      return invalid('region 须指定页面内的有效区域')
    const expected = ctx.port(FileReadPort)!.seen(path)
    const root = ctx.workspaceRoot
    let result: RenderReceipt
    try {
      result = await file<RenderReceipt>(
        'office.render',
        {
          root,
          path,
          expected,
          action,
          ...(pdf ? { output } : { pages, save_to: save, region: region ?? undefined }),
        },
        ctx.signal,
      )
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ESTALE') return stale()
      if (code === 'EEXIST')
        return {
          status: 'failure',
          executed: false,
          errorKind: 'file_exists',
          message: `${output} 已存在，未覆盖。`,
        }
      if (code === 'EINPROGRESS')
        return {
          status: 'failure',
          resultState: 'unknown',
          message: '无法确认保存结果，请先核对项目中的文件。',
        }
      throw error
    }
    if (
      !result ||
      ctx.workspaceRoot !== root ||
      !/^[0-9a-f]{64}$/.test(result.version) ||
      (expected && result.version !== expected) ||
      !Number.isSafeInteger(result.totalPages) ||
      result.totalPages < 1
    )
      throw new Error('原件版本或渲染页数不符')
    const { version, totalPages } = result
    const fonts = result.missingFonts.length
      ? `\n以下字体已替换：${result.missingFonts.join('、')}`
      : ''
    if (pdf) {
      if (
        !output ||
        result.output !== output ||
        !result.sha256 ||
        !/^[0-9a-f]{64}$/.test(result.sha256) ||
        !Number.isSafeInteger(result.bytes) ||
        !(result.bytes! > 0) ||
        result.unsupported
      )
        return {
          status: 'failure',
          resultState: 'unknown',
          message: '无法确认 PDF 保存结果，请核对项目中的文件。',
        }
      return {
        status: 'success',
        message: `已导出图像型 PDF：${output}（${totalPages} 页，不含可检索文字）。${fonts}`,
        data: {
          path: output,
          source: path,
          sourceSha256: version,
          sha256: result.sha256,
          bytes: result.bytes,
          pages: totalPages,
          searchable: false,
        },
        fileChanges: [{ path: output, changeType: 'created' }],
      }
    }
    ctx.signal.throwIfAborted()
    const { images, saved = [] } = result
    if (
      !images ||
      images.length !== (pages.length || 1) ||
      saved.length !== (save ? images.length : 0) ||
      !saved.every(projectPath)
    )
      throw new Error('指定页面未全部返回')
    const pictures = images.map(({ key, mime, data }, i) => {
      if (
        !key ||
        (pages.length && pages[i] !== key) ||
        mime !== 'image/png' ||
        !data.startsWith('iVBORw0KGgo')
      )
        throw new Error('页面图或页码不符')
      const size = imageSizeOfBase64(data)
      if (!size) throw new Error('页面图尺寸无效')
      chargeImage(ctx, size)
      return { mime, data }
    })
    const note = result.unsupported ? `\n页面图未显示以下内容：${result.unsupported}` : ''
    const location = saved.length ? `\n页面原图已保存：${saved.join('、')}` : ''
    return {
      status: 'success',
      message: `${path}（共 ${totalPages} 页，sha256 ${version.slice(0, 12)}）：${images.map((p) => p.label).join('、')}${note}${fonts}${location}`,
      data: { images: pictures, sha256: version, totalPages, pages: images.map((p) => p.key) },
      ...(saved.length
        ? { fileChanges: saved.map((path) => ({ path, changeType: 'created' as const })) }
        : {}),
    }
  }
}

export const officeTools: ToolSpec[] = [
  {
    ...guideSpec,
    fn: async ({ format }, ctx) =>
      mobileGuide(
        format,
        `${canView(ctx) ? '用 view_office 检查页面。' : '当前模型不接受图片，不能查看页面。'}需要交付 PDF 时，用 export_office_pdf 导出图像型 PDF，不含可检索文字。`,
      ),
  },
  { ...readSpec, requires: [FileReadPort], fn: read },
  { ...writeSpec, requires: [FileReadPort], fn: write },
  { ...viewSpec, requires: [FileReadPort], fn: render('view') },
  { ...pdfSpec, requires: [FileReadPort], fn: render('pdf') },
]
