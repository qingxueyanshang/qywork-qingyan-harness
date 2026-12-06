/**
 * 同模型有意接续子任务的显式交接校验与信封组装。
 *
 * 边界约束（按顺序逐项裁决，任一越界直接拒绝，不在子会话中静默降级）：
 * 1. 仅限显式声明 `mode: 'continuation'` 的派发；不填写 `handoff` 时不共享任何父会话结论。
 * 2. 独立评审、审查、复核、盲评等任务禁止注入父会话结论，以维持独立视角。
 * 3. 仅限同模型内置子 agent（`provider` 与 `model` 均与当前父会话一致，排除外部 CLI 与其他模型）。
 * 4. 仅限同一工作区内的非凭证可读文件；先校验工作区与凭证边界，再检查存在性与磁盘版本，不泄露越界路径。
 * 5. 文件版本按磁盘实时哈希与父会话 `file_reads` 或声明版本比对：版本变化或无法核实时作废对应要点并要求重读；
 *    即使版本未变，也只表明磁盘未改，绝不写入子会话的 `file_reads`，不能把未变等同于子任务已掌握全文。
 */

import { stat } from 'node:fs/promises'
import {
  mentionsCredentialFile,
  type SubagentHandoff,
  type SubagentHandoffFile,
} from '@qywork/agent'
import type { Conversation, SubagentKind } from '@qywork/core'
import type { CliAgent, Role } from '@qywork/team'
import { displayPath, fileVersionHash, resolveInWorkspace } from '@qywork/tools'

/** 角色标识、名称、说明或子 agent 标题出现这些词时视为评审或复核视角，禁止注入父会话结论。 */
const REVIEW_TARGET_PATTERN =
  /(?:^|[\s_/-])(?:review(?:er)?|audit(?:or)?|critic|verifier|inspector|qa)(?:$|[\s_/-])|评审|审查|复核|审计|独立视角|盲评|对抗|质检|验收/i

/** 任务正文中显式要求独立/盲/对抗评审时同样禁止注入父会话结论；不误伤「按评审意见修改代码」等续作指令。 */
const INDEPENDENT_REVIEW_TASK_PATTERN =
  /(?:独立|盲|对抗|交叉|第三方)(?:评审|审查|复核|审计|验收|核查)|(?:independent|blind|adversarial)\s+(?:review|audit|verification)/i

export interface HandoffFileProbe {
  statFile: (realPath: string) => Promise<{ isFile(): boolean }>
  hashFile: (realPath: string) => Promise<string>
}

const DEFAULT_PROBE: HandoffFileProbe = {
  statFile: (realPath) => stat(realPath),
  hashFile: (realPath) => fileVersionHash(realPath),
}

export interface HandoffCheckInput {
  handoff: SubagentHandoff
  task: string
  workspaceRoot: string
  parent: Pick<Conversation, 'workspaceId' | 'provider' | 'model'>
  target: {
    workspaceId: string
    provider: string
    model: string
    title: string
    source: SubagentKind | null
    sourceRef?: string | null
  }
  role: Role | null
  cli: CliAgent | null
  /** 查询父会话对该文件最近一次记录的内容哈希（键为解析后的真实路径）。 */
  parentReadHash: (realPath: string) => string | null
  /** 仅用于离线权限故障回归测试替换底层文件探测；产品调用省略。 */
  probe?: HandoffFileProbe
}

export type HandoffResolution =
  | {
      ok: true
      /** 拼入现有委派信封的完整任务正文（原 task + 显式交接区段）。 */
      prompt: string
      /** 存在版本变化或无法核实的文件时返回给父会话的提示；全部核对一致时省略。 */
      note?: string
    }
  | {
      ok: false
      error: string
    }

type VerifiedFile =
  | {
      status: 'unchanged'
      display: string
      lines?: string
      currentShort: string
      summary?: string
    }
  | {
      status: 'changed'
      display: string
      lines?: string
      baselineShort: string
      currentShort: string
    }
  | {
      status: 'unverified'
      display: string
      lines?: string
      reason: string
    }

/** 校验目标角色、子 agent 标题或任务指令是否属于独立评审/审查场景。 */
export function isIndependentReviewTarget(
  role: Role | null,
  title: string,
  sourceRef: string | null | undefined,
  task: string,
): boolean {
  if (role && role.id !== 'temp') {
    const fields = [role.id, role.name, role.description, role.systemPrompt]
    if (fields.some((text) => text && REVIEW_TARGET_PATTERN.test(text))) return true
  }
  if (sourceRef && REVIEW_TARGET_PATTERN.test(sourceRef)) return true
  if (title && REVIEW_TARGET_PATTERN.test(title)) return true
  return INDEPENDENT_REVIEW_TASK_PATTERN.test(task)
}

