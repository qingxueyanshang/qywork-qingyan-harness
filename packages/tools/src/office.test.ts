/**
 * 覆盖范围：`office.ts` 的 `officeTools`：请求组装、先读后写的冲突检查、结果映射（写入记录、文件变更、图片）、
 * worker 未写出结果时以 cleanup 再启动一次；`index.ts` 按 `OfficePort` 注册 Office 工具；
 * `files.ts` 遇到 Office 文件与无文字层 PDF 时给出的工具指引。
 *
 * worker 由 `office-worker.test-helper.ts`（由 Bun 执行）代替 Python：此处验证工具一侧，
 * worker 本身的行为由 `packages/runtime/office/tests` 与真机验收覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openBatchBudget,
  Ports,
  provide,
  runDensity,
  type ToolContext,
  ToolRegistry,
} from '@qywork/agent'
import { lookupModel } from '@qywork/ai'
import { readFileTool } from './files.ts'
import { userFontDir } from './fonts/roots.ts'
import { registerBuiltinTools } from './index.ts'
import { OfficePort } from './office/port.ts'
import { NO_RENDERER, RenderPort, type RenderResult } from './office/render-port.ts'
import {
  exportOfficePdfTool,
  officeTools,
  readOfficeGuideTool,
  readOfficeTool,
  viewOfficeTool,
  writeOfficeTool,
} from './office.ts'

const PORT: OfficePort = {
  python: process.execPath,
  worker: join(import.meta.dir, 'office-worker.test-helper.ts'),
  apps: {
    docx: { available: true, reason: '' },
    xlsx: { available: true, reason: '' },
    pptx: { available: true, reason: '' },
  },
  videoDecoder: true,
  enabled: () => true,
}

/** 本轮密度（同 `runDensity`）：模型不接受视频时 `video` 为 null；接受时按接口能否上传确定字节上限。 */
function videoDensity(video: boolean, uploadAbove?: number) {
  return runDensity({
    spec: { ...lookupModel('test', 'openai_chat_completions'), video },
    transmits: {
      effort: false,
      video,
      ...(uploadAbove !== undefined ? { mediaUploadAbove: uploadAbove } : {}),
    },
  })
}

/** 只有索引的最小 mp4（10 秒、640×360）：能读取时长与尺寸的视频才原生发送。`bytes` 为文件总长的下限。 */
function indexedMp4(bytes = 4096): Buffer {
  const box = (type: string, ...payload: Buffer[]) => {
    const body = Buffer.concat(payload)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length + 8, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(10_000, 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeInt32BE(0x10000, 40)
  tkhd.writeUInt32BE(640 * 65536, 76)
  tkhd.writeUInt32BE(360 * 65536, 80)
  const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)))
  const ftyp = box('ftyp', Buffer.from('isom0000', 'latin1'))
  return Buffer.concat([
    ftyp,
    box('mdat', Buffer.alloc(Math.max(0, bytes - moov.length - ftyp.length - 8))),
    moov,
  ])
}

/** 1×1 的白色 PNG。 */
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  ),
  (c) => c.charCodeAt(0),
)

/** 渲染窗口的替身：每份文件 3 页；`calls` 记录每次渲染的文件。 */
function fakeRender(result?: RenderResult): RenderPort & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    render: async (path) => {
      calls.push(path)
      return (
        result ?? {
          ok: true,
          pages: [1, 2, 3].map((n) => ({
            key: String(n),
            label: `第 ${n} 页`,
            width: 1,
            height: 1,
            range: null,
            png: PNG,
          })),
          sheets: null,
          unsupported: null,
          missingFonts: [],
        }
      )
    },
  }
}

