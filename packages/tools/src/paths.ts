/**
 * 工作区路径约束。这是安全边界，不是便利函数。
 *
 * 模型给出的 path 是不可信输入。每次文件操作前都必须把它解析为规范形式，并确认
 * 仍在允许范围内；越界即拒绝。需要拦截的有：`..` 回溯、绝对路径、符号链接逃逸、
 * URL 编码的 `%2e%2e%2f`，以及 Windows 上的盘符切换与 UNC 路径。
 *
 * 不得把原始 path 直接交给 open/readFile/unlink：这是此类工具最常见的漏洞。
 */

import { realpathSync } from 'node:fs'
import { readdir, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  CREDENTIAL_FILES,
  isOutsideRelative,
  mentionsCredentialFile,
  placePath,
} from '@qywork/agent'
import { treeFs } from './files/tree-fs.ts'
import { defaultMaskPaths, defaultReadablePaths, detectSandbox } from './process/sandbox.ts'

/**
 * 路径位于允许范围内，但该位置不存在文件。
 *
 * **必须与「越界」区分。** `realpath` 对 ENOENT 与真正的越界抛出同一个错误，
 * 若 `mustExist` 一律把它捕获为越界，模型读取不存在的文件时收到的是「路径越界，已拒绝……
 * 切换到完全访问或加入 additionalDirectories」，其中没有一项可执行：
 * 该路径是工作区内的相对路径，模型无法据此判断文件不存在还是名称有误。
 *
 * 实测记录（会话 `cv_0mt0x92q10000mx0dff`）：模型读取不存在的
 * `client/src/battle/battle-snapshot.js` 时收到权限提示，随后改用其他方式，
 * 并在回复中将该文件列为「已用 read_file 校验最新版」，与界面上「读取 2 个文件、1 个失败」不一致。
 */
export class PathNotFoundError extends Error {
  readonly errorKind = 'path_not_found'

  /**
   * 参数原文写在「」中并注明是参数原文：只写路径时，模型 `list_dir` 看到同名文件存在，会判为工具在路径后追加了内容，
   * 以同一路径重复调用（会话 `cv_0mww5s5wo000082j3b2`）。`detail` 写明缺失的一段，见 `missingDetail`。
   */
  constructor(
    readonly attempted: string,
    param?: string,
    detail?: string,
  ) {
    super(
      `${paramPrefix(param)}路径不存在：「${attempted}」（本次调用参数的原文）。\n` +
        (detail ?? '用 list_dir 或 glob 确认其实际位置后重试。'),
    )
    this.name = 'PathNotFoundError'
  }
}

/**
 * 路径越界，已拒绝。
 *
 * **错误信息必须说明下一步操作。** 只返回「路径越界」时，模型会把策略判定当作偶发故障，
 * 转而用 `run_command` 绕过（shell 只限定 cwd，命令中的 `cd` 可以离开工作区），且不告知用户。
 * 账本中有一次实际记录。
 *
 * 信息说明本次路径参数被拒的原因与两种处理方式，不替命令裁决层承诺结果：
 * 命令规则允许普通的工作区外读取，因此不能声称 run_command 必然拒绝同一路径。
 *
 * **两种处理方式都必须列出**，因为该拒绝只发生在「自动审批」模式下：切换到「完全访问」
 * 确实能解除限制（该模式下不设路径边界），加入 `additionalDirectories`
 * 则在不放开全部权限的前提下只放行该目录。只列一种，用户就只能采用这一种。
 *
 * `errorKind` 使注册表把它作为**判定**而不是异常返回（见 `agent/registry.ts`
 * 的 catch）：`executed: false`，且不加「执行出错」前缀。
 */
export class PathEscapeError extends Error {
  readonly errorKind = 'path_out_of_workspace'

  constructor(
    readonly attempted: string,
    param?: string,
  ) {
    super(
      process.platform === 'android'
        ? `${paramPrefix(param)}路径超出项目范围。请使用当前项目中的文件或用户已选择的附件。`
        : `${paramPrefix(param)}路径越界，已拒绝：${attempted}\n` +
            '该路径不在工作区与额外目录之内，且当前为「自动审批」模式。\n' +
            '可改用工作区内的路径继续；如任务需要访问该路径，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，' +
            'need 填写「将权限模式更改为完全访问，或在『设置 → 权限 → 工作区之外额外可读写的目录』中加入该目录」，由用户完成更改。' +
            '这是本次路径参数的边界；run_command 的命令内容由命令权限规则另行判定。',
    )
    this.name = 'PathEscapeError'
  }
}

