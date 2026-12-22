/**
 * 图像块的两种形态。
 *
 * 覆盖范围：`loop/request.ts` 的 `toolResultContent` / `materialize` / `breakdownOf` 的
 * tool 分支、`mediaBytes` / `thumbnailBytes` / `omitImages` 的媒体字节估算与缩略图、
 * `thumbnail.ts` 的 `thumbnailOf`、`payloadSnapshotOf` 的请求体字节数，以及
 * `compaction.ts` 的 `condenseMessage` 对块数组的处置。
 *
 * 本文件锁定三类不报错的失败：图片跨轮次出现两种形态、收纳无法移除图片、
 * 附件的 base64 被回写到 transcript。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AudioRule,
  type ContentBlock,
  DEFAULT_DENSITY,
  lookupModel,
  reasoningReplay,
  THUMBNAIL_EDGE,
  type VideoRule,
  type WireMessage,
} from '@qywork/ai'
import { condenseMessage, IMAGES_OMITTED } from '../compaction.ts'
import { mp4Bytes } from '../mp4.test-helper.ts'
import {
  ATTACHMENT_IMAGES_REDUCED,
  ATTACHMENT_MEDIA_OMITTED,
  assembleMessages,
  envelopeResult,
  IMAGES_REDUCED,
  type InputMediaCapabilities,
  MEDIA_RETAIN_HIGH_BYTES,
  materialize,
  mediaBytes,
  omitImages,
  payloadSnapshotOf,
  shrinkImages,
  thumbnailBytes,
  toolResultContent,
  videoDelivery,
} from './request.ts'
import { THUMBNAIL_BYTES } from './thumbnail.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

async function fixture(): Promise<{ path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'qywork-img-'))
  const path = join(dir, 'shot.png').replaceAll('\\', '/')
  await writeFile(path, PNG)
  return { path }
}

const envelope = JSON.stringify({
  call_id: 'c1',
  tool: 'read_file',
  status: 'success',
  executed: true,
  summary: '读取 shot.png（图片）',
  result: { lines: 1 },
})

const req = (messages: WireMessage[]) => ({ model: 'm', system: [], messages, tools: [] }) as never
/** 本轮原生视频的规则（同 `runDensity`）：不能上传时以内联上限为界，能上传时不限字节。 */
const NATIVE: VideoRule = {
  ...DEFAULT_DENSITY.video!,
  accepts: {
    maxBytes: MEDIA_RETAIN_HIGH_BYTES,
    minSeconds: 0,
    maxSeconds: Number.POSITIVE_INFINITY,
  },
}
const UPLOADING: VideoRule = {
  ...NATIVE,
  accepts: { ...NATIVE.accepts, maxBytes: Number.POSITIVE_INFINITY },
}
const media = (
  image: boolean | null,
  video = false,
  mediaPaths = false,
): InputMediaCapabilities => ({
  image,
  video: video ? NATIVE : null,
  mediaPaths,
})

describe('工具结果中的图像块', () => {
  test('没有 images 时返回纯字符串', () => {
    expect(toolResultContent(envelope, { lines: 3 })).toBe(envelope)
  })

  /**
   * 有图片时返回两个块，信封块逐字不变。
   *
   * 不要改动信封：上下文分项统计（`breakdownOf`）与收纳（`condenseMessage`）都依赖解析信封
   * 定位内容，信封改动会使两者同时失效且不报错。
   */
  test('有图片时信封逐字不变，图片作为第二个块', () => {
    const out = toolResultContent(envelope, { images: [{ data: 'QUJD', mime: 'image/png' }] })
    expect(Array.isArray(out)).toBe(true)
    const blocks = out as ContentBlock[]
    expect(blocks[0]).toEqual({ type: 'text', text: envelope })
    expect(blocks[1]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      source: { kind: 'base64', data: 'QUJD' },
    })
  })

  /**
   * 每张图片各对应一个块。
   *
   * MCP 一次调用返回多张截图是常规用法。只取第一张会静默丢弃其余图片。
   */
  test('多张图片各成一块，全部保留', () => {
    const out = toolResultContent(envelope, {
      images: [
        { data: 'QQ==', mime: 'image/png' },
        { data: 'Qg==', mime: 'image/jpeg' },
        { data: 'Qw==', mime: 'image/webp' },
      ],
    }) as ContentBlock[]
    expect(out.length).toBe(4)
    expect(out.slice(1).map((b) => (b.type === 'image' ? b.mimeType : ''))).toEqual([
      'image/png',
      'image/jpeg',
      'image/webp',
    ])
  })

  /**
   * 图像字节不得写入信封。
   *
   * 信封是一段 JSON 文本。字节保留在信封中时，同一份 base64 会在请求体中出现两次：
   * 一次在图像块，一次在信封文本；后者对模型没有用途，但同样计费。
   */
  test('信封中移除图像字节，保留其余字段', () => {
    expect(envelopeResult({ images: [{ data: 'QUJD', mime: 'image/png' }], lines: 1 })).toEqual({
      lines: 1,
    })
    // 移除后没有剩余字段时返回 undefined，不保留空对象。
    expect(envelopeResult({ images: [{ data: 'QUJD', mime: 'image/png' }] })).toBeUndefined()
    // 没有图的结果原样返回。
    expect(envelopeResult({ lines: 3 })).toEqual({ lines: 3 })
  })
})

