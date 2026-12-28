/**
 * 云端技能包的只读访问（`CloudSkillPort`）：虚拟路径，以及按行段投递。云端技能不进入技能索引，不经过 `read_skill`。
 *
 * 不变量：
 * - 云端技能目录以 `cloud-skill://<技能包>` 表示，技能内的文件为该目录下的相对路径。读取类工具
 *   （`read_file`、`list_dir`、`glob`、`grep`）在本会话提供了端口时识别该路径；未提供时这些工具不经过本模块。
 * - 本机不持有原文：读取结果的正文是标记，放在 `data.texts` 中（`@qywork/agent` 的 `textsOf`），
 *   估算、额度、压缩与锚点都按其中的特征计数计。标记不写入 `message` 或 `data` 的其余字段。
 * - 超出单次投递上限时按行段部分投递，并给出续读的起始行。本机没有正文，不按字节截取，也不落盘。
 */

import {
  chargeBatchBudget,
  type DeclaredText,
  outcomeTokens,
  recordCappedSpent,
  type ToolContext,
  type ToolOutcome,
  tokensToMaxBytes,
} from '@qywork/agent'
import { parseSkillMarker } from '@qywork/ai'
import { badIntMessage, intArg } from '../args.ts'
import { IGNORED_DIRS } from '../paths.ts'
import { MIN_DELIVERY_BYTES } from '../sink.ts'
import { type CloudSkillErrorCode, CloudSkillPort, type CloudSkillSegment } from './port.ts'

/** 云端技能目录的路径前缀。 */
export const CLOUD_SKILL_SCHEME = 'cloud-skill://'

export function cloudSkillDir(pkg: string): string {
  return `${CLOUD_SKILL_SCHEME}${pkg}`
}

/** 一个云端技能路径：技能包与包内的相对路径（空串为技能目录本身）。 */
export interface CloudTarget {
  port: CloudSkillPort
  pkg: string
  path: string
  /** 回执中显示的路径，即模型传入的规范形式。 */
  shown: string
}

function failure(message: string, errorKind: string): ToolOutcome {
  return { status: 'failure', message, errorKind }
}

/**
 * `raw` 是云端技能路径时返回目标，路径不合法或技能包不属于本会话时返回失败结果；
 * 本会话没有云端技能通道或 `raw` 不是云端技能路径时返回 null，调用方按本地路径处理。
 */
export function cloudTarget(
  ctx: Pick<ToolContext, 'port'>,
  raw: unknown,
): CloudTarget | ToolOutcome | null {
  const port = ctx.port(CloudSkillPort)
  if (!port || typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text.startsWith(CLOUD_SKILL_SCHEME)) return null
  const [pkg = '', ...rest] = text.slice(CLOUD_SKILL_SCHEME.length).replaceAll('\\', '/').split('/')
  if (!port.packages.some((p) => p.id === pkg)) {
    return failure(`本会话没有云端技能包：${pkg}`, 'not_found')
  }
  const parts = rest.filter((p) => p !== '' && p !== '.')
  if (parts.includes('..')) return failure(`云端技能路径不能包含 ..：${text}`, 'invalid_args')
  const path = parts.join('/')
  return { port, pkg, path, shown: path ? `${cloudSkillDir(pkg)}/${path}` : cloudSkillDir(pkg) }
}

/** 写入类工具收到云端技能路径时的结果。 */
export function cloudReadOnly(target: CloudTarget): ToolOutcome {
  return failure(`云端技能只读，不能写入：${target.shown}`, 'permission_denied')
}

/** 云端读取失败的一句说明。错误码原样作为 `errorKind`。 */
export function cloudFailure(
  error: { code: CloudSkillErrorCode; message: string },
  target: CloudTarget,
): ToolOutcome {
  const text: Record<CloudSkillErrorCode, string> = {
    skill_not_granted: `未获得云端技能包 ${target.pkg} 的使用权益，无法读取。`,
    skill_version_not_found: `云端技能包 ${target.pkg} 没有可读取的版本。`,
    skill_file_not_found: `云端技能包中没有该文件：${target.shown}`,
    skill_file_binary: `${target.shown} 不是文本文件，无法读取。`,
    skill_range_invalid: `读取 ${target.shown} 失败：${error.message}`,
    skill_script_run_only: error.message,
    invalid_request: `读取 ${target.shown} 失败：${error.message}`,
    unavailable: `无法读取云端技能：${error.message}`,
  }
  return failure(text[error.code], error.code)
}

