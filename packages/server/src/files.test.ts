/**
 * 覆盖 `files.ts`：`listTree` / `createEntry` / `renameEntry` / `deleteEntry` /
 * `findByName` / `classify` / `preview`（含图片的原图宽高）/ `openRaw`；以及 `api/workspace-fs.ts` 的路径解析
 * 与原始字节接口。
 *
 * 锁定以下行为：文件树不遗漏任何条目（依赖树、构建产物、以点开头的条目全部列出，
 * 界面隐藏某个条目即等同于该条目不存在）、新建与改名均不覆盖、删除不存在的条目必须抛出
 * （不静默成功）、搜索跳过噪音目录（与文件树的规则不同，属于有意设计）、分类的回退规则、
 * Office 族的分类与按 Office 格式搜索、Office 文档的预览只返回元数据、ZIP 归档按内容列出成员、
 * 预览只读取上限以内的字节，以及接口按字面值解析路径、删除软链接只删除目录项本身、
 * 路径解析为项目根目录时拒绝删除与重命名。
 */

import { describe, expect, test } from 'bun:test'
import { lstat, mkdir, mkdtemp, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { imageSizeOf } from '@qywork/core'
import { Store, upsertWorkspace } from '@qywork/store'
import { handleWorkspaceFsApi } from './api/workspace-fs.ts'
import {
  classify,
  createEntry,
  deleteEntry,
  EntryExistsError,
  findByName,
  listTree,
  preview,
  renameEntry,
} from './files.ts'

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qywork-tree-'))
  await writeFile(join(dir, 'a.ts'), 'export const a = 1\n', 'utf8')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src', 'main.ts'), 'export const b = 2\n', 'utf8')
  for (const noisy of ['coverage', 'node_modules', 'dist']) {
    await mkdir(join(dir, noisy), { recursive: true })
    await writeFile(join(dir, noisy, 'x.ts'), '// 产物\n', 'utf8')
  }
  await writeFile(join(dir, '.gitignore'), 'dist\n', 'utf8')
  await mkdir(join(dir, '.claude'), { recursive: true })
  await writeFile(join(dir, '.claude', 'settings.json'), '{}\n', 'utf8')
  await mkdir(join(dir, '.git'), { recursive: true })
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  return dir
}

/** 只含空成员的存储方式 ZIP，成员名按 UTF-8 写入；`flags` 写入每个成员的通用标志位。 */
function storedZip(names: string[], flags = 0): Uint8Array {
  const encoder = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const name of names) {
    const bytes = encoder.encode(name)
    const local = new Uint8Array(30 + bytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(6, flags | 0x800, true)
    lv.setUint16(26, bytes.length, true)
    local.set(bytes, 30)
    const central = new Uint8Array(46 + bytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(8, flags | 0x800, true)
    cv.setUint16(28, bytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(bytes, 46)
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const size = centrals.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, names.length, true)
  ev.setUint16(10, names.length, true)
  ev.setUint32(12, size, true)
  ev.setUint32(16, offset, true)
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]))
}

/** 文件树的入口参数：工作区根的绝对路径与其显示路径。 */
async function root(): Promise<[string, string]> {
  return [await workspace(), '']
}

