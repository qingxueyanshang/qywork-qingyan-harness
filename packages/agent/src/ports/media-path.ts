import type { Stats } from 'node:fs'
import { definePort } from './key.ts'

/** 使用当前会话的权限核对原路径。仅在发送时为无磁盘路径的来源申请本次请求持有的文件。 */
export type MediaPathPort = (
  path: string,
  files?: AsyncDisposableStack,
  version?: string,
) => Promise<string | { local: string } | null>
export const MediaPathPort = definePort<MediaPathPort>('media-path')

/** 在不复制媒体正文的前提下，核对工具记录所指的文件是否仍为读取时的版本。 */
export function mediaFileVersion(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
}