function ctx(
  root: string,
  office: OfficePort | null = PORT,
  render: RenderPort | null = fakeRender(),
): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: videoDensity(false),
    vision: null,
    state: openBatchBudget(new Map(), 100_000, 25_000),
    sink: null,
    port: new Ports([
      ...(office ? [provide(OfficePort, office)] : []),
      ...(render ? [provide(RenderPort, render)] : []),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qy-office-'))
  await writeFile(join(root, 'make.py'), 'print(1)\n')
  return root
}

/** 一页空白、没有任何文字的最小 PDF。 */
function blankPdf(): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

/** 本轮的 Office 目录：调用目录、渲染缓存与模拟 worker 记录的 `requests.jsonl` 都在其中。 */
const runDir = (root: string) => join(root, '.tmp', 'cv_test', 'office', 'rn_test')

/** 本轮仍保留的调用目录。 */
async function callDirs(root: string): Promise<string[]> {
  const names = await readdir(runDir(root)).catch(() => [] as string[])
  return names.filter((n) => n !== 'cache' && !n.endsWith('.jsonl'))
}

async function requests(root: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(runDir(root), 'requests.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

describe('office write', () => {
  test('新建输出：回执包含页数与检查结果，文件变更为 created，之后写入同一路径无需先读取', async () => {
    const root = await workspace()
    const c = ctx(root)
    const first = await writeOfficeTool.fn({ script: 'make.py', outputs: ['out/report.docx'] }, c)
    expect(first.status).toBe('success')
    expect(first.message).toContain('out/report.docx：已写入（3 页）')
    expect(first.message).toContain('[warning] 预期 无')
    expect(first.message).toContain('脚本输出')
    expect(first.fileChanges).toEqual([{ path: 'out/report.docx', changeType: 'created' }])

    const second = await writeOfficeTool.fn({ script: 'make.py', outputs: ['out/report.docx'] }, c)
    expect(second.status).toBe('success')
    expect(second.fileChanges).toEqual([{ path: 'out/report.docx', changeType: 'modified' }])
    const [, again] = await requests(root)
    const expected = (again?.outputs as { expected_sha256: string }[])[0]?.expected_sha256
    expect(expected).toMatch(/^[0-9a-f]{64}$/)
  })

  test('已存在但未读取的输出：不启动 worker，直接拒绝', async () => {
    const root = await workspace()
    await writeFile(join(root, 'old.xlsx'), 'user data')
    const res = await writeOfficeTool.fn({ script: 'make.py', outputs: ['old.xlsx'] }, ctx(root))
    expect(res.status).toBe('failure')
    expect(res.executed).toBe(false)
    expect(res.message).toContain('先用 read_office 读取')
    expect(await requests(root)).toEqual([])
    expect(await readFile(join(root, 'old.xlsx'), 'utf8')).toBe('user data')
  })

  test('read 之后再写入：预期哈希即读取时的版本', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'v1')
    const c = ctx(root)
    const read = await readOfficeTool.fn({ path: 'deck.pptx' }, c)
    expect(read.status).toBe('success')
    expect(read.message).toContain('段落 1：标题')
    const res = await writeOfficeTool.fn({ script: 'make.py', outputs: ['deck.pptx'] }, c)
    expect(res.status).toBe('success')
    const write = (await requests(root)).find((r) => r.action === 'write')
    const sha = new Bun.CryptoHasher('sha256').update('v1').digest('hex')
    expect((write?.outputs as { expected_sha256: string }[])[0]?.expected_sha256).toBe(sha)

    const exported = await exportOfficePdfTool.fn({ path: 'deck.pptx' }, c)
    expect(exported.status).toBe('success')
    expect(exported.message).toContain('deck.pdf')
    expect(exported.fileChanges).toEqual([{ path: 'deck.pdf', changeType: 'created' }])
    expect((await requests(root)).some((r) => r.action === 'export_pdf')).toBe(true)

    const custom = await exportOfficePdfTool.fn({ path: 'deck.pptx', output: 'out/final.pdf' }, c)
    expect(custom.status).toBe('success')
    expect(custom.fileChanges).toEqual([{ path: 'out/final.pdf', changeType: 'created' }])

    const badExt = await exportOfficePdfTool.fn({ path: 'deck.pptx', output: 'out/final.txt' }, c)
    expect(badExt.errorKind).toBe('invalid_args')
  })

  /**
   * 原始失败形状：每次写入都在工作区中留下一个调用目录与一份完整文档副本，从不删除。
   * 全部提交后副本与目标逐字节相同，调用目录随即删除；未提交时保留候选文件，本轮结束时由 `Session` 删除。
   */
  test('全部提交后调用目录随即删除，未提交时保留候选文件', async () => {
    const root = await workspace()
    const done = await writeOfficeTool.fn({ script: 'make.py', outputs: ['ok.docx'] }, ctx(root))
    expect(done.status).toBe('success')
    expect(await callDirs(root)).toEqual([])

    await writeFile(join(root, 'uncommitted.py'), 'print(1)\n')
    const pending = await writeOfficeTool.fn(
      { script: 'uncommitted.py', outputs: ['draft.docx'] },
      ctx(root),
    )
    expect(pending.status).toBe('failure')
    const [kept] = await callDirs(root)
    expect(kept).toBeDefined()
    expect(await readdir(join(runDir(root), kept as string, 'work'))).toEqual(['0-draft.docx'])
    expect(pending.message).toContain('0-draft.docx')
  })

  test('worker 未写出结果：以 cleanup 再启动一次，回执写明残留处理', async () => {
    const root = await workspace()
    await writeFile(join(root, 'crash.py'), 'raise SystemExit(1)\n')
    const res = await writeOfficeTool.fn({ script: 'crash.py', outputs: ['a.docx'] }, ctx(root))
    expect(res.status).toBe('failure')
    expect(res.message).toContain('残留处理：已结束 1 个本次调用的办公软件进程')
    expect((await requests(root)).map((r) => r.action)).toEqual(['write', 'cleanup'])
  })

  test('脚本不是 .py 或输出不是 Office 文件：参数错误，不启动 worker', async () => {
    const root = await workspace()
    const bad1 = await writeOfficeTool.fn({ script: 'make.sh', outputs: ['a.docx'] }, ctx(root))
    const bad2 = await writeOfficeTool.fn({ script: 'make.py', outputs: ['a.txt'] }, ctx(root))
    expect(bad1.errorKind).toBe('invalid_args')
    expect(bad2.errorKind).toBe('invalid_args')
    expect(await requests(root)).toEqual([])
  })
})

/**
 * 页面由桌面端的后台渲染窗口绘制（`RenderPort`），结果写入本轮的渲染缓存，worker 从缓存中读取。
 * 原始失败形状：Mac 与 Linux 上查看页面报「渲染与重算只支持 Windows 上的 WPS / Microsoft Office」，转可编辑 PPT 无法检查页面。
 */
describe('office 页面渲染', () => {
  test('view 先经渲染窗口写入缓存，同一份文件再次查看不重新渲染', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'deck')
    const render = fakeRender()
    const c = ctx(root, PORT, render)
    expect((await viewOfficeTool.fn({ path: 'deck.pptx', pages: ['1'] }, c)).status).toBe('success')
    expect((await viewOfficeTool.fn({ path: 'deck.pptx', pages: ['2'] }, c)).status).toBe('success')
    expect(render.calls).toHaveLength(1)
    const sha = new Bun.CryptoHasher('sha256').update('deck').digest('hex')
    const manifest = JSON.parse(
      await readFile(join(runDir(root), 'cache', sha, 'manifest.json'), 'utf8'),
    ) as { pages: { key: string; png: string }[]; renderer: { progid: string } }
    expect(manifest.pages.map((p) => p.key)).toEqual(['1', '2', '3'])
    expect(manifest.renderer.progid).toBe('qywork-ooxml')
  })

  test('没有渲染窗口时查看页面答复不可用，不启动 worker；PDF 原件不经过渲染窗口', async () => {
    const root = await workspace()
    await writeFile(join(root, 'r.docx'), 'doc')
    await writeFile(join(root, 'scan.pdf'), blankPdf())
    const res = await viewOfficeTool.fn({ path: 'r.docx' }, ctx(root, PORT, null))
    expect(res.status).toBe('failure')
    expect(res.message).toBe(NO_RENDERER)
    expect((await requests(root)).some((r) => r.action === 'view')).toBe(false)
    const pdf = await viewOfficeTool.fn({ path: 'scan.pdf' }, ctx(root, PORT, null))
    expect(pdf.status).toBe('success')
  })

  test('write 提交后渲染：渲染失败时文件照常提交，阶段写明原因；未显示的内容写入回执', async () => {
    const root = await workspace()
    const failed = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['out/a.pptx'] },
      ctx(
        root,
        PORT,
        fakeRender({
          ok: false,
          message: '渲染窗口未响应，本次未渲染页面；文件的读取、制作与结构检查不受影响。',
        }),
      ),
    )
    expect(failed.status).toBe('success')
    expect(failed.message).toContain('out/a.pptx：已写入，sha256')
    expect(failed.message).toContain('- render（')
    expect(failed.message).toContain('渲染窗口未响应')

    const noted = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['out/b.pptx'] },
      ctx(
        root,
        PORT,
        fakeRender({
          ok: true,
          pages: [{ key: '1', label: '第 1 页', width: 1, height: 1, range: null, png: PNG }],
          sheets: null,
          unsupported: '图表 2、SmartArt 1',
          missingFonts: [],
        }),
      ),
    )
    expect(noted.message).toContain('out/b.pptx：已写入（1 页）')
    expect(noted.message).toContain('页面图未显示以下内容：图表 2、SmartArt 1')
  })

  /**
   * 主机没有文件所用的字体时，结果写明字体名与当前用户的字体目录，模型可查找、安装后重新查看。
   * 该次渲染结果不复用：安装字体后再次查看须重新绘制，复用时页面仍是代替字体。
   */
  test('缺少字体时写明字体与当前用户的字体目录；该次渲染不复用，再次查看重新渲染', async () => {
    const root = await workspace()
    await writeFile(join(root, 'r.pptx'), 'deck')
    const render = fakeRender({
      ok: true,
      pages: [{ key: '1', label: '第 1 页', width: 1, height: 1, range: null, png: PNG }],
      sheets: null,
      unsupported: null,
      missingFonts: ['微软雅黑', 'QyWork 测试字体'],
    })
    const c = ctx(root, PORT, render)
    const first = await viewOfficeTool.fn({ path: 'r.pptx' }, c)
    expect(first.status).toBe('success')
    expect(first.message).toContain(
      '页面图中以下字体本机没有，已以其他字体代替：微软雅黑、QyWork 测试字体。',
    )
    expect(first.message).toContain(` ${userFontDir()} 后重新查看`)
    await viewOfficeTool.fn({ path: 'r.pptx' }, c)
    expect(render.calls).toHaveLength(2)

    const written = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['out/c.pptx'] },
      ctx(root, PORT, render),
    )
    expect(written.message).toContain('  · 页面图中以下字体本机没有，已以其他字体代替：微软雅黑')
  })
})