describe('文件树', () => {
  /**
   * 不过滤任何条目：依赖树、构建产物、`.git`、以点开头的配置全部保留。
   *
   * 模型侧的 `list_dir` / `glob` / `grep` 仍按 `IGNORED_DIRS` 跳过噪音目录，该规则出于
   * token 预算；界面文件树是用户核对磁盘内容的位置，隐藏某个条目即等同于该条目不存在。
   * 两侧不一致时，只允许界面显示得更多。
   */
  test('磁盘上存在的条目全部进入文件树', async () => {
    const names = (await listTree(...(await root()), 2)).map((n) => n.name)
    for (const entry of [
      'src',
      'a.ts',
      'coverage',
      'node_modules',
      'dist',
      '.git',
      '.claude',
      '.gitignore',
    ]) {
      expect(names).toContain(entry)
    }
  })

  test('目录在前，子层按 depth 展开', async () => {
    const nodes = await listTree(...(await root()), 2)
    expect(nodes[0]?.kind).toBe('dir')
    expect(nodes.find((n) => n.name === 'src')?.children?.map((c) => c.name)).toEqual(['main.ts'])
  })

  test('跨批次读取保留目录层级、排序与每个文件的属性', async () => {
    const dir = await workspace()
    const expected = []
    for (let i = 0; i < 263; i++) {
      const name = `文件${i}.txt`
      const abs = join(dir, 'src', name)
      await writeFile(abs, 'x'.repeat(i))
      expected.push({
        name,
        path: `src/${name}`,
        kind: 'file' as const,
        size: i,
        mtime: (await stat(abs)).mtimeMs,
      })
    }
    await mkdir(join(dir, 'src', 'empty'))
    const nodes = await listTree(dir, '', 3)
    const children = nodes.find((n) => n.name === 'src')!.children!
    expect(children[0]).toMatchObject({ kind: 'dir', path: 'src/empty', children: [] })
    expect(children.filter((n) => n.name.endsWith('.txt'))).toEqual(
      expected.sort((a, b) => a.name.localeCompare(b.name)),
    )
  })

  /** 达到 depth 后不再展开，也不展开为空数组：空数组会使界面渲染出一个虚假的空目录。 */
  test('depth=1 时目录没有 children 字段', async () => {
    const nodes = await listTree(...(await root()), 1)
    expect(nodes.find((n) => n.name === 'src')?.children).toBeUndefined()
  })
})

describe('新建', () => {
  test('新建的文件为空，中间目录一并创建', async () => {
    const dir = await workspace()
    const node = await createEntry(join(dir, 'docs/notes/a.md'), 'docs/notes/a.md', 'file')
    expect(node).toMatchObject({ name: 'a.md', path: 'docs/notes/a.md', kind: 'file', size: 0 })
    expect(await readFile(join(dir, 'docs/notes/a.md'), 'utf8')).toBe('')
  })

  test('新建的目录中可以继续新建条目', async () => {
    const dir = await workspace()
    expect((await createEntry(join(dir, 'pkg'), 'pkg', 'dir')).kind).toBe('dir')
    expect((await createEntry(join(dir, 'pkg/x.ts'), 'pkg/x.ts', 'file')).path).toBe('pkg/x.ts')
  })

  /** 覆盖不可撤销，因此「已存在」必须报错，不能静默成功。 */
  test('重名一律报错，文件和目录都不覆盖', async () => {
    const dir = await workspace()
    expect(createEntry(join(dir, 'a.ts'), 'a.ts', 'file')).rejects.toThrow(EntryExistsError)
    expect(createEntry(join(dir, 'src'), 'src', 'dir')).rejects.toThrow(EntryExistsError)
    // 原内容未被改动
    expect(await readFile(join(dir, 'a.ts'), 'utf8')).toBe('export const a = 1\n')
  })
})

describe('改名与删除', () => {
  test('改名只更改名称，路径仍在原目录层级', async () => {
    const dir = await workspace()
    const node = await renameEntry(join(dir, 'src/main.ts'), 'src/main.ts', 'entry.ts')
    expect(node).toMatchObject({ name: 'entry.ts', path: 'src/entry.ts', kind: 'file' })
    expect(await readFile(join(dir, 'src/entry.ts'), 'utf8')).toBe('export const b = 2\n')
  })

  test('改为已存在的名称时报错，不覆盖', async () => {
    const dir = await workspace()
    await createEntry(join(dir, 'src/entry.ts'), 'src/entry.ts', 'file')
    expect(renameEntry(join(dir, 'src/main.ts'), 'src/main.ts', 'entry.ts')).rejects.toThrow(
      EntryExistsError,
    )
    expect(await readFile(join(dir, 'src/main.ts'), 'utf8')).toBe('export const b = 2\n')
  })

  test('删除目录时一并删除其内容；删除不存在的条目必须抛出，不静默成功', async () => {
    const dir = await workspace()
    await deleteEntry(join(dir, 'src'))
    expect((await listTree(dir, '', 1)).map((n) => n.name)).not.toContain('src')
    expect(deleteEntry(join(dir, 'src'))).rejects.toThrow()
  })
})

