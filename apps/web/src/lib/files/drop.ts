/** 系统拖放由桌面外壳授权。项目树路径和服务端返回的路径都不进入此接口。 */
import { baseNameOf, mimeOf } from '@qywork/core'
import { tauriInvoke } from '../store/shell.ts'

/** 在本次拖放事件内取得文件句柄；轮到该文件上传时才逐段读取。 */
export function openDrop(path: string, signal?: AbortSignal) {
  const name = baseNameOf(path)
  const opened = tauriInvoke<[number, number]>('open_dropped_file', { path }).catch(
    (error: unknown) => ({ error }),
  )
  return async (): Promise<File> => {
    const result = await opened
    if ('error' in result) throw result.error
    const [rid, size] = result
    try {
      const parts: Blob[] = []
      let received = 0
      while (received < size) {
        signal?.throwIfAborted()
        const bytes = await tauriInvoke<ArrayBuffer>('read_dropped_file', { rid })
        received += bytes.byteLength
        if (!bytes.byteLength || received > size) throw new Error('读取期间文件大小发生变化')
        // 分段交给浏览器的 Blob 存储，不将整份文件展开为数字数组或字符串。
        parts.push(new Blob([bytes]))
      }
      return new File(parts, name, { type: mimeOf(name) })
    } finally {
      await tauriInvoke('plugin:resources|close', { rid })
    }
  }
}
