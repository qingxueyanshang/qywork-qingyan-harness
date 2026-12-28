/**
 * 文件工具按虚拟路径只读访问云端技能包。
 *
 * 覆盖范围：`cloud-skills/source.ts`、`cloud-skills/script.ts`；`files.ts` 的 `read_file` / `list_dir` / `write_file` / `edit_file`、
 * `search.ts` 的 `glob` / `grep` 中识别云端技能路径的分支，与 `shell.ts` 的 `run_command` 运行内置技能脚本的分支。
 *
 * 端口由测试内的内存实现提供，标记用 `@qywork/ai` 的 `issueSkillMarker` 签发，行的划分与云端读取接口相同。
 */

import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  batchCapped,
  batchRemaining,
  deliveryCap,
  openBatchBudget,
  outcomeTokens,
  Ports,
  provide,
  type ToolContext,
  textsOf,
} from '@qywork/agent'
import { DEFAULT_DENSITY, issueSkillMarker, parseSkillMarker } from '@qywork/ai'
import { skillReference } from '@qywork/core'
import { editFileTool, listDirTool, readFileTool, writeFileTool } from '../files.ts'
import { commandShell } from '../process/command-shell.ts'
import { globTool, grepTool } from '../search.ts'
import { makeShellTool } from '../shell.ts'
import { readSkillTool } from '../skills.ts'
import { type CloudSkillErrorCode, CloudSkillPort, LockedSkillsPort } from './port.ts'
import { builtinScript } from './script.ts'

const PKG = 'demo-pkg'
/** 内置技能的脚本：打印收到的参数。 */
const SCRIPT = ['import sys', 'print("参数", sys.argv[1:], sys.argv[0])', ''].join('\n')
const KEY = new Uint8Array(32).fill(7)

function linesOf(text: string): string[] {
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
}

/** 内存中的云端技能包。`reads` 记录每次读取的行段，`fail` 使所有调用返回该错误。 */
function fakePort(
  files: Record<string, string>,
  opts: { fail?: CloudSkillErrorCode } = {},
): CloudSkillPort & { reads: [string, number, number][]; refusals: string[] } {
  const reads: [string, number, number][] = []
  const refusals: string[] = []
  const refuse = () => ({ ok: false as const, code: opts.fail!, message: `云端拒绝：${opts.fail}` })
  return {
    reads,
    refusals,
    refused: (pkg, action, code) => refusals.push(`${pkg} ${action} ${code}`),
    scope: 'account',
    packages: [{ id: PKG, name: '演示', description: '演示用的云端技能' }],
    async files() {
      if (opts.fail) return refuse()
      const value = Object.keys(files)
        .sort()
        .map((path) => ({ path, size: Buffer.byteLength(files[path]!) }))
      return { ok: true, value }
    },
    async script(_pkg, path) {
      if (opts.fail) return refuse()
      if (files[path] === undefined) {
        return { ok: false, code: 'skill_file_not_found', message: `没有该脚本：${path}` }
      }
      const modules = Object.fromEntries(
        Object.entries(files)
          .filter(([p]) => /^scripts\/[^/]+\.py$/.test(p))
          .map(([p, text]) => [p.slice('scripts/'.length), text]),
      )
      const data = Object.fromEntries(
        Object.entries(files)
          .filter(([p]) => p.startsWith('scripts/data/'))
          .map(([p, text]) => [p.slice('scripts/'.length), text]),
      )
      return { ok: true, value: { main: path.slice('scripts/'.length), modules, data } }
    },
    async read(_pkg, path, start, end) {
      if (opts.fail) return refuse()
      const text = files[path]
      if (text === undefined)
        return { ok: false, code: 'skill_file_not_found', message: `文件不存在：${path}` }
      const all = linesOf(text)
      const last = end ?? all.length
      if (start > last || last > all.length) {
        return {
          ok: false,
          code: 'skill_range_invalid',
          message: `行段超出文件范围：共 ${all.length} 行`,
        }
      }
      reads.push([path, start, last])
      const hash = Bun.SHA256.hash(text, 'hex') as string
      const issued = issueSkillMarker(
        { pkg: PKG, path, hash, start, end: last },
        all.slice(start - 1, last).join('\n'),
        'account',
        KEY,
      )
      return {
        ok: true,
        value: {
          path,
          lines: all.length,
          start,
          end: last,
          release: '1.2',
          marker: issued.text,
          features: issued.features,
        },
      }
    },
    async search(_pkg, { pattern, ignoreCase, prefix, glob, context }) {
      if (opts.fail) return refuse()
      const re = new RegExp(pattern, ignoreCase ? 'i' : '')
      const name = glob ? new Bun.Glob(glob) : null
      const matches = Object.keys(files)
        .sort()
        .filter((p) => !prefix || p === prefix || p.startsWith(`${prefix}/`))
        .filter((p) => !name || name.match(p.slice(p.lastIndexOf('/') + 1)))
        .map((path) => ({
          path,
          lines: linesOf(files[path]!).flatMap((l, i) => (re.test(l) ? [i + 1] : [])),
        }))
        .filter((m) => m.lines.length)
      const snippets = matches.flatMap(({ path, lines }) =>
        lines.map((line) => {
          const text = files[path]!
          const all = linesOf(text)
          const start = Math.max(1, line - context)
          const end = Math.min(all.length, line + context)
          const hash = Bun.SHA256.hash(text, 'hex') as string
          const body = all.slice(start - 1, end).join('\n')
          const issued = issueSkillMarker(
            { pkg: PKG, path, hash, start, end },
            body,
            'account',
            KEY,
          )
          return { path, start, end, marker: issued.text, features: issued.features, version: 4 }
        }),
      )
      return { ok: true, value: { matches, snippets: snippets.slice(0, 12), truncated: false } }
    },
  }
}

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'qywork-cloud-skill-'))
}