test('远程文件搜索结果可用于另存原件，保留名称、长度和文件版本', async () => {
  const dir = await workspace()
  const url = new URL('http://x/api/files/find?q=main')
  const found = await handleWorkspaceFsApi(url, new Request(url.href), {
    workspaceRoot: dir,
    remoteClient: true,
  } as never)
  const info = await stat(join(dir, 'src', 'main.ts'))
  expect(await found!.json()).toMatchObject({
    matches: [
      { name: 'main.ts', path: 'src/main.ts', kind: 'file', mtime: info.mtimeMs, size: info.size },
    ],
  })
})

test('远程另存窗口期间原件改为同长度的不同内容时拒绝旧版本，新版本仍可下载', async () => {
  const dir = await workspace()
  const file = join(dir, '批号.txt')
  await writeFile(file, '甲')
  const first = (await stat(file)).mtimeMs
  const save = async (mtime: number) => {
    const url = new URL(`http://x/api/files/raw?path=批号.txt&v=${mtime}&download=1`)
    return (await handleWorkspaceFsApi(url, new Request(url.href), {
      workspaceRoot: dir,
      remoteClient: true,
    } as never))!
  }
  await writeFile(file, '乙')
  await utimes(file, 1, 1)
  expect((await save(first)).status).toBe(409)
  const fresh = await save((await stat(file)).mtimeMs)
  expect(fresh.headers.get('cache-control')).toBe('no-store')
  expect(await fresh.text()).toBe('乙')
})

