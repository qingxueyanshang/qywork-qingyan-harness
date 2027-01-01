/** 覆盖移动端工具注册、受控读写、原件冲突和撤权，使用独立的预览解析器重开三种真实文档。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBatchBudget, Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { parseDocx } from '@qywork/ooxml/docx'
import { parsePptx } from '@qywork/ooxml/pptx'
import { parseXlsx } from '@qywork/ooxml/xlsx'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { extractImages, getDocumentProxy } from 'unpdf'
import { treeFs } from '../files/tree-fs.ts'
import { readHashes } from '../files.ts'
import { registerBuiltinTools } from '../index.ts'
import { inspectDocument, writeDocument } from './mobile-document.ts'
import { MobileOfficePort } from './port.ts'
import { type RenderedPage, RenderPort, type RenderResult } from './render-port.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
let workspace: string
let enabled: boolean
const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), 'mobile-office-')))
  Object.defineProperty(process, 'platform', { value: 'android' })
  enabled = true
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
})

function session(root = workspace, render?: RenderPort['render']) {
  const ports = new Ports([
    provide(MobileOfficePort, { enabled: () => enabled }),
    ...(render ? [provide(RenderPort, { render })] : []),
  ])
  const registry = new ToolRegistry()
  registerBuiltinTools(registry, ports)
  const ctx: ToolContext = {
    workspaceRoot: root,
    conversationId: 'cv_mobile',
    runId: 'rn_mobile',
    model: 'test',
    contextWindow: 200000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), 100000, 25000),
    sink: null,
    port: ports.get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
  const call = (name: string, args: Record<string, unknown>) => registry.execute(name, args, ctx)
  return {
    registry,
    ctx,
    call,
    write: (path: string, args: Record<string, unknown>) => call('write_office', { path, ...args }),
    read: (path: string, range?: string) =>
      call('read_office', { path, ...(range ? { range } : {}) }),
  }
}

test('仅在手机具备受控读写端口时提供三个工具，说明重算和页面条件，不执行脚本', async () => {
  const empty = new ToolRegistry()
  registerBuiltinTools(empty)
  expect(empty.list().filter((t) => t.category === 'office')).toEqual([])
  const { registry, call, write, read } = session()
  expect(
    registry
      .list()
      .filter((t) => t.category === 'office')
      .map((t) => [t.name, t.permissionEffect]),
  ).toEqual([
    ['read_office_guide', 'read'],
    ['read_office', 'read'],
    ['write_office', 'write'],
  ])
  for (const format of ['docx', 'pptx', 'xlsx']) {
    const result = await call('read_office_guide', { format })
    expect(result.status).toBe('success')
    expect(result.message).toContain('不提供页面渲染或 PDF 导出')
    expect(result.message).toContain('需要执行端提供文档渲染服务且模型接受图片')
    if (format === 'xlsx') expect(result.message).toContain('保存时重算支持的本表数值公式')
    else expect(result.message).toContain('修改后的正文')
  }
  for (const name of ['view_office', 'export_office_pdf'])
    expect((await call(name, { path: '稿.docx' })).errorKind).toBe('unregistered_tool_call')
  expect(await write('稿.docx', { paragraphs: ['文本'], script: 'make.py' })).toMatchObject({
    executed: false,
    errorKind: 'invalid_tool_arguments',
  })
  expect(
    (await write('稿.docx', { paragraphs: ['文本'], slides: [{ title: '标题' }] })).status,
  ).toBe('failure')
  expect((await write('稿.docm', { paragraphs: ['文本'] })).status).toBe('failure')
  enabled = false
  expect((await write('稿.docx', { paragraphs: ['文本'] })).executed).toBe(false)
  expect((await read('稿.docx')).executed).toBe(false)
  expect(await readdir(workspace)).toEqual([])
})

/** 渲染端口的回执样本，颜色和位置用于核对选页、裁切与 PDF 转换，不代表设备验收。 */
function page(key: string, rgb = 0, range: string | null = null): RenderedPage {
  const pixels = new Uint8Array(8 * 4 * 4)
  for (let i = 0; i < 32; i++) pixels.set([rgb, i, 255 - rgb, 255], i * 4)
  const image = new PhotonImage(pixels, 8, 4)
  try {
    return {
      key,
      label: range ? `${key}（${range}）` : `第 ${key} 页`,
      width: 8,
      height: 4,
      range,
      png: image.get_bytes(),
    }
  } finally {
    image.free()
  }
}
function rendered(...pages: RenderedPage[]): Extract<RenderResult, { ok: true }> {
  return { ok: true, pages, sheets: null, unsupported: null, missingFonts: [] }
}