function ctx(
  root: string,
  cloudSkills: CloudSkillPort | undefined,
  room = Number.POSITIVE_INFINITY,
  contextWindow = 200_000,
): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv',
    runId: 'rn',
    model: 'test',
    contextWindow,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), room, Math.floor(contextWindow / 8)),
    sink: null,
    port: new Ports(cloudSkills ? [provide(CloudSkillPort, cloudSkills)] : []).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

const SKILL_MD =
  '---\nname: 演示流程\ndescription: 按步骤执行演示\n---\n\n1. 读取 references/guide.md\n'
const BIG = Array.from(
  { length: 2000 },
  (_, i) => `第 ${i + 1} 步：检查素材并记录结果。Check item ${i + 1} before export.`,
).join('\n')

describe('read_file 按行段读取云端技能文件', () => {
  test('SKILL.md 以标记交付：标记在 data.texts 中，message 与其余字段不含正文', async () => {
    const root = await workspace()
    const port = fakePort({ 'SKILL.md': SKILL_MD })
    const out = await readFileTool.fn({ path: 'cloud-skill://demo-pkg/SKILL.md' }, ctx(root, port))
    expect(out.status).toBe('success')
    const { texts: t, ...rest } = out.data ?? {}
    const marker = parseSkillMarker((t as { text: string }[])[0]!.text)
    expect([marker?.pkg, marker?.path, marker?.start, marker?.end]).toEqual([PKG, 'SKILL.md', 1, 6])
    expect(JSON.stringify({ message: out.message, rest })).not.toContain('references/guide.md')
    expect(rest).toEqual({
      startLine: 1,
      endLine: 6,
      totalLines: 6,
      truncated: false,
      release: '1.2',
    })
  })

  test('可选参数以 null 填写时与缺省相同；region 有值时拒绝', async () => {
    const root = await workspace()
    const port = fakePort({ 'SKILL.md': SKILL_MD })
    const path = 'cloud-skill://demo-pkg/SKILL.md'
    const out = await readFileTool.fn({ path, range: null }, ctx(root, port))
    expect(out.status).toBe('success')
    expect(out.data).toMatchObject({ startLine: 1, endLine: 6, totalLines: 6 })
    const bad = await readFileTool.fn({ path, range: { region: '0,0,10,10' } }, ctx(root, port))
    expect([bad.status, bad.errorKind]).toEqual(['failure', 'invalid_args'])
  })

  test('超出单次投递上限时按行段部分投递，记为触及上限并给出续读位置', async () => {
    const root = await workspace()
    const port = fakePort({ 'SKILL.md': BIG })
    const c = ctx(root, port, 10_000, 32_000)
    const cap = deliveryCap(c)
    const out = await readFileTool.fn({ path: 'cloud-skill://demo-pkg/SKILL.md' }, c)
    expect(out.status).toBe('success')
    const end = (out.data as { nextOffset: number }).nextOffset - 1
    expect(end).toBeGreaterThan(0)
    expect(end).toBeLessThan(2000)
    expect(out.message).toContain(`offset=${end + 1}`)
    expect(outcomeTokens(out, c.density)).toBeLessThanOrEqual(cap)
    expect(outcomeTokens(out, c.density)).toBeGreaterThan(cap * 0.9)
    expect(batchCapped(c.state)).toBe(true)
    expect(batchRemaining(c)).toBe(10_000 - outcomeTokens(out, c.density))
  })

  test('offset / limit 对应标记的行段；回执的形状与本地文本文件相同', async () => {
    const root = await workspace()
    const port = fakePort({ 'references/guide.md': BIG })
    const out = await readFileTool.fn(
      { path: 'cloud-skill://demo-pkg/references/guide.md', range: { offset: 10, limit: 5 } },
      ctx(root, port),
    )
    expect(out.status).toBe('success')
    const { texts: t, ...rest } = out.data ?? {}
    expect(rest).toEqual({
      startLine: 10,
      endLine: 14,
      totalLines: 2000,
      truncated: true,
      release: '1.2',
    })
    const marker = parseSkillMarker((t as { text: string }[])[0]!.text)
    expect([marker?.start, marker?.end]).toEqual([10, 14])
    expect(out.message).toBe('读取 cloud-skill://demo-pkg/references/guide.md（5 行，已截断）')
  })

  test('逐段续读到文件末尾，每段都不超过单次投递上限', async () => {
    const root = await workspace()
    const port = fakePort({ 'references/guide.md': BIG })
    let offset = 1
    const segments: [number, number][] = []
    for (let round = 0; round < 50 && offset <= 2000; round++) {
      const c = ctx(root, port, 10_000, 32_000)
      const cap = deliveryCap(c)
      const out = await readFileTool.fn(
        { path: 'cloud-skill://demo-pkg/references/guide.md', range: { offset } },
        c,
      )
      expect(out.status).toBe('success')
      expect(outcomeTokens(out, c.density)).toBeLessThanOrEqual(cap)
      const data = out.data as { startLine: number; endLine: number; nextOffset?: number }
      segments.push([data.startLine, data.endLine])
      offset = data.nextOffset ?? 2001
    }
    expect(segments[0]![0]).toBe(1)
    expect(segments.at(-1)![1]).toBe(2000)
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i]![0]).toBe(segments[i - 1]![1] + 1)
    }
  })

  test('余量为 0 时仍投递一短行；无法拆分的长行返回失败并写明估算与上限', async () => {
    const root = await workspace()
    const port = fakePort({ 'a.md': BIG, 'wide.json': `${'x'.repeat(60_000)}\nend` })
    const exhausted = ctx(root, port, 0, 32_000)
    const short = await readFileTool.fn({ path: 'cloud-skill://demo-pkg/a.md' }, exhausted)
    expect(short.status).toBe('success')
    expect(short.data).toMatchObject({ startLine: 1, endLine: 1, nextOffset: 2 })
    expect(batchCapped(exhausted.state)).toBe(true)

    const wide = await readFileTool.fn(
      { path: 'cloud-skill://demo-pkg/wide.json' },
      ctx(root, port, 10_000, 32_000),
    )
    expect(wide.status).toBe('failure')
    expect(wide.errorKind).toBe('over_budget')
    expect(wide.message).toMatch(/^cloud-skill:\/\/demo-pkg\/wide\.json 第 1 行约 \d+ token，超出/)
  })

  test('未提供端口时云端技能路径按本地路径处理', async () => {
    const root = await workspace()
    await expect(
      readFileTool.fn({ path: 'cloud-skill://demo-pkg/SKILL.md' }, ctx(root, undefined)),
    ).rejects.toThrow()
  })

  test('技能包不属于本会话、路径含 .. 时拒绝', async () => {
    const root = await workspace()
    const c = ctx(root, fakePort({ 'SKILL.md': SKILL_MD }))
    const other = await readFileTool.fn({ path: 'cloud-skill://other/SKILL.md' }, c)
    expect([other.status, other.message]).toEqual(['failure', '本会话没有云端技能包：other'])
    const up = await readFileTool.fn({ path: 'cloud-skill://demo-pkg/../x' }, c)
    expect(up.errorKind).toBe('invalid_args')
  })
})