describe('materialize', () => {
  /**
   * 生成副本，不回写原对象。
   *
   * 重试循环复用同一个 `messages` 数组，`payloadHash` 在每次尝试发出之前写入账本。
   * 原地修改时，第二次尝试会对同一份内容算出不同的哈希，而该字段的用途是
   * 识别同一份内容被发送了两次。
   */
  test('不修改原对象，原消息仍是 path 形态', async () => {
    const { path } = await fixture()
    const original: WireMessage[] = [
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: envelope },
          { type: 'image', mimeType: 'image/png', source: { kind: 'path', path } },
        ],
      },
    ]
    const out = await materialize(req(original), media(true), null)
    const before = original[0]!.content as ContentBlock[]
    expect(before[1]).toMatchObject({ source: { kind: 'path' } })
    const after = out.messages[0]!.content as ContentBlock[]
    expect(after[1]).toMatchObject({ source: { kind: 'base64', data: PNG.toString('base64') } })
  })

  /** 内容全部为字符串时返回原对象，不复制。 */
  test('没有内容块时返回原对象', async () => {
    const r = req([{ role: 'user', content: '你好' }])
    expect(await materialize(r, media(true), null)).toBe(r)
  })

  /** 文件不存在同样是终态，不抛异常：一张图无法发送不应导致整轮无法启动。 */
  test('文件不存在时替换为文本说明', async () => {
    const out = await materialize(
      req([
        {
          role: 'tool',
          toolCallId: 'c1',
          content: [
            { type: 'image', mimeType: 'image/png', source: { kind: 'path', path: '/nope/x.png' } },
          ],
        },
      ]),
      media(true),
      null,
    )
    const blocks = out.messages[0]!.content as ContentBlock[]
    expect((blocks[0] as { text: string }).text).toContain('已不存在')
  })

  /**
   * 原始失败形状：模型不接受图片输入，请求体中却带有图像块，端点返回 400。
   *
   * 三种来源在同一处处理：用户附件（path 形态）、工具与 MCP 返回的图片（base64
   * 形态）、切换模型之前留在历史中的图片。本测试锁定请求体中没有任何图像块，
   * 且替换后的文本说明对模型可见。
   */
  test('模型不接受图片：图像块替换为文本注记，覆盖两种来源', async () => {
    const { path } = await fixture()
    const out = await materialize(
      req([
        {
          role: 'user',
          content: [
            { type: 'text', text: '看这张' },
            { type: 'image', mimeType: 'image/png', source: { kind: 'path', path } },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'c1',
          content: [
            { type: 'text', text: envelope },
            {
              type: 'image',
              mimeType: 'image/png',
              source: { kind: 'base64', data: PNG.toString('base64') },
            },
          ],
        },
      ]),
      media(false),
      null,
    )
    const all = out.messages.flatMap((m) => m.content as ContentBlock[])
    expect(all.some((b) => b.type === 'image')).toBe(false)
    const texts = all.filter((b) => b.type === 'text').map((b) => b.text)
    expect(texts.some((t) => t.includes('当前模型不接受图片输入'))).toBe(true)
  })

  /** `null` 表示厂商规格页未注明，不表示不支持，照常发送。 */
  test('能力未注明时照常发送图片', async () => {
    const { path } = await fixture()
    const out = await materialize(
      req([
        {
          role: 'user',
          content: [{ type: 'image', mimeType: 'image/png', source: { kind: 'path', path } }],
        },
      ]),
      media(null),
      null,
    )
    const blocks = out.messages[0]!.content as ContentBlock[]
    expect(blocks[0]).toMatchObject({ source: { kind: 'base64' } })
  })

  test('支持视频时只在请求副本中读取路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-video-'))
    const path = join(dir, 'clip.mp4').replaceAll('\\', '/')
    const bytes = Buffer.from(mp4Bytes(10, 640, 360))
    await writeFile(path, bytes)
    const original: WireMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
        ],
      },
    ]

    const out = await materialize(req(original), media(true, true), null)
    expect((original[0]!.content as ContentBlock[])[0]).toMatchObject({
      source: { kind: 'path', path },
    })
    expect((out.messages[0]!.content as ContentBlock[])[0]).toMatchObject({
      type: 'video',
      source: { kind: 'base64', data: bytes.toString('base64') },
      meta: null,
    })
  })

  /** 内联上限以内的视频完整内联到请求副本，首尾字节不变。 */
  test('内联上限以内的本地视频整份进入请求副本', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-video-large-'))
    const path = join(dir, 'clip.mp4').replaceAll('\\', '/')
    const bytes = Buffer.from(mp4Bytes(10, 640, 360, MEDIA_RETAIN_HIGH_BYTES))
    await writeFile(path, bytes)

    const out = await materialize(
      req([
        {
          role: 'user',
          content: [
            { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
          ],
        },
      ]),
      media(true, true),
      null,
    )
    const block = (out.messages[0]!.content as ContentBlock[])[0]
    expect(block).toMatchObject({ type: 'video', source: { kind: 'base64' }, meta: null })
    if (block?.type !== 'video' || block.source.kind !== 'base64') throw new Error('视频未物化')
    const decoded = Buffer.from(block.source.data, 'base64')
    expect(decoded.byteLength).toBe(bytes.length)
    expect(decoded[0]).toBe(bytes[0])
    expect(decoded[decoded.length - 1]).toBe(bytes[bytes.length - 1])
  })

  test('支持路径媒体的适配器接收原路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-video-path-'))
    const path = join(dir, 'clip.mp4').replaceAll('\\', '/')
    await writeFile(path, mp4Bytes(10, 640, 360))
    const out = await materialize(
      req([
        {
          role: 'user',
          content: [
            { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
          ],
        },
      ]),
      media(true, true, true),
      null,
    )
    expect((out.messages[0]?.content as ContentBlock[])[0]).toEqual({
      type: 'video',
      mimeType: 'video/mp4',
      source: { kind: 'path', path },
      meta: null,
    })
  })

  /** 用户附件中的视频是路径块：对不接受原生视频但接受图片的模型，由说明指向 read_file 抽帧，不另设实现。 */
  /** 模型接受原生视频但不能上传时：超过内联上限的视频改为指向 read_file 抽帧的说明。 */
  test('接受原生视频、超过内联上限且不能上传时替换为说明；能上传时传递路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-video-big-'))
    const path = join(dir, 'big.mp4').replaceAll('\\', '/')
    await writeFile(path, mp4Bytes(10, 640, 360, 9 * 1024 * 1024))
    const send = (caps: Parameters<typeof materialize>[1]) =>
      materialize(
        req([
          {
            role: 'user',
            content: [
              { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
            ],
          },
        ]),
        caps,
        null,
      ).then((out) => (out.messages[0]?.content as ContentBlock[])[0])
    const inline = (await send({ image: true, video: NATIVE })) as { type: string; text: string }
    expect(inline.type).toBe('text')
    expect(inline.text).toContain('9.0 MB')
    expect(inline.text).toContain('read_file')
    expect(
      await send({
        image: true,
        video: UPLOADING,
        mediaPaths: true,
        mediaUploadAbove: 2 * 1024 * 1024,
      }),
    ).toEqual({ type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null })
  })

  test('不接受原生视频但接受图片：路径视频替换为指向 read_file 的说明', async () => {
    const path = '/ws/clip.mp4'
    const block = (image: boolean | null) =>
      materialize(
        req([
          {
            role: 'user',
            content: [
              { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
            ],
          },
        ]),
        media(image, false),
        null,
      ).then((out) => (out.messages[0]?.content as ContentBlock[])[0])
    expect(await block(true)).toEqual({
      type: 'text',
      text: `［视频 ${path}：当前模型或接口不接受原生视频输入，此视频未发送；需要画面时用 read_file 读取此路径，将按时间抽取若干帧］`,
    })
    const noImages = (await block(false)) as { text: string }
    expect(noImages.text).not.toContain('read_file')
  })

  test('模型或适配器不支持视频时不发送视频块', async () => {
    const out = await materialize(
      req([
        {
          role: 'user',
          content: [
            {
              type: 'video',
              mimeType: 'video/mp4',
              source: { kind: 'base64', data: 'QUJD' },
              meta: null,
            },
          ],
        },
      ]),
      media(true, false),
      null,
    )
    const blocks = out.messages[0]!.content as ContentBlock[]
    expect(blocks.some((b) => b.type === 'video')).toBe(false)
    expect(blocks[0]).toMatchObject({ type: 'text' })
  })
})