test('本机视图只接收已授权文档快照，按请求选页和裁切，原尺寸 PNG 重名不覆盖', async () => {
  const path = '图册.pptx'
  const abs = join(workspace, path)
  const first = page('1', 10),
    second = page('2', 200)
  let snapshot = ''
  const { write, call, ctx, registry } = session(workspace, async (local, format, signal) => {
    snapshot = local
    expect(local).not.toBe(abs)
    expect(format).toBe('pptx')
    expect(signal).toBe(ctx.signal)
    expect(await readFile(local)).toEqual(await readFile(abs))
    return { ...rendered(first, second), missingFonts: ['字体甲'], unsupported: 'SmartArt 1' }
  })
  expect(registry.get('view_office')?.permissionEffect).toBe('write')
  expect((await write(path, { slides: [{ title: '甲' }, { title: '乙' }] })).status).toBe('success')
  expect((await call('read_office_guide', { format: 'pptx' })).message).toContain('用 view_office')
  const result = await call('view_office', { path, pages: ['2', '1'], save_to: '原图' })
  expect(result.status).toBe('success')
  expect(result.message).toContain('第 2 页、第 1 页')
  expect(result.message).toContain('SmartArt 1')
  expect(result.message).toContain('字体甲')
  expect(result.data?.images).toEqual(
    [second, first].map((p) => ({
      mime: 'image/png',
      data: Buffer.from(p.png).toString('base64'),
    })),
  )
  expect(existsSync(snapshot)).toBe(false)
  const output = join(workspace, '原图', '图册-p2.png')
  expect(await readFile(output)).toEqual(Buffer.from(second.png))
  const detail = await call('view_office', {
    path,
    pages: ['1'],
    region: { left: 0.5, top: 0, width: 0.5, height: 0.5 },
    save_to: '原图/图册-p2.png',
  })
  expect(detail.fileChanges).toEqual([{ path: '原图/图册-p2-2.png', changeType: 'created' }])
  const crop = PhotonImage.new_from_byteslice(
    await readFile(join(workspace, '原图', '图册-p2-2.png')),
  )
  expect([crop.get_width(), crop.get_height()]).toEqual([4, 2])
  expect([...crop.get_raw_pixels().slice(0, 4)]).toEqual([10, 4, 245, 255])
  crop.free()
  expect(await readFile(output)).toEqual(Buffer.from(second.png))
  expect(detail.message).toContain('放大 4.0 倍')
  expect((await call('view_office', { path, pages: ['2', '3'], save_to: '不应保存' })).status).toBe(
    'failure',
  )
  expect(existsSync(join(workspace, '不应保存'))).toBe(false)
})

test('Excel 使用可见工作表的分页和区域，不接受隐藏页或不完整清单', async () => {
  const path = '分表.xlsx'
  const result = {
    ...rendered(page('甲:1', 1, 'A1:C1'), page('甲:2', 2, 'A2:C2')),
    sheets: [
      { name: '甲', pages: 2, ranges: ['A1:C1', 'A2:C2'] },
      { name: '乙', pages: 0, hidden: true as const, ranges: null },
    ],
  }
  const { write, call } = session(workspace, async () => result)
  await write(path, {
    sheets: [
      {
        name: '甲',
        rows: [
          [1, 2, 3],
          [4, 5, 6],
        ],
      },
      { name: '乙', rows: [[9]] },
    ],
  })
  const abs = join(workspace, path)
  const pkg = unzipSync(await readFile(abs))
  const book = 'xl/workbook.xml'
  pkg[book] = strToU8(strFromU8(pkg[book]!).replace('name="乙"', 'name="乙" state="hidden"'))
  await writeFile(abs, zipSync(pkg))
  const selected = await call('view_office', { path, pages: ['甲:2'] })
  expect(selected.status).toBe('success')
  expect(selected.message).toContain('A2:C2')
  expect((await call('view_office', { path })).data?.pages).toEqual(['甲:1'])
  expect((await call('view_office', { path, pages: ['乙:1'] })).status).toBe('failure')
  const exported = await call('export_office_pdf', { path, output: '分表-打印.pdf' })
  expect(exported.data?.pages).toBe(2)
  result.sheets.pop()
  expect((await call('export_office_pdf', { path })).status).toBe('failure')
  expect(existsSync(join(workspace, '分表.pdf'))).toBe(false)
  expect((await call('view_office', { path })).status).toBe('failure')
})

test('工作簿首表为空时沿用渲染器的零页记录，默认查看第一张有内容的工作表', async () => {
  const path = '首表空白.xlsx'
  const { call, write } = session(workspace, async () => ({
    ...rendered(page('数据:1', 5, 'A1:A1')),
    sheets: [
      { name: '空白', pages: 0, ranges: [] },
      { name: '数据', pages: 1, ranges: ['A1:A1'] },
    ],
  }))
  expect(
    (
      await write(path, {
        sheets: [
          { name: '空白', rows: [[null]] },
          { name: '数据', rows: [[1]] },
        ],
      })
    ).status,
  ).toBe('success')
  expect((await call('view_office', { path })).data?.pages).toEqual(['数据:1'])
  expect((await call('export_office_pdf', { path })).data?.pages).toBe(1)
})