/**
 * 模型工具访问凭证文件，或在内核沙箱生效的平台上读取沙箱屏蔽的凭证目录，已拒绝。
 *
 * 与 `PathEscapeError` 分开：越界可由用户放开（完全访问或额外目录），凭证文件在「自动审批」下没有放开的设置，
 * 列出两种放开方式会使模型请求用户执行一项不解除拒绝的操作。信息不说明目标是否存在。
 */
export class CredentialPathError extends Error {
  readonly errorKind = 'credential_path'

  constructor(
    readonly attempted: string,
    param?: string,
  ) {
    super(
      `${paramPrefix(param)}路径指向${CREDENTIAL_FILES}或凭证目录，已拒绝：${attempted}\n` +
        '需要其中的凭证时，由用户经环境变量传入命令。',
    )
    this.name = 'CredentialPathError'
  }
}

/**
 * 报错开头写明是哪个参数。路径不是工具的主参数时（`run_command` 的 `cwd`），
 * 只写「路径不存在：null」无法判断是哪一项写错了。
 */
function paramPrefix(param: string | undefined): string {
  return param ? `参数 ${param} 的` : ''
}

/**
 * 可访问的根目录集合。
 *
 * **使用集合而不是单个工作区。** 「内核级沙箱」与「操作电脑」是方向相反的两项需求，额外根目录
 * 使两者可以共存：边界仍是白名单，只是白名单中不止一项。没有额外根目录时，
 * 让 agent 访问工作区外的任何路径只能整体关闭边界。
 *
 * **这份清单必须同时传给三层**（路径解析、`policy.ts` 的静态规则、沙箱 bind 列表）。
 * 只接入一层时的症状都是「已配置但不生效」，而三层的错误信息各不相同，
 * 看起来像三个独立的缺陷。
 */
export interface WorkspaceRoots {
  workspaceRoot: string
  /**
   * 「完全访问」模式：**不设边界**，任何路径都放行。
   *
   * 这不是路径层的后门，而是与其他层使用同一个定义。`full` 的语义是「不裁决」：
   * 同一模式下 `run_command` 已全部放行（`runtime/session/permission.ts` 的 `decide` 在入口处直接返回 allowed，
   * 不执行静态规则），shell 中一个 `cd` 即可离开工作区。路径层单独拦截不会更安全，
   * 只会形成**两套边界**：模型的 `read_file` 被拒后改用 `run_command` 读取到同一文件，账本中有一次实际记录。
   *
   * 也不新增暴露面：`full` 下能用 shell 读取到的文件，本来同样可以读取。
   */
  unrestricted?: boolean
  /**
   * 额外可读写的根目录，**必须是绝对路径**。
   *
   * 相对路径的基准是进程 cwd，而 `qy` 可以从任何目录启动，
   * 同一份配置在不同位置启动时含义不同，这是配置项最难排查的失败方式。
   * 非绝对路径在配置检查阶段即会被指出，此处再过滤一次，防止绕过上游校验。
   */
  additional?: readonly string[]
  /**
   * 只读根目录（已安装技能的目录、本会话的附件）。读取按与上面相同的真实路径判定放行，
   * 且不受内核沙箱屏蔽的凭证目录限制：技能与粘贴的附件位于 `~/.qywork` 中。
   * `resolveWritablePath` 不使用这一组，写入范围不因这些目录扩大。
   */
  readOnly?: readonly string[]
  /**
   * 读写范围与命令裁决（`decideCommand`）相同：
   * - 读取：根目录之外的位置同样可读；内核沙箱生效的平台上，沙箱屏蔽的凭证目录（`defaultMaskPaths`）除外。
   * - 写入：根目录之外、且不在家目录、全局数据目录或系统目录中的位置同样可写。
   * - 凭证文件（`mentionsCredentialFile`）在任何位置都拒绝，包括根目录内。
   *
   * 由 `rootsOf` 为模型的工具设置。服务端直接传入工作区路径的调用（画布文件、界面中的文件操作、插件）
   * 不设置，读写限于根目录：这些调用之后按工作区内的相对路径记录结果。
   */
  commandScope?: boolean
}

/** 调用方可以只传工作区路径字符串：多数调用点没有额外根目录。 */
export type RootsInput = string | WorkspaceRoots