describe('收纳', () => {
  /**
   * 带图片的工具结果必须能被收纳。
   *
   * 若非字符串内容原样保留，一张数 MB 的截图会在此后每一轮
   * 完整重发，直到超出窗口；收纳的用途正是把大段正文替换为一句说明。
   */
  test('丢弃图像块，只保留收纳后的信封', () => {
    const m: WireMessage = {
      role: 'tool',
      toolCallId: 'c1',
      content: [
        { type: 'text', text: envelope },
        { type: 'image', mimeType: 'image/png', source: { kind: 'path', path: '/tmp/a.png' } },
      ],
      _record: 'rn_1:st_1',
    }
    const out = condenseMessage(m)
    expect(typeof out.content).toBe('string')
    const env = JSON.parse(out.content as string) as Record<string, unknown>
    // 收纳后的信封给出执行记录地址，接口生成的调用编号不进入正文。
    expect(env.step_id).toBe('rn_1:st_1')
    expect(out.content as string).not.toContain('c1')
    // 正文替换为标记，模型仍能依据信封中的定位符重新读取。
    expect(env.result_omitted).toBe(true)
    expect(env.result).toBeUndefined()
    // 丢弃图像必须留下标记：收纳后的信封与新生成的成功信封结构相同，缺少该字段时模型会认为图片仍然可见。
    expect(env.images_omitted).toBe(IMAGES_OMITTED)
  })

  test('图像省略标记在再收纳时逐字保留', () => {
    const m: WireMessage = {
      role: 'tool',
      toolCallId: 'c1',
      content: [
        { type: 'text', text: envelope },
        { type: 'image', mimeType: 'image/png', source: { kind: 'path', path: '/tmp/a.png' } },
      ],
    }
    const once = condenseMessage(m)
    const twice = condenseMessage(once)
    expect(twice.content).toBe(once.content)
    expect((JSON.parse(twice.content as string) as Record<string, unknown>).images_omitted).toBe(
      IMAGES_OMITTED,
    )
  })
})