test('缺少读写端口、无视觉输入、关闭服务、越界、拒绝权限、伪装文档与 PDF 原件均不启动渲染', async () => {
  const registry = new ToolRegistry()
  let used = false
  const render: RenderPort['render'] = async () => {
    used = true
    return rendered(page('1'))
  }
  registerBuiltinTools(registry, new Ports([provide(RenderPort, { render })]))
  expect(registry.list().filter((t) => t.category === 'office')).toEqual([])
  const { write, call, ctx } = session(workspace, render)
  const path = '项目.docx'
  await write(path, { paragraphs: ['内容'] })
  await writeFile(join(workspace, '假稿.pptx'), await readFile(join(workspace, path)))
  await writeFile(join(workspace, '扫描.pdf'), '%PDF-1.7')
  for (const args of [
    { path: '扫描.pdf' },
    { path: '假稿.pptx' },
    { path, save_to: '../图.png' },
    { path, save_to: '.qy/图.png' },
    { path, region: { left: 1, top: 0, width: 1, height: 1 } },
  ])
    expect((await call('view_office', args)).status).toBe('failure')
  for (const output of ['../越界.pdf', '.qy/导出.pdf', '错误.docx'])
    expect((await call('export_office_pdf', { path, output })).status).toBe('failure')
  expect((await call('export_office_pdf', { path: '扫描.pdf' })).status).toBe('failure')
  ctx.vision = false
  expect((await call('view_office', { path })).message).toContain('当前模型不接受图片')
  ctx.vision = true
  enabled = false
  expect((await call('view_office', { path })).executed).toBe(false)
  expect((await call('export_office_pdf', { path })).executed).toBe(false)
  enabled = true
  ctx.requestPermission = async () => ({ allowed: false, reason: '不同意' })
  expect((await call('view_office', { path })).errorKind).toBe('permission_denied')
  expect((await call('export_office_pdf', { path })).errorKind).toBe('permission_denied')
  expect(used).toBe(false)
})

test('渲染结果迟到时重新核对原件、开关和取消状态，不交付图片或写入文件', async () => {
  const path = '源.docx'
  for (const tool of ['view_office', 'export_office_pdf'])
    for (const event of [
      '原件变化',
      '快照变化',
      '切换项目',
      '关闭',
      '中止',
      '未完成',
      '无页',
      '无效图片',
    ]) {
      const ac = new AbortController()
      const abs = join(workspace, path)
      await writeFile(abs, await writeDocument('docx', { paragraphs: [event] }))
      let snapshot = ''
      const { call, ctx } = session(workspace, async (local) => {
        snapshot = local
        if (event === '原件变化')
          await writeFile(abs, await writeDocument('docx', { paragraphs: ['新版本'] }))
        if (event === '快照变化')
          await writeFile(local, await writeDocument('docx', { paragraphs: ['替换'] }))
        if (event === '切换项目') ctx.workspaceRoot = join(workspace, '其他项目')
        if (event === '关闭') enabled = false
        if (event === '中止') ac.abort()
        if (event === '未完成') return { ok: false, message: '本机已断开' }
        if (event === '无页') return rendered()
        if (event === '无效图片') return rendered({ ...page('1'), png: Uint8Array.of(1, 2) })
        return rendered(page('1'))
      })
      ctx.signal = ac.signal
      const result = await call(
        tool,
        tool === 'view_office' ? { path, save_to: '页.png' } : { path },
      )
      expect(result.status).toBe('failure')
      expect(result.data?.images).toBeUndefined()
      expect(snapshot).not.toBe('')
      expect(existsSync(snapshot)).toBe(false)
      expect(await readdir(workspace)).toEqual([path])
      enabled = true
    }
})

test('PDF 逐页保留幻灯片的物理尺寸与每个像素，不产生文字层，导出不要求模型接受图片', async () => {
  const pages = [page('1', 40), page('2', 240)]
  const { ctx, registry, call, write } = session(workspace, async () => ({
    ...rendered(...pages),
    missingFonts: ['甲字体'],
  }))
  expect(registry.get('export_office_pdf')?.permissionEffect).toBe('write')
  const path = '图册.pptx'
  const created = await write(path, { slides: [{ title: '标题一' }, { title: '标题二' }] })
  ctx.vision = false
  const guide = await call('read_office_guide', { format: 'pptx' })
  expect(guide.message).toContain('不含可检索文字')
  expect(guide.message).toContain('不能查看页面')
  const result = await call('export_office_pdf', { path })
  expect(result.status).toBe('success')
  expect(result.message).toContain('不含可检索文字')
  expect(result.message).toContain('甲字体')
  expect(result.fileChanges).toEqual([{ path: '图册.pdf', changeType: 'created' }])
  const pdf = await readFile(join(workspace, '图册.pdf'))
  expect(result.data).toMatchObject({
    pages: 2,
    searchable: false,
    sha256: sha(pdf),
    sourceSha256: created.data?.sha256,
  })
  const doc = await getDocumentProxy(new Uint8Array(pdf))
  try {
    expect(doc.numPages).toBe(2)
    for (const i of [1, 2]) {
      const p = await doc.getPage(i)
      expect(p.view).toEqual([0, 0, 960, 540])
      expect((await p.getTextContent()).items).toHaveLength(0)
      const images = await extractImages(doc, i)
      expect(images).toHaveLength(1)
      const image = images[0]!
      expect([image.width, image.height, image.channels]).toEqual([8, 4, 3])
      const rgb = i === 1 ? 40 : 240
      expect([...image.data]).toEqual(
        Array.from({ length: 32 }, (_, n) => [rgb, n, 255 - rgb]).flat(),
      )
    }
  } finally {
    await doc.loadingTask.destroy()
  }
  expect((await call('export_office_pdf', { path })).errorKind).toBe('file_exists')
  expect(await readFile(join(workspace, '图册.pdf'))).toEqual(pdf)
})