/**
 * 从 `ToolContext` 取得根目录清单。参数写成结构类型：调用方只需提供这几个字段。
 *
 * 每个工具各自构造 `{ workspaceRoot: ctx.workspaceRoot, additional: ... }` 时，
 * 遗漏 `additional` 的工具只接受工作区，形成配置只部分生效的问题。
 * 统一经由本函数即可避免遗漏。
 */
export function rootsOf(ctx: {
  workspaceRoot: string
  additionalDirectories?: readonly string[]
  readOnlyRoots?: readonly string[]
  unrestrictedPaths?: boolean
}): WorkspaceRoots {
  // 安卓只接受当前项目与已授权的只读文件，不以桌面权限模式扩大系统授权。
  if (process.platform === 'android') {
    return {
      workspaceRoot: ctx.workspaceRoot,
      ...(ctx.readOnlyRoots?.length ? { readOnly: ctx.readOnlyRoots } : {}),
    }
  }
  return {
    workspaceRoot: ctx.workspaceRoot,
    ...(ctx.additionalDirectories?.length ? { additional: ctx.additionalDirectories } : {}),
    ...(ctx.readOnlyRoots?.length ? { readOnly: ctx.readOnlyRoots } : {}),
    ...(ctx.unrestrictedPaths ? { unrestricted: true } : {}),
    commandScope: true,
  }
}

/**
 * 校验并规范化配置中的额外根目录。
 *
 * 这是唯一入口，配置检查与装配使用同一份判定：两处各写一份必然出现分歧，
 * 表现为「检查通过，运行时不生效」。
 *
 * 拒绝而不是静默修正：静默忽略额外目录时，结果是「已配置但仍被拒绝」，
 * 而错误位于用户的配置项中，一句提示即可说明。
 */
export function normalizeAdditionalDirectories(raw: readonly string[] | undefined): {
  dirs: string[]
  problems: string[]
} {
  const dirs: string[] = []
  const problems: string[] = []
  const seen = new Set<string>()

  for (const entry of raw ?? []) {
    const trimmed = String(entry ?? '').trim()
    if (!trimmed) continue
    if (!isAbsolute(trimmed)) {
      problems.push(
        `additionalDirectories 中的 "${trimmed}" 不是绝对路径。` +
          `相对路径以启动 qy 时的当前目录为基准，在不同目录启动含义不同，` +
          `请改为绝对路径。`,
      )
      continue
    }
    const normalized = resolve(trimmed)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    dirs.push(normalized)
  }

  return { dirs, problems }
}

function normalizeRoots(input: RootsInput): WorkspaceRoots {
  return typeof input === 'string' ? { workspaceRoot: input } : input
}

/**
 * 去除只读根目录后的清单。写入目标与命令的工作目录不按只读根目录判定：
 * 命令工作目录位于技能目录内时，命令中以相对路径写入的内容会进入只读根目录。
 */
export function writableRoots(roots: RootsInput): WorkspaceRoots {
  const { readOnly: _readOnly, ...rest } = normalizeRoots(roots)
  return rest
}

/**
 * `run_command` 的工作目录参数，必须已存在。范围与写入相同：命令以它为基准写入相对路径，根目录之外位于家目录、
 * 全局数据目录或系统目录中的位置拒绝，其余位置允许，与命令裁决对 `cd` 之后相对路径写入的判定相同（`placePath` 的三类）。
 * 不拦截受保护目录：命令裁决同样不拦截（`policy.ts`）。
 */
export async function resolveCommandDir(roots: RootsInput, candidate: string): Promise<string> {
  const opts = { mustExist: true, param: 'cwd' }
  return (await resolveScoped(writableRoots(roots), candidate, opts, 'write')).path
}

/**
 * 把工具参数中的路径解析为允许范围内的绝对路径。
 *
 * `mustExist=false`（写入新文件）时目标可能尚不存在，但**判定与返回值都必须是
 * 解析后的路径**：只解析祖先并返回字面路径时，若 `out` 是指向边界外的软链，
 * 边界检查的是 `<工作区>`，实际写入的却是 `out` 指向的位置，软链逃逸在写路径上依然成立。
 * 悬挂软链（指向尚不存在的位置）同样按其指向判定，见 `resolveForWrite`。
 *
 * 额外根目录使用**完全相同的判定**（先 realpath 再比对），不另设宽松路径：
 * 只按字面比较时，借助软链即可访问清单外的整棵目录树。
 *
 * 本函数用于读取，范围见 `WorkspaceRoots.commandScope`；未设置时只放行根目录内的路径。写入经 `resolveWritablePath`。
 */