describe('媒体移出后的替换说明', () => {
  const withImage = (): WireMessage => ({
    role: 'tool',
    toolCallId: 'c1',
    content: [
      { type: 'text', text: envelope },
      { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QUJD' } },
    ],
  })

  /** 信封保留 `result`，只移除图像块并添加标记；模型据此得知图片已不在请求中。 */
  test('带图片的工具结果替换为 images_omitted 信封，保留 result', () => {
    const out = omitImages(withImage(), 'omitted')
    expect(typeof out.content).toBe('string')
    const env = JSON.parse(out.content as string) as Record<string, unknown>
    expect(env.images_omitted).toBe(IMAGES_OMITTED)
    expect(env.result).toEqual({ lines: 1 })
    expect(out.content as string).not.toContain('QUJD')
  })

  /**
   * 标记只写 `true` 或只写「已提供」时，模型读取信封后会判断自己从未收到过这张图片，
   * 向用户否认此前的检查并反复重新读取。写为「你已看过」则超出传输记录能证明的事实：
   * 端点收到请求不等于模型读取了图片。标记写明此前已发送、现已移出以及取回方式。
   */
  test('省略标记只陈述传输事实并给出取回方式', () => {
    const env = JSON.parse(omitImages(withImage(), 'omitted').content as string) as Record<
      string,
      unknown
    >
    expect(env.images_omitted).toContain('此前已随请求发送给你')
    expect(env.images_omitted).toContain('现已从请求中移出')
    expect(env.images_omitted).toContain('read_history')
    expect(env.images_omitted).toContain('step_id')
    expect(env.images_omitted).not.toContain('看过')
  })

  /** 用户消息的附件媒体替换为一行说明，正文不变；路径位于附件说明中，替换说明指向它。 */
  test('用户消息的附件媒体替换为说明，保留正文', () => {
    const user: WireMessage = {
      role: 'user',
      content: [
        { type: 'image', mimeType: 'image/jpeg', source: { kind: 'base64', data: 'QUJD' } },
        { type: 'text', text: '看看这张图\n（附件 a.jpg：D:/x/a.jpg）' },
      ],
    }
    const out = omitImages(user, 'omitted')
    expect(out.content).toEqual([
      { type: 'text', text: ATTACHMENT_MEDIA_OMITTED },
      { type: 'text', text: '看看这张图\n（附件 a.jpg：D:/x/a.jpg）' },
    ])
  })

  /** 投影在每次请求时执行：无媒体时必须返回原引用，有媒体时产物必须逐字稳定，否则前缀缓存全部失效。 */
  test('无媒体原引用返回，有媒体两次产物逐字相同', () => {
    const plain: WireMessage = { role: 'tool', toolCallId: 'c2', content: envelope }
    expect(omitImages(plain, 'omitted')).toBe(plain)
    const user: WireMessage = { role: 'user', content: 'x' }
    expect(omitImages(user, 'omitted')).toBe(user)
    expect(omitImages(withImage(), 'omitted').content).toBe(
      omitImages(withImage(), 'omitted').content,
    )
  })

  /** 移出后的信封再次收纳后仍带标记，两条路径的产物结构相同。 */
  test('省略后的信封经收纳仍标 images_omitted', () => {
    const env = JSON.parse(
      condenseMessage(omitImages(withImage(), 'omitted')).content as string,
    ) as Record<string, unknown>
    expect(env.images_omitted).toBe(IMAGES_OMITTED)
  })
})

describe('媒体字节与视频发送方式估算', () => {
  /** 解码后恰为 `bytes` 字节的 base64 图片。 */
  const shot = (bytes: number): ContentBlock => ({
    type: 'image',
    mimeType: 'image/jpeg',
    source: { kind: 'base64', data: 'A'.repeat(Math.ceil((bytes * 4) / 3)) },
  })
  const MB = 1024 * 1024
  /** 接受图片与原生视频、适配器只支持内联：大多数原生视频接口的发送方式。 */
  const CAPS: InputMediaCapabilities = { image: true, video: NATIVE }
  const result = (id: string, bytes: number): WireMessage => ({
    role: 'tool',
    toolCallId: id,
    content: [{ type: 'text', text: envelope }, shot(bytes)],
  })

  test('base64 按解码后的字节计，内联的路径视频按文件大小计，无法读取时记 0', async () => {
    expect(mediaBytes(result('c', MB), CAPS)).toBeGreaterThanOrEqual(MB)
    const dir = await mkdtemp(join(tmpdir(), 'qywork-media-'))
    const path = join(dir, 'clip.mp4')
    await writeFile(path, mp4Bytes(10, 640, 360, 3 * MB))
    const video: WireMessage = {
      role: 'user',
      content: [
        { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path }, meta: null },
      ],
    }
    expect(mediaBytes(video, CAPS)).toBe(3 * MB)
    const gone: WireMessage = {
      role: 'user',
      content: [
        {
          type: 'video',
          mimeType: 'video/mp4',
          source: { kind: 'path', path: join(dir, 'x.mp4') },
          meta: null,
        },
      ],
    }
    expect(mediaBytes(gone, CAPS)).toBe(0)
  })

  /**
   * 路径视频按本轮的发送方式计算：上传为地址的、超过内联上限且不能上传的（改用抽帧）、模型不接受的均不进入请求体，记为 0。
   * 若一律按文件大小计算，上传为地址的大视频会被计为数十 MB，使估算虚高。
   */
  test('路径视频按发送方式计字节：上传、抽帧、不接受均记 0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-media-'))
    const big = join(dir, 'big.mp4')
    await writeFile(big, mp4Bytes(10, 640, 360, 9 * MB))
    const video: WireMessage = {
      role: 'user',
      content: [
        { type: 'video', mimeType: 'video/mp4', source: { kind: 'path', path: big }, meta: null },
      ],
    }
    const upload = { ...CAPS, video: UPLOADING, mediaPaths: true, mediaUploadAbove: 2 * MB }
    expect(mediaBytes(video, upload)).toBe(0)
    expect(mediaBytes(video, CAPS)).toBe(0)
    expect(mediaBytes(video, { image: true, video: null })).toBe(0)
    const meta = (bytes: number) => ({
      bytes,
      seconds: 10,
      size: { width: 640, height: 360 },
      audio: false,
    })
    expect(videoDelivery(meta(9 * MB), UPLOADING, 2 * MB)).toBe('upload')
    expect(videoDelivery(meta(9 * MB), NATIVE, undefined)).toBe('frames')
    expect(videoDelivery(meta(MB), NATIVE, undefined)).toBe('inline')
    expect(videoDelivery(meta(MB), null, undefined)).toBe('frames')
    // 上传为地址的视频不计字节，因此始终保留在请求中，模型在此后每一步都能读取。
  })

  test('模型不接受图片时图片不计字节', () => {
    expect(mediaBytes(result('c', MB), { image: false, video: null })).toBe(0)
  })
})

