import { describe, expect, test } from 'bun:test'
import {
  activeMediaParams,
  type MediaOperation,
  mediaParamValues,
  resolveMediaParam,
} from '@qywork/core'
import { findMediaModel, lookupMediaModel } from './catalog.ts'
import { describeParam, validateMediaCall } from './params.ts'

const active = (
  id: string,
  operation: MediaOperation,
  params: Record<string, unknown>,
  images = 0,
) => activeMediaParams(findMediaModel(id)!.params, operation, params, images)

test('逐项引用由目标型号声明，按类别检查缺漏、越界和重复引用，不把时长当成视频编号', () => {
  const base = lookupMediaModel('demo', 'openai_videos')
  const spec = {
    ...base,
    operations: ['video_to_video' as const],
    mention: { image: '@image{n}', video: '@video{n}', audio: '@audio{n}' },
    inputs: { ...base.inputs, maxImages: 2, maxVideos: 1, maxAudios: 1 },
  }
  const check = (prompt: string, required = true) =>
    validateMediaCall(
      {
        ...spec,
        inputs: {
          ...spec.inputs,
          ...(required ? { requiredMentions: ['image', 'video', 'audio'] as const } : {}),
        },
      },
      'video_to_video',
      {},
      { images: 2, videos: 1, audios: 1 },
      { prompt, inputs: [] },
    )
  expect(check('图二 图三').join()).toContain('@image1、@image2、@video1、@audio1')
  expect(check('图二 图三', false)).toEqual([])
  expect(check('视频10秒，MyImage9，@image1', false)).toEqual([])
  expect(check('@video1 @image2 @image2 @audio1').join()).toContain('@image1')
  expect(check('@video1 @image2 @image1 @audio1 @image2')).toEqual([])
  for (const n of ['@image0', '@image100', '@video2', '@audio2'])
    expect(check(n, false).join()).toContain(n)
  expect(check('@image10 @video1 @image2 @audio1').at(-1)).toContain('@image1')
})

test('同批超出素材总数、格式与文件上限时列出全部问题，首尾帧不计入参考图', () => {
  const original = lookupMediaModel('v', 'openai_videos')
  const spec = {
    ...original,
    inputs: {
      ...original.inputs,
      maxReferences: 1,
      maxImages: 3,
      maxVideos: 3,
      imageMimeTypes: ['image/png'],
      maxVideoBytes: 100,
      framesWithReferences: true,
    },
  }
  const problems = validateMediaCall(
    spec,
    'video_to_video',
    {},
    { images: 1, videos: 1, firstFrames: 1 },
    {
      prompt: '运动',
      inputs: [
        { role: 'first_frame', mime: 'image/jpeg', size: 99 },
        { role: 'reference', mime: 'image/gif', size: 98 },
        { role: 'video', mime: 'video/mp4', size: 101 },
      ],
    },
  ).join()
  expect(problems).toContain('合计最多 1 项，本次提供了 2 项')
  expect(problems).toContain('image/gif')
  expect(problems).not.toContain('image/jpeg')
  expect(problems).toContain('参考视频 1 不得超过')
})

// 第三方接口上的千问图像由百炼图像改为 OpenAI Images 后，画布卡片上保存的尺寸仍是「宽*高」。
test('型号改用另一协议后，保存的尺寸按对照表转换为当前分隔符，不被丢弃', () => {
  const compatible = lookupMediaModel('qwen-image-3.0-pro', 'openai_images').params
  const native = lookupMediaModel('qwen-image-3.0-pro', 'dashscope_images').params
  expect(activeMediaParams(compatible, 'generate', { size: '880*1168', n: 1 })).toEqual({
    size: '880x1168',
    n: 1,
  })
  expect(activeMediaParams(native, 'generate', { size: '1360x768' })).toEqual({ size: '1360*768' })
  expect(activeMediaParams(native, 'generate', { size: '1360*768' })).toEqual({ size: '1360*768' })
  // 对照表中没有的尺寸不转换，仍按不合法的取值省略。
  expect(activeMediaParams(compatible, 'generate', { size: '999*999' })).toEqual({})
})