export async function resolveInWorkspace(
  roots: RootsInput,
  candidate: string,
  opts: ResolveOptions = {},
): Promise<string> {
  return (await resolveScoped(normalizeRoots(roots), candidate, opts, 'read')).path
}

interface ResolveOptions {
  mustExist?: boolean
  literal?: boolean
  followFinalSymlink?: boolean
  /** 写入报错开头的参数名；路径不是该工具的主参数时传入。 */
  param?: string
}

/**
 * 解析并判定归属。`commandScope` 下根目录之外按 `access` 放行，见 `WorkspaceRoots.commandScope`。
 * `workspaceReal` 是工作区根的真实路径，供受保护目录的判定使用；`full` 下不判定归属，为 null。
 */
async function resolveScoped(
  { workspaceRoot, additional, readOnly, unrestricted, commandScope }: WorkspaceRoots,
  candidate: string,
  opts: ResolveOptions,
  access: 'read' | 'write',
): Promise<{ path: string; workspaceReal: string | null }> {
  // 从 file URL 解出的路径已是文件系统字面值，不再解码文件名中的百分号。
  const raw = opts.literal ? candidate : decodeSafely(candidate)

  // 相对路径的基准始终是工作区，不是额外根目录；额外根目录只能用绝对路径访问。
  // 否则 `read_file("notes.md")` 会在多个根目录中逐个尝试，
  // 命中哪一个取决于目录内容，同一调用两次可能读取到不同的文件。
  const joined = isAbsolute(raw) ? resolve(raw) : resolve(workspaceRoot, raw)

  /*
   * **此处不判定存在性。** `realpath` 对「不存在」与「越界」抛出同一个错误，
   * 在此处捕获为 `PathEscapeError` 会把「文件不存在」报告为「没有权限」。
   * 理由与下方工作区根的处理相同：ENOENT 指向真正的问题，
   * 改报「路径越界」会把排查方向引向别处。
   *
   * 因此两种情形都经由 `resolveForWrite`：它把不存在的目标解析到最近的已存在祖先，
   * 中间目录的软链同样被解析，逃逸可以被拦截。存在性在边界判定之后再检查。
   */
  // 独占新建操作的对象是目录项本身：末段软链也占用名称，不能解析到其目标后再创建。
  // 父目录仍解析软链并接受同一套工作区边界检查。
  // 授权目录按宿主的相对名称访问，不解析私有目录中的同名项或项目根的父目录。
  const targetReal = treeFs.owns(joined)
    ? joined
    : opts.followFinalSymlink === false
      ? resolve(await resolveForWrite(dirname(joined)), basename(joined))
      : await resolveForWrite(joined)

  /*
   * 「完全访问」下不设边界。**照常解析，只跳过归属判定**：返回的仍是
   * 按本次操作解析后的路径，因为「判定的路径即写入的路径」与边界无关：
   * 调用方用它记录本轮是否已读取，返回字面路径会使软链根目录下的新鲜度判定始终错误。
   */
  if (unrestricted) {
    if (opts.mustExist) await assertExists(targetReal, candidate, opts.param)
    return { path: targetReal, workspaceReal: null }
  }

  // 工作区根无法解析属于装配错误，原样抛出：ENOENT 指向真正的问题，
  // 改报「路径越界」会把排查方向引向用户输入。
  // 额外根目录不同：用户配置错误的一项不应使整次解析失败，跳过即可。
  const workspaceReal = await realpathOf(workspaceRoot)
  const rootReals = [workspaceReal]
  for (const extra of additional ?? []) {
    const real = await realpathOf(extra).catch(() => null)
    if (real !== null) rootReals.push(real)
  }

  // 家目录与全局数据目录按 `placePath` 缺省的清单判定，其中已含真实路径，与命令裁决使用同一份。
  const { place } = placePath(workspaceReal, targetReal, rootReals)
  /*
   * **先判定边界，再判定存在性。该顺序是安全属性，不是风格。**
   *
   * 顺序相反时，「文件不存在」这一回复本身就泄露了工作区外某个路径是否存在，
   * 而拦截边界外的访问正是这一层的职责。
   *
   * 凭证文件按真实路径判定，经符号链接或目录联接指向凭证文件的路径同样拒绝。
   * 只读根目录在可写根之后判定，判定使用真实路径，因此技能目录中指向目录外的链接不放行。
   */
  if (commandScope && mentionsCredentialFile(targetReal)) {
    throw new CredentialPathError(candidate, opts.param)
  }
  const granted = place === 'root' || (await withinAny(readOnly ?? [], targetReal))
  if (!granted && commandScope && access === 'read' && (await sandboxMasked(targetReal))) {
    throw new CredentialPathError(candidate, opts.param)
  }
  if (granted || (commandScope && (access === 'read' || place === 'other'))) {
    if (opts.mustExist) await assertExists(targetReal, candidate, opts.param)
    // 新文件及其中间目录允许不存在，但项目本身必须仍有授权。
    else if (treeFs.owns(workspaceReal) && place === 'root') await treeFs.stat(workspaceReal)
    // 判定与返回使用同一个路径。两者不同时，判定的是 A、写入的是 B，
    // 边界检查失效；调用方按返回值记录读取状态时也会与读取路径不一致
    // （`files.ts` 的本轮已读判定在软链根目录下会始终判为 stale）。
    return { path: targetReal, workspaceReal }
  }

  throw new PathEscapeError(candidate, opts.param)
}

