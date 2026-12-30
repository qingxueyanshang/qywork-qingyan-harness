/** 文件名与内容检索：扫描范围独立于结果分页，rg 与内置遍历共用评分和投递逻辑。 */
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, relative, resolve } from 'node:path'
import {
  batchSequence,
  type DeclaredText,
  deliveredTokens,
  deliveryCap,
  isOutsideRelative,
  outcomeTokens,
  recordBatchSpent,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
  whichCurrent,
} from '@qywork/agent'
import type { CloudSkillMatches } from './cloud-skills/port.ts'
import {
  type CloudTarget,
  cloudFailure,
  cloudSkillDir,
  cloudTarget,
  hiddenPath,
  skillText,
} from './cloud-skills/source.ts'
import { fileInfo, fitBudget, type Scan, startScan, walkFiles } from './files/scan.ts'
import { offerSearchLines } from './files/search-handoff.ts'
import {
  type GrepHit,
  GrepWindow,
  grepFile,
  LineReader,
  MAX_CONTEXT,
  MAX_LINE_CHARS,
} from './files/search-lines.ts'
import {
  clueMatches,
  comparePriority,
  invalidPage,
  pageNote,
  pageOptions,
  pageParameters,
  pathKey,
  SearchPage,
} from './files/search-page.ts'
import { treeFs } from './files/tree-fs.ts'
import { displayPath, hiddenInScan, IGNORED_DIRS, resolveInWorkspace, rootsOf } from './paths.ts'
import { collectProcess } from './process/collect.ts'
import { redactSecrets, type SecretSet } from './secrets.ts'

function contextArg(raw: unknown): number | null {
  if (raw === undefined || raw === null) return 0
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= MAX_CONTEXT ? n : null
}

/** 相邻结果按文件分组。只合并已选中的命中，避免邻域中的未选命中被误计入当前页。 */
function formatHits(hits: readonly GrepHit[], context: number, secrets: SecretSet): string[] {
  const groups: GrepHit[][] = []
  const byPath = new Map<string, GrepHit[]>()
  let score: number | undefined
  for (const hit of hits) {
    if (score !== hit.hintScore) {
      byPath.clear()
      score = hit.hintScore
    }
    let group = byPath.get(hit.path)
    if (!group) {
      group = []
      byPath.set(hit.path, group)
      groups.push(group)
    }
    group.push(hit)
  }
  return groups.map((group) => {
    const path = redactSecrets(group[0]!.path, secrets)
    const selected = new Set(group.map((hit) => hit.line))
    const rows = new Map<number, string>()
    for (const hit of group) {
      for (const row of hit.rows) rows.set(row.line, row.body)
    }
    const rowText = (line: number) => {
      const body = rows.get(line)
      return body === undefined ? String(line) : `${line}${selected.has(line) ? ':' : '-'}${body}`
    }
    let lines: string[]
    if (context === 0 && group.every((hit) => hit.rows.length <= 1))
      lines = group.map((hit) => rowText(hit.line))
    else {
      // 邻域内按行号显示，互不相邻的段仍按相关性排列。
      const rank = new Map(group.map((hit, i) => [hit.line, i]))
      const blocks: { lines: number[]; rank: number }[] = []
      for (const line of [...rows.keys()].sort((a, b) => a - b)) {
        const last = blocks.at(-1)
        const priority = rank.get(line) ?? Number.POSITIVE_INFINITY
        if (last && line === last.lines.at(-1)! + 1) {
          last.lines.push(line)
          last.rank = Math.min(last.rank, priority)
        } else blocks.push({ lines: [line], rank: priority })
      }
      blocks.sort((a, b) => a.rank - b.rank)
      lines = blocks.flatMap((block, i) => [...(i ? ['--'] : []), ...block.lines.map(rowText)])
    }
    return lines.length === 1 ? `${path}:${lines[0]}` : `${path}\n${lines.join('\n')}`
  })
}