describe('按名称搜索', () => {
  test('子串匹配、不区分大小写，目录也计为命中', async () => {
    const dir = await workspace()
    const { matches } = await findByName(dir, 'MAIN')
    expect(matches.map((m) => m.path)).toContain('src/main.ts')
    expect((await findByName(dir, 'src')).matches).toContainEqual({ path: 'src', kind: 'dir' })
  })

  /**
   * 搜索跳过噪音目录，文件树不跳过，两处规则不同属于有意设计：文件树不过滤，第一层即有
   * `node_modules`，搜索若也遍历其中，遍历预算会在依赖树中耗尽，用户无法取得任何命中。
   * 该边界必须在界面上说明。
   */
  test('不进入噪音目录，但目录本身可被搜索到', async () => {
    const dir = await workspace()
    await writeFile(join(dir, 'node_modules', 'main-helper.ts'), '// 依赖\n', 'utf8')
    const paths = (await findByName(dir, 'main')).matches.map((m) => m.path)
    expect(paths).toContain('src/main.ts')
    expect(paths).not.toContain('node_modules/main-helper.ts')
  })

  test('空查询返回空结果，不返回整棵树', async () => {
    expect(await findByName(await workspace(), '')).toEqual({ matches: [], truncated: false })
  })

  test('同一层的目录多于并发数时：全部命中无遗漏，浅层在前；达到命中上限时返回浅层的那一部分', async () => {
    const dir = await workspace()
    const names = Array.from({ length: 70 }, (_, i) => `d${String(i).padStart(2, '0')}`)
    for (const name of names) {
      await mkdir(join(dir, 'many', name, 'deep'), { recursive: true })
      await writeFile(join(dir, 'many', name, 'hit.board'), '')
      await writeFile(join(dir, 'many', name, 'deep', 'hit.board'), '')
    }
    const all = (await findByName(dir, '.board', { hits: 1000, entries: 1000 })).matches
    const shallow = names.map((n) => `many/${n}/hit.board`)
    const deep = names.map((n) => `many/${n}/deep/hit.board`)
    expect(all.map((m) => m.path).sort()).toEqual([...shallow, ...deep].sort())
    expect(new Set(all.slice(0, 70).map((m) => m.path))).toEqual(new Set(shallow))

    const capped = await findByName(dir, '.board', { hits: 70, entries: 1000 })
    expect(capped.truncated).toBe(true)
    expect(new Set(capped.matches.map((m) => m.path))).toEqual(new Set(shallow))
  })

  test('提供筛选时只返回其接受的文件、不返回目录；空查询列出其接受的全部文件，有查询时两个条件都须满足', async () => {
    const dir = await workspace()
    await writeFile(join(dir, 'src', 'cover.png'), 'png')
    const images = (p: string) => p.endsWith('.png') || p === 'src'
    expect((await findByName(dir, '', undefined, images)).matches).toEqual([
      { path: 'src/cover.png', kind: 'file' },
    ])
    expect((await findByName(dir, 'main', undefined, images)).matches).toEqual([])
  })

  test('接口传入 kinds 时按画布文件类别列出，查询允许为空；类别不合法时返回 422', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'generated'), { recursive: true })
    await writeFile(join(dir, 'generated', 'a.mp4'), 'mp4')
    await writeFile(join(dir, 'generated', 'b.png'), 'png')
    await writeFile(join(dir, 'notes.md'), '# 笔记')
    const find = async (query: string) => {
      const url = new URL(`http://x/api/files/find?${query}`)
      return (await handleWorkspaceFsApi(url, new Request(url.href), {
        workspaceRoot: dir,
      } as never)) as Response
    }
    const paths = async (query: string) =>
      ((await (await find(query)).json()) as { matches: { path: string }[] }).matches.map(
        (m) => m.path,
      )
    expect(await paths('kinds=video')).toEqual(['generated/a.mp4'])
    expect((await paths('kinds=image,video,text')).sort()).toEqual([
      'generated/a.mp4',
      'generated/b.png',
      'notes.md',
    ])
    expect(await paths('q=b&kinds=image,video')).toEqual(['generated/b.png'])
    expect(await paths('q=')).toEqual([])
    expect((await find('kinds=video,exe')).status).toBe(422)
  })

  test('接口传入 office 时按预览分类列出该格式的文件，带宏的文件与模板一并列出；格式不合法或与 kinds 同时给出时返回 422', async () => {
    const dir = await workspace()
    await mkdir(join(dir, 'sheets'), { recursive: true })
    for (const name of ['a.xlsx', 'b.XLSM', 'c.xltx', 'd.csv', 'e.xls', 'f.ods']) {
      await writeFile(join(dir, 'sheets', name), 'x')
    }
    await mkdir(join(dir, 'slides'), { recursive: true })
    for (const name of ['a.pptx', 'b.PPTM', 'c.potx', 'd.ppt', 'e.odp']) {
      await writeFile(join(dir, 'slides', name), 'x')
    }
    await mkdir(join(dir, 'docs'), { recursive: true })
    for (const name of ['a.docx', 'b.DOCM', 'c.dotx', 'd.doc', 'e.odt', 'f.rtf']) {
      await writeFile(join(dir, 'docs', name), 'x')
    }
    const find = async (query: string) => {
      const url = new URL(`http://x/api/files/find?${query}`)
      return (await handleWorkspaceFsApi(url, new Request(url.href), {
        workspaceRoot: dir,
      } as never)) as Response
    }
    const paths = async (query: string) =>
      ((await (await find(query)).json()) as { matches: { path: string }[] }).matches
        .map((m) => m.path)
        .sort()
    expect(await paths('office=xlsx')).toEqual([
      'sheets/a.xlsx',
      'sheets/b.XLSM',
      'sheets/c.xltx',
      'sheets/e.xls',
    ])
    expect(await paths('q=b&office=xlsx')).toEqual(['sheets/b.XLSM'])
    expect(await paths('office=pptx')).toEqual([
      'slides/a.pptx',
      'slides/b.PPTM',
      'slides/c.potx',
      'slides/d.ppt',
    ])
    expect(await paths('q=b&office=pptx')).toEqual(['slides/b.PPTM'])
    expect(await paths('office=docx')).toEqual([
      'docs/a.docx',
      'docs/b.DOCM',
      'docs/c.dotx',
      'docs/d.doc',
    ])
    expect(await paths('q=b&office=docx')).toEqual(['docs/b.DOCM'])
    expect((await find('office=doc')).status).toBe(422)
    expect((await find('office=xlsx&kinds=image')).status).toBe(422)
  })
})