test('缺页、重复页、错误尺寸和缺少内容均拒绝生成残缺 PDF', async () => {
  const path = '缺页.pptx'
  await writeFile(
    join(workspace, path),
    await writeDocument('pptx', { slides: [{ title: '首页' }, { title: '次页' }] }),
  )
  for (const result of [
    rendered(page('1')),
    rendered(page('1'), page('1')),
    rendered(page('1'), { ...page('2'), height: 3 }),
    { ...rendered(page('1'), page('2')), unsupported: '图表 1' },
  ]) {
    const { call } = session(workspace, async () => result)
    const output = await call('export_office_pdf', { path })
    expect(output.status).toBe('failure')
    expect(output.fileChanges).toBeUndefined()
    if (result.unsupported) expect(output.message).toContain('图表 1')
    expect(await readdir(workspace)).toEqual([path])
  }
})

test('只读附件可导出到项目，不能写回附件目录；并发导出同名 PDF 只有一份成功', async () => {
  const dir = join(workspace, '项目')
  await mkdir(dir)
  const source = join(workspace, '原稿.docx')
  const original = await writeDocument('docx', { paragraphs: ['内容'] })
  await writeFile(source, original)
  const { call, ctx } = session(dir, async () => rendered(page('1')))
  const args = { path: source, output: '资料/结果.pdf' }
  expect((await call('export_office_pdf', args)).errorKind).toBe('path_out_of_workspace')
  ctx.readOnlyRoots = [source]
  expect((await call('export_office_pdf', { path: source })).errorKind).toBe(
    'path_out_of_workspace',
  )
  const both = await Promise.all([call('export_office_pdf', args), call('export_office_pdf', args)])
  expect(both.filter((r) => r.status === 'success')).toHaveLength(1)
  expect(both.filter((r) => r.errorKind === 'file_exists')).toHaveLength(1)
  expect(await readdir(join(dir, '资料'))).toEqual(['结果.pdf'])
  expect(await readFile(source)).toEqual(Buffer.from(original))
  expect(existsSync(join(workspace, '原稿.pdf'))).toBe(false)
})

test('Word 修改只改变目标段落，重开后正文、特殊字符和原有部件仍可读取', async () => {
  const path = '文档/简报.docx'
  const abs = join(workspace, path)
  const { write, read, ctx } = session()
  const created = await write(path, { paragraphs: ['简报', '待修订', 'A < B & C ✅'] })
  expect(created.fileChanges).toEqual([{ path, changeType: 'created' }])
  const before = await readFile(abs)
  expect(readHashes(ctx).get(abs)).toBe(sha(before))
  const excerpt = await read(path, 'P2-P3')
  expect(excerpt.message).toContain('P3 A < B & C ✅')
  expect(excerpt.message).not.toContain('P1 简报')
  const result = await write(path, { edits: [{ target: 'P2', value: '明确范围 & <时间>' }] })
  expect(result.fileChanges).toEqual([{ path, changeType: 'modified' }])
  const saved = await readFile(abs)
  expect(result.data?.sha256).toBe(sha(saved))
  const zip = unzipSync(saved)
  expect(zip['word/styles.xml']).toEqual(unzipSync(before)['word/styles.xml']!)
  const doc = await parseDocx(new Uint8Array(saved))
  if (!doc.ok) throw new Error(JSON.stringify(doc.failure))
  expect(doc.value.body).toHaveLength(3)
  expect(JSON.stringify(doc.value.body[1])).toContain('明确范围 & <时间>')
  expect((await session().read(path)).message).toContain(
    'P1 简报\nP2 明确范围 & <时间>\nP3 A < B & C ✅',
  )
  expect((await read(path, 'P1-P4')).status).toBe('failure')
})

