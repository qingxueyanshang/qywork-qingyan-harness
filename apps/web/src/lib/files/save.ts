/** 控制端保存原件。选择器只接收文件名，不接收执行端的路径、令牌或下载地址。 */
import { baseNameOf } from '@qywork/core'
import { ApiError, rawFilePath } from '../client.ts'
import { client } from '../store/client.ts'
import { isRemoteWorkspace, switchingDevice } from '../store/devices.ts'
import { isDesktopShell, tauriInvoke } from '../store/shell.ts'
import { workspace } from '../store/ui.ts'

interface Source {
  name: string
  path: string
  size: number
}

export const canSaveHere = () => !isDesktopShell() || isRemoteWorkspace()

/** 必须在点击事件内打开系统选择器。null 表示用户取消，undefined 表示浏览器只支持原生下载。 */
async function destination(name: string): Promise<WritableStream<Uint8Array> | null | undefined> {
  if (isDesktopShell()) {
    const rid = await tauriInvoke<number | null>('begin_file_save', { fileName: name })
    if (rid === null) return null
    let size = 0
    const discard = () => tauriInvoke<void>('plugin:resources|close', { rid })
    return new WritableStream<Uint8Array>({
      async write(chunk) {
        const packet = new Uint8Array(chunk.byteLength + 4)
        new DataView(packet.buffer).setUint32(0, rid, true)
        packet.set(chunk, 4)
        try {
          await tauriInvoke('write_file_chunk', packet)
          size += chunk.byteLength
        } catch (error) {
          await discard()
          throw error
        }
      },
      close: () => tauriInvoke<void>('finish_file_save', { rid, size }),
      abort: discard,
    })
  }
  const browser = window as Window & {
    __QYWORK_SAVE_FILE__?: (name: string) => Promise<WritableStream<Uint8Array> | null>
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
  }
  if (browser.__QYWORK_SAVE_FILE__) return browser.__QYWORK_SAVE_FILE__(name)
  if (!browser.showSaveFilePicker) return undefined
  try {
    const handle = await browser.showSaveFilePicker({ suggestedName: name })
    return await handle.createWritable()
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null
    throw error
  }
}

/** 隧道移除 Content-Length，提交前以选择时的文件记录核对接收长度。 */
async function save(name: string, path: string, expected: number | undefined) {
  const controller = new AbortController()
  let output: WritableStream<Uint8Array> | null | undefined
  const cancel = () => controller.abort()
  window.addEventListener('pagehide', cancel)
  try {
    output = await destination(name)
    if (output === null) return
    if (controller.signal.aborted) return await output?.abort()
    if (switchingDevice()) throw new Error('正在切换设备')
    const response = await client.raw(path, {
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok)
      throw new ApiError(response.status, path, await response.text().catch(() => ''))
    if (!response.body) throw new Error('未收到文件内容')
    const size = expected ?? Number(response.headers.get('x-attachment-size'))
    let received = 0
    const stream = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, writer) {
          received += chunk.byteLength
          if (received > size) throw new Error('文件大小已变化')
          writer.enqueue(chunk)
        },
        flush() {
          if (received !== size) throw new Error('下载的文件大小不符')
        },
      }),
    )
    if (output) {
      await stream.pipeTo(output, { signal: controller.signal })
      return
    }
    const blob = await new Response(stream).blob()
    controller.signal.throwIfAborted()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  } catch (error) {
    await output?.abort().catch(() => {})
    throw error
  } finally {
    window.removeEventListener('pagehide', cancel)
  }
}

export async function saveAttachment(file: Source, conversation: string | null) {
  const ws = workspace()?.id
  if (!ws || !conversation || switchingDevice()) return
  const query = new URLSearchParams({ ws, conversation, path: file.path, download: '1' })
  // 桌面路径引用未记录长度，上传文件的长度均来自服务端回执。
  await save(baseNameOf(file.name), `/api/attachments/raw?${query}`, file.size || undefined)
}

export async function saveProduct(file: Source & { mtime: number }) {
  const ws = workspace()?.id
  if (!ws || switchingDevice()) return
  const path = `${rawFilePath(file.path, file.mtime)}&ws=${encodeURIComponent(ws)}&download=1`
  await save(baseNameOf(file.name), path, file.size)
}
