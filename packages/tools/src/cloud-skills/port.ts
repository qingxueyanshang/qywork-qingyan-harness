import { definePort } from '@qywork/agent'
import type { TextFeatureCounts } from '@qywork/ai'
import type { CloudSkill } from '@qywork/core'

/**
 * 云端技能端口：本会话可用的云端技能包，以及技能包内文件的列举、按行段读取与正则检索。
 * 同一会话对一个技能包的全部访问使用同一版本，由实现保证：任务中途发布新版本时，前后取得的规则不混用。
 *
 * 本机不持有技能原文。读取返回标记（`@qywork/ai` 的 `parseSkillMarker` 可解析的一行文本）与该行段的文本特征计数，
 * 标记在请求经过云端网关时被替换为该行段；工具把它放在 `outcome.data.texts` 中（`@qywork/agent` 的 `textsOf`）。
 * 实现由 server 注入：设备密钥与云端地址只在该层。只在本轮经云端接口发送时注入：标记只由云端网关替换，
 * 发往其他接口时模型取得的只是标记。未注入时读取工具不识别云端技能的路径；工具的说明与参数不随它变化。
 * 技能包以内置层列入技能索引（`skills.ts` 的 `scanAllSkills`），`read_skill` 与文件工具按虚拟路径读取。
 *
 * 失败以结果返回，不抛出：每种失败都须以一句说明结束本次工具调用。
 */
export interface CloudSkillPort {
  /** 本轮标记的账号范围，只供历史回放比较，不代表使用权益。 */
  readonly scope: string
  /** 本会话可用的技能包。其余技能包的路径被读取工具拒绝。 */
  readonly packages: readonly CloudSkill[]
  /** 技能包的全部文件，按路径排序。 */
  files(pkg: string): Promise<CloudSkillResult<CloudSkillFile[]>>
  /** 签发第 `start` 至 `end` 行（从 1 起计，含两端）的标记；`end` 缺省为最后一行。 */
  read(
    pkg: string,
    path: string,
    start: number,
    end?: number,
    version?: number,
  ): Promise<CloudSkillResult<CloudSkillSegment>>
  /** 逐行匹配正则表达式，返回命中的位置与其前后行段的标记。 */
  search(pkg: string, query: CloudSkillQuery): Promise<CloudSkillResult<CloudSkillMatches>>
  /**
   * 运行可运行的脚本（`scripts/` 下的 Python 文件）所需的原文：入口、同目录的全部可运行脚本与数据文件。
   * 只交给解释器的标准输入，不写成文件、不放入工具结果。
   */
  script(pkg: string, path: string): Promise<CloudSkillResult<CloudSkillScript>>
  /**
   * 报告一次在本机拒绝、没有到达云端的技能操作，只含类别。仅用于统计：立即返回，发送失败不影响工具结果。
   */
  refused(pkg: string, action: 'read' | 'script', code: string): void
}

/** 运行内置技能脚本所需的原文。 */
export interface CloudSkillScript {
  /** 入口在 `scripts/` 下的文件名。 */
  main: string
  /** 同一版本 `scripts/` 下全部可运行脚本，文件名 → 原文，含入口。 */
  modules: Record<string, string>
  /** `scripts/data/` 下的文本文件，相对 `scripts/` 的路径 → 原文。 */
  data: Record<string, string>
}

export const CloudSkillPort = definePort<CloudSkillPort>('cloudSkills')

/**
 * 账号有内置技能、而本轮不经云端接口发送时，这些技能的名称与描述。只列入上下文末尾，标明本轮不可用，
 * 不进入技能索引、不提供读取：模型据此告知用户切换到账号订阅的模型，不在缺少技能的情况下继续执行。
 * 与 `CloudSkillPort` 互斥，由装配方按本轮的接口二选一提供。
 */
export interface LockedSkillsPort {
  readonly packages: readonly CloudSkill[]
}

export const LockedSkillsPort = definePort<LockedSkillsPort>('lockedSkills')

export interface CloudSkillFile {
  /** 技能包内的相对路径，以 `/` 分隔。 */
  path: string
  /** 字节数。 */
  size: number
}

export interface CloudSkillSegment {
  /** 读取时的技能包版本，切换账号后仍使用同一版本。 */
  version?: number
  /** 该版本的发行版本号，如 `1.2`。 */
  release?: string
  path: string
  /** 文件的总行数。 */
  lines: number
  start: number
  end: number
  /** 标记原文。 */
  marker: string
  /** 该行段的文本特征计数，与标记中的计数相同。 */
  features: TextFeatureCounts
}

export interface CloudSkillQuery {
  /** RE2 语法的表达式，不支持环视与反向引用。 */
  pattern: string
  ignoreCase: boolean
  /** 技能包内的文件或目录，空串为整个技能包。 */
  prefix: string
  /** 匹配文件名的 glob，不含 `/`。 */
  glob?: string
  /** 行段包含命中行前后各多少行。 */
  context: number
}

export interface CloudSkillMatches {
  /** 命中的行号（从 1 起计），按文件分组。 */
  matches: { path: string; lines: number[] }[]
  /** 命中行连同前后各行的标记，按文件与行号排序。云端限制段数，靠后的命中没有对应的行段。 */
  snippets: Omit<CloudSkillSegment, 'lines'>[]
  /** 命中行数超过云端的单次上限，其余未返回。 */
  truncated: boolean
}

/**
 * 读取失败的类别。前七项是云端读取接口的错误码（`skill_script_run_only`：可运行的脚本只能运行，不能读取）；
 * `unavailable` 是其余失败：未登录、设备密钥无效、连接失败、云端故障与无法解析的响应。
 */
export type CloudSkillErrorCode =
  | 'skill_not_granted'
  | 'skill_version_not_found'
  | 'skill_file_not_found'
  | 'skill_file_binary'
  | 'skill_range_invalid'
  | 'skill_script_run_only'
  | 'invalid_request'
  | 'unavailable'

export type CloudSkillResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: CloudSkillErrorCode; message: string }