/**
 * 内核沙箱生效时，`target` 是否位于沙箱屏蔽的凭证目录中。沙箱中的命令无法读取这些目录，文件工具的读取同样拒绝；
 * 没有沙箱的平台（原生 Windows）上命令可以读取，两侧都只按凭证文件判定。
 * 沙箱在屏蔽目录中恢复为只读的目录（`defaultReadablePaths`）不计为屏蔽，两侧都可读。
 */
async function sandboxMasked(target: string): Promise<boolean> {
  return (
    detectSandbox().active &&
    (await withinAny(defaultMaskPaths(), target)) &&
    !(await withinAny(defaultReadablePaths(), target))
  )
}

/**
 * 遍历目录的工具（grep）读取其中某个文件之前调用，`real` 是该文件的真实路径。遍历的起点经 `resolveInWorkspace`
 * 放行，不代表其中每个文件都可读：起点为 `~/.qywork` 时其中的 `config.json` 同样会被读取。
 * 结论与直接读取该文件相同：凭证文件与沙箱屏蔽的凭证目录中的文件不读取；`full` 下不拒绝。
 */
export async function hiddenInScan(roots: WorkspaceRoots, real: string): Promise<boolean> {
  if (roots.commandScope !== true || roots.unrestricted === true) return false
  return mentionsCredentialFile(real) || (await sandboxMasked(real))
}

/** `target` 是否位于任一目录（取真实路径）之内。无法解析的目录跳过。 */
async function withinAny(dirs: readonly string[], target: string): Promise<boolean> {
  for (const dir of dirs) {
    const real = await realpathOf(dir).catch(() => null)
    if (real !== null && !isOutsideRelative(relative(real, target))) return true
  }
  return false
}

/**
 * 解析一个即将写入的路径。
 *
 * 三种情形都必须解析到**实际写入的位置**：
 * 1. 目标已存在（含软链）：realpath 直接解析。
 * 2. 目标是**悬挂软链**：realpath 会失败，但写入时仍会跟随它。
 *    因此 readlink 成功时按其指向判定，这是写入新文件时的主要漏洞。
 * 3. 目标确实不存在：解析已存在的最近祖先，再拼接剩余的路径段，
 *    中间目录的软链因此也已解析。
 */
async function resolveForWrite(target: string): Promise<string> {
  const real = await realpathOf(target).catch(() => null)
  if (real !== null) return real

  const link = await readlink(target).catch(() => null)
  if (link !== null) return resolve(dirname(target), link)

  const { real: ancestor, rest } = await nearestExisting(target)
  return rest.length ? resolve(ancestor, ...rest) : ancestor
}

