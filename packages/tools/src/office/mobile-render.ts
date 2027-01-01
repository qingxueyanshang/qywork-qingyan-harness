/** 仅向本机渲染器交付本次读取的快照。返回图片或提交产物前，原件必须仍获授权且版本相同。 */
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chargeImage, globalScopeRoot, type ToolContext, type ToolSpec } from '@qywork/agent'
import { imageSizeOf } from '@qywork/core'
import { withFileLocks } from '../file-lock.ts'
import { treeFs } from '../files/tree-fs.ts'
import { downscaleNote, type ImageRegion, shrinkImage, zoomImage } from '../image.ts'
import { displayPath, resolveInWorkspace, resolveWritablePath, rootsOf } from '../paths.ts'
import { renderLayout } from './mobile-document.ts'
import { commit, formatOf, load, sha } from './mobile-files.ts'
import { pageFileName, regionOf } from './mobile-pages.ts'
import { imagePdf } from './mobile-pdf.ts'
import { MobileOfficePort } from './port.ts'
import { type RenderedPage, RenderPort, type RenderResult } from './render-port.ts'

type Layout = Awaited<ReturnType<typeof renderLayout>>
type Rendered = Extract<RenderResult, { ok: true }>

/** 页码和顺序必须与原稿相符，不在客户端补画缺失的页。 */
function checkPages(layout: Layout, { pages, sheets }: Rendered) {
  const invalid = () => new Error('渲染页不完整或与原稿不符')
  if (!pages.length) throw invalid()
  if (layout.format === 'xlsx') {
    if (!sheets || sheets.length !== layout.sheets.length) throw invalid()
    let n = 0
    for (const [i, sheet] of sheets.entries()) {
      const original = layout.sheets[i]!
      if (
        !original.name ||
        sheet.name !== original.name ||
        Boolean(sheet.hidden) !== original.hidden
      )
        throw invalid()
      // 空的可见表没有绘制区域，隐藏表则不允许交回页面。
      if (
        !Number.isSafeInteger(sheet.pages) ||
        sheet.pages < 0 ||
        (sheet.hidden && sheet.pages !== 0)
      )
        throw invalid()
      if (sheet.ranges && sheet.ranges.length !== sheet.pages) throw invalid()
      for (let j = 0; j < sheet.pages; j++) {
        const page = pages[n++]
        if (page?.key !== `${sheet.name}:${j + 1}` || page.range !== (sheet.ranges?.[j] ?? null))
          throw invalid()
      }
    }
    if (n !== pages.length) throw invalid()
  } else {
    if (sheets || (layout.format === 'pptx' && pages.length !== layout.slides)) throw invalid()
    if (pages.some((p, i) => p.key !== String(i + 1))) throw invalid()
  }
  for (const page of pages) {
    const { png, width, height } = page
    const size = imageSizeOf(png)
    if (
      !size ||
      !width ||
      !height ||
      size.width !== width ||
      size.height !== height ||
      !Buffer.from(png.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      !Buffer.from(png.subarray(-12)).equals(
        Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]),
      )
    )
      throw invalid()
  }
}

async function snapshot(abs: string, files: AsyncDisposableStack) {
  if (treeFs.owns(abs)) return treeFs.stage(abs, files, 0, undefined, await treeFs.stat(abs))
  const dir = join(globalScopeRoot(), 'tree-transfer')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const local = join(dir, crypto.randomUUID())
  await copyFile(abs, local, constants.COPYFILE_EXCL)
  files.defer(() => unlink(local))
  return local
}

async function render(ctx: ToolContext, path: string, abs: string) {
  const renderer = ctx.port(RenderPort)
  if (!renderer || process.platform !== 'android') throw new Error('本机文档渲染服务不可用')
  const root = ctx.workspaceRoot
  const current = () => {
    ctx.signal.throwIfAborted()
    if (
      ctx.workspaceRoot !== root ||
      !ctx.port(MobileOfficePort)?.enabled() ||
      ctx.port(RenderPort) !== renderer
    )
      throw new Error('本次文档渲染已失效')
  }
  current()
  const format = formatOf(abs)
  await using files = new AsyncDisposableStack()
  const local = await snapshot(abs, files)
  const data = await readFile(local)
  const digest = sha(data)
  const layout = await renderLayout(format, data)
  if (treeFs.owns(abs)) await treeFs.stat(abs)
  current()
  const result = await renderer.render(local, format, ctx.signal)
  current()
  if (!result.ok) throw new Error(result.message)
  if (sha(await readFile(local)) !== digest) throw new Error('本次渲染的文档副本已变化')
  checkPages(layout, result)
  const verify = async () => {
    current()
    const source = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true })
    if (source !== abs || sha(await load(source)) !== digest)
      throw Object.assign(new Error('渲染期间原文件已变化，请重新渲染'), {
        errorKind: 'file_changed',
      })
    current()
  }
  const fonts = result.missingFonts.length
    ? `\n以下字体已替换，字形和换行可能不同：${result.missingFonts.join('、')}。`
    : ''
  return { abs, digest, layout, result, verify, current, fonts }
}

