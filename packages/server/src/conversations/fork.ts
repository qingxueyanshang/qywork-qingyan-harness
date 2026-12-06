/** 为会话分支保存主、子会话历史中引用的上传附件；用户选取的源文件仍按原路径引用。 */
import { constants } from 'node:fs'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { type ConversationId, newConversationId, toPosixPath } from '@qywork/core'
import {
  type ContentStore,
  forkConversation,
  listConversationAttachmentPaths,
  listConversationTreeIds,
  type Store,
} from '@qywork/store'
import { attachmentsDirOf } from '../api/attachments.ts'

export async function forkWithAttachments(
  store: Store,
  content: ContentStore,
  sourceId: ConversationId,
  title: string,
  hasRunningMember: (owner: ConversationId) => boolean,
) {
  const ids = new Map<ConversationId, ConversationId>()
  const copied = new Map<string, string>()
  const createdDirs = new Set<string>()
  try {
    // 复制大附件时不占用数据库写锁。最后一次检查与写入在同一事务中，其他进程也不能追加未复制的附件或子会话。
    for (;;) {
      const pending = store.tx(() => {
        const tree = listConversationTreeIds(store, sourceId)
        if (tree.some(hasRunningMember)) return null
        const owners = new Map<string, string>()
        for (const from of tree) {
          if (!ids.has(from)) ids.set(from, newConversationId())
          owners.set(resolve(attachmentsDirOf(from)), attachmentsDirOf(ids.get(from)!))
        }
        const files = new Map<string, string>()
        for (const from of tree) {
          for (const path of listConversationAttachmentPaths(store, from)) {
            if (!isAbsolute(path)) continue
            const key = resolve(path)
            const owner = owners.get(dirname(key))
            if (owner && !copied.has(key)) files.set(key, join(owner, basename(key)))
          }
        }
        return files.size
          ? files
          : forkConversation(store, sourceId, title, {
              conversationIds: ids,
              content,
              mapAttachmentPath: (path) => (isAbsolute(path) && copied.get(resolve(path))) || path,
            })
      })
      if (!(pending instanceof Map)) {
        if (pending) createdDirs.clear()
        return pending
      }
      for (const [path, destination] of pending) {
        const dir = dirname(destination)
        if (!createdDirs.has(dir)) {
          await mkdir(dir)
          createdDirs.add(dir)
        }
        await copyFile(path, destination, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
        copied.set(path, toPosixPath(destination))
      }
    }
  } finally {
    for (const dir of createdDirs) await rm(dir, { recursive: true, force: true })
  }
}