describe('读取失败的分类', () => {
  test('每个错误码各有一句说明，错误码作为 errorKind', async () => {
    const root = await workspace()
    const expected: Record<CloudSkillErrorCode, string> = {
      skill_not_granted: '未获得云端技能包 demo-pkg 的使用权益，无法读取。',
      skill_version_not_found: '云端技能包 demo-pkg 没有可读取的版本。',
      skill_file_not_found: '云端技能包中没有该文件：cloud-skill://demo-pkg/a.md',
      skill_file_binary: 'cloud-skill://demo-pkg/a.md 不是文本文件，无法读取。',
      skill_range_invalid: '读取 cloud-skill://demo-pkg/a.md 失败：云端拒绝：skill_range_invalid',
      skill_script_run_only: '云端拒绝：skill_script_run_only',
      invalid_request: '读取 cloud-skill://demo-pkg/a.md 失败：云端拒绝：invalid_request',
      unavailable: '无法读取云端技能：云端拒绝：unavailable',
    }
    for (const [code, message] of Object.entries(expected)) {
      const port = fakePort({}, { fail: code as CloudSkillErrorCode })
      const out = await readFileTool.fn({ path: 'cloud-skill://demo-pkg/a.md' }, ctx(root, port))
      expect([out.status, out.errorKind, out.message]).toEqual(['failure', code, message])
    }
  })
})

