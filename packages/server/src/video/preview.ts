/** 远程画布的静态视频预览：复用本机取帧环境，不让手机为每张卡片启动一个视频解码器。 */
import { randomUUID } from 'node:crypto'
import { type OfficePort, previewVideoFrame, releaseMediaRun } from '@qywork/tools'

// 多个页面共用上限，避免快速平移或切换画布时叠加解码进程。
let active = 0
const waiting: (() => void)[] = []

export async function videoPreview(
  port: OfficePort | undefined,
  workspaceRoot: string,
  abs: string,
  at: number,
  width: number,
  signal: AbortSignal,
) {
  if (!port?.videoDecoder) return null
  if (active < 2) active++
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    if (signal.aborted || !port.enabled()) return null
    const scope = {
      workspaceRoot,
      conversationId: 'media-frames',
      runId: randomUUID(),
      readOnlyRoots: [abs],
      denyNetwork: true,
      signal,
    }
    try {
      return await previewVideoFrame(scope, port, abs, at, width)
    } finally {
      await releaseMediaRun(scope)
    }
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
}