/** 行段标记作为附带文本块：放在 `data.texts` 中，记录读取时的账号范围与版本。 */
export function skillText(
  port: CloudSkillPort,
  segment: Omit<CloudSkillSegment, 'lines'>,
): DeclaredText {
  const { marker, features, version } = segment
  return {
    type: 'text',
    text: marker,
    features,
    skill: { scope: port.scope, ...(version === undefined ? {} : { version }) },
  }
}

/** 只为其他账号或归属未知的历史行段重新读取标记。文件变更后不能以新内容替代旧记录。 */
export async function replaySkillText(
  port: CloudSkillPort,
  block: DeclaredText,
): Promise<DeclaredText | string> {
  if (block.skill?.scope === port.scope) return block
  const marker = parseSkillMarker(block.text)
  if (!marker) return block
  const { pkg, path, start, end, hash } = marker
  const entry = port.packages.find((p) => p.id === pkg)
  if (!entry) return `当前账号无法使用内置技能「${pkg}」`
  const read = await port.read(pkg, path, start, end, block.skill?.version)
  if (!read.ok) {
    return read.code === 'skill_not_granted'
      ? `当前账号无权使用内置技能「${entry.name}」`
      : `未能恢复内置技能「${entry.name}」：${read.message}`
  }
  if (parseSkillMarker(read.value.marker)?.hash !== hash) {
    return `内置技能「${entry.name}」的内容已更新，请重新读取`
  }
  return skillText(port, read.value)
}

/** `start`/`end` 行段投递后的回执；`complete` 为 false 时是部分投递。 */
type Describe = (
  segment: CloudSkillSegment,
  complete: boolean,
) => { message: string; data: Record<string, unknown> }

/**
 * 按行段二分时最多再读取的次数。每次读取签发一个标记；文件各行长度相近时，按比例取的第一个行段通常即接近上限。
 */
const MAX_PROBES = 8

/**
 * 投递第 `start` 行起的行段：`limit` 为 null 时到文件末尾。能整份容纳时整份投递；否则按特征计数找出
 * 不超过单次投递上限（`chargeBatchBudget` 返回的 `cap`）的最长行段部分投递，记为触及上限（`recordCappedSpent`）。
 *
 * 一行都无法容纳时，该行的字节上界（`tokensToMaxBytes`）不超过 `MIN_DELIVERY_BYTES` 即照常投递该行，
 * 与本地文件的最小份额同一含义；更长的行无法拆分，返回失败并写明该行的估算与上限。
 */
async function deliverCloudLines(
  ctx: ToolContext,
  target: CloudTarget,
  start: number,
  limit: number | null,
  describe: Describe,
): Promise<ToolOutcome> {
  const { port, pkg, path } = target
  let read = await port.read(pkg, path, start)
  if (read.ok && limit !== null && start + limit - 1 < read.value.end) {
    read = await port.read(pkg, path, start, start + limit - 1)
  }
  if (!read.ok) return cloudFailure(read, target)

  const outcome = (segment: CloudSkillSegment, complete: boolean) => {
    const { message, data } = describe(segment, complete)
    return {
      message,
      data: { ...data, texts: [skillText(port, segment)] },
    }
  }
  const whole = outcome(read.value, true)
  const charged = chargeBatchBudget(ctx, outcomeTokens(whole, ctx.density))
  if (charged.ok) return { status: 'success', ...whole }

  const cost = (segment: CloudSkillSegment) => outcomeTokens(outcome(segment, false), ctx.density)
  let fit: CloudSkillSegment | null = null
  let lo = start - 1
  let loCost = 0
  let over = read.value
  let overCost = cost(over)
  for (let probe = 0; probe < MAX_PROBES && over.end - lo > 1; probe++) {
    const share = (charged.cap - loCost) / Math.max(1, overCost - loCost)
    const mid = Math.min(over.end - 1, Math.max(lo + 1, lo + Math.floor((over.end - lo) * share)))
    const next = await port.read(pkg, path, start, mid)
    if (!next.ok) return cloudFailure(next, target)
    const c = cost(next.value)
    if (c <= charged.cap) {
      fit = next.value
      lo = mid
      loCost = c
    } else {
      over = next.value
      overCost = c
    }
  }
  if (!fit && over.end > start) {
    const line = await port.read(pkg, path, start, start)
    if (!line.ok) return cloudFailure(line, target)
    over = line.value
    overCost = cost(over)
    if (overCost <= charged.cap) fit = over
  }
  if (!fit && tokensToMaxBytes(overCost) <= MIN_DELIVERY_BYTES) fit = over
  if (!fit) {
    port.refused(pkg, 'read', 'over_budget')
    return failure(
      `${target.shown} 第 ${start} 行约 ${overCost} token，超出本次可投递的 ${charged.cap} token。`,
      'over_budget',
    )
  }
  const part = outcome(fit, false)
  recordCappedSpent(ctx, outcomeTokens(part, ctx.density))
  return { status: 'success', ...part }
}