test('PPT 按演示顺序定位文本，重开两页的原生文本框，保留母版和其他页', async () => {
  const path = '复核.pptx'
  const { write, read } = session()
  const first = await write(path, {
    slides: [
      { title: '范围', body: '启动\n完成' },
      { title: '复核', body: '待确认' },
    ],
  })
  expect(first.status).toBe('success')
  const bytes = await readFile(join(workspace, path))
  const page = await read(path, '2')
  expect(page.message).toContain('S2:T2 待确认')
  expect(page.message).not.toContain('S1:T1')
  expect((await write(path, { edits: [{ target: 'S2:T2', value: '已确认' }] })).status).toBe(
    'success',
  )
  const updated = await readFile(join(workspace, path))
  expect(unzipSync(updated)['ppt/slides/slide1.xml']).toEqual(
    unzipSync(bytes)['ppt/slides/slide1.xml']!,
  )
  const ppt = await parsePptx(new Uint8Array(updated))
  if (!ppt.ok) throw new Error(JSON.stringify(ppt.failure))
  expect(ppt.value.slides).toHaveLength(2)
  expect(ppt.value.masters).toHaveLength(1)
  expect(ppt.value.slides[1]?.shapes).toHaveLength(2)
  expect(JSON.stringify(ppt.value.slides[1]?.shapes)).toContain('已确认')
  expect((await read(path)).message).toContain('S1:T3 完成')
})

test('Excel 保留单元格类型和原公式，输入变化后按最新值重算并更新缓存', async () => {
  const path = '统计.xlsx'
  const abs = join(workspace, path)
  const { write, read } = session()
  const result = await write(path, {
    sheets: [
      {
        name: '统计',
        rows: [
          ['单价', '数量', '合计'],
          [2, 3, { formula: 'A2*B2' }],
        ],
      },
      { name: '附表', rows: [[true, null, '=A1+1', { formula: 'SUM(A1:B1)' }]] },
    ],
  })
  expect(result.data?.recalculation).toEqual({ calculated: 2, skipped: 0 })
  expect(result.message).toContain('已重算 2 个公式')
  const pkg = unzipSync(await readFile(abs))
  const sheet = 'xl/worksheets/sheet1.xml'
  expect(strFromU8(pkg[sheet]!)).toContain('<f>A2*B2</f><v>6</v>')
  const source = await read(path, '统计')
  expect(source.message).toContain('统计!C2 =A2*B2（缓存：6）')
  expect(source.message).not.toContain('附表!')
  expect((await write(path, { edits: [{ target: '统计!B2', value: 5 }] })).status).toBe('success')
  const xlsx = await parseXlsx(new Uint8Array(await readFile(abs)))
  if (!xlsx.ok) throw new Error(JSON.stringify(xlsx.failure))
  const [one, two] = xlsx.value.sheets
  if (one?.kind !== 'worksheet' || two?.kind !== 'worksheet') throw new Error('工作表缺失')
  expect(one.cells.get(1)?.get(1)?.value).toEqual({ type: 'number', value: 5 })
  expect(one.cells.get(1)?.get(2)?.value).toEqual({ type: 'number', value: 10 })
  expect(two.cells.get(0)?.get(0)?.value).toEqual({ type: 'boolean', value: true })
  expect(two.cells.get(0)?.get(2)?.value).toMatchObject({ type: 'string', value: '=A1+1' })
  expect((await read(path)).message).toContain('统计!C2 =A2*B2（缓存：10）')
  expect(strFromU8(unzipSync(await readFile(abs))[sheet]!)).toContain('<f>A2*B2</f><v>10</v>')
})

test('同表乱序依赖和区域聚合按最新值计算，公式换成常量和常量换成公式都重算下游', async () => {
  const { write, read } = session()
  const path = '依赖.xlsx'
  const formula = (formula: string) => ({ formula })
  const result = await write(path, {
    sheets: [
      {
        name: '汇总',
        rows: [
          [
            formula('B1+C1*2'),
            formula('SUM(A2:C2)'),
            formula('AVERAGE(A2:C2)'),
            formula('MAX(A2:C2)-MIN(A2:C2)'),
            formula('COUNT(A2:F2)'),
          ],
          [1, 2, 3, true, '文字', null],
          [formula('-($B$2+2)*C2/2'), formula('SUM(XFD1:XFD1048576)'), formula('A1+A1')],
        ],
      },
    ],
  })
  expect(result.data?.recalculation).toEqual({ calculated: 8, skipped: 0 })
  const initial = (await read(path)).message
  for (const expected of [
    'B1+C1*2（缓存：10）',
    'SUM(A2:C2)（缓存：6）',
    'AVERAGE(A2:C2)（缓存：2）',
    'MAX(A2:C2)-MIN(A2:C2)（缓存：2）',
    'COUNT(A2:F2)（缓存：3）',
    '-($B$2+2)*C2/2（缓存：-6）',
    'SUM(XFD1:XFD1048576)（缓存：0）',
    'A1+A1（缓存：20）',
  ])
    expect(initial).toContain(expected)
  const change = await write(path, {
    edits: [
      { target: '汇总!A2', value: formula('B2+3') },
      { target: '汇总!C1', value: 4 },
    ],
  })
  expect(change.data?.recalculation).toEqual({ calculated: 8, skipped: 0 })
  const current = (await read(path)).message
  expect(current).toContain('A2 =B2+3（缓存：5）')
  expect(current).toContain('B1 =SUM(A2:C2)（缓存：10）')
  expect(current).toContain('A1 =B1+C1*2（缓存：18）')
  expect(current).toContain('C3 =A1+A1（缓存：36）')
})

