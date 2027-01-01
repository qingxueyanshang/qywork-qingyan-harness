import type { ImageSize } from '../image-size.ts'

/** 拒绝通知会发往后续模型，只使用本地文案，不引用接口返回的请求内容。 */
export const MEDIA_REJECTION_NOTICE = {
  imagesRejected: '含图请求被拒，本轮不再发图，下一轮可重新读取。',
  videosRejected:
    '接口拒绝视频输入。仅在该轮剩余请求中改用 read_file 按时间抽帧，下一轮可重新读取视频。',
  audioRejected:
    '接口拒绝音频输入。仅在该轮剩余请求中停止发送音频，可在本地转写或请用户提供文字稿，下一轮可重新读取音频。',
} as const

/** 账本中的工具图像引用。字节数按解码后的原图计算；文件头无法识别时尺寸为 null。 */
export interface StoredToolImage {
  resourceId: string
  /** 观察时写入的正文摘要；旧记录缺省，不据此判断两张图相同。 */
  contentHash?: string
  mime: string
  bytes: number
  /** 迁移 72 补齐前缺省，按尺寸未知处理。 */
  size?: ImageSize | null
}

/** 共享宿主接受第三方工具的非标准填充；独立宿主的图像按标准 Base64 解码。 */
export function decodeImageBytes(data: string): Uint8Array {
  return typeof Buffer === 'undefined' ? Uint8Array.fromBase64(data) : Buffer.from(data, 'base64')
}

export function isStoredToolImage(entry: unknown): entry is StoredToolImage {
  return (
    !!entry &&
    typeof entry === 'object' &&
    typeof (entry as { resourceId?: unknown }).resourceId === 'string' &&
    typeof (entry as { mime?: unknown }).mime === 'string' &&
    typeof (entry as { bytes?: unknown }).bytes === 'number' &&
    !('data' in entry)
  )
}