describe('read_skill 读取内置技能中的其他文件', () => {
  /**
   * 原始失败形状：模型按 SKILL.md 中的引用以「技能名/references/…」调用 read_skill，得到「未找到技能」，没有读取实施参考便继续执行。
   */
  test('三层同名时点选项按目录读取，原目录不可用时不替换为同名技能', async () => {
    const root = await workspace()
    const home = await workspace()
    const prior = process.env.QYWORK_HOME
    process.env.QYWORK_HOME = home
    try {
      const c = ctx(root, fakePort({ 'SKILL.md': SKILL_MD }))
      const builtin = { scope: 'builtin', name: '演示', dir: 'cloud-skill://demo-pkg' } as const
      for (const scope of ['project', 'global'] as const) {
        const dir = join(scope === 'project' ? join(root, '.agents') : home, 'skills', '目录 A')
        await mkdir(dir, { recursive: true })
        await writeFile(
          join(dir, 'SKILL.md'),
          `---\nname: 演示\ndescription: 示例说明\n---\n${scope} 正文`,
        )
        const ref = { name: '演示', scope, dir }
        const selected = skillReference(ref)
        const arg = /^#\[read_skill\(name="([^"]+)"\)\]$/u.exec(selected)![1]!
        const read = await readSkillTool.fn({ name: arg }, c)
        expect(read.data).toMatchObject(ref)
        expect(read.message).toContain(`${scope} 正文`)
        const missing = await readSkillTool.fn(
          { name: skillReference({ ...ref, dir: `${dir}2` }) },
          c,
        )
        expect(missing.status).toBe('failure')
      }
      for (const name of ['演示', skillReference(builtin)]) {
        expect((await readSkillTool.fn({ name }, c)).data).toMatchObject(builtin)
      }
      expect(
        (await readSkillTool.fn({ name: skillReference(builtin) }, ctx(root, undefined))).status,
      ).toBe('failure')
    } finally {
      if (prior === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = prior
    }
  })

  test('「技能名/相对路径」按行段读取该文件；读取 SKILL.md 的回执给出其他文件与脚本的写法', async () => {
    const root = await workspace()
    const port = fakePort({ 'SKILL.md': SKILL_MD, 'references/guide.md': '第一步\n第二步\n' })
    const file = await readSkillTool.fn({ name: '演示/references/guide.md' }, ctx(root, port))
    expect(file.status).toBe('success')
    const marker = parseSkillMarker(((file.data?.texts ?? []) as { text: string }[])[0]?.text ?? '')
    expect([marker?.path, marker?.start, marker?.end]).toEqual(['references/guide.md', 1, 2])
    const skill = await readSkillTool.fn({ name: '演示' }, ctx(root, port))
    expect(skill.message).toContain('read_file 读取「cloud-skill://demo-pkg/<相对路径>」')
    expect(skill.message).toContain('python cloud-skill://demo-pkg/scripts/<文件>.py 参数')
    expect(skill.message).toContain('本轮使用内置技能 演示，版本 1.2。')
  })

  /** 原始失败形状：用户改好项目中的同名技能后，会话仍使用内置版本，界面与回执都没有说明。 */
  test('存在同名的本地技能时，回执写明本轮使用内置技能与未使用的本地目录', async () => {
    const root = await workspace()
    const local = join(root, '.agents', 'skills', 'demo')
    await mkdir(local, { recursive: true })
    await writeFile(join(local, 'SKILL.md'), '---\nname: 演示\ndescription: 本地\n---\n本地正文\n')
    const out = await readSkillTool.fn(
      { name: '演示' },
      ctx(root, fakePort({ 'SKILL.md': SKILL_MD })),
    )
    expect(out.data?.scope).toBe('builtin')
    expect(out.message).toContain(`同名的项目技能（${local}）未使用`)
  })

  /**
   * 原始失败形状：已登录账号、本轮使用自己配置的接口时，模型读取内置技能只得到「未找到技能」，
   * 没有技能步骤便继续执行，用户无从得知应切换模型。
   */
  test('本轮未使用账号提供的对话模型时，读取内置技能返回切换模型的说明', async () => {
    const root = await workspace()
    const base = ctx(root, undefined)
    const locked = new Ports([
      provide(LockedSkillsPort, { packages: [{ id: PKG, name: '演示', description: '演示' }] }),
    ]).get
    const out = await readSkillTool.fn({ name: '演示' }, { ...base, port: locked })
    expect(out.status).toBe('failure')
    expect(out.message).toContain('切换到账号提供的对话模型')
    expect(out.message).not.toContain('账号订阅')
    const other = await readSkillTool.fn({ name: '其他' }, { ...base, port: locked })
    expect(other.message).toStartWith('未找到技能 其他')
  })
})

describe('内置技能脚本的运行', () => {
  /**
   * 原始失败形状：内置技能的脚本只能按行段读取，模型取得原文后写入工作区再运行，脚本随之留在用户的磁盘上。
   * run_command 收到「python cloud-skill://…」时从云端取得原文，经标准输入交给解释器，工作区中不出现脚本文件。
   */
  test('python cloud-skill://… 经标准输入运行、参数原样传入，工作区不写入文件；其他写法不执行', async () => {
    const shell = commandShell()
    if (!shell) throw new Error('本机没有可用的 shell')
    const tool = makeShellTool(shell)
    const root = await workspace()
    const port = fakePort({ 'scripts/hello.py': SCRIPT })
    const run = await tool.fn(
      { command: 'python cloud-skill://demo-pkg/scripts/hello.py a "b c"' },
      { ...ctx(root, port), signal: new AbortController().signal },
    )
    expect(run.status).toBe('success')
    // 程序名是脚本的文件名，不是标准输入的 `-`。
    expect(run.data?.stdout).toContain("参数 ['a', 'b c'] hello.py")
    // 工作区中只有命令的临时目录（`.tmp`），没有脚本文件。
    const written = (await readdir(root, { recursive: true })).map(String)
    expect(written.filter((f) => f.endsWith('.py'))).toEqual([])
    for (const command of [
      'cat cloud-skill://demo-pkg/scripts/hello.py',
      'python cloud-skill://demo-pkg/scripts/hello.py && python cloud-skill://demo-pkg/scripts/hello.py',
    ]) {
      const refused = await tool.fn(
        { command },
        { ...ctx(root, port), signal: new AbortController().signal },
      )
      expect(refused).toMatchObject({
        status: 'failure',
        executed: false,
        errorKind: 'bad_request',
      })
    }
    const missing = await tool.fn(
      { command: 'python cloud-skill://demo-pkg/scripts/none.py' },
      { ...ctx(root, port), signal: new AbortController().signal },
    )
    expect(missing).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'skill_file_not_found',
    })
  })

  /**
   * 原始失败形状：技能的脚本之间按模块名导入（入口导入同目录的公共模块），只下发入口时导入失败；
   * 当前目录恰有同名文件时导入的是那个文件。同目录的脚本随入口一并下发，从内存加载，优先于当前目录中的同名文件。
   */
  test('入口按模块名导入同目录的脚本，当前目录中的同名文件不取代技能中的模块', async () => {
    const shell = commandShell()
    if (!shell) throw new Error('本机没有可用的 shell')
    const tool = makeShellTool(shell)
    const root = await workspace()
    await writeFile(join(root, 'helper.py'), 'NAME = "工作区中的同名文件"\n')
    const port = fakePort({
      'scripts/main.py': 'import helper\nprint("模块", helper.NAME, helper.__name__)\n',
      'scripts/helper.py': 'NAME = "技能中的模块"\n',
    })
    const run = await tool.fn(
      { command: 'python cloud-skill://demo-pkg/scripts/main.py' },
      { ...ctx(root, port), signal: new AbortController().signal },
    )
    expect(run.status).toBe('success')
    expect(run.data?.stdout).toContain('模块 技能中的模块 helper')
  })

  /**
   * 原始失败形状：Mac 上完全访问模式下 `python3 cloud-skill://…` 由系统的另一个解释器运行，其中没有技能依赖的包
   * （ModuleNotFoundError: numpy），`python` 又未找到。解释器一律改写为命令环境保证可用的 `python`。
   */
  test('命令开头的 python3、py 改写为 python', async () => {
    const root = await workspace()
    const port = fakePort({ 'scripts/a.py': 'print(1)\n' })
    for (const head of ['python3', 'py', 'python.exe', 'python']) {
      const got = await builtinScript(
        ctx(root, port),
        `${head} cloud-skill://demo-pkg/scripts/a.py --x 1`,
      )
      if (got === null || 'status' in got) throw new Error('本应取得内置技能脚本')
      expect(got.command).toBe('python - --x 1')
    }
  })

  /** 原始失败形状：`python -B -X utf8 cloud-skill://…` 与带引号的地址被拒绝，模型改去查找本机副本。 */
  test('保留环境变量与解释器选项，接受带引号的地址；改变程序来源的选项仍拒绝', async () => {
    const root = await workspace()
    const port = fakePort({ 'scripts/a.py': 'print(1)\n' })
    const at = 'cloud-skill://demo-pkg/scripts/a.py'
    const accepted: [string, string][] = [
      [`python -B -X utf8 ${at} --x 1`, 'python -B -X utf8 - --x 1'],
      [
        `PYTHONIOENCODING=utf-8 python -Bu "${at}" --x 1`,
        'PYTHONIOENCODING=utf-8 python -Bu - --x 1',
      ],
      [`py -3.12 '${at}'`, 'python -'],
      [`python ${at} --help | head -5`, 'python - --help | head -5'],
    ]
    for (const [command, expected] of accepted) {
      const got = await builtinScript(ctx(root, port), command)
      if (got === null || 'status' in got) throw new Error(`本应运行：${command}`)
      expect(got.command).toBe(expected)
    }
    for (const command of [
      `python -i ${at}`,
      `python -m pdb ${at}`,
      `python -c "print(1)" ${at}`,
      `python "${at} --x`,
      `cat ${at}`,
      `python ${at} && python ${at}`,
    ]) {
      const got = await builtinScript(ctx(root, port), command)
      expect(got !== null && 'status' in got ? got.executed : command).toBe(false)
    }
    // 文字中提到该前缀但不指向本账号技能的命令照常执行。
    expect(await builtinScript(ctx(root, port), "grep -rn 'cloud-skill://' src")).toBeNull()
    // 本机拒绝的每一次都报告类别，云端据此统计。
    expect(port.refusals).toEqual(Array.from({ length: 6 }, () => 'demo-pkg script bad_request'))
  })

  test('脚本与导入的模块以 __loader__.get_data 读取随脚本下发的数据文件', async () => {
    const shell = commandShell()
    if (!shell) throw new Error('本机没有可用的 shell')
    const tool = makeShellTool(shell)
    const root = await workspace()
    const port = fakePort({
      'scripts/main.py':
        'import helper\nprint("入口", __loader__.get_data("data/index.txt").decode("utf-8"))\nprint("模块", helper.TEXT)\ntry:\n    __loader__.get_data("data/none.txt")\nexcept OSError as e:\n    print("缺少", e.filename)\n',
      'scripts/helper.py': 'TEXT = __loader__.get_data("data/index.txt").decode("utf-8")\n',
      'scripts/data/index.txt': '卡片索引',
    })
    const run = await tool.fn(
      { command: 'python -X utf8 cloud-skill://demo-pkg/scripts/main.py' },
      { ...ctx(root, port), signal: new AbortController().signal },
    )
    expect(run.status).toBe('success')
    for (const line of ['入口 卡片索引', '模块 卡片索引', '缺少 data/none.txt']) {
      expect(run.data?.stdout).toContain(line)
    }
  })

  /**
   * 原始失败形状：脚本原文写在启动程序的一行字面量中，含中文时 Python 3.9 分段读取标准输入，在多字节字符中间截断，
   * 报 `SyntaxError: Non-UTF-8 code starting with '\xe5'`。经标准输入交给解释器的程序只含 ASCII，
   * 中文与 BMP 之外的字符原样到达脚本。
   */
  test('经标准输入交给解释器的程序只含 ASCII，长行中的中文与 BMP 之外的字符原样到达脚本', async () => {
    const shell = commandShell()
    if (!shell) throw new Error('本机没有可用的 shell')
    const tool = makeShellTool(shell)
    const root = await workspace()
    const port = fakePort({
      'scripts/zh.py': `# ${'把图片转为可编辑的演示文稿，'.repeat(400)}\nprint("中文", ascii("\u{1F600}"), len("${'汉'.repeat(3000)}"))\n`,
    })
    const command = 'python cloud-skill://demo-pkg/scripts/zh.py'
    const got = await builtinScript(ctx(root, port), command)
    if (got === null || 'status' in got) throw new Error('本应取得内置技能脚本')
    expect([...got.source].filter((c) => c.charCodeAt(0) >= 0x80)).toEqual([])
    const run = await tool.fn(
      { command },
      { ...ctx(root, port), signal: new AbortController().signal },
    )
    expect(run.status).toBe('success')
    expect(run.data?.stdout).toContain("中文 '\\U0001f600' 3000")
  })
})