test('既有跨表和未知函数、循环、除零及依赖项不使用旧值，不影响独立公式', async () => {
  const { write, read } = session()
  const path = '边界.xlsx'
  const abs = join(workspace, path)
  const rows = [
    [
      1,
      ...[
        'A1+1',
        'B1+1',
        'SUM(A1:C1)',
        'F1+1',
        'E1+1',
        '1/0',
        'G1*2',
        'A1+2',
        'A1+3',
        'AVERAGE(A2:B2)',
      ].map((formula) => ({ formula })),
    ],
  ]
  const created = await write(path, {
    sheets: [
      { name: '汇总', rows },
      { name: '输入', rows: [[10]] },
    ],
  })
  expect(created.data?.recalculation).toEqual({ calculated: 5, skipped: 5 })
  const pkg = unzipSync(await readFile(abs))
  const sheet = 'xl/worksheets/sheet1.xml'
  pkg[sheet] = strToU8(
    strFromU8(pkg[sheet]!)
      .replace('<f>A1+1</f>', '<f>ROUND(A1,2)</f>')
      .replace('<f>A1+3</f>', '<f>输入!A1</f>'),
  )
  await writeFile(abs, zipSync(pkg))
  expect((await read(path)).message).toContain('ROUND(A1,2)（缓存：2）')
  const modified = await write(path, { edits: [{ target: '汇总!A1', value: 8 }] })
  expect(modified.data?.recalculation).toEqual({ calculated: 1, skipped: 9 })
  expect(modified.message).toContain('9 个公式未能重算')
  const message = (await read(path)).message
  for (const expr of [
    'ROUND(A1,2)',
    'B1+1',
    'SUM(A1:C1)',
    'F1+1',
    'E1+1',
    '1/0',
    'G1*2',
    '输入!A1',
    'AVERAGE(A2:B2)',
  ])
    expect(message).toContain(`=${expr}（无缓存）`)
  expect(message).toContain('=A1+2（缓存：10）')
  const saved = strFromU8(unzipSync(await readFile(abs))[sheet]!)
  expect(saved.match(/<f>/g)).toHaveLength(10)
  expect(saved.match(/<v>/g)).toHaveLength(2)
})

test('拒绝外部公式、错误文件类型与无效编辑；整批失败不改原件', async () => {
  const { write, read } = session()
  const path = '原稿.docx'
  const abs = join(workspace, path)
  await write(path, { paragraphs: ['甲', '乙'] })
  const before = await readFile(abs)
  for (const target of ['P1', 'P3']) {
    expect(
      (
        await write(path, {
          edits: [
            { target: 'P1', value: '更新' },
            { target, value: '错误' },
          ],
        })
      ).status,
    ).toBe('failure')
    expect(await readFile(abs)).toEqual(before)
  }
  for (const formula of [
    'HYPERLINK("https://example.com")',
    '[外部.xlsx]Sheet1!A1',
    'WEBSERVICE(A1)',
    'XFE1+1',
  ]) {
    expect(
      (await write('额外.xlsx', { sheets: [{ name: '统计', rows: [[{ formula }]] }] })).status,
    ).toBe('failure')
  }
  expect(
    (
      await write('额外.xlsx', {
        sheets: [
          { name: '统计', rows: [[1]] },
          { name: '统计', rows: [[2]] },
        ],
      })
    ).status,
  ).toBe('failure')
  await expect(inspectDocument('pptx', before)).rejects.toThrow('文档类型不符')
  const macro = unzipSync(before)
  macro['word/vbaProject.bin'] = Uint8Array.of(1)
  await writeFile(abs, zipSync(macro))
  expect((await read(path)).status).toBe('failure')
  expect(await readdir(workspace)).toEqual([path])
})

test('新建不覆盖，修改先读且版本冲突时不替换其他会话的内容', async () => {
  const first = session(),
    second = session()
  const path = '简报.docx'
  const args = { paragraphs: ['原文'] }
  expect((await first.write(path, args)).status).toBe('success')
  const original = await readFile(join(workspace, path))
  const duplicate = await second.write(path, { paragraphs: ['另一份同名文档'] })
  expect(duplicate.errorKind).toBe('file_exists')
  expect(duplicate.fileChanges).toBeUndefined()
  expect(await readFile(join(workspace, path))).toEqual(original)
  const edits = [{ target: 'P1', value: '会话甲' }]
  expect((await second.write(path, { edits })).executed).toBe(false)
  await second.read(path)
  expect((await first.write(path, { edits })).status).toBe('success')
  expect((await second.write(path, { edits: [{ target: 'P1', value: '会话乙' }] })).errorKind).toBe(
    'file_changed',
  )
  expect((await second.read(path)).message).toContain('P1 会话甲')
  expect(await readdir(workspace)).toEqual([path])
})