/** 确认目标存在。`mustExist` 的调用方由此得到「不存在」而不是「没有权限」。 */
async function assertExists(target: string, candidate: string, param?: string): Promise<void> {
  if (treeFs.owns(target)) {
    try {
      await treeFs.stat(target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      throw new PathNotFoundError(candidate, param)
    }
    return
  }
  const ok = await stat(target).then(
    () => true,
    () => false,
  )
  if (!ok) throw new PathNotFoundError(candidate, param, await missingDetail(target, candidate))
}

/**
 * 「路径不存在」的说明：已存在的部分到哪一级目录为止、其中没有哪一段；该目录中有条目的名称是缺失一段的开头时，
 * 写明参数在该名称之后多出的文字。目录按参数原文的写法称呼，相对路径的基准是工作区根目录。
 *
 * 只报告名称已在参数中写出的条目，不列出其他文件名；凭证文件不报告，与 `CredentialPathError` 不说明目标是否存在一致。
 */
async function missingDetail(target: string, candidate: string): Promise<string | undefined> {
  const { real: dir, rest } = await nearestExisting(target)
  const missing = rest[0]
  const parts = candidate.split(/[\\/]/).filter((p, i) => p !== '' || i === 0)
  const kept = parts.length - rest.length
  if (missing === undefined || kept < 0) return undefined
  const shown = parts.slice(0, kept).join('/')
  const place =
    !isAbsolute(candidate) && (shown === '' || shown === '.')
      ? '工作区根目录'
      : `目录「${shown || '/'}」`
  const where = `${place}中没有「${missing}」`
  const names = await readdir(dir).catch(() => [] as string[])
  const head = names
    .filter((n) => n.length < missing.length && missing.startsWith(n))
    .filter((n) => !mentionsCredentialFile(join(dir, n)))
    .sort((a, b) => b.length - a.length)[0]
  if (head === undefined) return `${where}。\n用 list_dir 或 glob 确认其实际位置后重试。`
  const kind = (await stat(join(dir, head)).catch(() => null))?.isDirectory() ? '目录' : '文件'
  return `${where}；该目录中有${kind}「${head}」，参数在该名称之后多出「${missing.slice(head.length)}」。`
}

/** 已存在的最近祖先目录，以及从该目录到目标之间的剩余路径段。 */
async function nearestExisting(target: string): Promise<{ real: string; rest: string[] }> {
  const rest: string[] = []
  let cur = target
  for (;;) {
    const parent = resolve(cur, '..')
    if (parent === cur) return { real: cur, rest } // 已到达根目录
    rest.unshift(basename(cur))
    const real = await realpathOf(parent).catch(() => null)
    if (real !== null) return { real, rest }
    cur = parent
  }
}

/** 本模块中异步 realpath 的唯一入口；同步的唯一调用方是 `displayPath`。两者的结果都经 `withDriveSep`。 */
async function realpathOf(p: string): Promise<string> {
  return treeFs.owns(p) ? resolve(p) : withDriveSep(await realpath(p))
}

/**
 * 结果为盘符根目录时补上分隔符：Bun 在 Windows 上对 `C:\` 返回 `C:`，而 `C:` 表示该盘的当前目录，
 * 以它为基准拼接得到的是进程当前目录下的路径，判定与写入的都不再是参数指定的位置。
 */
function withDriveSep(real: string): string {
  return /^[A-Za-z]:$/.test(real) ? `${real}${sep}` : real
}

/**
 * 反复解码百分号转义，直到结果不再变化。
 * 单次解码无法拦截 `%252e%252e%252f` 这类双重编码。
 */
function decodeSafely(input: string): string {
  let cur = input
  for (let i = 0; i < 4; i++) {
    let next: string
    try {
      next = decodeURIComponent(cur)
    } catch {
      break
    }
    if (next === cur) break
    cur = next
  }
  // 归一化分隔符，避免 Windows 上混用 / 与 \ 绕过检查。
  return cur.split(/[\\/]/).join(sep)
}

/** 仅用于执行分组，不代替工具内部的真实路径与权限检查。 */
export function fileResourceKeys(args: Record<string, unknown>, workspaceRoot: string): string[] {
  if (typeof args.path !== 'string') return []
  const path = resolve(workspaceRoot, decodeSafely(args.path))
  return [`file:${process.platform === 'win32' ? path.toLowerCase() : path}`]
}

/**
 * 工作区内**禁止写入**的路径。
 *
 * **判据是「写入后是否会为自身增加工具」，不是「是否位于配置目录」。** 工作区约束拦截的是越界，
 * 而这些路径位于工作区**内部**，能合法通过 `resolveInWorkspace`。拦截它们是因为写入即**自我提权**：
 *
 * - `.qy/`：`plugins/` 是已安装的插件本体（下次加载时就会执行的代码），
 *   `plugin-data/` 是插件的私有存储。
 *
 * **项目层 MCP 配置 `.agents/mcp.json` 不在其中。** 其中的服务只有在用户确认过当前内容后才启动
 * （`runtime` 的 `mcp-approvals.ts`），任何途径写入的新内容都回到待确认；启用经由 `enable_mcp_server`，
 * 其命令与 `run_command` 经同一个命令判定。路径层再拦截一次只会形成第二道、且 shell 一侧无法对应的判定。
 *
 * **技能与记忆不在其中**，尽管它们同样位于 `.agents/` 下：一篇 SKILL.md 是一段提示词，
 * 一条记忆是一条事实，两者都不给模型任何新能力。按整个目录拦截的代价是：
 * 设置页的「新增技能」把请求交给模型，而模型无法写入该文件，
 * 该按钮因此点击后无响应（B5）。
 *
 * 角色（`.qy/team.json` 的 `roles`）同样不提供新能力，但它与门禁位于同一个文件中，
 * 因此经由 `define_role` 只修改 `roles` 的写入路径，而不是放开整个 `.qy/`。
 *
 * **`full` 下不拦截**（判据在 `resolveWritablePath` 的 `unrestricted`）：该模式下
 * `run_command` 全部放行，一行重定向即可写入，只拦截文件工具会形成
 * 「文件工具拦截、shell 不拦截」的两套账。
 *
 * **它无法拦截的情形。** `run_command` 中的路径不经过这里（`rm .qy/mcp.json` 仍能执行）。
 * 这条路径只能依靠 OS 沙箱，Windows 上目前没有。
 *
 * **插件不在其中**：插件只从 `~/.qywork/plugins/` 加载，工作区中没有插件目录，
 * 拦截 `.agents/plugins` 等于保护一条没有加载方的路径。
 *
 * **记忆无需例外条款**：它位于 `.agents/memory/` 下，不在本清单中，`write_memory` 与其他写入工具
 * 同样经由 `resolveWritablePath`。
 */
export const PROTECTED_DIRS: readonly string[] = ['.qy']

/**
 * **模型**遍历工作区时跳过的噪音目录：依赖树、构建产物、缓存。
 *
 * **必须只有一份。** 模型侧三处使用它：`tools/search.ts`（glob / grep）、`tools/files.ts`（list_dir）
 * 与 `tools/workspace-watch.ts`（命令修改了哪些文件）。各自复制一份必然产生分歧，
 * 使各处对「该目录是否存在」给出不同答案：`list_dir` 列出 `coverage/` 而 `grep` 不搜索它，
 * 模型据此把构建产物当作源码读取，或报告「在 coverage/lcov-report/x.html 中找到」。
 *
 * **界面文件树不使用它**（`server/files.ts`）：它是用户的文件浏览器，列出磁盘上的
 * 全部条目。两者不一致时只允许界面列出的条目多于模型可见的条目，否则用户
 * 无法核对模型的说法。
 *
 * 它与 `PROTECTED_DIRS` 用途不同，不要合并：后者是**安全边界**（拦截自我提权），
 * 本清单是**噪音过滤**（节省 token）。跳过噪音目录不构成任何保护。
 */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.next',
  '.venv',
  '__pycache__',
  '.cache',
  'vendor',
  '.turbo',
  'coverage',
  '.svelte-kit',
])

