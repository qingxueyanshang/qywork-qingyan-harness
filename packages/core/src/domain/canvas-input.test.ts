/** 覆盖画布媒体输入的可见性、容量、互斥关系与组合的编辑中间态。 */
import { expect, test } from 'bun:test'
import { type CanvasInputModel, canvasInputSlot, MEDIA_INPUT_ROLES } from '../index.ts'

const video: CanvasInputModel = {
  output: 'video',
  operations: [
    'text_to_video',
    'image_to_video',
    'first_last_frame',
    'reference_to_video',
    'video_to_video',
  ],
  maxImages: 2,
  maxVideos: 1,
  maxAudios: 1,
}

const visible = (m: CanvasInputModel) =>
  MEDIA_INPUT_ROLES.filter((r) => canvasInputSlot(m, r, []).visible)

test('同为视频输出，仅列出当前型号操作与数量上限支持的用途', () => {
  expect(visible({ ...video, operations: ['text_to_video'] })).toEqual([])
  expect(visible({ ...video, operations: ['image_to_video'] })).toEqual(['first_frame'])
  expect(visible({ ...video, maxImages: 0, maxVideos: 0, maxAudios: 0 })).toEqual([
    'first_frame',
    'last_frame',
  ])
  expect(visible({ ...video, operations: ['reference_to_video', 'video_to_video'] })).toEqual([
    'reference',
    'video',
    'audio',
  ])
})

test('参考素材合计上限不计首尾帧', () => {
  const model = { ...video, maxReferences: 2, framesWithReferences: true }
  expect(canvasInputSlot(model, 'reference', ['video', 'audio']).disabledReason).toContain('总数')
  expect(canvasInputSlot(model, 'reference', ['video', 'first_frame'])).toEqual({ visible: true })
})

test('参考图编辑与音频生成同样按型号的输入上限判断', () => {
  expect(visible({ output: 'image', operations: ['edit'], maxImages: 1, maxVideos: 0 })).toEqual([
    'reference',
  ])
  expect(
    visible({ output: 'audio', operations: ['speech'], maxImages: 0, maxVideos: 0, maxAudios: 2 }),
  ).toEqual(['audio'])
})

test('已达上限的输入仍可见；帧各限一张且不计入参考图数量', () => {
  const mixed = { ...video, framesWithReferences: true }
  for (const role of ['first_frame', 'last_frame', 'audio', 'video'] as const) {
    expect(canvasInputSlot(mixed, role, [role])).toEqual({
      visible: true,
      disabledReason: expect.any(String),
    })
  }
  expect(canvasInputSlot(mixed, 'reference', ['first_frame', 'reference'])).toEqual({
    visible: true,
  })
  expect(canvasInputSlot(mixed, 'reference', ['reference', 'reference'])).toEqual({
    visible: true,
    disabledReason: expect.any(String),
  })
})

test('帧与参考素材默认双向互斥，显式允许时可混用', () => {
  for (const role of ['reference', 'video', 'audio'] as const) {
    expect(canvasInputSlot(video, role, ['last_frame']).disabledReason).toBeTruthy()
    expect(canvasInputSlot(video, 'first_frame', [role]).disabledReason).toBeTruthy()
    expect(
      canvasInputSlot({ ...video, framesWithReferences: true }, 'first_frame', [role]),
    ).toEqual({ visible: true })
  }
})

test('可逐项补齐组合；没有任何可行组合的用途隐藏', () => {
  const model: CanvasInputModel = {
    ...video,
    operations: ['first_last_frame'],
    combinations: [{ roles: ['first_frame', 'last_frame'] }],
  }
  for (const role of ['first_frame', 'last_frame'] as const)
    expect(canvasInputSlot(model, role, [])).toEqual({ visible: true })
  expect(canvasInputSlot(model, 'first_frame', ['last_frame'])).toEqual({ visible: true })
  expect(canvasInputSlot(model, 'reference', [])).toEqual({ visible: false })
  const lastOnly: CanvasInputModel = { ...model, combinations: [{ roles: ['last_frame'] }] }
  expect(visible(lastOnly)).toEqual([])
  expect(visible({ ...lastOnly, lastFrameAlone: true })).toEqual(['last_frame'])
})

test('声明的组合优先于通用混用开关，并按当前参数或目录默认值判断', () => {
  const model: CanvasInputModel = {
    ...video,
    operations: ['video_to_video'],
    params: [{ name: 'usage', type: 'string', default: 'feature' }],
    combinations: [
      { roles: ['video', 'first_frame'], params: { usage: 'feature' } },
      { roles: ['video', 'reference'], maxImages: 1 },
    ],
  }
  expect(canvasInputSlot(model, 'first_frame', [])).toEqual({ visible: true })
  expect(canvasInputSlot(model, 'video', ['first_frame'])).toEqual({ visible: true })
  expect(canvasInputSlot(model, 'first_frame', ['video'], { usage: 'base' })).toEqual({
    visible: true,
    disabledReason: expect.any(String),
  })
  expect(canvasInputSlot(model, 'video', ['reference'])).toEqual({ visible: true })
  expect(canvasInputSlot(model, 'video', ['reference', 'reference']).disabledReason).toBeTruthy()
  expect(
    canvasInputSlot({ ...model, framesWithReferences: true }, 'first_frame', ['reference'])
      .disabledReason,
  ).toBeTruthy()
})