test('写完后取消：独占新建移除本次文件，修改移除副本并保留原件与读取版本', async () => {
  const path = '取消.docx'
  const abs = join(workspace, path)
  const original = await writeDocument('docx', { paragraphs: ['原文'] })
  for (const edit of [false, true]) {
    const { ctx, read, write } = session()
    if (edit) {
      await writeFile(abs, original, { flag: 'wx' })
      expect((await read(path)).status).toBe('success')
    }
    const abort = new AbortController()
    let candidate: Uint8Array | undefined
    // 在提交前读取取消信号时，确认本次文件已有实际内容，再撤销；不依赖定时器或写盘时长。
    Object.defineProperty(ctx, 'signal', {
      get() {
        if (!abort.signal.aborted) {
          const name = readdirSync(workspace).find((n) => (edit ? n.endsWith('.part') : n === path))
          if (name) {
            const bytes = readFileSync(join(workspace, name))
            if (bytes.length) {
              candidate = bytes
              abort.abort()
            }
          }
        }
        return abort.signal
      },
    })
    const result = await write(
      path,
      edit ? { edits: [{ target: 'P1', value: '新文' }] } : { paragraphs: ['新文'] },
    )
    expect(abort.signal.aborted).toBe(true)
    expect(await inspectDocument('docx', candidate!)).toContain('新文')
    expect(result.status).toBe('failure')
    expect(result.fileChanges).toBeUndefined()
    expect(await readdir(workspace)).toEqual(edit ? [path] : [])
    expect(readHashes(ctx).get(abs)).toBe(edit ? sha(original) : null)
    if (edit) expect(await readFile(abs)).toEqual(Buffer.from(original))
  }
})

test('权限拒绝、只读附件、项目外路径及中止不产生写入', async () => {
  const root = join(workspace, '项目')
  await mkdir(root)
  const { ctx, write, read } = session(root)
  const file = join(workspace, '附件.docx')
  const args = { paragraphs: ['附件正文'] }
  const bytes = await writeDocument('docx', args)
  await writeFile(file, bytes)
  ctx.readOnlyRoots = [file]
  ctx.unrestrictedPaths = true
  expect((await read(file)).message).toContain('附件正文')
  expect((await write(file, { edits: [{ target: 'P1', value: '修改' }] })).errorKind).toBe(
    'path_out_of_workspace',
  )
  expect((await write('../越界.docx', args)).errorKind).toBe('path_out_of_workspace')
  expect((await write('.qy/插件.docx', args)).status).toBe('failure')
  ctx.requestPermission = async () => ({ allowed: false, reason: '拒绝' })
  expect((await write('拒绝.docx', args)).errorKind).toBe('permission_denied')
  ctx.requestPermission = async () => ({ allowed: true })
  ctx.signal = AbortSignal.abort()
  expect((await write('中止.docx', args)).status).toBe('failure')
  expect(await readdir(root)).toEqual([])
  expect(await readFile(file)).toEqual(Buffer.from(bytes))
})