/**
 * 原始失败形状：转可编辑 PPT 的导出作业经 `office.app('pptx')` 由办公软件导出页面，macOS 与 Linux 上没有办公软件。
 * 脚本以 `office.save_pages` 登记后，提交并渲染的页面图保存到指定目录，`pages.json` 最后写入。
 */
test('write 按脚本登记的位置保存渲染后的页面图，目录中原有的页面图先删除', async () => {
  const root = await workspace()
  await writeFile(join(root, 'pages.py'), 'print(1)\n')
  await mkdir(join(root, 'render'), { recursive: true })
  await writeFile(join(root, 'render', 'page-09.png'), 'old')
  const res = await writeOfficeTool.fn(
    { script: 'pages.py', outputs: ['out/deck.pptx'] },
    ctx(root),
  )
  expect(res.status).toBe('success')
  expect(res.message).toContain('页面图已保存至 render（3 页）')
  expect((await readdir(join(root, 'render'))).sort()).toEqual([
    'page-01.png',
    'page-02.png',
    'page-03.png',
    'pages.json',
  ])
  const index = JSON.parse(await readFile(join(root, 'render', 'pages.json'), 'utf8')) as {
    source: string
    pages: { key: string; file: string }[]
  }
  expect(index.source).toBe(join(root, 'out', 'deck.pptx'))
  expect(index.pages.map((p) => p.file)).toEqual(['page-01.png', 'page-02.png', 'page-03.png'])
})