function parseVersionHex(raw: string | undefined): 'omitted' | 'invalid' | { hex: string } {
  if (raw === undefined) return 'omitted'
  const cleaned = raw
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase()
  if (!/^[0-9a-f]{8,64}$/.test(cleaned)) return 'invalid'
  return { hex: cleaned }
}

function errnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const code = (err as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : undefined
}

function isPermissionDenied(err: unknown): boolean {
  const code = errnoCode(err)
  return code === 'EACCES' || code === 'EPERM'
}

async function verifyHandoffFile(
  file: SubagentHandoffFile,
  workspaceRoot: string,
  parentReadHash: (realPath: string) => string | null,
  probe: HandoffFileProbe,
): Promise<{ ok: true; entry: VerifiedFile } | { ok: false; error: string }> {
  // 仅传入 workspaceRoot（不开启 commandScope，也不包含额外根目录），确保严格同工作区，
  // 且在判定存在性之前先校验工作区与符号链接边界，防止泄露工作区外路径是否存在。
  let realPath: string
  try {
    realPath = await resolveInWorkspace(workspaceRoot, file.path, { mustExist: false })
  } catch {
    return {
      ok: false,
      error: `交接文件「${file.path}」超出当前工作区或无权访问，已拒绝交接`,
    }
  }
  // 凭证文件判定位于存在性判定之前：即使位于工作区内也不得经交接传递。
  if (mentionsCredentialFile(realPath) || mentionsCredentialFile(file.path)) {
    return {
      ok: false,
      error: `交接文件「${file.path}」属于凭证文件，禁止经 handoff 传递`,
    }
  }
  const display = displayPath(workspaceRoot, realPath)
  const lineMeta = file.lines ? { lines: file.lines } : {}

  let info: { isFile(): boolean }
  try {
    info = await probe.statFile(realPath)
  } catch (err) {
    if (isPermissionDenied(err)) {
      return {
        ok: false,
        error: `交接文件「${file.path}」没有读取权限，已拒绝交接`,
      }
    }
    const code = errnoCode(err)
    return {
      ok: true,
      entry: {
        status: 'unverified',
        display,
        ...lineMeta,
        reason: code === 'ENOENT' || code === 'ENOTDIR' ? '文件当前不存在' : '无法读取文件元信息',
      },
    }
  }
  if (!info.isFile()) {
    return {
      ok: true,
      entry: {
        status: 'unverified',
        display,
        ...lineMeta,
        reason: '目标不是普通文件',
      },
    }
  }

  let currentHash: string
  try {
    currentHash = await probe.hashFile(realPath)
  } catch (err) {
    if (isPermissionDenied(err)) {
      return {
        ok: false,
        error: `交接文件「${file.path}」没有读取权限，已拒绝交接`,
      }
    }
    const code = errnoCode(err)
    return {
      ok: true,
      entry: {
        status: 'unverified',
        display,
        ...lineMeta,
        reason: code === 'ENOENT' ? '文件在核对期间已不存在' : '无法读取磁盘文件核对版本',
      },
    }
  }

  const declared = parseVersionHex(file.version)
  const recorded = parentReadHash(realPath)
  const currentShort = currentHash.slice(0, 12)

  if (declared === 'invalid') {
    return {
      ok: true,
      entry: {
        status: 'unverified',
        display,
        ...lineMeta,
        reason: '提供的版本标识格式无法核对',
      },
    }
  }
  if (declared !== 'omitted') {
    if (!currentHash.startsWith(declared.hex)) {
      return {
        ok: true,
        entry: {
          status: 'changed',
          display,
          ...lineMeta,
          baselineShort: declared.hex.slice(0, 12),
          currentShort,
        },
      }
    }
    return {
      ok: true,
      entry: {
        status: 'unchanged',
        display,
        ...lineMeta,
        currentShort,
        ...(file.summary ? { summary: file.summary } : {}),
      },
    }
  }
  if (recorded === null) {
    return {
      ok: true,
      entry: {
        status: 'unverified',
        display,
        ...lineMeta,
        reason: '父会话未记录该文件的读取版本，且未提供版本哈希',
      },
    }
  }
  if (recorded !== currentHash) {
    return {
      ok: true,
      entry: {
        status: 'changed',
        display,
        ...lineMeta,
        baselineShort: recorded.slice(0, 12),
        currentShort,
      },
    }
  }
  return {
    ok: true,
    entry: {
      status: 'unchanged',
      display,
      ...lineMeta,
      currentShort,
      ...(file.summary ? { summary: file.summary } : {}),
    },
  }
}

