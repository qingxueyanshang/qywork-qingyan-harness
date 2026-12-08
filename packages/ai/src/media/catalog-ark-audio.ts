/** 火山方舟同步音频生成。音频卡仅提供文本与参考音频，不声明图片、视频或分轨任务。 */
import type { MediaModelSpec } from './catalog.ts'

export const ARK_AUDIO_DEFAULT: Omit<MediaModelSpec, 'id' | 'displayName'> = {
  vendor: null,
  kind: 'ark_audio',
  operations: ['speech'],
  inputs: { maxImages: 0, maxVideos: 0, transport: 'json' },
  params: [],
  catalogued: false,
}

export const SEED_AUDIO: MediaModelSpec = {
  ...ARK_AUDIO_DEFAULT,
  id: 'doubao-seed-audio-1-5-261128',
  displayName: 'Seed Audio 1.5',
  vendor: '火山引擎',
  catalogued: true,
  maxPromptLength: 10000,
  mention: { audio: '@音频{n}' },
  inputs: {
    maxImages: 0,
    maxVideos: 0,
    maxAudios: 6,
    audioMimeTypes: ['audio/wav', 'audio/mpeg'],
    maxAudioBytes: 15 * 1024 * 1024,
    transport: 'json',
    combinations: [{ roles: [] }, { roles: ['audio'] }],
  },
  params: [
    {
      name: 'output_format',
      label: '格式',
      type: 'enum',
      values: ['wav', 'mp3', 'ogg_opus'],
      default: 'wav',
      description: '输出音频格式',
    },
    {
      name: 'sample_rate',
      label: '采样率',
      type: 'enum',
      values: [8000, 16000, 24000, 32000, 44100, 48000],
      default: 44100,
      rules: [
        { when: { params: { output_format: ['ogg_opus'] } }, values: [48000], default: 48000 },
      ],
      description: '输出采样率（Hz）；ogg_opus 仅支持 48000',
    },
    {
      name: 'speech_rate',
      label: '语速',
      type: 'integer',
      min: -50,
      max: 100,
      default: 0,
      description: '调整语速，0 表示不调整，-50 约为半速，100 约为两倍速',
    },
    {
      name: 'loudness_rate',
      label: '音量',
      type: 'integer',
      min: -50,
      max: 100,
      default: 0,
      description: '调整音量，0 表示不调整，-50 约为原音量的一半，100 约为原音量的两倍',
    },
    {
      name: 'pitch_rate',
      label: '音调',
      type: 'integer',
      min: -12,
      max: 12,
      default: 0,
      description: '数值越大音调越高，0 表示不调整',
    },
    {
      name: 'watermark',
      label: '水印',
      type: 'boolean',
      default: false,
      description: '在生成音频末尾添加节奏标识',
    },
  ],
  price: {
    currency: 'CNY',
    schedule: { unit: 'minute', items: [{ rate: 1 }] },
    usageCap: () => ({ seconds: 360 }),
    cost: (u) => (u.seconds === undefined ? null : u.seconds / 60),
  },
}
