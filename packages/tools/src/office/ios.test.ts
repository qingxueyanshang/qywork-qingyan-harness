/** 覆盖 iOS Office 工具、移动端 ZIP 读取和现有文件桥；只替代原生回执，测试文件使用独立目录。 */
import { beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { ToolOutcome } from '@qywork/agent/loop'
import { strFromU8, unzipSync, zipSync } from 'fflate'
import { inspectDocument, writeDocument } from './mobile-document.ts'

let code: string
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ios-office-runtime-'))
  const entry = join(dir, 'test-entry.ts')
  const local = resolve(import.meta.dir, '../../../../apps/ios/Local').replaceAll('\\', '/')
  writeFileSync(
    entry,
    `
    import ${JSON.stringify(`${local}/environment.ts`)}
    import { officeTools } from ${JSON.stringify(`${local}/office.ts`)}
    import { deliver } from ${JSON.stringify(`${local}/native.ts`)}
    import { ToolRegistry, Ports, provide } from '@qywork/agent/loop'
    import { DEFAULT_DENSITY } from '@qywork/ai/text'
    import { openBatchBudget } from ${JSON.stringify(`${local}/../../../packages/agent/src/delivery.ts`)}
    import { FileReadPort } from '@qywork/tools/file-reads'
    const registry = new ToolRegistry()
    for(const spec of officeTools) registry.register(spec)
    const versions = new Map()
    const ports = new Ports([provide(FileReadPort,{seen:p=>versions.get(p)??null,mark:(p,v)=>versions.set(p,v)})])
    const abort = new AbortController()
    const ctx={workspaceRoot:'/projects/sample',state:openBatchBudget(new Map(),100000,25000),port:ports.get,signal:abort.signal,density:DEFAULT_DENSITY,requestPermission:async()=>({allowed:true})}
    Object.assign(globalThis,{
      deliver,
      tools:registry.list().map(t=>[t.name,t.permissionEffect,!!t.deferred]),
      cancel:()=>abort.abort(),
      seen:p=>versions.get(p),
      noVision:()=>{ctx.vision=false},
      execute:(name,json)=>registry.execute(name,JSON.parse(json),ctx),
    })
  `,
  )
  const build = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    plugins: [
      {
        name: 'ios-office',
        setup(b) {
          b.onResolve({ filter: /^(node|bun):/ }, ({ path }) => {
            throw new Error(`本机文档不能引入 ${path}`)
          })
        },
      },
    ],
  })
  expect(build.outputs).toHaveLength(1)
  code = await build.outputs[0]!.text()
  expect(code).not.toMatch(/\bBun\s*\./)
})