type Source = Awaited<ReturnType<typeof render>>
const writable = (ctx: ToolContext, path: string, literal = false) =>
  resolveWritablePath(rootsOf(ctx), path, { literal, followFinalSymlink: false })

/** 只新增文件。目标名已占用时，页面图顺延编号，PDF 保留用户指定的路径并报错。 */
async function save(
  ctx: ToolContext,
  source: Source,
  target: string,
  bytes: Uint8Array,
  numberPng: boolean,
) {
  return withFileLocks([source.abs, target], async () => {
    for (let i = 1; ; i++) {
      source.current()
      const candidate = i === 1 ? target : `${target.slice(0, -4)}-${i}.png`
      const checkPath = async () => {
        if ((await writable(ctx, candidate, true)) !== candidate) throw new Error('保存位置已变化')
      }
      await checkPath()
      try {
        await commit(ctx, candidate, bytes, undefined, async () => {
          await source.verify()
          await checkPath()
          source.current()
        })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        if (numberPng) continue
        throw Object.assign(new Error('目标 PDF 已存在，请指定其他输出文件名'), {
          errorKind: 'file_exists',
        })
      }
      const path = displayPath(ctx.workspaceRoot, candidate)
      const saved = await load(candidate).catch(() => null)
      if (!saved || sha(saved) !== sha(bytes)) return { path, confirmed: false }
      return { path, confirmed: true }
    }
  })
}

async function imageTarget(ctx: ToolContext, value: unknown, count: number) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) return null
  const abs = await writable(ctx, name)
  const ext = extname(abs).toLowerCase()
  if (ext === '.png') {
    if (count > 1) throw new Error('保存多页时 save_to 须为目录')
    return { file: abs } as const
  }
  if (['.jpg', '.jpeg', '.webp'].includes(ext))
    throw new Error('页面原图为 PNG，请指定 .png 文件或目录')
  try {
    const directory = treeFs.owns(abs)
      ? (await treeFs.stat(abs)).kind === 'dir'
      : (await lstat(abs)).isDirectory()
    if (!directory) throw new Error('save_to 不是目录')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  return { dir: abs } as const
}

/** 保存未经缩放的 PNG；只有发给模型的副本按图片输入规则缩放。 */
async function preview(page: RenderedPage, region: ImageRegion | null) {
  const photon = await import('@silvia-odwyer/photon-node')
  const image = photon.PhotonImage.new_from_byteslice(page.png)
  let raw = page.png
  try {
    if (region) {
      const x = Math.round(region.left * page.width),
        y = Math.round(region.top * page.height)
      const right = Math.round(Math.min(1, region.left + region.width) * page.width),
        bottom = Math.round(Math.min(1, region.top + region.height) * page.height)
      if (right <= x || bottom <= y) throw new Error('所选区域没有像素')
      const crop = photon.crop(image, x, y, right, bottom)
      try {
        raw = crop.get_bytes()
      } finally {
        crop.free()
      }
    }
  } finally {
    image.free()
  }
  const zoom = region ? await zoomImage(raw, { left: 0, top: 0, width: 1, height: 1 }) : null
  const fit = zoom ?? (await shrinkImage(raw, 'image/png'))
  const note = zoom
    ? ` · 局部${zoom.scale > 1.01 ? `（放大 ${zoom.scale.toFixed(1)} 倍）` : ''}`
    : downscaleNote(page, imageSizeOf(fit.bytes), 'view_office')
  return { key: page.key, label: page.label + note, raw, fit }
}

