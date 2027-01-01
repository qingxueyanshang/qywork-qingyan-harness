/** 覆盖安卓宿主探测、时间线实际编码配置和音轨检查。系统编解码器由测试替身代替。 */
import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { CanvasSink, Input, type InputAudioTrack, InputVideoTrack } from 'mediabunny'
import { renderTimeline } from './render.ts'

const host = readFileSync(
  new URL(
    '../../../../android/app/src/main/kotlin/dev/qywork/android/VideoCodecHost.kt',
    import.meta.url,
  ),
  'utf8',
)
const script = host.match(/private const val PROBE = """([\s\S]*?)"""/)![1]!

class Canvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext() {
    return { fillRect() {}, drawImage() {} }
  }
}

async function probe(supports: (config: VideoEncoderConfig) => boolean, audio = true) {
  const page = { OfflineAudioContext: class {} } as {
    __QYWORK_TIMELINE__?: boolean
    __QYWORK_TIMELINE_ENCODER__?: (
      width: number,
      height: number,
      fps: number,
    ) => Promise<{ codec: string; bitrate: number; audioBitrate: number } | null>
  }
  const decoder = { isConfigSupported: async () => ({ supported: true }) }
  await runInNewContext(script, {
    window: page,
    top: page,
    OffscreenCanvas: Canvas,
    VideoDecoder: decoder,
    AudioDecoder: decoder,
    AudioEncoder: {
      isConfigSupported: async (c: AudioEncoderConfig) => ({
        supported: audio && c.bitrate === 128000,
      }),
    },
    VideoEncoder: {
      isConfigSupported: async (c: VideoEncoderConfig) => ({ supported: supports(c) }),
    },
  })
  return page
}

test('仅支持 AVC Baseline 的主框架按实际输出重新选择，保留 AAC；缺少编码器不开放', async () => {
  const supported = (config: VideoEncoderConfig) =>
    config.codec === 'avc1.42001f' && config.bitrate === 4000000 && config.framerate === 30
  const page = await probe(supported)
  expect(page.__QYWORK_TIMELINE__).toBe(true)
  const choose = page.__QYWORK_TIMELINE_ENCODER__!
  expect(await choose(720, 1280, 30)).toEqual({
    codec: 'avc1.42001f',
    bitrate: 4000000,
    audioBitrate: 128000,
  })
  expect(await choose(1920, 1080, 30)).toBeNull()
  expect((await probe(() => false)).__QYWORK_TIMELINE__).not.toBe(true)
  expect((await probe(supported, false)).__QYWORK_TIMELINE__).not.toBe(true)
  const high = (await probe(() => true)).__QYWORK_TIMELINE_ENCODER__!
  expect((await high(1920, 1080, 30))?.codec).toBe('avc1.640028')
  expect((await high(3840, 2160, 30))?.codec).toBe('avc1.640033')
})

test('时间线首帧经 CanvasSource 实际配置为已探测的 Baseline、720p、30 帧和 4 Mbps', async () => {
  const supported = (c: VideoEncoderConfig) => c.codec === 'avc1.42001f' && c.bitrate === 4000000
  const page = await probe(supported)
  const track = Object.create(InputVideoTrack.prototype, {
    displayWidth: { value: 1280 },
    displayHeight: { value: 720 },
    canDecode: { value: async () => true },
  })
  const video = spyOn(Input.prototype, 'getPrimaryVideoTrack').mockResolvedValue(track)
  const pictures = spyOn(CanvasSink.prototype, 'canvasesAtTimestamps').mockImplementation(
    async function* () {
      yield {
        canvas: new Canvas(1280, 720) as unknown as OffscreenCanvas,
        timestamp: 0,
        duration: 1 / 30,
      }
    },
  )
  let configured: VideoEncoderConfig | undefined
  const globals = {
    __QYWORK_TIMELINE_ENCODER__: page.__QYWORK_TIMELINE_ENCODER__,
    OffscreenCanvas: Canvas,
    VideoFrame: class {
      codedWidth = 1280
      codedHeight = 720
      displayWidth = 1280
      displayHeight = 720
      format = 'RGBA'
      timestamp = 0
      duration = 33333
      colorSpace = {}
      close() {}
    },
    VideoEncoder: class {
      static async isConfigSupported(c: VideoEncoderConfig) {
        return { supported: supported(c) }
      }
      configure(config: VideoEncoderConfig) {
        configured = config
        throw new Error('已取得系统编码配置')
      }
      close() {}
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  try {
    Object.assign(globalThis, globals)
    await expect(
      renderTimeline(
        [{ url: 'https://example.test/clip.mp4', name: '片段', in: 0, out: 1 / 30 }],
        true,
        () => {},
        new AbortController().signal,
        async () => {},
      ),
    ).rejects.toThrow('已取得系统编码配置')
    expect(configured).toMatchObject({
      codec: 'avc1.42001f',
      width: 1280,
      height: 720,
      framerate: 30,
      bitrate: 4000000,
      bitrateMode: 'variable',
      avc: { format: 'avc' },
    })
  } finally {
    pictures.mockRestore()
    video.mockRestore()
    for (const key of Object.keys(globals)) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('原片存在但无法解码的音轨时，导出必须在写入前报告具体片段', async () => {
  const video = spyOn(Input.prototype, 'getPrimaryVideoTrack').mockResolvedValue({
    displayWidth: 640,
    displayHeight: 360,
    canDecode: async () => true,
  } as InputVideoTrack)
  const track = spyOn(Input.prototype, 'getPrimaryAudioTrack').mockResolvedValue({
    codec: 'aac',
    canDecode: async () => false,
  } as InputAudioTrack)
  const output: number[] = []
  try {
    await expect(
      renderTimeline(
        [{ url: 'https://example.test/input.mp4', name: '现场.mp4', in: 0, out: 2 }],
        false,
        () => {},
        new AbortController().signal,
        async (bytes) => {
          output.push(bytes.length)
        },
      ),
    ).rejects.toThrow('「现场.mp4」的音频编码')
    expect(output).toEqual([])
  } finally {
    video.mockRestore()
    track.mockRestore()
  }
})