async function deliverGrep(
  ctx: ToolContext,
  page: SearchPage<GrepHit>,
  scan: Scan,
  context: number,
  secrets: SecretSet,
  engine: string,
  upstreamIncomplete = false,
  locate = true,
): Promise<ToolOutcome> {
  ctx.signal.throwIfAborted()
  const hits = page.entries.map((entry) => entry.value)
  // 按命中计量；重叠邻域合并后只会减少实际投递量。
  const fit = fitBudget(
    ctx,
    hits.map((hit) => formatHits([hit], context, secrets)[0]!),
  )
  const kept = hits.slice(0, fit.items.length)
  const meta = page.finish(
    kept.length,
    scan.stopped === null && scan.skipped === 0 && !upstreamIncomplete,
  )
  // 只为本页唯一命中或线索分数独自领先的位置提供读取参数；它不是对目标正确性的判定。
  const leading = kept[0]
  const ranked = page.entries
  const nextRead =
    locate &&
    leading &&
    engine !== 'cloud' &&
    meta.scanComplete &&
    (meta.total === 1 ||
      (ranked.length > 1 && comparePriority(ranked[0]!.key, ranked[1]!.key) < 0)) &&
    redactSecrets(leading.path, secrets) === leading.path
      ? { path: leading.path, range: { line: leading.line } }
      : undefined
  // 用户按路径选择文件时，只比较该文件内的候选。同分时交接所有位置，由调用方选择。
  if (locate && engine !== 'cloud' && meta.scanComplete && batchSequence(ctx.state) !== undefined) {
    const files = new Map<
      string,
      { priority: (typeof ranked)[number]['key']; lines: { line: number; text: string }[] }
    >()
    for (const entry of page.entries.slice(0, kept.length)) {
      const { path, line, rows } = entry.value
      if (kept.length < meta.total && !(nextRead?.path === path && nextRead.range.line === line))
        continue
      const local = files.get(path) ?? { priority: entry.key, lines: [] }
      if (comparePriority(entry.key, local.priority) !== 0) continue
      const body = rows.find((r) => r.line === line)?.body
      if (!body) continue
      local.lines.push({ line, text: body })
      files.set(path, local)
    }
    for (const [path, { lines }] of files) {
      ctx.signal.throwIfAborted()
      if (redactSecrets(path, secrets) !== path) continue
      const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true }).catch(
        () => null,
      )
      const info = abs ? await fileInfo(abs).catch(() => null) : null
      if (abs && info?.isFile()) offerSearchLines(ctx, abs, lines, info)
    }
  }
  let matches = formatHits(kept, context, secrets)
  if (nextRead && leading?.opening?.length && !meta.truncated) {
    const expanded = formatHits(
      [{ ...leading, rows: [...leading.rows, ...leading.opening] }, ...kept.slice(1)],
      context,
      secrets,
    )
    const extra = Math.max(
      0,
      deliveredTokens(expanded.join('\n'), ctx.density) -
        deliveredTokens(matches.join('\n'), ctx.density),
    )
    if (extra <= deliveryCap(ctx)) {
      recordBatchSpent(ctx, extra)
      matches = expanded
    }
  }
  return {
    status: 'success',
    message: `命中 ${kept.length} 行${pageNote(scan, meta, fit.trimmed, upstreamIncomplete)}${nextRead ? '；需要更多源码时，按 read_file_args 核对该位置的局部实现' : ''}`,
    data: {
      matches,
      ...(nextRead ? { read_file_args: nextRead } : {}),
      ...meta,
      engine,
    },
  }
}

function deliverGlob(ctx: ToolContext, page: SearchPage<string>, scan: Scan): ToolOutcome {
  ctx.signal.throwIfAborted()
  const fit = fitBudget(
    ctx,
    page.entries.map((entry) => entry.value),
  )
  const meta = page.finish(fit.items.length, scan.stopped === null && scan.skipped === 0)
  return {
    status: 'success',
    message: `匹配 ${fit.items.length} 个文件${pageNote(scan, meta, fit.trimmed)}`,
    data: { files: fit.items, ...meta },
  }
}