describe('office view 与 guide', () => {
  test('view 返回图片字节与页标签，请求包含当前文件哈希', async () => {
    const root = await workspace()
    await writeFile(join(root, 'r.docx'), 'doc')
    const res = await viewOfficeTool.fn({ path: 'r.docx', pages: ['2'] }, ctx(root))
    expect(res.status).toBe('success')
    expect(res.message).toContain('第 2 页')
    const images = (res.data as { images: { data: string; mime: string }[] }).images
    expect(images).toHaveLength(1)
    expect(images[0]?.mime).toBe('image/png')
    const view = (await requests(root)).find((r) => r.action === 'view')
    expect(view?.expected_sha256).toBe(new Bun.CryptoHasher('sha256').update('doc').digest('hex'))
  })

  /**
   * 原始失败：渲染的页面只能查看、无法保存到工作区，画布生成卡片无法引用，每次生成的输入都是「无」。
   * save_to 保存渲染原图（不经发送前的缩放），与其他写入工具使用同一可写判定，已存在的文件不覆盖。
   */
  test('save_to 把页面原图保存到工作区：目录中按页命名，单页可写文件路径，重名时改名', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'deck')
    const c = ctx(root)
    const many = await viewOfficeTool.fn(
      { path: 'deck.pptx', pages: ['2', '3'], save_to: 'refs' },
      c,
    )
    expect(many.status).toBe('success')
    expect(many.fileChanges).toEqual([
      { path: 'refs/deck-p2.png', changeType: 'created' },
      { path: 'refs/deck-p3.png', changeType: 'created' },
    ])
    expect(many.message).toContain('页面原图已保存：refs/deck-p2.png、refs/deck-p3.png')
    // 与 worker 渲染出的字节相同：保存的是原图，不是发送给模型的缩放图。
    const rendered = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    )
    expect(Buffer.from(await readFile(join(root, 'refs', 'deck-p3.png')))).toEqual(rendered)
    expect((many.data as { images: unknown[] }).images).toHaveLength(2)

    const one = await viewOfficeTool.fn({ path: 'deck.pptx', save_to: 'refs/封面.png' }, c)
    expect(one.fileChanges).toEqual([{ path: 'refs/封面.png', changeType: 'created' }])
    const again = await viewOfficeTool.fn({ path: 'deck.pptx', save_to: 'refs/封面.png' }, c)
    expect(again.fileChanges).toEqual([{ path: 'refs/封面-2.png', changeType: 'created' }])
    expect(again.message).toContain('页面原图已保存：refs/封面-2.png')
  })

  /** 越界的目标取家目录中、工作区之外的位置：家目录与系统目录之外的位置在自动审批下可写。 */
  test('save_to 格式错误、越出写入范围或位于受保护目录：不启动 worker，不写文件', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'deck')
    const c = ctx(root)
    const two = await viewOfficeTool.fn(
      { path: 'deck.pptx', pages: ['1', '2'], save_to: 'a.png' },
      c,
    )
    expect(two).toMatchObject({ status: 'failure', executed: false, errorKind: 'invalid_args' })
    expect(two.message).toContain('写目录')
    const jpg = await viewOfficeTool.fn({ path: 'deck.pptx', save_to: 'a.jpg' }, c)
    expect(jpg.errorKind).toBe('invalid_args')
    const inHome = join(homedir(), `qywork-absent-${process.pid}`, 'a.png')
    await expect(viewOfficeTool.fn({ path: 'deck.pptx', save_to: inHome }, c)).rejects.toThrow()
    await expect(viewOfficeTool.fn({ path: 'deck.pptx', save_to: '.qy/a.png' }, c)).rejects.toThrow(
      /扩展配置/,
    )
    expect(await requests(root)).toEqual([])
    expect((await readdir(root)).sort()).toEqual(['deck.pptx', 'make.py'])
  })

  test('view 接受 PDF 原件，read 不接受', async () => {
    const root = await workspace()
    await writeFile(join(root, 'scan.pdf'), 'pdf')
    const view = await viewOfficeTool.fn({ path: 'scan.pdf' }, ctx(root))
    expect(view.status).toBe('success')
    expect((await requests(root)).find((r) => r.action === 'view')?.path).toBe(
      join(root, 'scan.pdf'),
    )
    const read = await readOfficeTool.fn({ path: 'scan.pdf' }, ctx(root))
    expect(read.status).toBe('failure')
    expect(read.errorKind).toBe('invalid_args')
    expect((await requests(root)).filter((r) => r.action === 'read')).toEqual([])
  })

  test('模型不接受图片时 view 直接拒绝', async () => {
    const root = await workspace()
    await writeFile(join(root, 'r.docx'), 'doc')
    const res = await viewOfficeTool.fn({ path: 'r.docx' }, { ...ctx(root), vision: false })
    expect(res.status).toBe('failure')
    expect(await requests(root)).toEqual([])
  })

  test('开关在每次调用前判定：关闭后的调用不启动 worker', async () => {
    const root = await workspace()
    const res = await readOfficeGuideTool.fn(
      { format: 'docx' },
      ctx(root, { ...PORT, enabled: () => false }),
    )
    expect(res.status).toBe('failure')
    expect(res.executed).toBe(false)
    expect(await requests(root)).toEqual([])
  })

  test('guide 返回该格式的说明', async () => {
    const root = await workspace()
    const res = await readOfficeGuideTool.fn({ format: 'xlsx' }, ctx(root))
    expect(res.message).toBe('做法：xlsx')
  })
})