describe('预览分类', () => {
  test('已识别的扩展名给出种类与语言，未识别的回退为 text', () => {
    expect(classify('a/b.ts')).toEqual({ kind: 'text', mime: 'text/plain', language: 'typescript' })
    expect(classify('x.png').kind).toBe('image')
    expect(classify('x.SVG')).toEqual({ kind: 'image', mime: 'image/svg+xml' })
    expect(classify('x.pdf').kind).toBe('pdf')
    // Edge 实测能解码的扩展名；未登记时按文本读取后判为二进制，显示「无法以文本预览」。
    for (const [name, kind, mime] of [
      ['a.jfif', 'image', 'image/jpeg'],
      ['a.pjpeg', 'image', 'image/jpeg'],
      ['a.pjp', 'image', 'image/jpeg'],
      ['a.apng', 'image', 'image/apng'],
      ['a.m4v', 'video', 'video/mp4'],
      ['a.3gp', 'video', 'video/3gpp'],
      ['a.aac', 'audio', 'audio/aac'],
      ['a.opus', 'audio', 'audio/ogg'],
      ['a.oga', 'audio', 'audio/ogg'],
      ['a.mka', 'audio', 'audio/x-matroska'],
    ] as const) {
      expect(classify(name)).toEqual({ kind, mime })
    }
    // 回退为 text 而不是 binary：扩展名无法穷举，未知扩展名按文本读取时最多显示乱码，
    // 按二进制处理则会使可读取的内容无法显示。
    expect(classify('x.qwerty')).toEqual({ kind: 'text', mime: 'text/plain' })
  })

  test('xlsx、带宏的 xlsm、模板 xltx 与 xls 归入 Office 族的 xlsx 格式；ods 不在此列，csv 仍为表格族', () => {
    for (const name of ['a.xlsx', 'b.xlsm', 'c.xltx', 'D.XLSX', 'e.xls']) {
      expect(classify(name)).toEqual({
        kind: 'office',
        mime: 'application/octet-stream',
        office: 'xlsx',
      })
    }
    expect(classify('a.ods')).toEqual({ kind: 'text', mime: 'text/plain' })
    expect(classify('a.csv').kind).toBe('tabular')
  })

  test('pptx、带宏的 pptm、模板 potx 与 ppt 归入 Office 族的 pptx 格式；odp 不在此列', () => {
    for (const name of ['a.pptx', 'b.pptm', 'c.potx', 'D.PPTX', 'e.ppt']) {
      expect(classify(name)).toEqual({
        kind: 'office',
        mime: 'application/octet-stream',
        office: 'pptx',
      })
    }
    expect(classify('a.odp')).toEqual({ kind: 'text', mime: 'text/plain' })
  })

  test('docx、带宏的 docm、模板 dotx 与 doc 归入 Office 族的 docx 格式；odt、rtf 不在此列', () => {
    for (const name of ['a.docx', 'b.docm', 'c.dotx', 'D.DOCX', 'e.doc']) {
      expect(classify(name)).toEqual({
        kind: 'office',
        mime: 'application/octet-stream',
        office: 'docx',
      })
    }
    for (const name of ['a.odt', 'a.rtf']) {
      expect(classify(name)).toEqual({ kind: 'text', mime: 'text/plain' })
    }
  })
})

