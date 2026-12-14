/** 覆盖 `units.ts`：按计费单位从请求参数取得计量、按档位取单价，以及上架时的校验。 */

import { expect, test } from 'bun:test'
import { cloudMediaSpecProblem, mediaPriceDimensions, mediaTierLabel } from '@qywork/core'
import {
  cloudModelSpec,
  lookupMediaModel,
  meterMedia,
  quoteMedia,
  unitAmount,
  unitProblem,
} from '../index.ts'
import { registerMediaChannel } from './extension.ts'

/** 登记的渠道：时长参数为字符串，档位由尺寸决定（`resolutionBySize`）。 */
registerMediaChannel({
  id: 'units-example',
  spec: (id, kind) =>
    kind === 'openai_videos'
      ? {
          id,
          displayName: id,
          vendor: null,
          kind,
          operations: ['text_to_video'],
          inputs: { maxImages: 0, maxVideos: 0, transport: 'json' },
          params: [
            {
              name: 'seconds',
              type: 'enum',
              values: ['5', '7', '10'],
              default: '5',
              description: '时长',
            },
            {
              name: 'quality',
              type: 'enum',
              values: ['sd', 'hd'],
              default: 'sd',
              description: '画质',
            },
            {
              name: 'size',
              type: 'string',
              shapes: [{ value: '1280x720' }, { value: '1080x1920' }],
              default: '1280x720',
              description: '尺寸',
            },
          ],
          resolutionBySize: { '1280x720': '720p', '1080x1920': '1080p' },
          catalogued: true,
        }
      : undefined,
})

const request = (params: Record<string, unknown>, prompt = '') => ({ params, prompt })

test('按张：张数取参数 n，未填写时取默认值；参数表没有张数参数的型号按 1 张', () => {
  const gpt = { id: 'gpt-image-2', kind: 'openai_images' as const }
  expect(meterMedia(gpt, 'image', 500_000, request({ n: 3 }))).toEqual({ units: 3 })
  expect(meterMedia(gpt, 'image', 500_000, request({}))?.units).toBe(1)
  const gemini = { id: 'gemini-3.1-flash-image', kind: 'gemini_images' as const }
  expect(meterMedia(gemini, 'image', 500_000, request({}))).toEqual({ units: 1 })
})

test('按秒：时长取协议的时长参数；按档位定价时取分辨率参数，档位不在单价表中时无法计价', () => {
  const seedance = { id: 'doubao-seedance-2-0-260128', kind: 'ark_videos' as const }
  const prices = { '480p': 100_000, '720p': 200_000, '1080p': 400_000 }
  const meter = meterMedia(
    seedance,
    'second',
    prices,
    request({ duration: 10, resolution: '720p' }),
  )
  expect(meter).toEqual({ units: 10, resolution: '720p' })
  expect(unitAmount(prices, meter!)).toBe(2_000_000)
  expect(meterMedia(seedance, 'second', { '480p': 1 }, request({ resolution: '720p' }))).toBeNull()
  const veo = { id: 'veo-3.1-generate-preview', kind: 'veo_videos' as const }
  expect(meterMedia(veo, 'second', 100, request({ durationSeconds: 6 }))?.units).toBe(6)
})

test('登记的渠道规格：时长参数为字符串，档位由尺寸决定，按规格的默认值计量与上架', () => {
  const model = {
    id: 'video-a',
    kind: 'openai_videos' as const,
    spec: { channel: 'units-example' },
  }
  expect(meterMedia(model, 'second', 1000, request({}))).toEqual({ units: 5 })
  expect(meterMedia(model, 'second', 1000, request({ seconds: '10' }))).toEqual({ units: 10 })
  const prices = { '720p': 4_900_000, '1080p': 6_000_000 }
  expect(unitProblem(model, 'video', 'request', prices)).toBeNull()
  expect(unitProblem(model, 'video', 'request', { '720p': 1 })).toBe('缺少分辨率档位的单价：1080p')
  expect(meterMedia(model, 'request', prices, request({ size: '1080x1920' }))).toEqual({
    units: 1,
    resolution: '1080p',
  })
  expect(meterMedia(model, 'request', prices, request({}))).toEqual({
    units: 1,
    resolution: '720p',
  })
})

const video = { id: 'video-a', kind: 'openai_videos', spec: { channel: 'units-example' } } as const
const cloudSpec = cloudModelSpec(video.id, video.kind, video.spec)
const none = { images: 0, videos: 0 }
const grid = (
  resolutions: (string | null)[],
  qualities: (string | null)[],
  seconds: (number | null)[],
) => {
  const price: Record<string, number> = {}
  let i = 0
  for (const r of resolutions)
    for (const q of qualities) for (const s of seconds) price[JSON.stringify([r, q, s])] = ++i
  return price
}

