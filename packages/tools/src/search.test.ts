/** 覆盖 search.ts 的全范围检索、线索排序、分页及长行定位。 */
import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openBatchBudget, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { MAX_LINE_CHARS } from './files/search-lines.ts'
import { editFileTool, readFileTool } from './files.ts'
import { globTool, grepTool } from './search.ts'

function ctx(root: string): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv_search',
    runId: 'rn_search',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: null,
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

async function fixture(work: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qy-search-')))
  try {
    await work(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function put(root: string, path: string, text: string) {
  const abs = join(root, path)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, text)
}

function locations(matches: string[]): string[] {
  return matches.flatMap((item) => {
    const [first, ...rows] = item.split('\n')
    if (rows.length === 0) return [first!.match(/^(.*?:\d+):/)![1]!]
    return rows.flatMap((row) => (/^\d+:/.test(row) ? [`${first}:${row.split(':')[0]}`] : []))
  })
}

const engines = [
  { pattern: 'needle', engine: Bun.which('rg') ? 'ripgrep' : 'builtin' },
  { pattern: 'needle(?= )', engine: 'builtin' },
]

describe('全范围精准定位', () => {
  test('枚举行不制造并列定位；同一查询有区分线索时仍沿用命中行', async () => {
    await fixture(async (root) => {
      const path = 'SKILL.md'
      await put(root, path, '# 工作流程\n\n普通条目\n\n唯一目标\n结束\n')
      const c = ctx(root)
      const before = await grepTool.fn({ path, pattern: '^', context: 0 }, c)
      expect(before.data?.total).toBe(6)
      openBatchBudget(c.state, Infinity, 0)
      const page = await readFileTool.fn({ path }, c)
      expect(page.data?.content).toContain('5\t唯一目标')
      expect(page.data?.preview).not.toBe(true)
      await grepTool.fn({ path, pattern: '^', hints: ['唯一目标'] }, c)
      openBatchBudget(c.state, Infinity, 0)
      expect((await readFileTool.fn({ path }, c)).data?.focusLine).toBe(5)
    })
  })
  test('只有上一批已定位且未变更的版本才沿用命中行，显式通读与区间不受影响', async () => {
    await fixture(async (root) => {
      const path = 'catalog/shard.jsonl'
      const rows = Array.from({ length: 100 }, (_, i) =>
        JSON.stringify({
          kind: 'settlement_fee',
          binding: i === 90 ? 'active-XYZ' : `archive-${i}`,
          rate: 13,
        }),
      )
      await put(root, path, `${rows.join('\n')}\n`)
      const shared = ctx(root)
      let current = 1
      const at = (decision: number) => {
        while (current < decision) {
          openBatchBudget(shared.state, Number.POSITIVE_INFINITY, 0)
          current++
        }
        return shared
      }
      const locate = async (turn: number) =>
        grepTool.fn({ path: '.', pattern: 'settlement_fee', hints: ['active-XYZ'] }, at(turn))
      await locate(1)
      expect((await readFileTool.fn({ path }, at(1))).data?.startLine).toBe(1)
      const hit = await readFileTool.fn({ path }, at(2))
      expect(hit.data).toMatchObject({
        startLine: 91,
        endLine: 91,
        totalLines: 101,
        truncated: false,
      })
      expect(hit.message).toContain('上一批检索')
      expect(hit.data?.content).toBe(`91\t${rows[90]}`)
      expect((await readFileTool.fn({ path, range: { offset: 1 } }, at(2))).data).toMatchObject({
        startLine: 1,
        endLine: 101,
      })
      expect(
        (await readFileTool.fn({ path, range: { offset: 89, limit: 5 } }, at(2))).data,
      ).toMatchObject({
        startLine: 89,
        endLine: 93,
      })
      expect((await readFileTool.fn({ path }, at(3))).data?.startLine).toBe(1)
      await locate(3)
      await put(root, path, `first\n${rows.join('\n')}\n`)
      expect((await readFileTool.fn({ path }, at(4))).data?.startLine).toBe(1)
      await locate(5)
      await readFileTool.fn({ path }, at(6))
      const edit = await editFileTool.fn(
        { path, edits: [{ old_string: rows[90], new_string: 'updated' }] },
        at(7),
      )
      expect(edit.status).toBe('success')
    })
  })

  test('同分命中交给调用方选择，能用局部原文编辑，显式范围不变', async () => {
    await fixture(async (root) => {
      const name = 'panel.css'
      const prefix = 'ordinary\n'.repeat(199)
      await put(
        root,
        name,
        `${prefix}@media narrow {\n  .target {\n    overflow: auto;\n  }\n}\n@media wide {\n  .other { display: none; }\n}`,
      )
      const c = ctx(root)
      const search = await grepTool.fn({ pattern: '@media' }, c)
      expect(search.data?.total).toBe(2)
      expect(String(search.data?.matches)).toContain('201-.target {')
      openBatchBudget(c.state, Infinity, 0)
      const index = await readFileTool.fn({ path: name }, c)
      expect(index.data).toMatchObject({
        preview: true,
        matches: ['200:@media narrow {', '205:@media wide {'],
      })
      expect(index.data?.content).toBeUndefined()
      expect(
        (
          await editFileTool.fn(
            {
              path: name,
              edits: [
                {
                  old_string: 'overflow: auto;',
                  new_string: 'overflow: scroll;',
                  replace_all: true,
                },
              ],
            },
            c,
          )
        ).errorKind,
      ).toBe('stale_write')
      const focus = await readFileTool.fn({ path: name, range: { line: 200 } }, c)
      expect(focus.data).toMatchObject({
        startLine: 200,
        endLine: 204,
        focusLine: 200,
        nextOffset: 205,
      })
      expect(String(focus.data?.content)).not.toContain('wide')
      expect((await readFileTool.fn({ path: name, range: { line: 250 } }, c)).status).toBe(
        'failure',
      )
      const mixed = await readFileTool.fn({ path: name, range: { line: 200, limit: 3 } }, c)
      expect(mixed).toMatchObject({
        status: 'failure',
        executed: false,
        errorKind: 'invalid_tool_arguments',
        data: { read_file_args: { path: name, range: { offset: 200, limit: 3 } } },
      })
      expect(mixed.message).toContain('range.offset')
      const retried = await readFileTool.fn(
        mixed.data?.read_file_args as Record<string, unknown>,
        c,
      )
      expect(retried.data).toMatchObject({ startLine: 200, endLine: 202 })
      expect(
        (await readFileTool.fn({ path: name, range: { line: 200, offset: 1 } }, c)).errorKind,
      ).toBe('invalid_tool_arguments')
      expect(
        (await readFileTool.fn({ path: name, range: { offset: 1, limit: 3 } }, c)).data?.endLine,
      ).toBe(3)
      expect(
        (
          await editFileTool.fn(
            {
              path: name,
              edits: [{ old_string: 'overflow: auto;', new_string: 'overflow: scroll;' }],
            },
            c,
          )
        ).status,
      ).toBe('success')
    })
  })

  test('领先的窄屏入口附带实际布局声明，并列命中和显式零邻域不扩展', async () => {
    await fixture(async (root) => {
      const sheet =
        '@media (max-width: 820px) {\n  .dialog {\n    width: 100%;\n    height: 100%;\n    flex-direction: column;\n  }\n  .second {\n    color: red;\n  }\n}'
      await put(root, 'settings.css', sheet)
      await put(root, 'other.css', sheet)
      const args = { pattern: '@media', hints: ['settings'] }
      const initial = await grepTool.fn(args, ctx(root))
      const ms = initial.data?.matches as string[]
      expect(locations(ms)).toEqual(['settings.css:1', 'other.css:1'])
      expect(ms[0]).toContain('5-flex-direction: column;')
      expect(ms[0]).not.toContain('.second')
      expect(ms[1]).not.toContain('flex-direction:')
      expect(initial.data?.read_file_args).toEqual({ path: 'settings.css', range: { line: 1 } })
      const follow = await readFileTool.fn(
        initial.data!.read_file_args as Record<string, unknown>,
        ctx(root),
      )
      expect(follow.data?.content).toContain('5\t    flex-direction: column;')
      expect(
        String((await grepTool.fn({ ...args, context: 0 }, ctx(root))).data?.matches),
      ).not.toContain('flex-direction:')
      expect(
        String((await grepTool.fn({ pattern: '@media' }, ctx(root))).data?.matches),
      ).not.toContain('flex-direction:')
    })
  })

  test('业务词命中声明注释时带回声明与首个成员，不把邻域计作命中或覆盖显式零邻域', async () => {
    await fixture(async (root) => {
      await put(root, 'a.ts', `button('官方价')`)
      await put(
        root,
        'z.ts',
        '/** 官方价随用量计算。 */\nexport type CloudMediaPricing =\n  | { unit: MediaUnit; unitPrice: UnitPrice }\n  | { ratio: number }',
      )
      const res = await grepTool.fn({ pattern: '官方价' }, ctx(root))
      expect(res.data?.total).toBe(2)
      const groups = res.data?.matches as string[]
      expect(groups[0]).toContain('z.ts\n1:')
      expect(groups[0]).toContain('2-export type CloudMediaPricing')
      expect(groups[0]).toContain('3-| { unit: MediaUnit; unitPrice: UnitPrice }')
      expect(groups[0]).not.toContain('ratio:')
      expect(
        String((await grepTool.fn({ pattern: '官方价', context: 0 }, ctx(root))).data?.matches),
      ).not.toContain('CloudMediaPricing')
    })
  })

  test('按符号查找时定义优先于装配、测试引用，线索仍优先，所有调用点仍可达', async () => {
    await fixture(async (root) => {
      await put(root, 'a.test.ts', "check('openPicker')")
      await put(root, 'b.ts', "import { openPicker } from './z'")
      await put(root, 'z.ts', 'export function openPicker() {\n  return true\n}')
      const args = { pattern: 'openPicker', context: 2 }
      const found = await grepTool.fn(args, ctx(root))
      expect(locations(found.data?.matches as string[])).toEqual([
        'z.ts:1',
        'b.ts:1',
        'a.test.ts:1',
      ])
      const specific = await grepTool.fn({ ...args, hints: ['a.test.ts'] }, ctx(root))
      expect(locations(specific.data?.matches as string[])[0]).toBe('a.test.ts:1')
    })
  })

  test('Rust 声明优先于注册、调用及签名中的引用，同分声明仍由调用方选择', async () => {
    await fixture(async (root) => {
      await put(root, 'a.rs', 'register("open_view");\nfn dispatch() { open_view(); }')
      await put(root, 'b.rs', 'pub const DENIED: &str = "open_view";')
      const path = 'z.rs'
      await put(root, path, 'fn other(open_view: bool) {}\npub(crate) async fn open_view() {}')
      for (const pattern of ['open_view', 'open_view(?=\\W)']) {
        const c = ctx(root)
        const result = await grepTool.fn({ pattern, context: 0 }, c)
        expect(result.data?.total).toBe(5)
        expect(result.data?.read_file_args).toEqual({ path, range: { line: 2 } })
        openBatchBudget(c.state, Infinity, 0)
        expect((await readFileTool.fn({ path }, c)).data?.focusLine).toBe(2)
      }
      const both = await grepTool.fn(
        { pattern: 'fn open_view|DENIED|register', context: 0 },
        ctx(root),
      )
      expect(locations(both.data?.matches as string[])).toEqual(['b.rs:1', 'z.rs:2', 'a.rs:1'])
      expect(both.data?.read_file_args).toBeUndefined()
      const hinted = await grepTool.fn({ pattern: 'open_view', hints: ['register'] }, ctx(root))
      expect((hinted.data?.matches as string[])[0]).toStartWith('a.rs')
    })
  })

  test('函数定义唯一领先时交接同一定位，显式行段优先，两个定义并列不代选', async () => {
    await fixture(async (root) => {
      const path = 'x.ts'
      const code = [
        '/* Locate */',
        'export function Locate(props: {',
        '  id: string',
        '}) {',
        '  return props.id',
        '}',
        'Locate({ id: "1" })',
      ].join('\n')
      await put(root, path, code)
      await put(root, 'use.ts', "import { Locate } from './x'")
      const context = ctx(root)
      const query = { pattern: 'Locate', context: 3 }
      const first = await grepTool.fn(query, context)
      expect(first.data?.read_file_args).toEqual({ path, range: { line: 2 } })
      openBatchBudget(context.state, Infinity, 0)
      const follow = await readFileTool.fn({ path }, context)
      const explicit = await readFileTool.fn({ path, range: { line: 2 } }, context)
      expect(follow.data).toEqual(explicit.data)
      expect(follow.data).toMatchObject({ startLine: 2, endLine: 6 })
      expect(
        (await readFileTool.fn({ path, range: { offset: 1, limit: 3 } }, context)).data?.endLine,
      ).toBe(3)
      await put(root, 'other.ts', code)
      expect((await grepTool.fn(query, context)).data?.read_file_args).toBeUndefined()
    })
  })

  test('已知位置的跨行签名函数按明确边界读取，普通上下文与指定行段不扩大', async () => {
    await fixture(async (root) => {
      const path = 'a.ts'
      await put(
        root,
        path,
        [
          'export function inside(',
          '  x: number,',
          '): number {',
          ...Array.from({ length: 60 }, () => '  x++'),
          '  return x',
          '}',
          'export function unrelated() {}',
        ].join('\n'),
      )
      const focused = await readFileTool.fn({ path, range: { line: 1 } }, ctx(root))
      expect(focused.data).toMatchObject({
        startLine: 1,
        endLine: 65,
        truncated: false,
        nextOffset: 66,
      })
      expect(focused.data?.content).not.toContain('unrelated')
      expect(
        (await readFileTool.fn({ path, range: { offset: 1, limit: 24 } }, ctx(root))).data?.endLine,
      ).toBe(24)
    })
  })

  for (const { pattern, engine } of engines) {
    test(`${pattern}：用所属声明区分相同命中，不借用前一同级声明的线索`, async () => {
      await fixture(async (root) => {
        const block = (name: string) =>
          `.${name} {\n  width: auto;\n  height: auto;\n  gap: 0;\n  padding: 0;\n  needle value;\n}`
        await put(root, 'ui.css', `${block('irrelevant')}\n${block('owner')}\n${block('neighbor')}`)
        const result = await grepTool.fn({ pattern, hints: ['.owner'] }, ctx(root))
        expect(result.data?.engine).toBe(engine)
        expect(locations(result.data?.matches as string[])).toEqual([
          'ui.css:13',
          'ui.css:6',
          'ui.css:20',
        ])
        expect(result.data?.total).toBe(3)
      })
    })
    test(`${pattern}：晚出现的目标按多项线索排序，其余命中可逐页取回`, async () => {
      await fixture(async (root) => {
        for (let i = 0; i < 5; i++) {
          await put(root, `a${i}/same.txt`, 'needle billing\n'.repeat(70))
        }
        await put(
          root,
          'z/same.txt',
          `${'needle billing\n'.repeat(70)}checkout\nneedle settlement\n`,
        )
        const args = { pattern, hints: ['checkout', 'settlement', 'z/same.txt'] }
        const first = await grepTool.fn(args, ctx(root))
        expect(first.status).toBe('success')
        expect(first.data?.engine).toBe(engine)
        expect(locations(first.data?.matches as string[])[0]).toBe('z/same.txt:72')
        expect(first.data?.total).toBe(421)
        expect(first.data?.read_file_args).toEqual({ path: 'z/same.txt', range: { line: 72 } })
        const found = new Set<string>()
        let cursor: unknown
        for (let i = 0; i < 10; i++) {
          const out = i === 0 ? first : await grepTool.fn({ ...args, cursor }, ctx(root))
          expect(out.data?.scanComplete).toBe(true)
          for (const loc of locations(out.data?.matches as string[])) {
            expect(found.has(loc)).toBe(false)
            found.add(loc)
          }
          cursor = out.data?.next_cursor
          if (!cursor) break
        }
        expect(found.size).toBe(421)
        expect(cursor).toBeUndefined()
      })
    })

    test(`${pattern}：大文件不跳过，长行片段包含实际命中`, async () => {
      await fixture(async (root) => {
        await put(
          root,
          'large.txt',
          `${'ordinary text\n'.repeat(170_000)}${'界'.repeat(50_000)}needle target end\n`,
        )
        const out = await grepTool.fn({ pattern, hints: ['target'], path: 'large.txt' }, ctx(root))
        expect(out.data?.engine).toBe(engine)
        expect(out.data?.matches).toHaveLength(1)
        const match = (out.data?.matches as string[])[0]!
        expect(match).toStartWith('large.txt:170001:')
        expect(match).toContain('needle target end')
        expect(match.length).toBeLessThan(600)
        expect(out.data?.scanComplete).toBe(true)
      })
    })
    test(`${pattern}：上下文段按相关性排序，范围与分页不丢失命中`, async () => {
      await fixture(async (root) => {
        await put(
          root,
          'context.txt',
          `needle first\n${'separator\n'.repeat(25)}checkout\nneedle settlement\n`,
        )
        const out = await grepTool.fn(
          { pattern, context: 1, hints: ['checkout', 'settlement'] },
          ctx(root),
        )
        expect(locations(out.data?.matches as string[])).toEqual([
          'context.txt:28',
          'context.txt:1',
        ])
        await put(root, 'dense.txt', 'needle ordinary\n'.repeat(220))
        const args = { pattern, path: 'dense.txt', context: 3 }
        const all: string[] = []
        let cursor: unknown
        for (let i = 0; i < 20; i++) {
          const c = { ...ctx(root), state: openBatchBudget(new Map(), 1000, 25_000) }
          const page = await grepTool.fn({ ...args, cursor }, c)
          expect(page.data?.scanComplete).toBe(true)
          expect(page.data?.total).toBe(220)
          expect(page.data?.read_file_args).toBeUndefined()
          all.push(...locations(page.data?.matches as string[]))
          cursor = page.data?.next_cursor
          if (!cursor) break
        }
        expect(all).toEqual(Array.from({ length: 220 }, (_, i) => `dense.txt:${i + 1}`))
        expect(cursor).toBeUndefined()
      })
    })

    test(`${pattern}：范围内检索、路径及长行先脱敏，游标不得用于不同范围`, async () => {
      await fixture(async (root) => {
        const secret = 'sample-sensitive-value-1234'
        await put(
          root,
          `scope/${secret}.txt`,
          `${'x'.repeat(5000)}needle ${secret} target\n${'needle ordinary\n'.repeat(210)}`,
        )
        await put(root, 'neighbor/other.txt', 'needle target\n')
        await symlink(
          join(root, 'neighbor'),
          join(root, 'scope', 'link'),
          process.platform === 'win32' ? 'junction' : 'dir',
        )
        const c = () => ({ ...ctx(root), secrets: { values: [secret] } })
        const args = { pattern, path: 'scope', glob: '*.txt', hints: ['target'] }
        const out = await grepTool.fn(args, c())
        expect(out.data?.total).toBe(211)
        const shown = JSON.stringify(out.data)
        expect(shown).not.toContain(secret)
        expect(shown).not.toContain('other.txt')
        expect(shown).toContain('needle [REDACTED] target')
        const cursor = out.data?.next_cursor as string
        expect(typeof cursor).toBe('string')
        expect(Buffer.from(cursor, 'base64url').toString()).not.toContain(secret)
        const mismatched = await grepTool.fn({ ...args, path: '.', cursor }, c())
        expect(mismatched.errorKind).toBe('invalid_args')
        const glob = await globTool.fn({ pattern: '**/*.txt', path: 'scope' }, c())
        expect(glob.data?.total).toBe(1)
        expect(JSON.stringify(glob.data)).not.toContain(secret)
        expect(JSON.stringify(glob.data)).not.toContain('other.txt')
      })
    })

    test(`${pattern}：空结果与超长记录未完整检索有不同状态`, async () => {
      await fixture(async (root) => {
        await put(root, 'empty.txt', 'ordinary\n')
        const empty = await grepTool.fn({ pattern, path: 'empty.txt' }, ctx(root))
        expect(empty.data?.total).toBe(0)
        expect(empty.data?.scanComplete).toBe(true)
        await put(
          root,
          'oversize.txt',
          `${'x'.repeat(MAX_LINE_CHARS)}needle hidden\nneedle visible\n`,
        )
        const partial = await grepTool.fn({ pattern, path: 'oversize.txt' }, ctx(root))
        expect(partial.data?.scanComplete).toBe(false)
        expect(partial.data?.truncated).toBe(true)
        expect(partial.data?.matches).toEqual(['oversize.txt:2:needle visible'])
        expect(partial.message).toContain('未能完整检索')
      })
    })

    test(`${pattern}：执行中取消不会返回完整检索`, async () => {
      await fixture(async (root) => {
        await put(root, 'many.txt', 'needle ordinary\n'.repeat(300_000))
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 5)
        try {
          await expect(
            grepTool.fn({ pattern, path: 'many.txt' }, { ...ctx(root), signal: controller.signal }),
          ).rejects.toThrow()
        } finally {
          clearTimeout(timer)
        }
      })
    })
  }

  test('glob 搜遍整个范围，晚出现的最新文件及多项线索优先，余项可以续取', async () => {
    await fixture(async (root) => {
      const count = 825
      for (let i = 0; i < count; i++) {
        await put(root, `a${String(i).padStart(4, '0')}/same.txt`, '')
      }
      await put(root, 'z/checkout/settlement/same.txt', '')
      const future = new Date(Date.now() + 60_000)
      await utimes(join(root, 'z/checkout/settlement/same.txt'), future, future)
      const recent = await globTool.fn({ pattern: '**/same.txt' }, ctx(root))
      expect((recent.data?.files as string[])[0]).toBe('z/checkout/settlement/same.txt')
      await utimes(join(root, 'z/checkout/settlement/same.txt'), new Date(0), new Date(0))
      const args = { pattern: '**/same.txt', hints: ['checkout', 'settlement'] }
      const first = await globTool.fn(args, ctx(root))
      expect((first.data?.files as string[])[0]).toBe('z/checkout/settlement/same.txt')
      expect(first.data?.total).toBe(count + 1)
      const found = new Set<string>()
      let cursor: unknown
      for (let i = 0; i < 10; i++) {
        const out = i === 0 ? first : await globTool.fn({ ...args, cursor }, ctx(root))
        for (const file of out.data?.files as string[]) {
          expect(found.has(file)).toBe(false)
          found.add(file)
        }
        cursor = out.data?.next_cursor
        if (!cursor) break
      }
      expect(found.size).toBe(count + 1)
      expect(cursor).toBeUndefined()
    })
  }, 30_000)
})