describe('缩略图级的图片标记', () => {
  const withImage = (): WireMessage => ({
    role: 'tool',
    toolCallId: 'c1',
    content: [
      { type: 'text', text: envelope },
      { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QUJD' } },
    ],
  })

  /** 信封加入 `images_reduced`，图片块保留原引用并标记 `thumbnail`，由发送前物化缩小。 */
  test('工具结果的信封标记 images_reduced，图片块标记 thumbnail', () => {
    const out = omitImages(withImage(), 'thumbnail')
    const [text, image] = out.content as ContentBlock[]
    const env = JSON.parse((text as { text: string }).text) as Record<string, unknown>
    expect(env.images_reduced).toBe(IMAGES_REDUCED)
    expect(env.result).toEqual({ lines: 1 })
    expect(image).toEqual({
      type: 'image',
      mimeType: 'image/png',
      source: { kind: 'base64', data: 'QUJD' },
      thumbnail: true,
    })
    expect(omitImages(withImage(), 'thumbnail')).toEqual(out)
  })

  test('用户消息的附件图片标记 thumbnail，正文前加一行说明', () => {
    const user: WireMessage = {
      role: 'user',
      content: [
        { type: 'image', mimeType: 'image/jpeg', source: { kind: 'base64', data: 'QUJD' } },
        { type: 'text', text: '（附件 a.jpg：D:/x/a.jpg）' },
      ],
    }
    expect(omitImages(user, 'thumbnail').content).toEqual([
      { type: 'text', text: ATTACHMENT_IMAGES_REDUCED },
      {
        type: 'image',
        mimeType: 'image/jpeg',
        source: { kind: 'base64', data: 'QUJD' },
        thumbnail: true,
      },
      { type: 'text', text: '（附件 a.jpg：D:/x/a.jpg）' },
    ])
  })

  /** 压缩收纳缩略图形态的工具结果时与原图形态相同：丢弃图片并标记 `images_omitted`。 */
  test('缩略图形态经收纳后标 images_omitted', () => {
    const env = JSON.parse(
      condenseMessage(omitImages(withImage(), 'thumbnail')).content as string,
    ) as Record<string, unknown>
    expect(env.images_omitted).toBe(IMAGES_OMITTED)
    expect(env.images_reduced).toBeUndefined()
  })

  /** 缩略图位于缓存断点之前，每次请求重新物化，字节必须相同；适配器不会收到 `thumbnail` 字段。 */
  test('物化后长边为缩略图尺寸，两次输出逐字相同', async () => {
    const photon = await import('@silvia-odwyer/photon-node')
    const width = 1568
    const height = 882
    const pixels = new Uint8Array(width * height * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      const x = (i / 4) % width
      const y = Math.floor(i / 4 / width)
      pixels[i] = (x * 7) % 256
      pixels[i + 1] = (y * 5) % 256
      pixels[i + 2] = ((x ^ y) * 3) % 256
      pixels[i + 3] = 255
    }
    const original = new photon.PhotonImage(pixels, width, height).get_bytes_jpeg(90)
    const message: WireMessage = {
      role: 'tool',
      toolCallId: 'c1',
      content: [
        { type: 'text', text: envelope },
        {
          type: 'image',
          mimeType: 'image/jpeg',
          source: { kind: 'base64', data: Buffer.from(original).toString('base64') },
          thumbnail: true,
        },
      ],
    }
    const send = async () => {
      const out = await materialize(req([message]), media(true), null)
      return (out.messages[0]!.content as ContentBlock[])[1]!
    }
    const first = await send()
    expect(first).not.toHaveProperty('thumbnail')
    expect(first.type === 'image' && first.mimeType).toBe('image/jpeg')
    const data = first.type === 'image' && first.source.kind === 'base64' ? first.source.data : ''
    const bytes = Buffer.from(data, 'base64')
    expect(bytes.length).toBeLessThan(original.length)
    const decoded = photon.PhotonImage.new_from_byteslice(new Uint8Array(bytes))
    expect([decoded.get_width(), decoded.get_height()]).toEqual([THUMBNAIL_EDGE, 432])
    expect(await send()).toEqual(first)
  })

  test('原图无法解码时替换为说明', async () => {
    const message: WireMessage = {
      role: 'tool',
      toolCallId: 'c1',
      content: [
        { type: 'text', text: envelope },
        {
          type: 'image',
          mimeType: 'image/png',
          source: { kind: 'base64', data: 'QUJD' },
          thumbnail: true,
        },
      ],
    }
    const out = await materialize(req([message]), media(true), null)
    expect((out.messages[0]!.content as ContentBlock[])[1]).toEqual({
      type: 'text',
      text: '［图片：无法生成缩略图，此图片未发送］',
    })
  })
})

describe('缩略图级恢复', () => {
  const MB = 1024 * 1024
  const AUDIO: AudioRule = {
    tokensPerSecond: 20,
    maxSeconds: 1200,
    maxDataUrlBytes: 50 * MB,
    maxDecodedBytes: 64 * MB,
  }
  const CAPS: InputMediaCapabilities = { image: true, video: NATIVE, audio: AUDIO }
  const rules = (caps: InputMediaCapabilities) => ({
    caps,
    replay: reasoningReplay(lookupModel('claude-opus-5', 'anthropic_messages')),
    envelope: '',
    definitions: null,
  })
  const call = (id: string): WireMessage => ({
    role: 'assistant',
    content: '',
    toolCalls: [{ id, name: 'read_file', arguments: {} }],
  })
  const imageMessage = (id: string, bytes = 300 * 1024): WireMessage => ({
    role: 'tool',
    toolCallId: id,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ call_id: id, tool: 'read_file', status: 'success', executed: true }),
      },
      {
        type: 'image',
        mimeType: 'image/jpeg',
        source: { kind: 'resource', resourceId: `rs_${id}`, bytes, size: null },
      },
    ],
  })
  const imageSteps = (count: number): WireMessage[] =>
    Array.from({ length: count }, (_, i) => [call(`c${i}`), imageMessage(`c${i}`)]).flat()
  const audioVideo = (audioBytes: number): WireMessage => ({
    role: 'user',
    content: [
      { type: 'text', text: '看音频与视频' },
      {
        type: 'audio',
        mimeType: 'audio/wav',
        source: { kind: 'resource', resourceId: 'rs_audio', bytes: audioBytes, size: null },
        meta: { seconds: 10, bytes: audioBytes },
      },
      {
        type: 'video',
        mimeType: 'video/mp4',
        source: { kind: 'resource', resourceId: 'rs_video', bytes: 2048, size: null },
        meta: null,
      },
    ],
  })

  test('缩略图级只缩小已答复图片：缩略图合计超过上限也不产生 images_omitted，音频与视频保留', () => {
    const raw: WireMessage[] = [
      audioVideo(1024),
      ...imageSteps(84),
      { role: 'assistant', content: '完成' },
    ]
    const caps: InputMediaCapabilities = {
      ...CAPS,
      mediaRecovery: { level: 'thumbnail', budget: 2 * MB },
    }
    const plan = shrinkImages(raw, caps, 2 * MB)
    expect(plan.levels.size).toBe(84)
    expect(plan.levels.size * THUMBNAIL_BYTES).toBeGreaterThan(5 * MB)
    expect(plan.saved).toBeGreaterThan(0)
    const { messages } = assembleMessages(raw, (m) => m, rules(caps))
    const json = JSON.stringify(messages)
    expect(json).not.toContain('images_omitted')
    expect(json).not.toContain('已移出')
    const reduced = messages.filter((m) => {
      if (m.role !== 'tool' || !Array.isArray(m.content)) return false
      const text = m.content.find((b) => b.type === 'text')
      if (!text || text.type !== 'text') return false
      return (JSON.parse(text.text) as Record<string, unknown>).images_reduced !== undefined
    })
    expect(reduced).toHaveLength(84)
    const blocks = messages[0]!.content as ContentBlock[]
    expect(blocks.some((b) => b.type === 'audio')).toBe(true)
    expect(blocks.some((b) => b.type === 'video')).toBe(true)
    const images = messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((b) => b.type === 'image') : [],
    )
    expect(images).toHaveLength(84)
    for (const img of images) expect(img.type === 'image' && img.thumbnail).toBe(true)
  })

  test('缩略图级与未设置恢复级别时，音频、视频均保留且处理结果相同', () => {
    const raw: WireMessage[] = [
      audioVideo(9 * MB),
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '继续' },
    ]
    const plain = assembleMessages(raw, (m) => m, rules(CAPS)).messages
    const throttled = assembleMessages(
      raw,
      (m) => m,
      rules({ ...CAPS, mediaRecovery: { level: 'thumbnail', budget: MB } }),
    ).messages
    expect(throttled).toEqual(plain)
    const blocks = plain[0]?.content as ContentBlock[]
    expect(blocks.filter((b) => b.type === 'audio')).toHaveLength(1)
    expect(blocks.filter((b) => b.type === 'video')).toHaveLength(1)
    expect(JSON.stringify(plain)).not.toContain('已移出')
  })

  test('音视频合计超过 8 MB、未压缩时全部保留', () => {
    const audios: ContentBlock[] = Array.from({ length: 10 }, (_, i) => ({
      type: 'audio',
      mimeType: 'audio/wav',
      source: { kind: 'resource', resourceId: `rs_audio_${i}`, bytes: MB, size: null },
      meta: { seconds: 10, bytes: MB },
    }))
    const video: ContentBlock = {
      type: 'video',
      mimeType: 'video/mp4',
      source: { kind: 'resource', resourceId: 'rs_video_big', bytes: 3 * MB, size: null },
      meta: { seconds: 10, bytes: 3 * MB, size: { width: 640, height: 360 }, audio: false },
    }
    const raw: WireMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '看音视频' }, ...audios, video] },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '继续' },
    ]
    const out = assembleMessages(raw, (m) => m, rules(CAPS)).messages
    const blocks = out[0]!.content as ContentBlock[]
    expect(blocks.filter((b) => b.type === 'audio')).toHaveLength(10)
    expect(blocks.filter((b) => b.type === 'video')).toHaveLength(1)
    expect(JSON.stringify(out)).not.toContain('已移出')
  })

  test('压缩后收纳轮次的音视频被移出，请求体变小', () => {
    const audio: ContentBlock = {
      type: 'audio',
      mimeType: 'audio/wav',
      source: { kind: 'resource', resourceId: 'rs_audio_condense', bytes: MB, size: null },
      meta: { seconds: 10, bytes: MB },
    }
    const video: ContentBlock = {
      type: 'video',
      mimeType: 'video/mp4',
      source: { kind: 'resource', resourceId: 'rs_video_condense', bytes: 3 * MB, size: null },
      meta: { seconds: 10, bytes: 3 * MB, size: { width: 640, height: 360 }, audio: false },
    }
    const tool = (id: string, block: ContentBlock): WireMessage => ({
      role: 'tool',
      toolCallId: id,
      content: [{ type: 'text', text: envelope }, block],
      _record: `r:${id}`,
    })
    const raw: WireMessage[] = [
      { role: 'user', content: '读取媒体' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c0', name: 'read_file', arguments: {} }],
      },
      tool('c0', audio),
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: {} }],
      },
      tool('c1', video),
      { role: 'assistant', content: '已读取' },
      { role: 'user', content: '继续' },
    ]
    const before = assembleMessages(raw, (m) => m, rules(CAPS)).messages
    const condensed = assembleMessages(
      raw,
      (messages) => messages.map((m) => condenseMessage(m)),
      rules(CAPS),
    ).messages
    const json = JSON.stringify(condensed)
    expect(json).not.toContain('"type":"audio"')
    expect(json).not.toContain('"type":"video"')
    expect(json).toContain('audio_omitted')
    expect(json).toContain('images_omitted')
    expect(payloadSnapshotOf(req(condensed), undefined, CAPS).bytes).toBeLessThan(
      payloadSnapshotOf(req(before), undefined, CAPS).bytes,
    )
  })

  test('缩略图级的节省估算只计图片缩小，与装配结果一致', () => {
    const raw: WireMessage[] = [
      audioVideo(1024),
      ...imageSteps(20),
      { role: 'assistant', content: '完成' },
    ]
    const caps: InputMediaCapabilities = {
      ...CAPS,
      mediaRecovery: { level: 'thumbnail', budget: 2 * MB },
    }
    const plan = shrinkImages(raw, caps, 2 * MB)
    expect(plan.levels.size).toBeGreaterThan(0)
    expect(plan.saved).toBeGreaterThan(0)
    const { messages } = assembleMessages(raw, (m) => m, rules(caps))
    const marked = messages.flatMap((m, i) =>
      Array.isArray(m.content) && m.content.some((b) => b.type === 'image' && b.thumbnail)
        ? [i]
        : [],
    )
    expect(marked).toEqual([...plan.levels.keys()])
    const saved = [...plan.levels.keys()].reduce(
      (n, i) => n + mediaBytes(raw[i]!, caps) - thumbnailBytes(raw[i]!, caps),
      0,
    )
    expect(plan.saved).toBe(saved)
  })
})

