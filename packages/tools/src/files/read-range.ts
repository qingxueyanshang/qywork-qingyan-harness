/** read_file 只接受一个范围。模型看到的字段组合与执行前核对的组合来自同一份定义。 */
import type { ToolOutcome } from '@qywork/agent'
import { isInlineImage, isInlineVideo, mimeOf } from '@qywork/core'

const fields = {
  line: { type: 'integer', minimum: 1, description: '本地文本定位行，返回该行及附近实现' },
  offset: { type: 'integer', minimum: 1, description: '起始行号（1 起），省略 limit 时读至末尾' },
  limit: { type: 'integer', minimum: 1, description: '最多读取的行数，省略 offset 时从第一行开始' },
  start: { type: 'number', minimum: 0, description: '视频抽帧起点（秒），省略 end 时至结尾' },
  end: {
    type: 'number',
    exclusiveMinimum: 0,
    description: '视频抽帧终点（秒），省略 start 时从开头开始',
  },
  region: {
    type: 'object',
    properties: {
      left: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
      top: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
      width: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
      height: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
    },
    required: ['left', 'top', 'width', 'height'],
    additionalProperties: false,
    description:
      '仅用于图片。left、width 按图宽取比例，top、height 按图高取比例，如右上四分之一为 {"left":0.5,"top":0,"width":0.5,"height":0.5}。长边放大至 1568，至多 4 倍',
  },
}

type Key = keyof typeof fields
function variant(first: Key, optional?: Key) {
  return {
    type: 'object',
    properties: { [first]: fields[first], ...(optional ? { [optional]: fields[optional] } : {}) },
    required: [first],
    additionalProperties: false,
  }
}

export const readRangeSchema = {
  description: '只选一种范围；整图、音频和默认分页不填。',
  anyOf: [
    variant('line'),
    variant('offset', 'limit'),
    variant('limit'),
    variant('region'),
    variant('start', 'end'),
    variant('end'),
  ],
}

function rejected(message: string, example?: Record<string, unknown>): ToolOutcome {
  return {
    status: 'failure',
    executed: false,
    errorKind: 'invalid_tool_arguments',
    message,
    ...(example ? { data: { read_file_args: example } } : {}),
  }
}

/** 只给出可供重新调用的参数，不把有歧义的请求改读为整份文件。 */
function suggest(path: string, input: Record<string, unknown>): ToolOutcome {
  const { line, offset, limit, region } = input
  if (isInlineImage(path)) {
    const box = region as Record<string, unknown> | undefined
    if (box != null && !(box.left === 0 && box.top === 0 && box.width === 1 && box.height === 1)) {
      return rejected('图片局部只填 range.region，不传行号或视频时间。')
    }
    return rejected('读取整图只传 path，不传文本行号或视频时间。', { path })
  }
  if (mimeOf(path).startsWith('audio/')) return rejected('读取音频只传 path。', { path })
  if (isInlineVideo(path)) return rejected('视频抽帧区间只填 range.start 或 range.end。')
  const start = offset ?? line
  if (
    (offset == null || line == null || offset === line) &&
    typeof start === 'number' &&
    Number.isSafeInteger(start) &&
    start > 0 &&
    typeof limit === 'number' &&
    Number.isSafeInteger(limit) &&
    limit > 0
  ) {
    return rejected('指定行数时只传 range.offset 和 range.limit，请按 read_file_args 重试。', {
      path,
      range: { offset: start, limit },
    })
  }
  return rejected('文本定位填 range.line，指定行段填 range.offset、range.limit；只传一种范围。')
}

export function parseReadRange(
  args: Record<string, unknown>,
): { value: Record<string, unknown> } | ToolOutcome {
  const { path, range, ...extra } = args
  if (typeof path !== 'string' || !path.trim()) return rejected('path 须为非空路径。')
  if (Object.keys(extra).length) return suggest(path, extra)
  if (range == null) return { value: {} }
  if (typeof range !== 'object' || Array.isArray(range))
    return rejected('range 须为对象，默认读取时省略。')
  const value = range as Record<string, unknown>
  const keys = Object.keys(value)
  const match = readRangeSchema.anyOf.find(
    (v) =>
      v.required.every((k) => value[k] != null) &&
      keys.every((k) => Object.hasOwn(v.properties, k)),
  )
  if (!match) return suggest(path, value)
  if (
    value.line != null &&
    (typeof value.line !== 'number' || !Number.isSafeInteger(value.line) || value.line < 1)
  )
    return rejected('range.line 须为正整数。')
  if (value.start != null || value.end != null) {
    if (!isInlineVideo(path)) return rejected('range.start 和 range.end 只对视频有效。')
    if (
      Object.values(value).some((v) => v != null && (typeof v !== 'number' || !Number.isFinite(v)))
    )
      return rejected('视频抽帧区间须用秒数表示。')
  }
  if (
    (value.line != null || value.offset != null || value.limit != null) &&
    (isInlineImage(path) || isInlineVideo(path) || mimeOf(path).startsWith('audio/'))
  )
    return suggest(path, value)
  return { value }
}