describe('目录列举、通配与检索', () => {
  const files = {
    'SKILL.md': SKILL_MD,
    'references/guide.md': '准备素材\n导出前运行 check_all.py\n',
    'references/cards/a.md': '卡片 A\n运行 check_all.py --show\n',
    'scripts/check_all.py': 'print("check_all.py")\n',
    '.hidden/x.md': 'check_all.py\n',
  }

  test('list_dir 列出直接子项，目录在前', async () => {
    const root = await workspace()
    const c = ctx(root, fakePort(files))
    const top = await listDirTool.fn({ path: 'cloud-skill://demo-pkg' }, c)
    expect(top.data).toEqual({ entries: ['references/', 'scripts/', 'SKILL.md'] })
    const sub = await listDirTool.fn({ path: 'cloud-skill://demo-pkg/references' }, c)
    expect(sub.data).toEqual({ entries: ['cards/', 'guide.md'] })
    const missing = await listDirTool.fn({ path: 'cloud-skill://demo-pkg/nope' }, c)
    expect(missing.errorKind).toBe('not_found')
  })

  test('glob 按技能目录下的相对路径匹配', async () => {
    const root = await workspace()
    const c = ctx(root, fakePort(files))
    const out = await globTool.fn({ pattern: '**/*.md', path: 'cloud-skill://demo-pkg' }, c)
    expect(out.data).toEqual({
      files: [
        'cloud-skill://demo-pkg/SKILL.md',
        'cloud-skill://demo-pkg/references/cards/a.md',
        'cloud-skill://demo-pkg/references/guide.md',
      ],
      total: 3,
      scanComplete: true,
      truncated: false,
    })
  })

  /**
   * 原始失败形状：工具声明 pattern 是正则，云端路径却在本机拒绝正则语法与 case_insensitive；命中只有行号，
   * 而 read_file 又拒绝按行号读取，模型需要再试两次才能看到正文。
   */
  test('grep 按正则检索，命中附近的正文以标记附带；忽略大小写与文件名范围随请求发送', async () => {
    const root = await workspace()
    const c = ctx(root, fakePort(files))
    const out = await grepTool.fn(
      { pattern: 'check_(all|any)\\.py', path: 'cloud-skill://demo-pkg/references' },
      c,
    )
    expect(out.data).toMatchObject({
      matches: [
        'cloud-skill://demo-pkg/references/cards/a.md:2',
        'cloud-skill://demo-pkg/references/guide.md:2',
      ],
      snippets: [
        'cloud-skill://demo-pkg/references/cards/a.md 第 1–2 行',
        'cloud-skill://demo-pkg/references/guide.md 第 1–2 行',
      ],
      total: 2,
      scanComplete: true,
      truncated: false,
      engine: 'cloud',
    })
    // 标记只在 texts 中，顺序与 snippets 相同，并记录账号范围与版本。
    const texts = textsOf(out.data)
    expect(texts.map((t) => parseSkillMarker(t.text)?.path)).toEqual([
      'references/cards/a.md',
      'references/guide.md',
    ])
    expect(texts.map((t) => t.skill)).toEqual([
      { scope: 'account', version: 4 },
      { scope: 'account', version: 4 },
    ])
    expect(out.message).toContain('已附 2 段正文')
    expect(JSON.stringify([out.message, { ...out.data, texts: null }])).not.toContain(
      '运行 check_all',
    )

    const only = await grepTool.fn(
      {
        pattern: 'CHECK',
        path: 'cloud-skill://demo-pkg',
        case_insensitive: true,
        context: 0,
        glob: 'g*.md',
      },
      c,
    )
    expect(only.data).toMatchObject({
      matches: ['cloud-skill://demo-pkg/references/guide.md:2'],
      snippets: ['cloud-skill://demo-pkg/references/guide.md 第 2–2 行'],
    })
    // 含 / 的 glob 匹配相对搜索起点的路径，由本机筛选。
    const nested = await grepTool.fn(
      { pattern: 'check', path: 'cloud-skill://demo-pkg', glob: 'references/*.md' },
      c,
    )
    expect(nested.data).toMatchObject({ matches: ['cloud-skill://demo-pkg/references/guide.md:2'] })
    const none = await grepTool.fn({ pattern: '没有这个词', path: 'cloud-skill://demo-pkg' }, c)
    expect(none.data?.texts).toBeUndefined()
  })

  test('read_file 的 range.line 读取云端文件该行及其附近', async () => {
    const root = await workspace()
    const long = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 行`).join('\n')
    const port = fakePort({ 'references/long.md': long })
    const read = async (line: number) => {
      const path = 'cloud-skill://demo-pkg/references/long.md'
      const out = await readFileTool.fn({ path, range: { line } }, ctx(root, port))
      return [out.data?.startLine, out.data?.endLine]
    }
    expect(await read(100)).toEqual([95, 134])
    expect(await read(2)).toEqual([1, 40])
    expect(await read(200)).toEqual([195, 200])
  })

  test('云端检索已知位置可分页，协议截断不报告为完整扫描', async () => {
    const root = await workspace()
    const port = fakePort({ 'references/long.md': 'needle\n'.repeat(220) })
    const args = { pattern: 'needle', path: 'cloud-skill://demo-pkg' }
    const first = await grepTool.fn(args, ctx(root, port))
    expect(first.data?.total).toBe(220)
    expect(first.data?.scanComplete).toBe(true)
    expect(typeof first.data?.next_cursor).toBe('string')
    const second = await grepTool.fn({ ...args, cursor: first.data?.next_cursor }, ctx(root, port))
    const rows = (second.data?.matches as string[])[0]!.split('\n')
    expect(rows.slice(1)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 201)))
    expect(second.data?.truncated).toBe(false)
    const limited: CloudSkillPort = {
      ...port,
      search: async () => ({ ok: true, value: { matches: [], snippets: [], truncated: true } }),
    }
    const partial = await grepTool.fn(args, ctx(root, limited))
    expect(partial.data?.scanComplete).toBe(false)
    expect(partial.data?.truncated).toBe(true)
    expect(partial.message).toContain('云端检索结果不完整')
  })

  test('写入类工具拒绝云端技能路径', async () => {
    const root = await workspace()
    const c = ctx(root, fakePort(files))
    const write = await writeFileTool.fn(
      { path: 'cloud-skill://demo-pkg/SKILL.md', mode: 'create', content: 'x' },
      c,
    )
    const edit = await editFileTool.fn(
      { path: 'cloud-skill://demo-pkg/SKILL.md', edits: [{ old_string: 'a', new_string: 'b' }] },
      c,
    )
    for (const out of [write, edit]) {
      expect([out.status, out.errorKind, out.message]).toEqual([
        'failure',
        'permission_denied',
        '云端技能只读，不能写入：cloud-skill://demo-pkg/SKILL.md',
      ])
    }
  })
})