export class ProtectedPathError extends Error {
  /** 与 `PathEscapeError` 相同：注册表按判定返回（`executed: false`，不加「执行出错」前缀）。 */
  readonly errorKind = 'protected_path'

  constructor(readonly attempted: string) {
    super(
      `拒绝写入 ${attempted}：该目录保存的是权限与扩展配置，` +
        `修改它等同于为自身添加工具。如需修改，请由用户手动修改。`,
    )
    this.name = 'ProtectedPathError'
  }
}

/**
 * 判断已解析的绝对路径是否位于受保护目录内。
 *
 * 入参必须是 `resolveInWorkspace` 的输出：在原始参数上判定等于重新处理一遍
 * `..` 与符号链接，而这正是已经完成且容易出错的步骤。
 *
 * `workspaceRoot` 必须是工作区根的真实路径：`resolved` 已展开符号链接，以字面根比较时，
 * 工作区根为目录联接或符号链接的情况下 `.qy/` 不被识别，写入随之放行。
 */
export function isProtectedPath(workspaceRoot: string, resolved: string): boolean {
  const rel = relative(workspaceRoot, resolved)
  if (rel === '' || isOutsideRelative(rel)) return false
  // 逐段比较，不用字符串前缀：`.qyX` 不在 `.qy` 目录下，
  // 而 `startsWith` 会把它一并拦截。
  const parts = rel.split(sep)
  return PROTECTED_DIRS.some((p) => {
    const want = p.split('/')
    return want.every((seg, i) => parts[i] === seg)
  })
}

