/** 画布视频解码由执行宿主提供；文件授权、画布写入与回执由工具处理。 */
import { constants } from 'node:fs'
import { copyFile, mkdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { definePort, globalScopeRoot, type ToolContext, type ToolOutcome } from '@qywork/agent'
import { imageSizeOf } from '@qywork/core'
import { treeFs } from '../files/tree-fs.ts'
import { grabVideoFrame, type VideoFrame } from '../office-worker.ts'

export interface VideoDecoderPort {
  /** abs 是经项目权限校验的路径，授权目录标识不能直接交给系统解码器。 */
  capture(
    ctx: ToolContext,
    abs: string,
    shown: string,
    at: number,
  ): Promise<VideoFrame | ToolOutcome>
}

export const VideoDecoderPort = definePort<VideoDecoderPort>('video-decoder')
export const TimelineExportPort = definePort<{ available(): Promise<boolean> }>('timeline-export')

/** 桌面复用本机探测到的解释器和沙箱内的视频解码动作。 */
export function desktopVideoDecoder(worker: { python: string; worker: string }): VideoDecoderPort {
  return { capture: (ctx, abs, shown, at) => grabVideoFrame(ctx, worker, abs, shown, at) }
}

/** 宿主只接受交接目录内的随机文件名，普通项目文件也必须先交接。 */
async function videoInput(abs: string, files: AsyncDisposableStack) {
  if (treeFs.owns(abs)) {
    const info = await treeFs.stat(abs)
    return basename(await treeFs.stage(abs, files, 0, undefined, info))
  }
  const dir = join(globalScopeRoot(), 'tree-transfer')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const name = crypto.randomUUID()
  const local = join(dir, name)
  await copyFile(abs, local, constants.COPYFILE_EXCL)
  files.defer(() => unlink(local))
  return name
}

function videoRequest(socket: string, body: object, signal: AbortSignal) {
  return fetch('http://host/video', {
    unix: socket,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  })
}

async function available(op: 'probe' | 'timeline') {
  const socket = process.env.QYWORK_HOST_SOCKET
  if (process.platform !== 'android' || !socket) return undefined
  const response = await videoRequest(socket, { op }, AbortSignal.timeout(5000)).catch(() => null)
  const expected = op === 'probe' ? 'frame' : 'timeline'
  return response?.ok && (await response.text().catch(() => '')) === expected ? socket : undefined
}

/** 编码能力来自本机应用中实际承载画布的页面，与系统视频解码器分别探测。 */
export async function androidTimelineAvailable(): Promise<boolean> {
  return !!(await available('timeline'))
}

/** 只有本机进程通过宿主探测并且系统确有视频解码器时提供取帧。 */
export async function androidVideoDecoder(): Promise<VideoDecoderPort | undefined> {
  const socket = await available('probe')
  if (!socket) return undefined
  return {
    async capture(ctx, abs, shown, at) {
      await using files = new AsyncDisposableStack()
      ctx.signal.throwIfAborted()
      const file = await videoInput(abs, files)
      ctx.signal.throwIfAborted()
      const response = await videoRequest(socket, { op: 'frame', file, at }, ctx.signal)
      if (!response.ok) throw new Error(`${shown}：本机无法解码该视频`)
      const data = await response.arrayBuffer()
      ctx.signal.throwIfAborted()
      // 前两个大端双精度数为实际帧时间和总时长（秒），后续为原尺寸 PNG。
      if (data.byteLength < 40) throw new Error(`${shown}：视频解码结果不完整`)
      const view = new DataView(data)
      const time = view.getFloat64(0)
      const duration = view.getFloat64(8)
      const png = new Uint8Array(data, 16)
      const size = imageSizeOf(png)
      if (
        !size ||
        !size.width ||
        !size.height ||
        !(time >= 0 && time <= duration) ||
        !(duration > 0 && Number.isFinite(duration))
      ) {
        throw new Error(`${shown}：视频解码结果无效`)
      }
      return { png, time, duration, ...size }
    },
  }
}
