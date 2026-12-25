/** 视频读取步骤只记录文件名、采样参数和结果概况，媒体正文仅供模型续接。 */
import { TOOL_CATEGORY_HEADS, type ToolOutcomeWire, VERB_KINDS } from '@qywork/core'
import type { ProviderEvent } from '../types.ts'

type Item = Record<string, unknown>

function time(seconds: number): string {
  const ms = Math.round(seconds * 1000)
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const rest = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  const fraction =
    ms % 1000
      ? `.${String(ms % 1000)
          .padStart(3, '0')
          .replace(/0+$/, '')}`
      : ''
  return `${minutes}:${rest}${fraction}`
}

export function videoReadStart(
  path: string,
  call: Item,
  id: string,
  index: number,
): Extract<ProviderEvent, { type: 'client_tool_started' }> {
  const file = path.split(/[\\/]/).at(-1)!
  const metadata = call.type === 'video_metadata_call'
  const modes = Array.isArray(call.modalities) ? call.modalities : []
  const frames = modes.includes('frames')
  const audio = modes.includes('audio')
  const mode = metadata
    ? '视频信息'
    : frames && audio
      ? '视频画面及音频'
      : frames
        ? '视频画面'
        : audio
          ? '视频音频'
          : '视频片段'
  const args: Item = { 文件: file, 内容: mode }
  let range = ''
  if (!metadata) {
    const start = call.start_seconds as number
    const end = call.end_seconds as number
    if (Number.isFinite(start) && Number.isFinite(end)) {
      range = ` ${time(start)}–${time(end)}`
      args.开始秒数 = start
      args.结束秒数 = end
    }
    const options = call.frames as Item | undefined
    if (frames && Number.isFinite(options?.fps)) args.帧率 = options?.fps
    if (frames) {
      for (const [key, label] of [
        ['crop', '裁剪'],
        ['size', '尺寸'],
      ] as const) {
        const box = options?.[key] as Item | undefined
        if (!box) continue
        const fields = key === 'crop' ? ['x', 'y', 'width', 'height'] : ['width', 'height']
        if (fields.every((k) => Number.isSafeInteger(box[k])))
          args[label] = fields.map((k) => box[k]).join(' × ')
      }
    }
    if (Number.isFinite(call.compression)) args.压缩参数 = call.compression
  }
  return {
    type: 'client_tool_started',
    index,
    call: { id, name: 'video_read', arguments: args },
    action: {
      providerManaged: true,
      kind: VERB_KINDS.读取,
      head: TOOL_CATEGORY_HEADS.files,
      verb: '读取',
      object: `${mode} ${file}${range}`,
      target: null,
    },
  }
}

export function videoReadOutcome(read: boolean, result: Item | string): ToolOutcomeWire {
  if (typeof result === 'string') return { status: 'failure', executed: true, message: result }
  const values: string[] = []
  if (read) {
    if (Array.isArray(result.frames) && result.frames.length)
      values.push(`${result.frames.length} 帧画面`)
    if (result.audio) values.push('已提取音频')
  } else {
    if (Number.isFinite(result.duration_seconds)) values.push(`时长 ${result.duration_seconds} 秒`)
    if (Number.isFinite(result.width) && Number.isFinite(result.height))
      values.push(`${result.width} × ${result.height}`)
    if (Number.isFinite(result.source_fps)) values.push(`${result.source_fps} 帧/秒`)
    if (typeof result.has_audio === 'boolean') values.push(result.has_audio ? '有音频' : '无音频')
  }
  return { status: 'success', executed: true, message: values.join('，') || '已读取视频信息' }
}
