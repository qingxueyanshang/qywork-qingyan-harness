import { MediaError, registerMediaProtocol } from '@qywork/ai'
import type { MediaParamSpec } from '@qywork/core'
import { installedSpeech, synthesize } from './engine.ts'

const languages = {
  Auto: '自动识别',
  Chinese: '中文',
  English: '英语',
  Japanese: '日语',
  Korean: '韩语',
  German: '德语',
  French: '法语',
  Russian: '俄语',
  Portuguese: '葡萄牙语',
  Spanish: '西班牙语',
  Italian: '意大利语',
}

const params: MediaParamSpec[] = [
  {
    name: 'mode',
    label: '模式',
    type: 'enum',
    values: ['design', 'clone'],
    valueLabels: { design: '音色设计', clone: '声音克隆' },
    default: 'design',
    description:
      'design 根据文字描述设计音色，不传录音；clone 须通过 audios 提供一段有权使用的录音',
  },
  {
    name: 'language',
    label: '语言',
    type: 'enum',
    values: Object.keys(languages),
    valueLabels: languages,
    default: 'Auto',
    description: '朗读语言，Auto 自动识别',
  },
  {
    name: 'instruct',
    label: '音色描述',
    type: 'string',
    description: '仅 design：描述声音、情绪及说话风格，不写入朗读文本',
    rules: [{ when: { params: { mode: ['clone'] } }, available: false }],
  },
  {
    name: 'ref_text',
    label: '参考文本',
    type: 'string',
    description: '仅 clone：与录音对应的原文；省略时只提取音色',
    rules: [{ when: { params: { mode: ['design'] } }, available: false }],
  },
  {
    name: 'speed',
    label: '语速',
    type: 'number',
    min: 0.5,
    max: 2,
    default: 1,
    description: '合成后调整语速，1 为原速',
  },
  {
    name: 'volume',
    label: '音量（倍）',
    type: 'number',
    min: 0,
    max: 2,
    default: 1,
    description: '合成后调整音量，1 为原音量',
  },
  {
    name: 'pitch',
    label: '音高',
    type: 'number',
    min: 0.5,
    max: 2,
    default: 1,
    description: '合成后调整音高，1 为原音高',
  },
  {
    name: 'seed',
    label: '随机种子',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 2147483647,
    description: '固定采样种子，省略时随机',
  },
  {
    name: 'temperature',
    label: '采样温度',
    advanced: true,
    type: 'number',
    min: 0.1,
    max: 2,
    default: 0.9,
    description: '数值越高随机性越强',
  },
  {
    name: 'top_k',
    label: 'Top-K',
    advanced: true,
    type: 'integer',
    min: 0,
    default: 50,
    description: '候选数量，0 关闭此项筛选',
  },
  {
    name: 'top_p',
    label: 'Top-P',
    advanced: true,
    type: 'number',
    min: 0.01,
    max: 1,
    default: 1,
    description: '候选累计概率上限',
  },
  {
    name: 'repetition_penalty',
    label: '重复惩罚',
    advanced: true,
    type: 'number',
    min: 0.01,
    default: 1.05,
    description: '高于 1 时抑制重复',
  },
  {
    name: 'max_new_tokens',
    label: '最大生成长度',
    advanced: true,
    type: 'integer',
    min: 1,
    default: 8192,
    description: '生成的最大音频 token 数，不是时长',
  },
]

/** 只由执行端运行环境提供，不登记为可配置的网络接口。 */
const kind = registerMediaProtocol({
  kind: 'environment_speech',
  output: 'audio',
  meter: {},
  defaults: {
    vendor: '千问',
    operations: ['speech'],
    catalogued: true,
    params,
    inputs: {
      maxImages: 0,
      maxVideos: 0,
      maxAudios: 1,
      transport: 'json',
      combinations: [
        { roles: [], params: { mode: 'design' } },
        { roles: ['audio'], params: { mode: 'clone' } },
      ],
    },
  },
  adapter: (profile, spec) => ({
    kind: profile.kind,
    spec,
    async run(req, opts) {
      const device = installedSpeech()
      if (!device || profile.model !== speechModel.model) throw new MediaError('语音合成环境不可用')
      if (opts.resumeTaskId) throw new MediaError('语音合成没有远端任务')
      try {
        const bytes = await synthesize(
          device,
          req.prompt,
          req.params,
          req.inputs[0]?.bytes,
          opts.signal,
        )
        return {
          files: [{ bytes, mime: 'audio/wav' }],
          usage: { characters: Array.from(req.prompt).length },
        }
      } catch (error) {
        opts.signal.throwIfAborted()
        throw new MediaError(error instanceof Error ? error.message : String(error))
      }
    },
  }),
})

export const speechModel = {
  provider: '@environment',
  model: 'qwen3-tts-12hz-1.7b',
  displayName: 'Qwen3-TTS',
  output: 'audio',
  kind,
  onDevice: true,
} as const
