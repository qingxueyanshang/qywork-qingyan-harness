import { definePort } from '@qywork/agent/loop'

export { dominantEol, fromLf } from '../eol.ts'
export { redactByShape } from '../secrets.ts'
export { applyEdits } from './edits.ts'

/**
 * 会话核对过的文件版本，供整份覆盖、全部替换与 Office 写入校验。
 * 服务端为每条消息新建 Session，版本记录由装配方按会话保存。未注入时仅在当前 run 内有效。
 */
export interface FileReadPort {
  /** 读取过时返回读取时的内容哈希，否则返回 null。 */
  seen(path: string): string | null
  /** 记录读取、新建或从已核对版本写入后的内容哈希。 */
  mark(path: string, hash: string): void
}

export const FileReadPort = definePort<FileReadPort>('reads')