type Bridge = {
  op: string
  id: number
  root: string
  path: string
  bytes: number[]
  expected: string | null
  fatal: boolean
  action: string
  output?: string
  pages: string[]
  save_to?: string
  region?: object
}
interface Context {
  deliver(id: number, json: string): void
  tools: [string, string, boolean][]
  cancel(): void
  noVision(): void
  seen(path: string): string | undefined
  execute(name: string, json: string): Promise<ToolOutcome>
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function session(dir = mkdtempSync(join(tmpdir(), 'ios-office-'))) {
  const hooks: {
    beforeWrite?: () => void
    afterWrite?: () => void
    render?: (request: Bridge) => object
  } = {}
  const cancelled = new Set<number>()
  const file = (req: Bridge) => {
    if (
      req.root !== '/projects/sample' ||
      !req.path ||
      req.path.includes('/') ||
      req.path.includes('\\')
    )
      throw Error('项目或相对路径不符')
    const path = join(dir, req.path)
    if (req.op === 'readBytes') {
      const bytes = readFileSync(path)
      return { value: { bytes: Array.from(bytes), version: hash(bytes) } }
    }
    if (req.op === 'office.render' && hooks.render) return hooks.render(req)
    if (req.op !== 'writeBytes') throw Error(`不支持的请求：${req.op}`)
    hooks.beforeWrite?.()
    if (cancelled.has(req.id)) return { failure: { code: 'ECANCELED', message: '已取消' } }
    if (req.expected === null && existsSync(path))
      return { failure: { code: 'EEXIST', message: '文件已存在' } }
    if (req.expected !== null && req.expected !== hash(readFileSync(path)))
      return { failure: { code: 'ESTALE', message: '版本改变' } }
    const bytes = Uint8Array.from(req.bytes)
    writeFileSync(path, bytes, { flag: req.expected === null ? 'wx' : 'w' })
    hooks.afterWrite?.()
    return { value: { path: req.path, version: hash(bytes) } }
  }
  const ctx: Context = runInNewContext(
    `${code}\nif (typeof process!=='undefined'||typeof Bun!=='undefined'||typeof Buffer!=='undefined'||typeof fetch!=='undefined'||typeof Blob!=='undefined')throw Error('上下文未隔离');globalThis`,
    {
      __qyNative: (raw: string) => {
        const req: Bridge = JSON.parse(raw)
        if (req.op === 'decode')
          return JSON.stringify({
            value: new TextDecoder('utf-8', { fatal: req.fatal, ignoreBOM: true }).decode(
              Uint8Array.from(req.bytes),
            ),
          })
        if (req.op === 'cancel') cancelled.add(req.id)
        else queueMicrotask(() => ctx.deliver(req.id, JSON.stringify({ ...file(req), done: true })))
        return '{}'
      },
    },
  )
  const call = (name: string, args: object) => ctx.execute(name, JSON.stringify(args))
  return {
    dir,
    ctx,
    hooks,
    call,
    read: (path: string) => call('read_office', { path }),
    write: (path: string, args: object) => call('write_office', { path, ...args }),
  }
}

test('iOS 常驻文档读写、查看和导出工具，共用说明与参数，拒绝脚本和错误格式', async () => {
  const { ctx, dir, call, write } = session()
  expect(JSON.parse(JSON.stringify(ctx.tools))).toEqual([
    ['read_office_guide', 'read', false],
    ['read_office', 'read', false],
    ['write_office', 'write', false],
    ['view_office', 'write', false],
    ['export_office_pdf', 'write', false],
  ])
  const guide = await call('read_office_guide', { format: 'xlsx' })
  expect(guide.message).toContain('保存时重算')
  expect(guide.message).toContain('view_office')
  expect(guide.message).toContain('不含可检索文字')
  expect((await write('稿.docx', { paragraphs: ['内容'], script: '任务.py' })).status).toBe(
    'failure',
  )
  expect((await write('稿.docm', { paragraphs: ['内容'] })).status).toBe('failure')
  expect(readdirSync(dir)).toEqual([])
})

test('iOS 原件独占新建，重新读取后按版本修改可编辑段落、文本框和带公式的工作表', async () => {
  const { dir, ctx, write } = session()
  for (const [format, args, target, value, after] of [
    ['docx', { paragraphs: ['标题', '正文'] }, 'P2', '内容 & 文字🌍', 'P2 内容 & 文字🌍'],
    [
      'pptx',
      { slides: [{ title: '首页', body: '说明' }, { title: '次页' }] },
      'S2:T1',
      '第二页',
      'S2:T1 第二页',
    ],
    [
      'xlsx',
      {
        sheets: [{ name: '统计', rows: [[2, 3, { formula: 'A1*B1' }, { formula: 'SUM(A1:C1)' }]] }],
      },
      '统计!B1',
      5,
      'SUM(A1:C1)（缓存：17）',
    ],
  ] as const) {
    const path = `原稿.${format}`
    const abs = join(dir, path)
    const create = await write(path, args)
    expect(create.status).toBe('success')
    const bytes = readFileSync(abs)
    expect(ctx.seen(path)).toBe(hash(bytes))
    if (format === 'xlsx')
      expect(await inspectDocument(format, bytes)).toContain('A1*B1（缓存：6）')
    const other = session(dir)
    expect((await other.write(path, args)).errorKind).toBe('file_exists')
    const edits = { edits: [{ target, value }] }
    expect((await other.write(path, edits)).errorKind).toBe('stale_write')
    expect(readFileSync(abs)).toEqual(bytes)
    expect((await other.read(path)).status).toBe('success')
    expect(other.ctx.seen(path)).toBe(hash(bytes))
    const result = await other.write(path, edits)
    expect(result.status).toBe('success')
    const changed = readFileSync(abs)
    expect(other.ctx.seen(path)).toBe(hash(changed))
    expect(await inspectDocument(format, changed)).toContain(after)
    if (format === 'xlsx') {
      expect(result.data?.recalculation).toMatchObject({ calculated: 2, skipped: 0 })
      const xml = strFromU8(unzipSync(changed)['xl/worksheets/sheet1.xml']!)
      expect(xml).toContain('<f>A1*B1</f><v>10</v>')
      expect(xml).toContain('<f>SUM(A1:C1)</f><v>17</v>')
    }
    expect((await write(path, edits)).errorKind).toBe('stale_write')
    expect(readFileSync(abs)).toEqual(changed)
  }
})

test('iOS 提交时再次比对版本，取消前后以实际文件提交结果为准', async () => {
  const { dir, hooks, write, ctx } = session()
  const path = '状态.docx',
    abs = join(dir, path)
  const created = await write(path, { paragraphs: ['原件'] })
  const other = await writeDocument('docx', { paragraphs: ['其他会话'] })
  hooks.beforeWrite = () => writeFileSync(abs, other)
  const result = await write(path, { edits: [{ target: 'P1', value: '提交前变化' }] })
  expect(result.errorKind).toBe('stale_write')
  expect(ctx.seen(path)).toBe(created.data?.sha256 as string)
  expect(readFileSync(abs)).toEqual(Buffer.from(other))
  for (const committed of [false, true]) {
    const local = session()
    if (committed) local.hooks.afterWrite = local.ctx.cancel
    else local.hooks.beforeWrite = local.ctx.cancel
    const reply = await local.write(path, { paragraphs: ['测试取消'] })
    expect(reply.status).toBe(committed ? 'success' : 'failure')
    const file = join(local.dir, path)
    expect(existsSync(file)).toBe(committed)
    expect(local.ctx.seen(path)).toBe(committed ? hash(readFileSync(file)) : undefined)
  }
})

test('查看按原件版本传递页序、区域和保存路径，拒绝过期页、错误页和中止后的回调', async () => {
  const { ctx, call, write, hooks } = session()
  const path = '原件.pptx'
  await write(path, { slides: [{ title: '甲' }, { title: '乙' }] })
  const version = ctx.seen(path)
  const region = { left: 0, top: 0, width: 0.5, height: 0.75 }
  const params = { path, pages: ['2', '1'], save_to: '选页', region }
  const saved = ['选页/原件-p2-region.png', '选页/原件-p1-region.png']
  const images = params.pages.map((key) => ({
    key,
    label: `第 ${key} 页`,
    mime: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  }))
  const value = { version, images, saved, totalPages: 2, missingFonts: ['宋体'] }
  hooks.render = (req) => {
    expect(req).toMatchObject({ ...params, action: 'view', expected: version })
    return { value }
  }
  const view = () => call('view_office', params)
  const result = await view()
  expect(result.status, result.message).toBe('success')
  expect(result.data?.pages).toEqual(params.pages)
  expect(result.data?.totalPages).toBe(2)
  expect(result.data?.images).toHaveLength(2)
  expect(result.message).toContain('宋体')
  expect(result.fileChanges?.map((f) => f.path)).toEqual(saved)
  for (const invalid of [
    { images: [...images].reverse() },
    { version: '0'.repeat(64) },
    { totalPages: 0 },
    { images: [] },
    { saved: ['../页.png', '稿.png'] },
  ]) {
    hooks.render = () => ({ value: { ...value, ...invalid } })
    expect((await view()).status).toBe('failure')
  }
  hooks.render = () => {
    ctx.cancel()
    return { value }
  }
  expect((await view()).data?.images).toBeUndefined()
})

test('无视觉输入不提交查看，仍可导出 PDF；越界、覆盖及原件冲突均不报成功', async () => {
  const { ctx, call, write, hooks } = session()
  const path = '统计.xlsx'
  await write(path, { sheets: [{ name: '统计', rows: [[2, 3, { formula: 'A1*B1' }]] }] })
  const version = ctx.seen(path)
  let dispatched = false
  const value = {
    version,
    output: '统计.pdf',
    totalPages: 1,
    sha256: '9'.repeat(64),
    bytes: 2345,
    missingFonts: [],
  }
  hooks.render = (req) => {
    dispatched = true
    expect(req).toMatchObject({ path, output: '统计.pdf', action: 'pdf', expected: version })
    return { value }
  }
  for (const args of [
    { path, save_to: '../图' },
    { path, region: { left: 1, top: 0, width: 1, height: 1 } },
    { path, pages: ['1', '2'], save_to: '图.png' },
    { path: '原件.pdf' },
  ])
    expect((await call('view_office', args)).status).toBe('failure')
  ctx.noVision()
  expect((await call('view_office', { path })).status).toBe('failure')
  for (const output of ['../测试.pdf', '/文件.pdf', '文件.docx', '.qy/稿.pdf'])
    expect((await call('export_office_pdf', { path, output })).status).toBe('failure')
  expect(dispatched).toBe(false)
  const pdf = () => call('export_office_pdf', { path })
  const result = await pdf()
  expect(result.data).toMatchObject({
    source: path,
    sourceSha256: version,
    pages: 1,
    searchable: false,
    path: '统计.pdf',
    sha256: value.sha256,
  })
  expect(result.message).toContain('不含可检索文字')
  expect(ctx.seen(path)).toBe(version)
  for (const [code, errorKind] of [
    ['ESTALE', 'stale_write'],
    ['EEXIST', 'file_exists'],
  ]) {
    hooks.render = () => ({ failure: { code, message: '冲突' } })
    expect((await pdf()).errorKind).toBe(errorKind)
  }
  hooks.render = () => ({ value: { ...value, output: '其他路径.pdf' } })
  expect((await pdf()).resultState).toBe('unknown')
})

test('iOS 读取含 UTF-16 正文的真实压缩包，无效文档不登记读取版本', async () => {
  const { dir, read, ctx } = session()
  const path = '文档.docx',
    abs = join(dir, path)
  const text = Array.from({ length: 700 }, (_, i) => `文档 ${i}🌍`).join('、')
  const zip = unzipSync(await writeDocument('docx', { paragraphs: [text] }))
  const body = 'word/document.xml'
  zip[body] = Buffer.from(`\ufeff${strFromU8(zip[body]!).replace(/UTF-8/i, 'UTF-16')}`, 'utf16le')
  writeFileSync(abs, zipSync(zip))
  const result = await read(path)
  expect(result.status).toBe('success')
  expect(result.message).toContain('文档 699🌍')
  writeFileSync(join(dir, '损坏.xlsx'), '错误内容')
  expect((await read('损坏.xlsx')).status).toBe('failure')
  expect(ctx.seen('损坏.xlsx')).toBeUndefined()
})