export const exportMobilePdf: ToolSpec['fn'] = async (args, ctx) => {
  const path = String(args.path)
  const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true })
  formatOf(abs)
  const requested = typeof args.output === 'string' ? args.output.trim() : ''
  const target = await writable(
    ctx,
    requested || `${abs.slice(0, -extname(abs).length)}.pdf`,
    !requested,
  )
  if (extname(target).toLowerCase() !== '.pdf')
    return {
      status: 'failure',
      executed: false,
      errorKind: 'invalid_tool_arguments',
      message: 'output 必须以 .pdf 结尾',
    }
  const source = await render(ctx, path, abs)
  const { result, layout, digest } = source
  if (result.unsupported)
    return { status: 'failure', message: `渲染器未显示以下内容，未导出 PDF：${result.unsupported}` }
  await source.verify()
  const bytes = await imagePdf(
    result.pages,
    layout.format === 'pptx' ? layout.points : null,
    ctx.signal,
  )
  const landed = await save(ctx, source, target, bytes, false)
  if (!landed.confirmed)
    return {
      status: 'failure',
      resultState: 'unknown',
      message: `已提交 ${landed.path}，但无法确认保存结果，请核对原文件。`,
    }
  return {
    status: 'success',
    message: `已导出图像型 PDF：${landed.path}（${result.pages.length} 页，不含可检索文字）。${source.fonts}`,
    data: {
      path: landed.path,
      source: displayPath(ctx.workspaceRoot, abs),
      sourceSha256: digest,
      sha256: sha(bytes),
      bytes: bytes.length,
      pages: result.pages.length,
      searchable: false,
    },
    fileChanges: [{ path: landed.path, changeType: 'created' }],
  }
}

export const viewMobile: ToolSpec['fn'] = async (args, ctx) => {
  if (ctx.vision === false)
    return { status: 'failure', executed: false, message: '当前模型不接受图片输入，无法查看页面。' }
  const path = String(args.path)
  const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true })
  const keys = Array.isArray(args.pages) ? args.pages.map((p) => String(p).trim()) : []
  const region = regionOf(args.region)
  if (
    args.region !== undefined &&
    (!region ||
      Object.values(args.region as ImageRegion).some((n) => n < 0 || n > 1) ||
      region.left >= 1 ||
      region.top >= 1)
  )
    return {
      status: 'failure',
      executed: false,
      errorKind: 'invalid_tool_arguments',
      message: 'region 须指定页面内的有效区域',
    }
  const dest = await imageTarget(ctx, args.save_to, keys.length || 1)
  const source = await render(ctx, path, abs)
  const { result, digest } = source
  const byKey = new Map(result.pages.map((p) => [p.key, p]))
  const pages = keys.length
    ? keys.map((key) => {
        const page = byKey.get(key)
        if (!page) throw new Error(`未找到页面：${key}。Excel 请使用「工作表名:页码」。`)
        return page
      })
    : [result.pages[0]!]
  const items = []
  for (const page of pages) {
    source.current()
    items.push(await preview(page, region))
  }
  await source.verify()
  const saved: string[] = []
  const changes = () => saved.map((path) => ({ path, changeType: 'created' as const }))
  if (dest) {
    try {
      for (const item of items) {
        const target = dest.file ?? join(dest.dir, pageFileName(abs, item.key, !!region))
        const landed = await save(ctx, source, target, item.raw, true)
        if (!landed.confirmed)
          return {
            status: 'failure',
            resultState: 'unknown',
            message: `已提交 ${landed.path}，但无法确认保存结果`,
            fileChanges: changes(),
          }
        saved.push(landed.path)
      }
      await source.verify()
    } catch (e) {
      if (!saved.length) throw e
      return {
        status: 'failure',
        message: `${e instanceof Error ? e.message : String(e)}。已保存：${saved.join('、')}`,
        fileChanges: changes(),
      }
    }
  }
  const images = items.map(({ fit }) => {
    chargeImage(ctx, imageSizeOf(fit.bytes))
    return { data: Buffer.from(fit.bytes).toString('base64'), mime: fit.mime }
  })
  const missing = result.unsupported ? `\n页面图未显示以下内容：${result.unsupported}` : ''
  const location = saved.length ? `\n页面原图已保存：${saved.join('、')}` : ''
  return {
    status: 'success',
    message: `${displayPath(ctx.workspaceRoot, abs)}（sha256 ${digest.slice(0, 12)}）：${items.map((p) => p.label).join('、')}${missing}${source.fonts}${location}`,
    data: {
      images,
      sha256: digest,
      pages: items.map((item) => item.key),
      totalPages: result.pages.length,
    },
    ...(saved.length ? { fileChanges: changes() } : {}),
  }
}