export const globTool: ToolSpec = {
  name: 'glob',
  description:
    '按 glob 模式查找文件，默认按修改时间倒序，可用 hints 优先返回相关位置。' +
    '例如 "**/*.ts"、"src/**/test_*.py"。单页不限制扫描范围，使用 next_cursor 续取。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，如 **/*.ts' },
      path: { type: 'string', description: '搜索起点（工作区相对路径），默认为工作区根' },
      ...pageParameters,
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  verb: '查找',
  category: 'files',
  facet: '检索',
  summary: '按文件名通配查找文件',
  targetExtractor: (a) => (typeof a.pattern === 'string' ? a.pattern : null),
  permissionEffect: 'read',
  parallelSafe: true,
  async fn(args, ctx) {
    const cloud = cloudTarget(ctx, args.path)
    if (cloud) return 'status' in cloud ? cloud : globCloud(ctx, cloud, args)
    const roots = rootsOf(ctx)
    const root = await resolveInWorkspace(roots, String(args.path ?? '.'), { mustExist: true })
    if (!(await fileInfo(root)).isDirectory()) {
      return {
        status: 'failure',
        message: `${String(args.path)} 不是目录，path 应为搜索起点目录`,
        errorKind: 'invalid_args',
      }
    }
    const pattern = String(args.pattern)
    const options = pageOptions(args, ['glob', ctx.workspaceRoot, root, pattern])
    if (!options) return invalidPage()
    const plan = globPlan(pattern)
    const scan = startScan(ctx.signal, undefined, options.timeMs)
    const page = new SearchPage<string>(options)
    const secrets = ctx.secrets ?? { values: [] }
    if (!plan.base.split('/').some((seg) => IGNORED_DIRS.has(seg))) {
      const start = plan.base
        ? await resolveInWorkspace(roots, resolve(root, plan.base), { literal: true })
        : root
      const tree = treeFs.owns(start)
      for await (const file of walkFiles(start, scan, plan.descend)) {
        if (file.link || !plan.accept(file.rel, file.name)) continue
        const real = tree ? file.abs : await realpath(file.abs).catch(() => null)
        if (real === null) {
          scan.skip()
          continue
        }
        if (isOutsideRelative(relative(start, real)) || (await hiddenInScan(roots, real))) continue
        const mtimeMs = file.mtimeMs ?? (await fileInfo(real).catch(() => null))?.mtimeMs
        if (mtimeMs === undefined) {
          scan.skip()
          continue
        }
        const path = displayPath(ctx.workspaceRoot, file.abs)
        const shown = redactSecrets(path, secrets)
        page.add(
          [
            clueMatches(shown, options.hints).filter(Boolean).length,
            mtimeMs,
            pathKey(path, secrets),
            0,
          ],
          shown,
        )
      }
    }
    return deliverGlob(ctx, page, scan)
  },
}

/** glob 模式中的通配语法。含这些字符的段不是字面的目录名。 */
const GLOB_SYNTAX = /[*?[\]{}!\\]/

interface GlobPlan {
  /** 模式开头的字面目录段，以 / 连接。遍历从该目录开始；为空串时从搜索起点开始。 */
  base: string
  /** 是否进入子目录。`depth` 是该目录相对遍历起点的层数。 */
  descend(name: string, depth: number): boolean
  /** 文件是否匹配。`rel` 相对遍历起点，以 / 分隔。 */
  accept(rel: string, name: string): boolean
}

/**
 * 把 glob 模式拆为遍历方案，结果与 `Bun.Glob.scan({ onlyFiles: true, dot: false })` 相同：
 * - 开头的字面目录段作为遍历起点，`..` 与绝对路径的写法由此解析；
 * - 不含 `**` 时遍历深度不超过模式的段数，各层目录名须匹配对应的段，因此 `*.md` 只读取起点目录；
 * - 名称以 . 开头的目录与文件只由同样以 . 开头的段匹配，`**` 不进入点目录；
 * - Windows 上反斜杠是路径分隔符。
 * 含 `{}` 或以 `!` 开头的模式无法逐段对应，只按点段规则与整体匹配判定，不限深度。
 */