describe('预览', () => {
  /** 超过上限时只读取上限以内的字节；截断标记按文件大小判定。 */
  test('大文本只返回前 512 KiB，并标记截断', async () => {
    const dir = await workspace()
    const line = `${'x'.repeat(1023)}\n`
    await writeFile(join(dir, 'big.log'), line.repeat(1024))
    const out = await preview(join(dir, 'big.log'), 'big.log')
    expect(out.size).toBe(1024 * 1024)
    expect(out.truncated).toBe(true)
    expect(out.content).toBe(line.repeat(512))
  })

  test('含二进制内容的 Markdown 与 HTML 只返回二进制说明，不指定文本渲染器', async () => {
    const dir = await workspace()
    for (const name of ['a.md', 'a.html']) {
      await writeFile(join(dir, name), new Uint8Array([0, 1, 2, 3]))
      const result = await preview(join(dir, name), name)
      expect(result).toMatchObject({ kind: 'binary', note: '二进制内容，无法以文本预览' })
      expect(result.language).toBeUndefined()
    }
  })

  test('上限以内原样返回，不标记截断', async () => {
    const dir = await workspace()
    const out = await preview(join(dir, 'a.ts'), 'a.ts')
    expect(out).toMatchObject({ content: 'export const a = 1\n', truncated: false })
  })

  /**
   * 原始失败形状：PDF 以 data URI 内联，打包版 CSP 的 `frame-src` 不允许 `data:`，iframe 显示空白；
   * 超过 4 MB 的 PDF、图片、视频都只显示「超出内联上限」。三类文件均不内联、不设上限，
   * 字节由 `/api/files/raw` 提供。
   */
  test('PDF、图片与视频不内联、不受内联上限约束，并返回修改时间', async () => {
    const dir = await workspace()
    for (const [name, kind] of [
      ['big.pdf', 'pdf'],
      ['big.png', 'image'],
      ['big.svg', 'image'],
      ['big.mp4', 'video'],
    ] as const) {
      const abs = join(dir, name)
      await writeFile(abs, `x${'x'.repeat(5 * 1024 * 1024)}`)
      const out = await preview(abs, name)
      expect(out).toMatchObject({ kind, mtime: (await stat(abs)).mtimeMs, truncated: false })
      expect('dataUri' in out).toBe(false)
      expect(out.note).toBeUndefined()
    }
  })

  /** 原始失败形状：ZIP 只显示「归档文件」，不列出成员。 */
  test('ZIP 结构的归档按内容列出成员；其他归档格式与加密的 ZIP 只给出说明', async () => {
    const dir = await workspace()
    await writeFile(join(dir, 'pack.zip'), storedZip(['docs/', 'docs/说明.md', 'a.txt']))
    expect(await preview(join(dir, 'pack.zip'), 'pack.zip')).toMatchObject({
      kind: 'archive',
      entries: ['docs/', 'docs/说明.md', 'a.txt'],
      truncated: false,
    })
    await writeFile(join(dir, 'lib.jar'), storedZip(['META-INF/MANIFEST.MF']))
    expect((await preview(join(dir, 'lib.jar'), 'lib.jar')).entries).toEqual([
      'META-INF/MANIFEST.MF',
    ])
    await writeFile(join(dir, 'locked.zip'), storedZip(['a.txt'], 0x0001))
    expect(await preview(join(dir, 'locked.zip'), 'locked.zip')).toMatchObject({
      note: '归档已加密',
    })
    await writeFile(join(dir, 'a.7z'), new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
    const other = await preview(join(dir, 'a.7z'), 'a.7z')
    expect(other).toMatchObject({ kind: 'archive', note: '归档文件' })
    expect(other.entries).toBeUndefined()
  })

  test('ZIP 成员超过上限时截断并标记', async () => {
    const dir = await workspace()
    const names = Array.from({ length: 2001 }, (_, i) => `f${i}.txt`)
    await writeFile(join(dir, 'many.zip'), storedZip(names))
    const out = await preview(join(dir, 'many.zip'), 'many.zip')
    expect(out.entries).toEqual(names.slice(0, 2000))
    expect(out.truncated).toBe(true)
  })

  /** 原始失败形状：xlsx 与 xls 按文本解码，经 `looksBinary` 判定后显示「无法以文本预览」。 */
  test('Office 文档只返回元数据与格式，不内联内容；xls 进入 Excel 预览', async () => {
    const dir = await workspace()
    const abs = join(dir, 'book.xlsx')
    await writeFile(
      abs,
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, ...new Uint8Array(600 * 1024)]),
    )
    const out = await preview(abs, 'book.xlsx')
    expect(out).toEqual({
      path: 'book.xlsx',
      kind: 'office',
      office: 'xlsx',
      mime: 'application/octet-stream',
      size: 600 * 1024 + 8,
      mtime: (await stat(abs)).mtimeMs,
      truncated: false,
    })
    const legacy = join(dir, 'old.xls')
    await writeFile(legacy, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]))
    expect(await preview(legacy, 'old.xls')).toEqual({
      path: 'old.xls',
      kind: 'office',
      office: 'xlsx',
      mime: 'application/octet-stream',
      size: 8,
      mtime: (await stat(legacy)).mtimeMs,
      truncated: false,
    })
  })
})