describe('生成参数按模型和输入模式匹配', () => {
  test('各厂商只显示各自的控制项，共用协议不会引入其不支持的字段', () => {
    const labels = (id: string) =>
      findMediaModel(id)!
        .params.filter((p) => p.label)
        .map((p) => p.name)
    expect(labels('gpt-image-2.5-sunburst')).toContain('quality')
    expect(labels('grok-imagine-image-2.0')).toContain('quality')
    expect(labels('doubao-seedream-5-0-pro-260628')).not.toContain('quality')
    expect(labels('qwen-image-3.0')).toEqual(
      expect.arrayContaining(['negative_prompt', 'seed', 'enable_thinking', 'prompt_extend']),
    )
    expect(labels('wan3.0-video')).toContain('audio')
    expect(labels('doubao-seedance-2-5-260628')).toContain('generate_audio')
    expect(labels('kling/kling-v3-video-generation')).toContain('mode')
    expect(labels('gemini-3.1-flash-image')).toContain('mime_type')
    expect(labels('veo-3.1-generate-preview')).not.toContain('generate_audio')
  })

  test('max 只在支持的模型上通过；未设置质量时不自动补充 max', () => {
    expect(active('gpt-image-2.5-sunburst', 'edit', { quality: 'max' }, 1)).toEqual({
      quality: 'max',
    })
    expect(active('grok-imagine-image-2.0', 'edit', { quality: 'max' }, 1)).toEqual({})
    expect(active('gpt-image-2.5-sunburst', 'generate', {})).toEqual({})
  })

  test('千问的扩写模式和思考随操作自动适配，偏好保持原样', () => {
    const prefs = { prompt_extend_mode: 'agent', enable_thinking: true, seed: 42 }
    expect(active('qwen-image-3.0', 'generate', prefs)).toEqual(prefs)
    expect(active('qwen-image-3.0', 'edit', prefs, 1)).toEqual({ enable_thinking: true, seed: 42 })
    expect(active('qwen-image-3.0', 'generate', { ...prefs, prompt_extend: false })).toEqual({
      seed: 42,
      prompt_extend: false,
    })
    expect(active('qwen-image-3.0', 'generate', prefs)).toEqual(prefs)
  })

  test('万相 Pro 的 4K 在图生图时隐藏且不发送，切回文生图时恢复', () => {
    const model = findMediaModel('wan2.7-image-pro')!
    const prefs = { size: '4K', thinking_mode: true, seed: 99 }
    const size = model.params.find((p) => p.name === 'size')!
    const edit = resolveMediaParam(size, 'edit', mediaParamValues(model.params, prefs), 1)
    expect(edit.shapes?.some((s) => s.tier === '4K')).toBe(false)
    expect(active(model.id, 'edit', prefs, 1)).toEqual({ seed: 99 })
    expect(active(model.id, 'generate', prefs)).toEqual(prefs)
    expect(active(model.id, 'edit', { size: '4096*4096' }, 1)).toEqual({})
  })

  test('格式与透明背景、PNG 与压缩质量的冲突组合不会被发送', () => {
    expect(active('gpt-image-2.5-flare', 'generate', { output_compression: 90 })).toEqual({})
    expect(
      active('gpt-image-2.5-flare', 'generate', {
        output_format: 'webp',
        output_compression: 90,
        background: 'transparent',
      }),
    ).toEqual({ output_format: 'webp', output_compression: 90, background: 'transparent' })
    expect(
      active('doubao-seedream-5-0-pro-260628', 'edit', { background: 'transparent' }, 2),
    ).toEqual({})
    expect(
      active('doubao-seedream-5-0-pro-260628', 'edit', { background: 'transparent' }, 1),
    ).toEqual({ background: 'transparent' })
  })

  test('Seedream 5.5 的透明背景不限输入，与 jpeg 互斥', () => {
    const id = 'doubao-seedream-5-5-261028'
    const transparent = { background: 'transparent' }
    expect(active(id, 'generate', transparent)).toEqual(transparent)
    expect(active(id, 'edit', transparent, 3)).toEqual(transparent)
    expect(active(id, 'generate', { ...transparent, output_format: 'jpeg' })).toEqual({})
    expect(active(id, 'generate', { background: 'auto', output_format: 'jpeg' })).toEqual({
      background: 'auto',
      output_format: 'jpeg',
    })
  })

  test('视频任务、分辨率、音频限制自动过滤，原偏好仍可恢复', () => {
    const seedance = 'doubao-seedance-2-5-260628'
    const prefs = { ratio: '16:9', duration: 10, generate_audio: false }
    expect(active(seedance, 'first_last_frame', prefs)).toEqual({
      duration: 10,
      generate_audio: false,
    })
    expect(
      active(seedance, 'video_to_video', { ...prefs, omni_reference_task_type: 'edit' }),
    ).toEqual({ generate_audio: false, omni_reference_task_type: 'edit' })
    expect(active(seedance, 'text_to_video', prefs)).toEqual(prefs)
    expect(active(seedance, 'text_to_video', { resolution: '4k' })).toEqual({ resolution: '4k' })
    expect(
      active('doubao-seedance-2-5-flash-261115', 'text_to_video', { resolution: '1080p' }),
    ).toEqual({})
    expect(
      active('doubao-seedance-2-5-flash-261115', 'video_to_video', {
        ...prefs,
        omni_reference_task_type: 'extend',
      }),
    ).toEqual({ duration: 10, generate_audio: false, omni_reference_task_type: 'extend' })
    expect(
      active('kling/kling-v3-omni-video-generation', 'video_to_video', {
        audio: true,
        duration: 15,
      }),
    ).toEqual({})
    expect(
      active('veo-3.1-generate-preview', 'text_to_video', { durationSeconds: 4, resolution: '4k' }),
    ).toEqual({ resolution: '4k' })
    expect(
      active('grok-imagine-video-1.5', 'first_last_frame', {
        resolution: '1080p',
        generate_audio: false,
      }),
    ).toEqual({ generate_audio: false })
  })

  test('直接工具调用仍拒绝非法值，不将拼写错误的参数视为执行成功', () => {
    const gpt = findMediaModel('gpt-image-2.5-flare')!
    expect(
      validateMediaCall(gpt, 'generate', { size: '1000x1000' }, { images: 0, videos: 0 }).join(),
    ).toContain('可选 auto（自动宽高比）、1552x656（21:9 · 1K）')
    expect(
      validateMediaCall(
        findMediaModel('qwen-image-3.0')!,
        'edit',
        { prompt_extend_mode: 'agent' },
        { images: 1, videos: 0 },
      ).join(),
    ).toContain('direct')
    expect(
      validateMediaCall(
        gpt,
        'generate',
        { output_format: 'jpeg', background: 'transparent' },
        { images: 0, videos: 0 },
      ).length,
    ).toBeGreaterThan(0)
  })
})

