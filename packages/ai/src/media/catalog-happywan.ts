/** HappyWan 标准版与优速版共用百炼异步视频协议；价格为北京地域人民币原价。 */
import type { MediaInputRole, MediaParamSpec } from '@qywork/core'
import type { MediaModelSpec, MediaPrice } from './catalog.ts'

const PARAMS: readonly MediaParamSpec[] = [
  {
    name: 'reference_task_type',
    label: '任务类型',
    type: 'enum',
    values: ['auto', 'reference', 'edit', 'extend'],
    valueLabels: { auto: '自动', reference: '参考生成', edit: '编辑', extend: '延长' },
    default: 'auto',
    rules: [
      {
        when: { operations: ['text_to_video', 'image_to_video', 'first_last_frame'] },
        values: ['auto'],
      },
      { when: { operations: ['reference_to_video'] }, values: ['auto', 'reference'] },
    ],
    description: '编辑需要参考视频；显式选择延长时只能输入视频',
  },
  {
    name: 'ratio',
    label: '宽高比',
    type: 'enum',
    values: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    default: 'adaptive',
    rules: [
      { when: { params: { reference_task_type: ['edit', 'extend'] } }, values: ['adaptive'] },
    ],
    description: 'adaptive 按素材与提示词确定画幅；编辑和延长只能取 adaptive',
  },
  {
    name: 'duration',
    label: '时长',
    type: 'integer',
    min: 2,
    max: 45,
    auto: -1,
    default: -1,
    rules: [{ when: { params: { reference_task_type: ['edit'] } }, values: [-1] }],
    description: '时长（秒），2 到 45；-1 由模型决定；编辑只能取 -1',
  },
  {
    name: 'resolution',
    label: '分辨率',
    type: 'enum',
    values: ['1080P', '720P', '480P'],
    default: '1080P',
    description: '输出分辨率',
  },
  { name: 'audio', label: '声音', type: 'boolean', default: true, description: '是否生成声音' },
  {
    name: 'return_last_frame',
    label: '返回尾帧',
    type: 'boolean',
    default: false,
    advanced: true,
    description: '同时返回 JPEG 尾帧图像',
  },
  {
    name: 'output_format',
    label: '视频格式',
    type: 'enum',
    values: ['mp4', 'mov'],
    default: 'mp4',
    advanced: true,
    description: '输出视频的文件格式',
  },
  {
    name: 'watermark',
    label: '水印',
    type: 'boolean',
    default: false,
    advanced: true,
    description: '添加水印',
  },
]

const MIXED_VIDEO: readonly MediaInputRole[][] = [
  ['video', 'reference'],
  ['video', 'audio'],
  ['video', 'reference', 'audio'],
]
const INPUTS: MediaModelSpec['inputs'] = {
  transport: 'json',
  maxImages: 50,
  maxVideos: 10,
  maxAudios: 10,
  lastFrameAlone: true,
  audioMimeTypes: ['audio/wav', 'audio/mpeg'],
  maxAudioBytes: 15 * 1024 * 1024,
  combinations: [
    { roles: [] },
    { roles: ['first_frame'] },
    { roles: ['last_frame'] },
    { roles: ['first_frame', 'last_frame'] },
    { roles: ['reference'] },
    { roles: ['audio'] },
    { roles: ['reference', 'audio'] },
    { roles: ['video'] },
    ...MIXED_VIDEO.flatMap((roles) =>
      ['auto', 'reference', 'edit'].map((type) => ({
        roles,
        params: { reference_task_type: type },
      })),
    ),
  ],
}

/** 每档分别列出输入与输出秒价。百炼的 duration 已含输入时长，不能再叠加输入秒数。 */
function price(rates: Readonly<Record<string, readonly [number, number]>>): MediaPrice {
  const same = Object.values(rates).every(([input, output]) => input === output)
  return {
    currency: 'CNY',
    schedule: {
      unit: 'second',
      items: same
        ? Object.entries(rates).map(([label, [, output]]) => ({ label, rate: output }))
        : [
            ...Object.entries(rates).map(([label, [, output]]) => ({ label, rate: output })),
            ...Object.entries(rates).map(([label, [input]]) => ({
              label: `参考视频 ${label}`,
              rate: input,
            })),
          ],
    },
    usageCap(p, inputs) {
      const inputSeconds = inputs.videos ? 45 : 0
      const seconds = typeof p.duration === 'number' && p.duration > 0 ? p.duration : 45
      return {
        seconds: inputSeconds + seconds,
        inputSeconds,
        resolution: String(p.resolution ?? '1080P').toLowerCase(),
      }
    },
    usageOf(p, inputs) {
      if (
        inputs.videos ||
        typeof p.duration !== 'number' ||
        p.duration <= 0 ||
        typeof p.resolution !== 'string'
      )
        return null
      return { seconds: p.duration, inputSeconds: 0, resolution: p.resolution.toLowerCase() }
    },
    cost(u) {
      const ratesForTier = rates[u.resolution ?? '']
      if (!ratesForTier || u.seconds === undefined) return null
      const [input, output] = ratesForTier
      if (input === output) return u.seconds * output
      if (u.inputSeconds === undefined || u.inputSeconds > u.seconds) return null
      return u.inputSeconds * input + (u.seconds - u.inputSeconds) * output
    },
  }
}

const MODELS = [
  ['happywan', 'HappyWan', { '480p': [0.3, 0.3], '720p': [0.6, 0.6], '1080p': [1.2, 1.2] }],
  [
    'happywan-prime',
    'HappyWan Prime',
    { '480p': [0.27, 0.45], '720p': [0.54, 0.9], '1080p': [1.08, 1.8] },
  ],
] as const

export const HAPPYWAN_MODELS: readonly MediaModelSpec[] = MODELS.map(
  ([id, displayName, rates]) => ({
    id,
    displayName,
    vendor: '阿里云',
    kind: 'dashscope_videos',
    catalogued: true,
    operations: [
      'text_to_video',
      'image_to_video',
      'first_last_frame',
      'reference_to_video',
      'video_to_video',
    ],
    inputs: INPUTS,
    maxPromptLength: 25000,
    params: PARAMS,
    mention: { image: '图{n}', video: '视频{n}', audio: '音频{n}' },
    price: price(rates),
  }),
)