describe('文件接口的路径解析', () => {
  async function call(dir: string, path: string, body?: Record<string, unknown>) {
    const url = new URL(
      body ? `http://x${path}` : `http://x/api/files/preview?path=${encodeURIComponent(path)}`,
    )
    const req = body
      ? new Request(url.href, { method: 'POST', body: JSON.stringify(body) })
      : new Request(url.href)
    const res = await handleWorkspaceFsApi(url, req, { workspaceRoot: dir } as never)
    return res as Response
  }

  /**
   * 文件名中的 `%20` / `%41` 是字面字符。查询参数已由 `URLSearchParams` 解码一次，
   * 再按转义解码一次会指向另一个文件：前者导致未找到文件，后者导致校验一个文件、读取另一个文件。
   */
  test('文件名含百分号转义时按字面值预览、改名、删除', async () => {
    const dir = await workspace()
    await writeFile(join(dir, 'report%20v2.md'), 'only this one')
    await writeFile(join(dir, 'a%41.txt'), 'literal')
    await writeFile(join(dir, 'aA.txt'), 'decoded twin')

    expect(await (await call(dir, 'report%20v2.md')).json()).toMatchObject({
      content: 'only this one',
    })
    expect(await (await call(dir, 'a%41.txt')).json()).toMatchObject({ content: 'literal' })

    const renamed = await call(dir, '/api/files/rename', { path: 'a%41.txt', name: 'b%42.txt' })
    expect(renamed.status).toBe(200)
    expect(await readFile(join(dir, 'b%42.txt'), 'utf8')).toBe('literal')
    expect(await readFile(join(dir, 'aA.txt'), 'utf8')).toBe('decoded twin')

    expect((await call(dir, '/api/files/delete', { path: 'report%20v2.md' })).status).toBe(200)
    expect(await stat(join(dir, 'report%20v2.md')).catch(() => null)).toBeNull()
  })

  /** 删除的是目录项本身：删除软链接不能删除其指向的目录。 */
  test('删除指向工作区内目录的软链接时，只删除软链接本身', async () => {
    const dir = await workspace()
    try {
      await symlink(join(dir, 'src'), join(dir, 'src-link'), 'junction')
    } catch {
      return // 无权限创建链接时跳过
    }
    expect((await call(dir, '/api/files/delete', { path: 'src-link' })).status).toBe(200)
    expect(await lstat(join(dir, 'src-link')).catch(() => null)).toBeNull()
    expect(await readFile(join(dir, 'src', 'main.ts'), 'utf8')).toBe('export const b = 2\n')
  })

  test('路径解析为项目根目录时，删除与重命名都返回 422，项目内容保留', async () => {
    const dir = await workspace()
    for (const path of ['.', './', 'src/..']) {
      expect((await call(dir, '/api/files/delete', { path })).status).toBe(422)
      expect((await call(dir, '/api/files/rename', { path, name: 'moved' })).status).toBe(422)
    }
    expect(await readFile(join(dir, 'src', 'main.ts'), 'utf8')).toBe('export const b = 2\n')
    expect(await stat(join(dirname(dir), 'moved')).catch(() => null)).toBeNull()
  })

  test('跨工作区预览及原始文件按绝对路径读取，当前项目的同名文件不受影响', async () => {
    const a = await workspace()
    const b = await workspace()
    const store = new Store({ path: ':memory:' })
    try {
      upsertWorkspace(store, a, '当前项目')
      upsertWorkspace(store, b, '文件所在项目')
      const name = '标签%20修正.txt'
      const path = join(b, name).replaceAll('\\', '/')
      await writeFile(join(a, name), 'A')
      await writeFile(path, 'B')
      const d = { store, workspaceRoot: a } as never
      const get = async (kind: string, file: string) => {
        const url = new URL(`http://x/api/files/${kind}?path=${encodeURIComponent(file)}`)
        return (await handleWorkspaceFsApi(url, new Request(url.href), d))!
      }
      expect(await (await get('preview', path)).json()).toMatchObject({ path, content: 'B' })
      expect(await (await get('raw', path)).text()).toBe('B')
      expect(await (await get('raw', name)).text()).toBe('A')
      expect((await get('preview', join(b, '缺失.txt'))).status).toBe(404)
      const outside = await workspace()
      const link = join(b, 'linked')
      await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      for (const kind of ['preview', 'raw']) {
        expect((await get(kind, join(outside, 'a.ts'))).status).toBe(422)
        expect((await get(kind, join(link, 'a.ts'))).status).toBe(422)
      }
    } finally {
      store.close()
    }
  })

  /** 不带版本时文件改写后地址不变，因此禁止缓存；带版本时同一文件可复用已下载的内容。 */
  test('原始字节按类型返回；不带版本时禁止缓存，带版本时长期缓存；目录返回 404', async () => {
    const dir = await workspace()
    await writeFile(join(dir, 'x.pdf'), '%PDF-1.4 x')
    const get = async (path: string, version = '') => {
      const url = new URL(
        `http://x/api/files/raw?path=${encodeURIComponent(path)}${version ? `&v=${version}` : ''}`,
      )
      return (await handleWorkspaceFsApi(url, new Request(url.href), {
        workspaceRoot: dir,
      } as never)) as Response
    }
    const res = await get('x.pdf')
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toBe('%PDF-1.4 x')
    const versioned = await get('x.pdf', '1795529226896.3')
    expect(versioned.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(await versioned.text()).toBe('%PDF-1.4 x')
    // 原始失败形状：SVG 以 text/plain 返回，`<img>` 加载失败，预览只能显示源码。
    await writeFile(join(dir, 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    expect((await get('a.svg')).headers.get('content-type')).toBe('image/svg+xml')
    expect((await get('src')).status).toBe(404)
  })

  /**
   * 原始失败形状：远程访问时 9.8 MB 的图片按原图传输，差网络下 32 秒才显示。预览结果带原图宽高，
   * 界面按显示尺寸带宽度 `w` 取图，服务端返回缩小的版本；原图不宽于 `w` 时返回原图。
   */
  test('图片预览带原图宽高；带宽度时返回缩小的版本，原图不更宽时返回原图；宽度不合法时 422', async () => {
    const dir = await workspace()
    const bytes = opaquePng(640, 320)
    await writeFile(join(dir, 'photo.png'), bytes)
    expect((await preview(join(dir, 'photo.png'), 'photo.png')).pixels).toEqual({ w: 640, h: 320 })
    const get = async (query: string) => {
      const url = new URL(`http://x/api/files/raw?path=photo.png&v=1${query}`)
      return (await handleWorkspaceFsApi(url, new Request(url.href), {
        workspaceRoot: dir,
      } as never)) as Response
    }
    const small = await get('&w=160')
    expect(small.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    const scaled = new Uint8Array(await small.arrayBuffer())
    expect(imageSizeOf(scaled)).toEqual({ width: 160, height: 80 })
    expect(scaled.length).toBeLessThan(bytes.length)
    expect(new Uint8Array(await (await get('&w=1024')).arrayBuffer())).toEqual(bytes)
    expect((await get('&w=0')).status).toBe(422)
    expect((await get('&w=abc')).status).toBe(422)
  })
})

/** `width`×`height` 的不透明 RGB PNG，像素为不可压缩的噪声：使缩小后的结果必然小于原文件。 */
function opaquePng(width: number, height: number): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array((width * 3 + 1) * height)
  let seed = 1
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0
    raw[i] = i % (width * 3 + 1) === 0 ? 0 : seed >>> 24
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array(4 + data.length)
    body.set(new TextEncoder().encode(type), 0)
    body.set(data, 4)
    const out = new Uint8Array(12 + data.length)
    const v = new DataView(out.buffer)
    v.setUint32(0, data.length)
    out.set(body, 4)
    v.setUint32(8 + data.length, Bun.hash.crc32(body))
    return out
  }
  const ihdr = new Uint8Array(13)
  new DataView(ihdr.buffer).setUint32(0, width)
  new DataView(ihdr.buffer).setUint32(4, height)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
