/**
 * PixVerse 开放平台 V7（2026-12-16 核对 docs.platform.pixverse.ai 的 V7 文生视频、图生视频、参考生视频与该平台价格页）。
 *
 * 提交 `POST /openapi/v2/video/{text,img,fusion}/generate`，查询 `GET /openapi/v2/video/result/{video_id}`。
 * 本机素材先上传：图像 `POST /openapi/v2/image/upload`，视频与音频 `POST /openapi/v2/media/upload`，取返回的素材编号。
 * 参考素材的 `ref_name` 依次为 `image_1`、`video_1`、`audio_1`，提示词以 `@ref_name` 指代（目录的 `mention` 与此一致）。
 * 图生视频沿用输入图片的比例，不发送画幅。V7 不支持首尾帧、多段转场与视频延长；参考音频需同时提供参考图或参考视频。
 */
import type { MediaParamSpec, MentionStyle } from '@qywork/core'
import type { MediaModelSpec, MediaPrice } from './catalog.ts'

const OPERATIONS: MediaModelSpec['operations'] = [
  'text_to_video',
  'image_to_video',
  'reference_to_video',
  'video_to_video',
]

const RATIOS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'] as const

/**
 * 平台价格页 V7 表：每输出秒的积分数，按输出分辨率。参考图与参考音频不另计费；
 * 有参考视频时计费秒数为输入视频实际时长之和向上取整一次后加输出秒数。
 * 价格页给出 225 积分 = 1 美元，目录以美元表示金额。
 */
const CREDITS_PER_SECOND: Readonly<Record<string, number>> = {
  '480p': 8,
  '720p': 16,
  '1080p': 32,
  '2k': 60,
}
const CREDITS_PER_USD = 225

const pixversePrice: MediaPrice = {
  currency: 'USD',
  schedule: {
    unit: 'second',
    items: Object.entries(CREDITS_PER_SECOND).map(([label, credits]) => ({
      label,
      rate: Math.round((credits / CREDITS_PER_USD) * 1e6) / 1e6,
    })),
  },
  cost(u) {
    const credits = u.resolution === undefined ? undefined : CREDITS_PER_SECOND[u.resolution]
    if (u.seconds === undefined || credits === undefined) return null
    return ((u.seconds + (u.inputSeconds ?? 0)) * credits) / CREDITS_PER_USD
  },
  // 有参考视频时计费秒数含输入视频时长，发送前不估算。
  usageOf(p, inputs) {
    const seconds = Number(p.duration)
    if (inputs.videos > 0 || !(seconds > 0) || typeof p.quality !== 'string') return null
    return { seconds, resolution: p.quality }
  },
}

const pixverseParams: readonly MediaParamSpec[] = [
  {
    name: 'quality',
    label: '分辨率',
    type: 'enum',
    values: ['480p', '720p', '1080p', '2k'],
    default: '720p',
    description: '输出分辨率；2k 使用小写',
  },
  {
    name: 'duration',
    label: '时长',
    type: 'integer',
    min: 3,
    max: 60,
    default: 5,
    description: '输出时长（秒），3 到 60',
  },
  {
    name: 'aspect_ratio',
    label: '宽高比',
    type: 'enum',
    values: [...RATIOS, 'auto'],
    valueLabels: { auto: '自动' },
    default: '16:9',
    operations: ['text_to_video', 'reference_to_video', 'video_to_video'],
    description: '画幅；auto 仅在带参考素材时可用，图生视频沿用输入图片的比例',
    rules: [
      { when: { operations: ['text_to_video'] }, values: RATIOS },
      { when: { operations: ['reference_to_video', 'video_to_video'] }, default: 'auto' },
    ],
  },
  {
    name: 'generate_audio_switch',
    label: '声音',
    type: 'boolean',
    default: false,
    description: '生成与画面匹配的声音',
  },
  {
    name: 'seed',
    label: '随机种子',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 2_147_483_647,
    default: 0,
    description: '随机种子；0 表示随机',
  },
]

const PIXVERSE_MENTION: MentionStyle = {
  image: '@image_{n}',
  video: '@video_{n}',
  audio: '@audio_{n}',
}

export const PIXVERSE_VIDEO_DEFAULT: Omit<MediaModelSpec, 'id' | 'displayName'> = {
  vendor: null,
  kind: 'pixverse_videos',
  operations: OPERATIONS,
  inputs: {
    maxImages: 30,
    maxVideos: 5,
    maxAudios: 5,
    audioRequiresVisual: true,
    transport: 'json',
    imageMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxImageBytes: 20 * 1024 * 1024,
  },
  params: pixverseParams,
  catalogued: false,
}

/** `apiModel` 是接口 `model` 字段的取值；目录 id 加厂商前缀，避免与第三方接口的通用短名称混用。 */
export const PIXVERSE_VIDEO_MODELS: readonly MediaModelSpec[] = [
  {
    ...PIXVERSE_VIDEO_DEFAULT,
    id: 'pixverse-v7',
    displayName: 'PixVerse V7',
    vendor: 'PixVerse',
    params: pixverseParams,
    price: pixversePrice,
    mention: PIXVERSE_MENTION,
    catalogued: true,
    apiModel: 'v7',
  },
]