test('授权原目录渲染时只传本次快照，撤权不写回，独占提交后重新读取 PDF 与 PNG', async () => {
  const id = 'c'.repeat(64),
    root = treeFs.root(id)
  const path = '报告.docx',
    output = '报告.pdf'
  const original = await writeDocument('docx', { paragraphs: ['原稿'] })
  await writeFile(join(workspace, path), original)
  const transfer = join(process.env.QYWORK_HOME!, 'tree-transfer')
  const oldSocket = process.env.QYWORK_HOST_SOCKET,
    oldFetch = globalThis.fetch
  let revoked = false,
    revokeOnReturn = true
  const { call } = session(root, async (snapshot) => {
    expect(snapshot.startsWith(transfer)).toBe(true)
    expect(await readFile(snapshot)).toEqual(Buffer.from(original))
    revoked = revokeOnReturn
    return rendered(page('1', 23))
  })
  process.env.QYWORK_HOST_SOCKET = join(workspace, 'socket')
  globalThis.fetch = (async (url, init) => {
    expect(url).toBe('http://host/tree')
    const req = JSON.parse(String(init?.body))
    expect(req.id).toBe(id)
    if (revoked) return Response.json({ code: 'EACCES', message: '授权已撤回' }, { status: 403 })
    if (req.path === '') return Response.json({ kind: 'dir', name: '已授权', mtimeMs: 0, size: 0 })
    expect([path, output, '预览.png']).toContain(req.path)
    const file = join(workspace, req.path)
    if (req.op === 'stat') {
      if (!existsSync(file)) return Response.json({ code: 'ENOENT' }, { status: 404 })
      const info = await stat(file)
      return Response.json({ kind: 'file', name: req.path, mtimeMs: info.mtimeMs, size: info.size })
    }
    const staged = join(transfer, req.file)
    if (req.op === 'read') await writeFile(staged, await readFile(file), { flag: 'wx' })
    else if (req.op === 'write') {
      expect(req.expected).toBeUndefined()
      if (existsSync(file)) return Response.json({ code: 'EEXIST' }, { status: 409 })
      await writeFile(file, await readFile(staged), { flag: 'wx' })
    } else throw new Error('意外的文件操作')
    return Response.json({})
  }) as typeof fetch
  try {
    for (const name of ['view_office', 'export_office_pdf']) {
      revoked = false
      const result = await call(
        name,
        name === 'view_office' ? { path, save_to: '预览.png' } : { path },
      )
      expect(result.status).toBe('failure')
      expect(result.message).toContain('授权已撤回')
      expect(await readdir(workspace)).toEqual([path])
      expect(await readdir(transfer)).toEqual([])
    }
    revoked = false
    revokeOnReturn = false
    expect((await call('view_office', { path, save_to: '预览.png' })).status).toBe('success')
    expect(await readFile(join(workspace, '预览.png'))).toEqual(Buffer.from(page('1', 23).png))
    const result = await call('export_office_pdf', { path })
    expect(result.status).toBe('success')
    expect(result.data?.sha256).toBe(sha(await readFile(join(workspace, output))))
    expect((await call('export_office_pdf', { path })).errorKind).toBe('file_exists')
    expect(await readFile(join(workspace, path))).toEqual(Buffer.from(original))
    expect(await readdir(transfer)).toEqual([])
    expect(existsSync(join(root, output))).toBe(false)
  } finally {
    globalThis.fetch = oldFetch
    if (oldSocket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = oldSocket
  }
})

test('授权目录仅访问原件，提交时传入原始字节版本；撤权和冲突不写入同名私有目录', async () => {
  const socket = process.env.QYWORK_HOST_SOCKET
  const fetch = globalThis.fetch
  const id = 'b'.repeat(64)
  const root = treeFs.root(id)
  const transfer = join(process.env.QYWORK_HOME!, 'tree-transfer')
  const path = '授权.docx'
  const original = join(workspace, path)
  const abs = join(root, path)
  const { read, write } = session(root)
  let revoked = false,
    changeOnCommit = false
  const other = await writeDocument('docx', { paragraphs: ['其他应用'] })
  let submitted: string | undefined
  process.env.QYWORK_HOST_SOCKET = join(workspace, 'socket')
  // 仅替代宿主响应，文件仍通过实际交接目录和版本校验传输。
  globalThis.fetch = (async (url, init) => {
    expect(url).toBe('http://host/tree')
    const req = JSON.parse(String(init?.body))
    expect(req.id).toBe(id)
    if (revoked) return Response.json({ code: 'EACCES', message: '授权已撤回' }, { status: 403 })
    if (req.path === '') return Response.json({ kind: 'dir', name: '原目录', size: 0, mtimeMs: 0 })
    expect(req.path).toBe(path)
    if (req.op === 'stat') {
      const info = await stat(original)
      return Response.json({ kind: 'file', name: path, mtimeMs: info.mtimeMs, size: info.size })
    }
    const file = join(transfer, req.file)
    if (req.op === 'read') await writeFile(file, await readFile(original), { flag: 'wx' })
    else if (req.op === 'write') {
      submitted = req.expected
      if (changeOnCommit) await writeFile(original, other)
      if (submitted && submitted !== sha(await readFile(original)))
        return Response.json({ code: 'ESTALE', message: '已修改' }, { status: 409 })
      await writeFile(original, await readFile(file), { flag: submitted ? 'w' : 'wx' })
    } else throw new Error(`未实现的宿主请求：${req.op}`)
    return Response.json({})
  }) as typeof fetch
  try {
    expect((await write(path, { paragraphs: ['第一版'] })).status).toBe('success')
    const digest = sha(await readFile(original))
    await read(path)
    const edits = [{ target: 'P1', value: '修订稿' }]
    expect((await write(path, { edits })).status).toBe('success')
    expect(submitted).toBe(digest)
    expect(await inspectDocument('docx', await readFile(original))).toContain('修订稿')
    changeOnCommit = true
    expect((await write(path, { edits })).errorKind).toBe('file_changed')
    revoked = true
    expect((await read(path)).status).toBe('failure')
    expect((await write(path, { edits })).status).toBe('failure')
    expect(await readFile(original)).toEqual(Buffer.from(other))
    expect(await readdir(transfer)).toEqual([])
    expect(existsSync(abs)).toBe(false)
  } finally {
    globalThis.fetch = fetch
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
  }
})