function globPlan(pattern: string): GlobPlan {
  const segments = (process.platform === 'win32' ? pattern.replaceAll('\\', '/') : pattern).split(
    '/',
  )
  let fixed = 0
  while (fixed < segments.length - 1 && !GLOB_SYNTAX.test(segments[fixed] ?? '')) fixed++
  const rest = segments.slice(fixed)
  const matcher = new Bun.Glob(rest.join('/'))
  const free = /[{}]/.test(pattern) || pattern.startsWith('!')
  const deep = rest.findIndex((s) => s.includes('**'))
  const positional = free ? 0 : deep === -1 ? rest.length : deep
  const maxDepth = free || deep !== -1 ? Number.POSITIVE_INFINITY : rest.length
  const layers = rest.slice(0, positional).map((s) => new Bun.Glob(s))
  const dotDirs = rest
    .slice(0, -1)
    .filter((s) => s.startsWith('.'))
    .map((s) => new Bun.Glob(s))
  const dotFiles = (rest.at(-1) ?? '').startsWith('.')
  return {
    base: segments.slice(0, fixed).join('/'),
    descend(name, depth) {
      if (IGNORED_DIRS.has(name) || depth >= maxDepth) return false
      const dot = name.startsWith('.')
      if (depth <= positional) {
        const segment = rest[depth - 1] ?? ''
        return (layers[depth - 1]?.match(name) ?? false) && (!dot || segment.startsWith('.'))
      }
      return !dot || dotDirs.some((g) => g.match(name))
    },
    accept: (rel, name) => (!name.startsWith('.') || dotFiles) && matcher.match(rel),
  }
}