/** 校验显式交接并将其格式化到现有派发信封中。 */
export async function prepareSubagentHandoff(input: HandoffCheckInput): Promise<HandoffResolution> {
  const { handoff, task, workspaceRoot, parent, target, role, cli, parentReadHash } = input
  const probe = input.probe ?? DEFAULT_PROBE

  if (handoff.mode !== 'continuation') {
    return { ok: false, error: '父子交接仅允许在明确接续任务（mode: continuation）时使用' }
  }
  if (isIndependentReviewTarget(role, target.title, target.sourceRef, task)) {
    return {
      ok: false,
      error:
        '独立评审或审查任务禁止注入父会话交接结论，以保持独立视角；请移除 handoff 后重新派发。',
    }
  }
  if (cli !== null || target.source === 'cli') {
    return {
      ok: false,
      error: '外部 CLI 使用自身的模型与进程，禁止注入父会话交接结论；请移除 handoff 后重新派发。',
    }
  }
  if (!parent.provider || !parent.model) {
    return {
      ok: false,
      error: '当前会话缺少已确定的接口与模型，无法核对同模型接续；请移除 handoff 后重新派发。',
    }
  }
  if (target.provider !== parent.provider || target.model !== parent.model) {
    return {
      ok: false,
      error:
        `父子交接仅适用于同模型接续（当前会话为 ${parent.provider}/${parent.model}，` +
        `目标为 ${target.provider}/${target.model}），禁止向其他模型传递父结论；请移除 handoff 后重新派发。`,
    }
  }
  if (target.workspaceId !== parent.workspaceId) {
    return {
      ok: false,
      error: '目标子 agent 不属于当前工作区，禁止跨工作区交接结论或文件。',
    }
  }
  if (
    (handoff.files?.length ?? 0) > 0 &&
    role?.allowedTools !== undefined &&
    !role.allowedTools.includes('read_file')
  ) {
    return {
      ok: false,
      error: `角色 ${role.name} 没有 read_file 权限，禁止经 handoff 传递文件摘要与版本。`,
    }
  }

  const verified: VerifiedFile[] = []
  for (const file of handoff.files ?? []) {
    const checked = await verifyHandoffFile(file, workspaceRoot, parentReadHash, probe)
    if (!checked.ok) return checked
    verified.push(checked.entry)
  }

  const changedCount = verified.filter((f) => f.status === 'changed').length
  const unverifiedCount = verified.filter((f) => f.status === 'unverified').length
  const hasStale = changedCount > 0 || unverifiedCount > 0

  const sections: string[] = [
    '## 父会话交接（同模型接续）',
    '以下信息由同模型父会话显式交接，仅代表交接时刻的核对结果：',
    '- 即使文件标注为「版本未变」，也只表明磁盘内容与父会话核对时一致，不代表你已掌握该文件全文；需要未列出的细节、逐字依据或准备修改文件前，仍须先调用 read_file 读取。',
    '- 标注为「版本已变化」或「无法核实」的文件，其原交接要点已作废，必须先调用 read_file 重新读取磁盘内容后再判断或修改。',
  ]

  if (handoff.conclusions?.length) {
    sections.push('')
    sections.push('### 父会话已核实的结论')
    if (hasStale) {
      sections.push(
        '（注意：以下存在版本已变化或无法核实的文件，涉及这些文件的结论须重读后再核对，不可直接采信。）',
      )
    }
    for (const item of handoff.conclusions) {
      sections.push(`- ${item}`)
    }
  }

  if (verified.length) {
    sections.push('')
    sections.push('### 交接文件与版本核对')
    for (const item of verified) {
      const where = item.lines ? `（${item.lines}）` : ''
      if (item.status === 'unchanged') {
        sections.push(
          `- \`${item.display}\`${where}｜版本 \`sha256:${item.currentShort}\`｜版本未变（仅表示磁盘未改，不代表你已掌握全文；需要细节或编辑前仍须 read_file）`,
        )
        if (item.summary) sections.push(`  已核实要点：${item.summary}`)
      } else if (item.status === 'changed') {
        sections.push(
          `- \`${item.display}\`${where}｜版本已变化（交接基线 \`sha256:${item.baselineShort}\`，当前 \`sha256:${item.currentShort}\`）｜原交接要点已作废，必须先 read_file 重新读取`,
        )
      } else {
        sections.push(
          `- \`${item.display}\`${where}｜无法核实版本（${item.reason}）｜原交接要点已作废，必须先 read_file 读取确认`,
        )
      }
    }
  }

  const noteParts: string[] = []
  if (changedCount > 0) noteParts.push(`${changedCount} 个文件版本已变化`)
  if (unverifiedCount > 0) noteParts.push(`${unverifiedCount} 个文件无法核实版本`)
  const note = noteParts.length
    ? `交接核对发现${noteParts.join('、')}，已作废对应文件要点并要求子 agent 重新读取`
    : undefined

  return {
    ok: true,
    prompt: `${task}\n\n${sections.join('\n')}`,
    ...(note ? { note } : {}),
  }
}