/**
 * 写入路径解析：先经过根目录约束，再拦截受保护目录。
 *
 * `.qy/` 的保护**只按工作区判定**，与额外根目录无关：它是工作区内的
 * 路径判定。无论配置多少额外根目录，`<工作区>/.qy/` 都不可写。
 *
 * 「完全访问」下不设这一层：它拦截的是「为自身添加工具」，而同一模式下模型
 * 的 `run_command` 全部放行，`echo > .agents/x` 一行即可写入。
 * 保留它只会形成又一处「文件工具拦截、shell 不拦截」的两套账。
 *
 * 写入范围见 `WorkspaceRoots.commandScope`。
 */
export async function resolveWritablePath(
  roots: RootsInput,
  candidate: string,
  opts: { mustExist?: boolean; literal?: boolean; followFinalSymlink?: boolean } = {},
): Promise<string> {
  const { path, workspaceReal } = await resolveScoped(
    writableRoots(roots),
    candidate,
    opts,
    'write',
  )
  // `workspaceReal` 为 null 即「完全访问」，该模式不拦截受保护目录。
  if (workspaceReal !== null && isProtectedPath(workspaceReal, path)) {
    throw new ProtectedPathError(candidate)
  }
  return path
}

/**
 * 一条会话的临时目录：`<工作区>/.tmp/<会话 id>`。命令与 Office 执行程序的临时文件、Office 调用目录都在其中。
 *
 * 按会话划分，清理时只删除该目录：任务的待办全部完成后由 `Session` 删除，删除会话时由会话接口删除。
 * 子 agent 使用自己子会话的目录，随父会话一并删除。工作区观察器固定排除 `.tmp`，其中的文件不进入变更清单。
 */
export function conversationTempDir(workspaceRoot: string, conversationId: string): string {
  return join(workspaceRoot, '.tmp', conversationId)
}

/**
 * 工作区 Python 环境：`<工作区>/.tmp/python`，继承本机 Python 全部包的虚拟环境。auto 模式下由 runtime 在每轮开始前
 * 确保存在，命令中的 `python` 与 `pip` 指向它（`commandEnv`），其中安装的包在之后的命令与会话中可直接导入。
 * 不随会话删除：它不是会话临时目录。
 */
export function workspacePythonDir(workspaceRoot: string): string {
  return join(workspaceRoot, '.tmp', 'python')
}

/** 工作区 Python 环境的可执行目录：Windows 为 `Scripts`，其他平台为 `bin`。 */
export function workspacePythonBin(workspaceRoot: string): string {
  return join(workspacePythonDir(workspaceRoot), process.platform === 'win32' ? 'Scripts' : 'bin')
}

/**
 * 命令中 `python`、`python3`、`pip`、`pip3` 的启动脚本目录（macOS 与 Linux）：`<工作区>/.tmp/python-launchers`。
 * 脚本以绝对路径运行本机的 Python 解释器（`PythonPort`），由 `commandEnv` 在完全访问模式、以及 auto 模式下
 * 工作区环境不存在时写入并放在 PATH 最前。
 */
export function pythonLauncherDir(workspaceRoot: string): string {
  return join(workspaceRoot, '.tmp', 'python-launchers')
}

/**
 * 展示给用户与模型的路径。
 *
 * 工作区内使用相对形式（简短、稳定、不泄露绝对路径）。**工作区外原样返回绝对路径**：
 * 额外根目录下的文件按相对形式计算会得到 `../../别处/x.ts`，既难以阅读，
 * 回传给工具时还会因基准不同而指向其他位置。
 *
 * `absolute` 可以是字面路径，也可以是 `resolveInWorkspace` 返回的真实路径：先按字面的工作区根判定，
 * 不在其内时再按工作区根的真实路径判定。只按字面根判定时，工作区根为目录联接或符号链接的情况下，
 * 工作区内的文件显示为绝对路径，`open_in_panel` 随之判定其不在工作区中。
 */
export function displayPath(workspaceRoot: string, absolute: string): string {
  let rel = relative(workspaceRoot, absolute)
  if (isOutsideRelative(rel)) {
    if (treeFs.owns(workspaceRoot)) return absolute
    let real: string
    try {
      real = withDriveSep(realpathSync(workspaceRoot))
    } catch {
      return absolute
    }
    rel = relative(real, absolute)
    if (isOutsideRelative(rel)) return absolute
  }
  return rel === '' ? '.' : rel.split(sep).join('/')
}