test('规格、上架、下发与报价共用价格键；按次和按秒均取首个覆盖时长的上界', () => {
  const { resolutions, qualities, seconds } = mediaPriceDimensions(cloudSpec, cloudSpec.meter)
  expect({ resolutions, qualities, seconds }).toEqual({
    resolutions: ['720p', '1080p'],
    qualities: ['sd', 'hd'],
    seconds: [5, 7, 10],
  })
  for (const r of [null, '1080p']) {
    for (const q of [null, 'hd']) {
      for (const s of [null, 10]) {
        if (!q && !s) continue
        const unitPrice = grid(
          r ? resolutions : [null],
          q ? qualities : [null],
          s ? [10, 5] : [null],
        )
        for (const unit of ['request', 'second'] as const) {
          const saved = { cloud: { spec: cloudSpec, unit, unitPrice } }
          expect(cloudMediaSpecProblem(saved, 'qywork_videos')).toBeNull()
          expect(unitProblem(video, 'video', unit, unitPrice)).toBeNull()
          const model = lookupMediaModel('opaque', 'qywork_videos', saved)
          for (const duration of seconds) {
            const params = { seconds: String(duration), quality: 'hd', size: '1080x1920' }
            const key = JSON.stringify([r, q, s && (duration <= 5 ? 5 : 10)])
            const units = unit === 'request' ? 1 : duration
            const meter = meterMedia(video, unit, unitPrice, request(params))
            expect(meter).toEqual({ units, resolution: key })
            expect(quoteMedia(model, params, none)).toEqual({
              currency: 'CREDIT',
              cost: units * unitPrice[key]!,
            })
            expect(unitAmount(unitPrice, meter!)).toBe(units * unitPrice[key]!)
          }
        }
      }
    }
  }
  const full = grid(resolutions, qualities, [10, 5])
  expect(meterMedia(video, 'request', full, request({}))).toEqual({
    units: 1,
    resolution: '["720p","sd",5]',
  })
  expect(mediaTierLabel('["720p","sd",5]')).toBe('720p · sd · ≤5秒')
  for (const invalid of [
    { seconds: '6' },
    { seconds: 7 },
    { seconds: '11' },
    { quality: 'HD' },
    { size: 'invalid' },
  ]) {
    expect(meterMedia(video, 'request', full, request(invalid))).toBeNull()
  }
})

test('拒绝缺项、重复写法、无效取值、不一致的区间、未覆盖最大秒数及非规范价格键', () => {
  const price = grid(['720p', '1080p'], ['sd', 'hd'], [5, 10])
  const { '["720p","hd",5]': omitted, ...partial } = price
  for (const invalid of [
    partial,
    { ...price, '["720p", "hd",5]': omitted! },
    { ...price, '720p': 1 },
    { ...price, '["720p","hd",7]': 1 },
    { '["720p",null,null]': 1 },
    { '[null,null,null]': 1 },
    { '[null,"invalid",null]': 1 },
    { '[null,null,5]': 1 },
    { '[null,null,11]': 1 },
    { '[null,null,6]': 1, '[null,null,10]': 2 },
    { '[null,null,"10"]': 1 },
    { '[null,10]': 1 },
    { '720p': 1, '1080p': 2, '1080P': 3 },
    { '[null,null,10]': 0 },
  ]) {
    expect(unitProblem(video, 'video', 'request', invalid)).not.toBeNull()
    expect(
      cloudMediaSpecProblem(
        { cloud: { spec: cloudSpec, unit: 'request', unitPrice: invalid } },
        'qywork_videos',
      ),
    ).not.toBeNull()
  }
  expect(() => unitAmount(partial, { units: 1, resolution: '["720p","hd",5]' })).toThrow(
    '计量未命中单价表',
  )
})

test('按张的分辨率与画质组合区分大小写，默认画质按规格取值', () => {
  const model = { id: 'grok-imagine-image-2.0', kind: 'xai_images' } as const
  const spec = cloudModelSpec(model.id, model.kind)
  const unitPrice = grid(['1k', '2k'], ['low', 'medium', 'auto'], [null])
  const cloud = lookupMediaModel('opaque', 'qywork_images', {
    cloud: { spec, unit: 'image', unitPrice },
  })
  expect(meterMedia(model, 'image', unitPrice, request({ n: 2, resolution: '2k' }))).toEqual({
    units: 2,
    resolution: '["2k","auto",null]',
  })
  expect(quoteMedia(cloud, { n: 2, resolution: '2k' }, none)?.cost).toBe(12)
  expect(quoteMedia(cloud, { n: 2, resolution: '2K' }, none)).toBeNull()
  expect(quoteMedia(cloud, { n: 2, resolution: '2k', quality: 'medium' }, none)?.cost).toBe(10)
})