export const grepTool: ToolSpec = {
  name: 'grep',
  description:
    '按正则搜索，返回文件、行号及命中片段。代码块入口可显示相邻的首个子项；context 只能是 0 到 10 的整数。选定候选后，read_file 的 range.line 从命中行核对局部正文。' +
    '可用 glob 限定文件类型；hints 按命中位置、邻域和路径排序，不作过滤。单页不限制扫描范围，使用 next_cursor 续取。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式' },
      path: { type: 'string', description: '搜索起点（工作区相对路径），默认为工作区根' },
      glob: { type: 'string', description: '文件名过滤，如 *.ts' },
      case_insensitive: { type: 'boolean', description: '忽略大小写' },
      context: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_CONTEXT,
        description: `命中行前后各返回的行数，须为 0–${MAX_CONTEXT} 的整数。省略时使用默认值；指定 0 只返回命中行。上下文行写作 行号-内容`,
      },
      ...pageParameters,
      hints: {
        ...pageParameters.hints,
        description: '字面线索，按命中行、邻域（前后至少各两行）与路径排序，不限制命中范围。',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  verb: '搜索',
  category: 'files',
  facet: '检索',
  summary: '按正则搜索文件内容',
  targetExtractor: (a) => (typeof a.pattern === 'string' ? a.pattern : null),
  permissionEffect: 'read',
  parallelSafe: true,
  async fn(args, ctx) {
    const context = contextArg(args.context)
    if (context === null)
      return {
        status: 'failure',
        message: `context 收到 ${String(args.context)}，必须是 0 到 ${MAX_CONTEXT} 的整数`,
        errorKind: 'invalid_args',
      }
    const cloud = cloudTarget(ctx, args.path)
    if (cloud) return 'status' in cloud ? cloud : grepCloud(ctx, cloud, args, context)
    const roots = rootsOf(ctx)
    const target = await resolveInWorkspace(roots, String(args.path ?? '.'), { mustExist: true })
    const secrets = ctx.secrets ?? { values: [] }
    const pattern = String(args.pattern)
    const ci = args.case_insensitive === true
    const fileGlob = typeof args.glob === 'string' ? args.glob : undefined
    const options = pageOptions(args, [
      'grep-by-definition',
      ctx.workspaceRoot,
      target,
      pattern,
      ci,
      fileGlob,
      context,
    ])
    if (!options) return invalidPage()
    const info = await fileInfo(target)
    const tree = treeFs.owns(target)
    const isDir = info.isDirectory()
    if (!isDir && !info.isFile())
      return {
        status: 'failure',
        message: '搜索起点必须是普通文件或目录',
        errorKind: 'invalid_args',
      }
    const cwd = isDir ? target : dirname(target)
    const needle = isDir ? '.' : basename(target)
    const scan = startScan(ctx.signal, undefined, options.timeMs)
    const page = new SearchPage<GrepHit>(options)
    const windowFor = (abs: string) =>
      new GrepWindow(
        displayPath(ctx.workspaceRoot, abs),
        context,
        options.hints,
        secrets,
        page,
        args.context == null,
      )
    const allowed = async (abs: string) => {
      const real = tree ? abs : await realpath(abs).catch(() => null)
      if (real === null) {
        scan.skip()
        return false
      }
      const rel = relative(target, real)
      if (isDir ? isOutsideRelative(rel) : rel !== '') return false
      return !(await hiddenInScan(roots, real))
    }
    // rg 只能访问本机目录，授权目录的文件由宿主逐个提供。
    const viaRg =
      !tree &&
      (await runRipgrep(
        cwd,
        needle,
        pattern,
        ci,
        fileGlob,
        Math.max(context, options.hints.length ? MAX_CONTEXT : args.context == null ? 2 : 0),
        scan,
        allowed,
        windowFor,
      ))
    ctx.signal.throwIfAborted()
    // 单纯枚举行没有定位意义：保留所有搜索结果，但不要将其伪装成下一次读取的候选位置。
    const locate = options.hints.length > 0 || !['^', '$', '.*', '^.*$'].includes(pattern)
    if (viaRg) return deliverGrep(ctx, page, scan, context, secrets, 'ripgrep', false, locate)

    // rg 不可用或不支持该表达式时，由内置遍历执行。
    let re: RegExp
    try {
      re = new RegExp(pattern, ci ? 'i' : '')
    } catch (err) {
      return {
        status: 'failure',
        message: `pattern 不是合法的正则表达式：${(err as Error).message}。按字面搜索时，将 ( ) [ ] { } * + ? . | ^ $ \\ 写作 \\( \\* 等转义形式。`,
        errorKind: 'invalid_args',
      }
    }
    const globMatcher = fileGlob ? new Bun.Glob(fileGlob) : null
    const scanFile = async (abs: string, rel: string) => {
      if (!scan.next()) return
      if (globMatcher && !globMatcher.match(fileGlob?.includes('/') ? rel : basename(abs))) return
      if (!(await allowed(abs))) return
      if (tree) {
        try {
          await treeFs.withFile(abs, (file) => grepFile(file, re, windowFor(abs), scan))
        } catch (err) {
          scan.signal.throwIfAborted()
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'EACCES' || code === 'EPERM') throw err
          scan.skip()
        }
        return
      }
      const stats = await stat(abs).catch(() => null)
      if (!stats) {
        scan.skip()
        return
      }
      if (!stats.isFile()) return
      await grepFile(abs, re, windowFor(abs), scan)
    }
    if (isDir) {
      const descend = (name: string) => !IGNORED_DIRS.has(name) && !name.startsWith('.')
      for await (const file of walkFiles(target, scan, descend)) {
        if (!file.link) await scanFile(file.abs, file.rel)
      }
    } else await scanFile(target, basename(target))
    return deliverGrep(ctx, page, scan, context, secrets, 'builtin', false, locate)
  },
}

/** 云端文件清单同样按完整已知范围排序和分页。 */
async function globCloud(
  ctx: ToolContext,
  target: CloudTarget,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const pattern = String(args.pattern)
  const options = pageOptions(args, ['globCloud', target.pkg, target.path, pattern])
  if (!options) return invalidPage()
  const scan = startScan(ctx.signal, undefined, options.timeMs)
  const listed = await target.port.files(target.pkg)
  if (!listed.ok) return cloudFailure(listed, target)
  const glob = new Bun.Glob(pattern)
  const prefix = target.path ? `${target.path}/` : ''
  const page = new SearchPage<string>(options)
  const secrets = ctx.secrets ?? { values: [] }
  for (const f of listed.value) {
    if (!scan.next()) break
    if (
      !f.path.startsWith(prefix) ||
      hiddenPath(f.path.slice(prefix.length)) ||
      !glob.match(f.path.slice(prefix.length))
    )
      continue
    const path = `${cloudSkillDir(target.pkg)}/${f.path}`
    const shown = redactSecrets(path, secrets)
    page.add(
      [clueMatches(shown, options.hints).filter(Boolean).length, 0, pathKey(path, secrets), 0],
      shown,
    )
  }
  return deliverGlob(ctx, page, scan)
}