/**
 * 正文库引用与它物化后的 base64 计入同样的字节：媒体字节估算与请求账的 `requestBytes` 都不随形态变化。
 * 引用按自身长度计时，带图请求的 `requestBytes` 只有数十字节，与响应头时间、413 拒绝的对照失效。
 */
test('正文库引用与等价的 base64 计入相同的媒体字节与请求体字节', () => {
  const bytes = 30_000
  const data = Buffer.alloc(bytes, 3).toString('base64')
  const as = (source: ContentBlock & { type: 'image' }): WireMessage => ({
    role: 'tool',
    toolCallId: 'c1',
    content: [{ type: 'text', text: envelope }, source],
  })
  const inline = as({ type: 'image', mimeType: 'image/png', source: { kind: 'base64', data } })
  const stored = as({
    type: 'image',
    mimeType: 'image/png',
    source: { kind: 'resource', resourceId: 'rs_0mvdn1ek80000twshi9', bytes, size: null },
  })
  const caps: InputMediaCapabilities = { image: true, video: null }
  expect(mediaBytes(stored, caps)).toBe(bytes)
  expect(mediaBytes(inline, caps)).toBe(bytes)
  expect(payloadSnapshotOf(req([stored])).bytes).toBe(payloadSnapshotOf(req([inline])).bytes)
  expect(payloadSnapshotOf(req([stored]), null, caps)).toEqual(payloadSnapshotOf(req([stored])))
})

test('移出说明提供历史回查地址，不将固定字节数表述为普通请求的图片限制', () => {
  expect(IMAGES_OMITTED).toContain('read_history 按 step_id')
  expect(IMAGES_OMITTED).not.toContain('MB')
})