/**
 * 原始失败形状：模型按「任意宽x高」的说明填写 1536x864，校验通过，参数面板的宽高比与分辨率无一选中。
 * 同一参数在大模型说明、校验与画布控件三处使用同一份对照表或预设。
 */
describe('带对照表与预设的参数只有一套取值', () => {
  const gpt = findMediaModel('gpt-image-2.5-sunburst')!
  const size = gpt.params.find((p) => p.name === 'size')!
  const counts = { images: 0, videos: 0 }

  test('尺寸只接受对照表中的取值，报错列出全部可选值', () => {
    expect(validateMediaCall(gpt, 'generate', { size: '1360x768' }, counts)).toEqual([])
    expect(validateMediaCall(gpt, 'generate', { size: 'auto' }, counts)).toEqual([])
    const problems = validateMediaCall(gpt, 'generate', { size: '1536x864' }, counts).join()
    expect(problems).toContain('1360x768（16:9 · 1K）')
    expect(validateMediaCall(gpt, 'generate', { size: '1536x1024' }, counts)).toHaveLength(1)
  })

  test('音色只接受预设，与画布控件的选项一致', () => {
    const tts = findMediaModel('gpt-4o-mini-tts')!
    expect(validateMediaCall(tts, 'speech', { voice: 'nova' }, counts)).toEqual([])
    expect(validateMediaCall(tts, 'speech', { voice: 'my-voice' }, counts).join()).toContain(
      '可选 alloy | ash',
    )
  })

  test('大模型读取的参数说明逐项列出对照表与预设，不再写任意宽高', () => {
    const text = describeParam(size)
    expect(text).toStartWith('size：取值为下列之一，括号内为参数面板中的显示：auto（自动宽高比）、')
    expect(text).toContain('1360x768（16:9 · 1K）')
    expect(text).toContain('2720x1536（16:9 · 2K）')
    expect(text).not.toContain('16 的倍数')
    const voice = findMediaModel('gpt-4o-mini-tts')!.params.find((p) => p.name === 'voice')!
    expect(describeParam(voice)).toStartWith('voice：alloy | ash | ballad')
  })

  /** 参数面板按同一份有效参数显示：表外的旧取值显示为自动，与实际发送的请求一致。 */
  test('卡片上表外的尺寸与其他不适用的取值一样不发送，表中取值照常发送', () => {
    expect(active('gpt-image-2.5-sunburst', 'generate', { size: '1536x864' })).toEqual({})
    expect(active('gpt-image-2.5-sunburst', 'generate', { size: '1360x768' })).toEqual({
      size: '1360x768',
    })
  })
})