describe('注册与工具指引', () => {
  test('每个工具的必填参数缺失时不启动 worker；脚本执行被拒绝时不写文件', async () => {
    const root = await workspace()
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(OfficePort, PORT)]))
    const c = ctx(root)
    const requested: string[] = []
    c.requestPermission = async ({ toolName }) => {
      requested.push(toolName)
      return { allowed: false, reason: '不允许运行脚本' }
    }
    for (const tool of officeTools) {
      expect(await registry.execute(tool.name, {}, c)).toMatchObject({
        status: 'failure',
        executed: false,
        errorKind: 'invalid_tool_arguments',
      })
      expect(tool.parameters.properties).not.toHaveProperty('action')
      // view_office 给出 save_to 时向工作区写入页面图，export_office_pdf 写出 PDF，权限效果按可能的最大影响声明。
      expect(tool.permissionEffect).toBe(
        tool === writeOfficeTool
          ? 'execute'
          : tool === viewOfficeTool || tool === exportOfficePdfTool
            ? 'write'
            : 'read',
      )
    }
    expect(requested).toEqual([])
    expect(
      await registry.execute('write_office', { script: 'make.py', outputs: ['out.docx'] }, c),
    ).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'permission_denied',
      message: '不允许运行脚本',
    })
    expect(requested).toEqual(['write_office'])
    expect(await requests(root)).toEqual([])
    expect(await readdir(root)).toEqual(['make.py'])
  })

  test('存在 Office 通道时才注册 office', () => {
    const without = new ToolRegistry()
    registerBuiltinTools(without)
    for (const tool of officeTools) expect(without.has(tool.name)).toBe(false)
    const withOffice = new ToolRegistry()
    registerBuiltinTools(withOffice, new Ports([provide(OfficePort, PORT)]))
    for (const tool of officeTools) expect(withOffice.has(tool.name)).toBe(true)
    expect(withOffice.has('office')).toBe(false)
  })

  test('read_file 读取 Office 文件：有 office 时指向 read_office，否则保持原有提示', async () => {
    const root = await workspace()
    await writeFile(join(root, 'a.docx'), new Uint8Array([0x50, 0x4b, 0, 0, 1]))
    const withOffice = await readFileTool.fn({ path: 'a.docx' }, ctx(root))
    expect(withOffice.message).toContain('read_office')
    const withoutOffice = await readFileTool.fn({ path: 'a.docx' }, ctx(root, null))
    expect(withoutOffice.message).toContain('run_command')
  })

  test('read_file 读取无文字层的 PDF：可查看页面时指向 view_office，否则写明不具备该能力', async () => {
    const root = await workspace()
    await writeFile(join(root, 'scan.pdf'), blankPdf())
    const viewable = await readFileTool.fn({ path: 'scan.pdf' }, ctx(root))
    expect(viewable.status).toBe('failure')
    expect(viewable.message).toContain('view_office')
    for (const c of [
      ctx(root, null),
      { ...ctx(root), vision: false as const },
      ctx(root, { ...PORT, enabled: () => false }),
    ]) {
      const res = await readFileTool.fn({ path: 'scan.pdf' }, c)
      expect(res.status).toBe('failure')
      expect(res.message).not.toContain('office')
      expect(res.message).toContain('没有文字层')
    }
  })
})

