import { closeSync, openSync, readSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { audioMetaOf, videoMetaOf } from '@qywork/agent'
import { estimateAudio, estimateImage, estimateVideo, type TokenDensity } from '@qywork/ai'
import {
  type Attachment,
  type ImageSize,
  imageSizeOf,
  isInlineImage,
  isInlineVideo,
  mimeOf,
} from '@qywork/core'
import { shrunkSize, treeFs } from '@qywork/tools'
import { treeAttachmentMeta } from './session/attachments.ts'

export { todoListText } from './prompt.ts'

/** JPEG 的尺寸位于第一个 SOF 段，其前可能有带缩略图的 EXIF（上限 64 KB），读取该长度即足够。 */
const IMAGE_HEAD_BYTES = 256 * 1024

/** 文件头中的像素宽高。文件不存在时返回 undefined：发送时跳过该附件，只留一行说明。 */
function attachmentSize(abs: string): ImageSize | null | undefined {
  let fd: number
  try {
    fd = openSync(abs, 'r')
  } catch {
    return undefined
  }
  try {
    const head = new Uint8Array(IMAGE_HEAD_BYTES)
    return imageSizeOf(head.subarray(0, readSync(fd, head, 0, head.length, 0)))
  } finally {
    closeSync(fd)
  }
}

/**
 * 附件中的媒体按发送时的形态估算，与请求侧（`estimateContent`）相同：图片读取文件头，长边超过上限时按发送前的缩放
 * （`shrunkSize`）换算，无法读取尺寸时按尺寸未知计；视频按时长与画面尺寸计（`estimateVideo`）。
 * 其他文件只以路径写入正文，不计入；文件已不存在时不计入。
 */
export function attachmentMediaTokens(
  workspaceRoot: string,
  files: readonly Attachment[],
  density: TokenDensity,
): number {
  let total = 0
  for (const a of files) {
    const abs = isAbsolute(a.path) ? resolve(a.path) : resolve(workspaceRoot, a.path)
    if (treeFs.owns(abs)) {
      const meta = treeAttachmentMeta(abs)
      if (isInlineVideo(a.path)) total += estimateVideo(meta?.video ?? null, density)
      else if (density.audio && mimeOf(a.path).startsWith('audio/'))
        total += estimateAudio(meta?.audio ?? null, mimeOf(a.path), density)
      else if (isInlineImage(a.path)) total += estimateImage(meta?.image ?? null, density)
      continue
    }
    if (isInlineVideo(a.path)) {
      total += estimateVideo(videoMetaOf(abs), density)
      continue
    }
    if (density.audio && mimeOf(a.path).startsWith('audio/')) {
      total += estimateAudio(audioMetaOf(abs), mimeOf(a.path), density)
      continue
    }
    if (!isInlineImage(a.path)) continue
    const size = attachmentSize(abs)
    if (size === undefined) continue
    total += estimateImage(size && shrunkSize(size), density)
  }
  return total
}