/** 未指定 `context` 时，云端技能的命中行前后各附带的行数。技能文档的一行通常是一个段落。 */
const CLOUD_CONTEXT = 1

/**
 * 为本页的命中附上正文行段：本机只有标记，放在 `data.texts` 中，`data.snippets` 按相同顺序写明各段的位置。
 * 只附带本次投递额度能容纳的行段，其余命中按行号读取。
 */
function withSnippets(
  ctx: ToolContext,
  target: CloudTarget,
  outcome: ToolOutcome,
  hits: readonly GrepHit[],
  snippets: CloudSkillMatches['snippets'],
): ToolOutcome {
  const texts: DeclaredText[] = []
  const places: string[] = []
  for (const s of snippets) {
    const path = `${cloudSkillDir(target.pkg)}/${s.path}`
    if (!hits.some((h) => h.path === path && h.line >= s.start && h.line <= s.end)) continue
    const text = skillText(target.port, s)
    const cost = outcomeTokens({ message: path, data: { texts: [text] } }, ctx.density)
    if (cost > deliveryCap(ctx)) break
    recordBatchSpent(ctx, cost)
    texts.push(text)
    places.push(`${path} 第 ${s.start}–${s.end} 行`)
  }
  if (!hits.length) return outcome
  const note = texts.length
    ? `；已附 ${texts.length} 段正文，顺序与 snippets 相同，其余位置用 read_file 的 range.line 读取`
    : '；正文用 read_file 的 range.line 读取'
  return {
    ...outcome,
    message: `${outcome.message}${note}`,
    data: { ...outcome.data, ...(texts.length ? { snippets: places, texts } : {}) },
  }
}

async function grepCloud(
  ctx: ToolContext,
  target: CloudTarget,
  args: Record<string, unknown>,
  context: number,
): Promise<ToolOutcome> {
  const pattern = String(args.pattern ?? '')
  const ignoreCase = args.case_insensitive === true
  const fileGlob = typeof args.glob === 'string' ? args.glob : undefined
  const around = args.context == null ? CLOUD_CONTEXT : context
  const options = pageOptions(args, [
    'grepCloud',
    target.pkg,
    target.path,
    pattern,
    ignoreCase,
    fileGlob,
    around,
  ])
  if (!options) return invalidPage()
  const scan = startScan(ctx.signal, undefined, options.timeMs)
  // 含 / 的 glob 匹配相对路径，云端只匹配文件名：由本机对结果筛选。
  const byPath = fileGlob?.includes('/') ?? false
  const found = await target.port.search(target.pkg, {
    pattern,
    ignoreCase,
    prefix: target.path,
    context: around,
    ...(fileGlob && !byPath ? { glob: fileGlob } : {}),
  })
  if (!found.ok) return cloudFailure(found, target)
  const nameGlob = fileGlob ? new Bun.Glob(fileGlob) : null
  const relOf = (path: string) => (target.path ? path.slice(target.path.length + 1) : path)
  const page = new SearchPage<GrepHit>(options)
  const secrets = ctx.secrets ?? { values: [] }
  for (const m of found.value.matches) {
    if (!scan.next()) break
    if (target.path && m.path !== target.path && !m.path.startsWith(`${target.path}/`)) continue
    if (hiddenPath(m.path)) continue
    if (nameGlob && !nameGlob.match(byPath ? relOf(m.path) : basename(m.path))) continue
    const path = `${cloudSkillDir(target.pkg)}/${m.path}`
    const key = pathKey(path, secrets)
    const score = clueMatches(redactSecrets(path, secrets), options.hints).filter(Boolean).length
    for (const line of m.lines) {
      if (!scan.next()) break
      page.add([score, 0, key, line], { path, line, rows: [] })
    }
  }
  const outcome = await deliverGrep(ctx, page, scan, 0, secrets, 'cloud', found.value.truncated)
  const hits = page.entries.map((entry) => entry.value)
  return withSnippets(ctx, target, outcome, hits, found.value.snippets)
}

interface RgRecord {
  type: string
  data: {
    path?: { text?: string }
    lines?: { text?: string; bytes?: string }
    line_number?: number
    submatches?: { start: number }[]
  }
}

