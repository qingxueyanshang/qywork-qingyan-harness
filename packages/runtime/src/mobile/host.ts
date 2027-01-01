/** 每个宿主只绑定一个账号。密钥、物理路径、SQLite 打开权限均不进入命令。 */
import type { ToolContext, ToolSpec } from '@qywork/agent/loop'
import type { ModelSpec, TextStream } from '@qywork/ai/text'
import type { AgentEvent, EffortLevel, MediaSpend } from '@qywork/core'
import type { MobileStorage } from '@qywork/store/mobile'
import type { ChargeReader } from '../billing/charges.ts'

export interface MobileFiles {
  read(root: string, path: string, signal?: AbortSignal): Promise<{ text: string; version: string }>
  /** null 表示排他新建，非空表示提交前应核对的原始字节摘要。 */
  write(
    root: string,
    path: string,
    text: string,
    expected: string | null,
    signal?: AbortSignal,
  ): Promise<{ path: string; version: string }>
  /** 仅允许删除已核对版本的项目文件。 */
  remove?(root: string, path: string, expected: string, signal?: AbortSignal): Promise<void>
  list(
    root: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ name: string; kind: 'file' | 'dir' }[]>
}

export interface MobileAccounting {
  remember(ctx: ToolContext, model: string, taskId: string): void
  spend(ctx: ToolContext, spend: MediaSpend, taskId?: string): void
}

export interface MobileHost extends MobileStorage {
  createRoot(): string
  removeEmptyRoot(root: string): void
  files: MobileFiles
  projectSkillIndex?(root: string, signal: AbortSignal): Promise<string>
  openTools?(
    workspaceId: string,
    conversationId: string,
    signal: AbortSignal,
    accounting: MobileAccounting,
  ): Promise<{ tools: ToolSpec[]; release?: () => Promise<void> }>
  /** 未选择或当前目录中已无此型号时，只能浏览本机记录。 */
  model?: ModelSpec | null
  effort?: EffortLevel
  sha256(input: string | Uint8Array): string
  randomUUID(): string
  stream: TextStream
  charges?: ChargeReader
  emit(event: AgentEvent): void
  /** 仅在宿主支持独立子会话事件及其模型请求时提供。 */
  emitSubagent?(parentId: string, childId: string, event: AgentEvent): void
  /** 仅在宿主可按会话路由事件且允许前台自动发送时驱动，返回同步撤销函数。 */
  onScheduleTick?(tick: (conversationId: string) => Promise<void>): () => void
}

export interface MobileSend {
  type: 'message.send'
  conversationId: string
  clientRequestId: string
  content: string
}

export type MobileCommand =
  | { type: 'workspace.create'; name: string; model: string }
  | { type: 'workspace.list' }
  | { type: 'workspace.open'; workspaceId: string; conversationId: string; before?: string }
  | { type: 'conversation.create'; workspaceId: string; model: string }
  | MobileSend
  | { type: 'conversation.interrupt'; conversationId: string }
  | { type: 'run.lookup'; conversationId: string; clientRequestId: string }