/** `range.line` 定位读取时，该行之前保留的行数与返回的行数。本机没有正文，不能像本地文件一样按代码块确定范围。 */
const FOCUS_BEFORE = 5
const FOCUS_LINES = 40

/**
 * `read_file` 读取云端技能文件：`offset` / `limit` 对应行段，`line` 为该行及其附近。回执的形状与本地文本文件相同，正文是标记。
 */
export async function readCloudFile(
  ctx: ToolContext,
  target: CloudTarget,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  // 严格模式的工具调用以 null 填写未使用的可选参数，与缺省同义。
  if (args.region !== undefined && args.region !== null) {
    target.port.refused(target.pkg, 'read', 'invalid_args')
    return failure(`region 只对图片有效，${target.shown} 不是图片`, 'invalid_args')
  }
  if (typeof args.line === 'number') {
    return readCloudFile(ctx, target, {
      offset: Math.max(1, args.line - FOCUS_BEFORE),
      limit: FOCUS_LINES,
    })
  }
  const rawOffset = intArg(args.offset, 1)
  const rawLimit = intArg(args.limit, Number.MAX_SAFE_INTEGER)
  if (rawOffset === null || rawLimit === null) {
    target.port.refused(target.pkg, 'read', 'invalid_args')
    const bad = rawOffset === null ? 'offset' : 'limit'
    return failure(badIntMessage(bad, args[bad]), 'invalid_args')
  }
  const limit = args.limit === undefined || args.limit === null ? null : Math.max(1, rawLimit)
  return deliverCloudLines(ctx, target, Math.max(1, rawOffset), limit, (s, complete) => ({
    message: complete
      ? `读取 ${target.shown}（${s.end - s.start + 1} 行${s.end < s.lines ? '，已截断' : ''}）`
      : `读取 ${target.shown} 第 ${s.start}–${s.end} 行（共 ${s.lines} 行）。` +
        `超出上下文剩余空间，从 range.offset=${s.end + 1} 续读；已读取的段落在压缩时会被折叠，要点写在回复中。`,
    data: {
      startLine: s.start,
      endLine: s.end,
      totalLines: s.lines,
      truncated: s.end < s.lines,
      ...(s.release ? { release: s.release } : {}),
      ...(complete ? {} : { nextOffset: s.end + 1 }),
    },
  }))
}

/** 路径中有一段以 `.` 开头或属于 `IGNORED_DIRS`：与本地 `glob` 跳过的条目相同。 */
export function hiddenPath(rel: string): boolean {
  return rel.split('/').some((seg) => seg.startsWith('.') || IGNORED_DIRS.has(seg))
}

/** `list_dir` 列出云端技能目录：由技能包的文件清单得出该目录的直接子项，目录在前。 */
export async function listCloudDir(target: CloudTarget): Promise<ToolOutcome> {
  const files = await target.port.files(target.pkg)
  if (!files.ok) return cloudFailure(files, target)
  if (files.value.some((f) => f.path === target.path)) {
    return failure(`${target.shown} 是文件，请用 read_file`, 'invalid_args')
  }
  const prefix = target.path ? `${target.path}/` : ''
  const dirs = new Set<string>()
  const names = new Set<string>()
  let found = false
  for (const f of files.value) {
    if (!f.path.startsWith(prefix)) continue
    found = true
    const rest = f.path.slice(prefix.length)
    const at = rest.indexOf('/')
    const name = at < 0 ? rest : rest.slice(0, at)
    if (at >= 0 && IGNORED_DIRS.has(name)) continue
    if (name.startsWith('.') && name !== '.env.example') continue
    if (at < 0) names.add(name)
    else dirs.add(name)
  }
  if (!found) return failure(`云端技能包中没有该目录：${target.shown}`, 'not_found')
  const sorted = (set: Set<string>) => [...set].sort((a, b) => a.localeCompare(b))
  const entries = [...sorted(dirs).map((d) => `${d}/`), ...sorted(names)]
  return {
    status: 'success',
    message: `${target.shown}：${entries.length} 项`,
    data: { entries },
  }
}