/** rg JSON 保留真实匹配位置与上下文。只缓存单条记录，完整 stdout 不进入 collectProcess 的结果。 */
async function runRipgrep(
  cwd: string,
  needle: string,
  pattern: string,
  ci: boolean,
  fileGlob: string | undefined,
  radius: number,
  scan: Scan,
  allowed: (abs: string) => Promise<boolean>,
  windowFor: (abs: string) => GrepWindow,
): Promise<boolean> {
  if (!scan.next()) return true
  const rg = whichCurrent('rg')
  if (!rg) return false
  // 单线程输出，避免按文件缓存大量 JSON 匹配记录。
  const argv = [
    rg,
    '--json',
    '--no-config',
    '--no-messages',
    '--crlf',
    '--threads',
    '1',
    '--context',
    String(radius),
  ]
  if (ci) argv.push('--ignore-case')
  if (fileGlob) argv.push('--glob', fileGlob)
  argv.push('--regexp', pattern, '--', needle)
  let proc: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>
  try {
    proc = Bun.spawn(argv, { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  } catch {
    return false
  }
  const reader = new LineReader(MAX_LINE_CHARS * 4, scan)
  let window: GrepWindow | null = null
  let activeFile: string | undefined
  let began = false
  const consume = async (records: Iterable<string | null>) => {
    for (const record of records) {
      // 取消由 collectProcess 终止子进程，再由外层抛出；避免管道在等待进程退出时提前拒绝。
      if (scan.signal.aborted || !scan.next()) return
      if (record === null) {
        window?.flush()
        continue
      }
      if (!record) continue
      let event: RgRecord
      try {
        event = JSON.parse(record) as RgRecord
      } catch {
        scan.skip()
        continue
      }
      if (event.type === 'begin') began = true
      if (event.type === 'end') {
        window?.flush()
        window = null
        activeFile = undefined
        continue
      }
      if (event.type !== 'match' && event.type !== 'context') continue
      const file = event.data.path?.text
      const line = event.data.line_number
      if (file === undefined || line === undefined) {
        scan.skip()
        continue
      }
      if (file !== activeFile) {
        window?.flush()
        activeFile = file
        const abs = resolve(cwd, file)
        window = (await allowed(abs)) ? windowFor(abs) : null
      }
      if (!window) continue
      const raw =
        event.data.lines?.text ??
        (event.data.lines?.bytes
          ? Buffer.from(event.data.lines.bytes, 'base64').toString('utf8')
          : undefined)
      if (raw === undefined) {
        scan.skip()
        continue
      }
      const body = raw.replace(/\r?\n$/, '')
      if (body.length > MAX_LINE_CHARS) {
        scan.skip()
        window.flush()
        continue
      }
      const byteStart = event.data.submatches?.[0]?.start ?? 0
      const offset =
        event.type === 'match'
          ? byteStart === 0
            ? 0
            : Buffer.from(body).subarray(0, byteStart).toString('utf8').length
          : null
      window.row(line, body, offset)
    }
  }
  const stdout = proc.stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk) {
        await consume(reader.push(chunk))
      },
      async flush() {
        await consume(reader.push(new Uint8Array(), true))
      },
    }),
  )
  let stderrChars = 0
  const run = await collectProcess(
    {
      pid: proc.pid,
      exited: proc.exited,
      get exitCode() {
        return proc.exitCode
      },
      stdout,
      stderr: proc.stderr,
      kill: () => proc.kill(),
    },
    {
      signal: scan.signal,
      timeoutMs: scan.remainingMs(),
      onText: (_channel, text) => {
        const rest = text.slice(0, Math.max(0, 4096 - stderrChars))
        stderrChars += rest.length
        return rest
      },
    },
  )
  scan.signal.throwIfAborted()
  // 在 EOF 或时限后提交已经检查的邻域。
  ;(window as GrepWindow | null)?.flush()
  if (run.timedOut) scan.stop('time')
  else if (run.exitCode > 1 && !began && run.stderr.trim() && scan.stopped === null) return false
  else if (run.exitCode > 1 || run.backgroundHeld) scan.skip()
  return true
}