test('GPT Image 2.6：复杂度三档、缺省 high；GIF 只在生成时可选，帧数与帧时长只随 GIF 生效；不提供 SVG；素材上限与单价同 2.5', () => {
  const none = { images: 0, videos: 0 }
  for (const id of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) {
    const model = findMediaModel(id)!
    const param = (name: string) => model.params.find((p) => p.name === name)!
    const resolved = (name: string, op: MediaOperation, prefs: Record<string, unknown>) =>
      resolveMediaParam(
        param(name),
        op,
        mediaParamValues(model.params, prefs),
        op === 'edit' ? 1 : 0,
      )

    expect(param('complexity')).toMatchObject({
      values: ['low', 'medium', 'high'],
      default: 'high',
    })
    expect(resolved('output_format', 'generate', {}).values).toEqual(['png', 'jpeg', 'webp', 'gif'])
    expect(resolved('output_format', 'edit', {}).values).toEqual(['png', 'jpeg', 'webp'])
    expect(resolved('output_format', 'edit', { background: 'transparent' }).values).toEqual([
      'png',
      'webp',
    ])
    expect(resolved('output_format', 'generate', { background: 'transparent' }).values).toEqual([
      'png',
      'webp',
    ])
    for (const name of ['frame_count', 'frame_duration_ms']) {
      expect(resolved(name, 'generate', {}).available).toBe(false)
      expect(resolved(name, 'generate', { output_format: 'gif' }).available).not.toBe(false)
      expect(resolved(name, 'edit', { output_format: 'gif' }).available).toBe(false)
    }
    expect(resolved('output_compression', 'generate', { output_format: 'gif' }).available).toBe(
      false,
    )

    expect(
      validateMediaCall(model, 'generate', { output_format: 'gif', frame_count: 16 }, none),
    ).toEqual([])
    expect(
      validateMediaCall(model, 'generate', { output_format: 'gif', frame_count: 17 }, none),
    ).not.toEqual([])
    expect(validateMediaCall(model, 'generate', { output_format: 'svg' }, none)).not.toEqual([])
    expect(
      validateMediaCall(model, 'edit', { output_format: 'gif' }, { images: 1, videos: 0 }),
    ).not.toEqual([])
    expect(model.inputs.maxImages).toBe(16)
    expect(model.price).toBe(findMediaModel('gpt-image-2.5-flare')!.price)
  }
})