test('通用协议沿用对应型号的参数表时按真实时长字段下发、报价和计量', () => {
  for (const [base, seconds, max] of [
    ['veo-3.1-generate-preview', 'durationSeconds', 8],
    ['wan3.0-video', 'duration', 30],
  ] as const) {
    const model = { id: 'video-alias', kind: 'openai_videos', spec: { base } } as const
    const spec = cloudModelSpec(model.id, model.kind, model.spec)
    expect(spec.meter.seconds).toBe(seconds)
    const unitPrice = grid([null], [null], [max])
    expect(unitProblem(model, 'video', 'second', unitPrice)).toBeNull()
    const params = { [seconds]: 6 }
    expect(meterMedia(model, 'second', unitPrice, request(params))).toEqual({
      units: 6,
      resolution: JSON.stringify([null, null, max]),
    })
    const cloud = lookupMediaModel('opaque', 'qywork_videos', {
      cloud: { spec, unit: 'second', unitPrice },
    })
    expect(quoteMedia(cloud, params, none)?.cost).toBe(6)
  }
})

test('图像尺寸表中的分辨率贯穿对应型号、上架校验、云端与本地报价；画质不改变分辨率', () => {
  const model = {
    id: 'image-alias',
    kind: 'openai_images',
    spec: { base: 'gpt-image-2.6-sunburst' },
  } as const
  const price = { '1K': 1, '2K': 2, '4K': 4 }
  const spec = cloudModelSpec(model.id, model.kind, model.spec)
  expect(mediaPriceDimensions(spec, spec.meter).resolutions).toEqual(Object.keys(price))
  expect(unitProblem(model, 'image', 'image', price)).toBeNull()
  expect(unitProblem(model, 'image', 'image', { '1K': 1 })).toContain('2K、4K')
  const cloud = lookupMediaModel('opaque', 'qywork_images', {
    cloud: { spec, unit: 'image', unitPrice: price },
  })
  for (const [size, tier] of [
    ['1024x1024', '1K'],
    ['2048x2048', '2K'],
    ['3840x2160', '4K'],
  ] as const) {
    for (const quality of ['low', 'high']) {
      const params = { size, quality, n: 2 }
      expect(meterMedia(model, 'image', price, request(params))).toEqual({
        units: 2,
        resolution: tier,
      })
      expect(quoteMedia(cloud, params, none)?.cost).toBe(2 * price[tier])
    }
  }
  for (const size of ['auto', 'invalid', 'constructor'])
    expect(meterMedia(model, 'image', price, request({ size }))).toBeNull()
  expect(meterMedia(model, 'image', 1, request({ size: 'auto' }))).toEqual({ units: 1 })
  const qwen = { id: 'qwen-image-3.0', kind: 'dashscope_images' as const }
  expect(unitProblem(qwen, 'image', 'image', { '1K': 1, '2K': 2 })).toBeNull()
})

test('按万字符：字符数取提示词，按码点计', () => {
  const tts = { id: 'speech-2.8-hd', kind: 'minimax_speech' as const }
  expect(meterMedia(tts, '10k_chars', 1_000_000, request({}, '你好😀'))?.units).toBe(3 / 10_000)
  expect(meterMedia(tts, '10k_chars', 1_000_000, request({}, ''))).toBeNull()
})

test('上架校验：计费单位与类别不符、没有时长参数却按秒、没有分辨率参数却按档位、单价表缺少档位时给出原因', () => {
  const seedance = { id: 'doubao-seedance-2-0-260128', kind: 'ark_videos' as const }
  expect(unitProblem(seedance, 'video', 'image', 1)).toBe('计费单位与类别不符')
  expect(unitProblem(seedance, 'video', 'second', 1)).toBeNull()
  expect(unitProblem(seedance, 'video', 'second', { '720p': 1 })).toMatch(/^缺少分辨率档位的单价/)
  const omni = { id: 'gemini-omni-1.1-flash', kind: 'gemini_videos' as const }
  expect(unitProblem(omni, 'video', 'second', 1)).toBe('该型号没有时长参数，不能按秒计费')
  expect(unitProblem(omni, 'video', 'request', 1)).toBeNull()
  const plain = { id: 'unknown', kind: 'openai_images' as const }
  expect(unitProblem(plain, 'image', 'image', { '1K': 1 })).toBe(
    '该型号没有分辨率参数，不能按档位定价',
  )
})