describe('read_file 读取视频：模型不接受原生视频时按时间抽帧', () => {
  async function clip(): Promise<string> {
    const root = await workspace()
    await writeFile(join(root, 'clip.mp4'), indexedMp4())
    return root
  }

  /** 帧作为图片返回，说明文字原样交给模型；start / end 传给 worker，并体现在回执中。 */
  test('接受图片、不接受视频：经 worker 抽帧，帧作为图片返回', async () => {
    const root = await clip()
    const res = await readFileTool.fn(
      { path: 'clip.mp4', range: { start: 2, end: 8 } },
      { ...ctx(root), vision: true },
    )
    expect(res.status).toBe('success')
    const images = (res.data as { images: { mime: string }[] }).images
    expect(images).toHaveLength(2)
    expect(res.message).toBe('区间 2–8；声音未处理')
    expect(res.data).not.toHaveProperty('videos')
    // 帧已写入回执，调用目录随即删除，避免在工作区中持续累积。
    expect(await callDirs(root)).toEqual([])
  })

  /**
   * 接受原生视频的模型：接口支持上传时返回路径；不支持上传且超过常驻上限时同样抽帧，并说明原因，
   * 判据与发送时的 `videoDelivery` 相同。
   */
  test('接受原生视频但文件过大：可上传时返回路径，不可上传时改为抽帧', async () => {
    const root = await workspace()
    await writeFile(join(root, 'big.mp4'), indexedMp4(9 * 1024 * 1024))
    const upload = await readFileTool.fn(
      { path: 'big.mp4' },
      {
        ...ctx(root),
        density: videoDensity(true, 2 * 1024 * 1024),
        videoUploadAbove: 2 * 1024 * 1024,
      },
    )
    expect(upload.data).toEqual({
      videos: [
        {
          path: await realpath(join(root, 'big.mp4')),
          mime: 'video/mp4',
          version: expect.any(String),
          meta: expect.objectContaining({ bytes: 9 * 1024 * 1024 }),
        },
      ],
    })
    const inline = await readFileTool.fn(
      { path: 'big.mp4' },
      { ...ctx(root), density: videoDensity(true) },
    )
    expect(inline.status).toBe('success')
    expect(inline.message.startsWith('该视频 9.0 MB')).toBe(true)
    expect(inline.message).toContain('改为按时间抽帧')
    expect((inline.data as { images: unknown[] }).images).toHaveLength(2)
  })

  test('区间无效时不启动 worker，直接返回原因', async () => {
    const root = await clip()
    const res = await readFileTool.fn(
      { path: 'clip.mp4', range: { start: 5, end: 5 } },
      { ...ctx(root), vision: true },
    )
    expect(res).toEqual({ status: 'failure', message: 'end 必须大于 start' })
  })

  test('接受原生视频的模型仍返回路径，不抽帧', async () => {
    const root = await clip()
    const res = await readFileTool.fn(
      { path: 'clip.mp4' },
      { ...ctx(root), density: videoDensity(true) },
    )
    expect(res.status).toBe('success')
    expect(res.data).toEqual({
      videos: [
        {
          path: await realpath(join(root, 'clip.mp4')),
          mime: 'video/mp4',
          version: expect.any(String),
          meta: expect.objectContaining({ bytes: expect.any(Number) }),
        },
      ],
    })
  })

  test('没有 Office 环境，或模型也不接受图片：拒绝并给出下一步操作', async () => {
    const root = await clip()
    const noOffice = await readFileTool.fn(
      { path: 'clip.mp4' },
      { ...ctx(root, null), vision: true },
    )
    expect(noOffice.status).toBe('failure')
    expect(noOffice.message).toContain('不接受原生视频')
    expect(noOffice.message).toContain('不要再读')
    const noImages = await readFileTool.fn({ path: 'clip.mp4' }, { ...ctx(root), vision: false })
    expect(noImages.message).toContain('既不接受视频也不接受图片')
  })
})
