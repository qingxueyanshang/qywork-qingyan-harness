/** 覆盖 HappyWan 的目录查找、参数与素材组合校验，以及百炼北京地域的报价和计价。 */
import { describe, expect, test } from 'bun:test'
import { type MediaInputRole, mediaOperationFor } from '@qywork/core'
import { findMediaModel, mediaKindsOf, quoteMedia } from './catalog.ts'
import { validateMediaCall } from './params.ts'

for (const id of ['happywan', 'happywan-prime']) {
  describe(id, () => {
    const model = () => findMediaModel(id)!
    const validate = (roles: MediaInputRole[], params: Record<string, unknown> = {}) => {
      const n = (role: MediaInputRole) => roles.filter((r) => r === role).length
      return validateMediaCall(model(), mediaOperationFor('video', roles), params, {
        images: n('reference'),
        videos: n('video'),
        audios: n('audio'),
        firstFrames: n('first_frame'),
        lastFrames: n('last_frame'),
      })
    }
    test('仅登记原生视频协议；可提交完整参考素材、独立尾帧和智能时长', () => {
      expect(mediaKindsOf(model())).toEqual(['dashscope_videos'])
      expect(model().mention).toEqual({ image: '图{n}', video: '视频{n}', audio: '音频{n}' })
      const all: MediaInputRole[] = [
        ...Array(50).fill('reference'),
        ...Array(10).fill('video'),
        ...Array(10).fill('audio'),
      ]
      expect(
        validate(all, { duration: 45, resolution: '1080P', reference_task_type: 'reference' }),
      ).toEqual([])
      for (const role of ['reference', 'video', 'audio'] as const)
        expect(validate([...all, role])).not.toEqual([])
      expect(validate(['last_frame'], { reference_task_type: 'auto', duration: -1 })).toEqual([])
      expect(validate(['audio'], { duration: 2 })).toEqual([])
      expect(validate(['first_frame', 'last_frame'])).toEqual([])
      expect(validate(['first_frame', 'reference'])).not.toEqual([])
      for (const params of [
        { duration: 1 },
        { duration: 46 },
        { duration: 2.5 },
        { resolution: '4K' },
        { seed: 1 },
        { prompt_extend: true },
      ])
        expect(validate([], params)).not.toEqual([])
    })
    test('按任务类型限制编辑、延长及帧输入', () => {
      expect(
        validate(['video', 'reference', 'audio'], {
          reference_task_type: 'edit',
          duration: -1,
          ratio: 'adaptive',
        }),
      ).toEqual([])
      expect(
        validate(['video'], { reference_task_type: 'extend', duration: 45, output_format: 'mov' }),
      ).toEqual([])
      expect(validate(['video'], { reference_task_type: 'edit', duration: 5 })).not.toEqual([])
      expect(validate(['video'], { reference_task_type: 'extend', ratio: '16:9' })).not.toEqual([])
      expect(validate(['video', 'audio'], { reference_task_type: 'extend' })).not.toEqual([])
      expect(validate(['reference'], { reference_task_type: 'edit' })).not.toEqual([])
      expect(validate(['first_frame'], { reference_task_type: 'reference' })).not.toEqual([])
      expect(validate([], { reference_task_type: 'edit' })).not.toEqual([])
    })
    test('按输出分辨率分别计入输入与输出时长，未知时长不报价', () => {
      const noVideo = { images: 0, videos: 0 }
      expect(quoteMedia(model(), {}, noVideo)).toBeNull()
      expect(quoteMedia(model(), { duration: 2 }, { images: 0, videos: 1 })).toBeNull()
      const prime = id === 'happywan-prime'
      expect(quoteMedia(model(), { duration: 5 }, noVideo)).toEqual({
        currency: 'CNY',
        cost: prime ? 9 : 6,
      })
      for (const [resolution, cost] of [
        ['480p', prime ? 2.79 : 2.1],
        ['720p', prime ? 5.58 : 4.2],
        ['1080p', prime ? 11.16 : 8.4],
      ] as const) {
        expect(model().price!.cost({ seconds: 7, inputSeconds: 2, resolution })).toBeCloseTo(
          cost,
          10,
        )
      }
      if (prime) expect(model().price!.cost({ seconds: 7, resolution: '720p' })).toBeNull()
    })
  })
}
