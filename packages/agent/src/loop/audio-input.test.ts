/** 覆盖音频内联限制、媒体预算、上下文估算与视频引用在混合消息中的保留。 */
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ChatRequest,
  type ContentBlock,
  estimateContent,
  lookupModel,
  reasoningReplay,
  type WireMessage,
} from '@qywork/ai'
import { condenseMessage } from '../compaction.ts'
import { outcomeTokens } from '../delivery.ts'
import { audioMetaOf } from '../media-duration.ts'
import { mp4Bytes } from '../mp4.test-helper.ts'
import { videoMetaOf } from '../video-meta.ts'
import {
  assembleMessages,
  audioCause,
  materialize,
  mediaBytes,
  mediaCapabilitiesOf,
  payloadSnapshotOf,
  runDensity,
  toolMessageContent,
} from './request.ts'

const spec = lookupModel('gpt-6.3-astra', 'openai_responses')
const adapter = {
  spec,
  transmits: { effort: true, audio: true, video: true, mediaPaths: true, mediaUploadAbove: 0 },
}
const density = runDensity(adapter)
const caps = mediaCapabilitiesOf(adapter, { density, imagesRejected: false, videosRejected: false })
const req = (messages: WireMessage[]): ChatRequest => ({
  model: spec.id,
  messages,
  system: [],
  tools: [],
  maxOutputTokens: null,
})
const mb = 1024 * 1024

test('不支持的音频格式不发送，不影响同条可用音频，也不计入占用', async () => {
  const sound = (mimeType: string): ContentBlock => ({
    type: 'audio',
    mimeType,
    source: { kind: 'base64', data: 'AQI=' },
    meta: { seconds: 1, bytes: 2 },
  })
  const good = sound('audio/mpeg')
  const unsupported = [sound('audio/flac'), sound('audio/aac'), sound('audio/pcm')]
  const content = [...unsupported, good]
  const sent = await materialize(req([{ role: 'user', content }]), caps, null)
  expect(estimateContent(unsupported, density)).toBe(0)
  expect(sent.messages[0]!.content).toEqual([
    { type: 'text', text: expect.stringContaining('转换为 WAV 或 MP3') },
    { type: 'text', text: expect.stringContaining('转换为 WAV 或 MP3') },
    { type: 'text', text: expect.stringContaining('采样率') },
    good,
  ])
})

test('音频单段时长、含前缀的 data URL 与累计解码字节分别限制，超限不影响其他媒体', async () => {
  const rule = caps.audio!
  const mime = 'audio/wav'
  const bytes = Math.floor((50 * mb - `data:${mime};base64,`.length) / 4) * 3
  expect(audioCause({ bytes, seconds: 1200 }, mime, rule)).toBeNull()
  expect(audioCause({ bytes: bytes + 1, seconds: 60 }, mime, rule)).toContain('50 MiB')
  expect(audioCause({ bytes: 10, seconds: 1200.01 }, mime, rule)).toContain('20 分钟')
  expect(rule.maxDecodedBytes).toBe(64 * mb)
  const audio: ContentBlock = {
    type: 'audio',
    mimeType: mime,
    source: { kind: 'base64', data: 'AQI=' },
    meta: { seconds: 1, bytes: 2 },
  }
  const image: ContentBlock = {
    type: 'image',
    mimeType: 'image/png',
    source: { kind: 'base64', data: 'QUJD' },
  }
  const content = [audio, audio, audio, image]
  const result = await materialize(
    req([{ role: 'user', content }]),
    { ...caps, audio: { ...rule, maxDecodedBytes: 4 } },
    null,
  )
  expect(result.messages[0]!.content).toEqual([
    audio,
    audio,
    { type: 'text', text: expect.stringContaining('分批') },
    image,
  ])
  expect(content[2]).toBe(audio)
})

test('客户端引用的视频不受内联上限影响，音频换出保留同条图片、视频与读取指引', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qywork-mixed-'))
  const path = join(root, 'v.mp4')
  const pic = join(root, 'pic.png')
  const song = join(root, 'song.m4a')
  await writeFile(path, mp4Bytes(7200, 3840, 2160, 9 * mb))
  await writeFile(pic, Buffer.from([1, 2, 3]))
  await writeFile(song, mp4Bytes(60, 0, 0, 9 * mb))
  const video: ContentBlock = {
    type: 'video',
    mimeType: 'video/mp4',
    source: { kind: 'path', path },
    meta: videoMetaOf(path),
  }
  const image: ContentBlock = {
    type: 'image',
    mimeType: 'image/png',
    source: { kind: 'path', path: pic },
  }
  const audio: ContentBlock = {
    type: 'audio',
    mimeType: 'audio/mp4',
    source: { kind: 'path', path: song },
    meta: audioMetaOf(song),
  }
  const user: WireMessage = { role: 'user', content: [audio, video, image] }
  expect(estimateContent([audio], density)).toBe(600)
  expect(mediaBytes(user, caps)).toBe(9 * mb + 3)
  expect(
    payloadSnapshotOf(req([{ role: 'user', content: [video] }]), density.video).bytes,
  ).toBeLessThan(1024)
  const result = await materialize(req([user]), { ...caps, audio: null }, null)
  expect(result.messages[0]!.content).toEqual([
    { type: 'text', text: expect.stringContaining('未发送音频内容') },
    video,
    { ...image, source: { kind: 'base64', data: 'AQID' } },
  ])
  const limited = mediaCapabilitiesOf(adapter, {
    density: { ...density, audio: null },
    imagesRejected: false,
    videosRejected: false,
  })
  const tooLarge = await materialize(req([user]), limited, null)
  expect(tooLarge.messages[0]!.content).toEqual([
    { type: 'text', text: expect.stringContaining('请求体过大') },
    video,
    { ...image, source: { kind: 'base64', data: 'AQID' } },
  ])
  const { messages } = assembleMessages([user, { role: 'assistant', content: '完成' }], (m) => m, {
    caps,
    definitions: null,
    replay: reasoningReplay(spec),
    envelope: '',
  })
  expect(messages[0]!.content).toEqual([
    { type: 'text', text: expect.stringContaining('read_file') },
    video,
    image,
  ])
  const data = { audios: [{ path: song, mime: 'audio/mp4' }] }
  const outcome = { status: 'success', message: '读取音频', data }
  const blocks = toolMessageContent('read_file', outcome)
  expect(blocks).toEqual([{ type: 'text', text: expect.not.stringContaining('audios') }, audio])
  expect(outcomeTokens(outcome, density) - outcomeTokens({ ...outcome, data: {} }, density)).toBe(
    600,
  )
  const condensed = condenseMessage({
    role: 'tool',
    toolCallId: 'audio',
    content: blocks,
    _record: 'r:s',
  })
  expect(condensed.content).toContain('audio_omitted')
  expect(condensed.content).toContain('read_history')
})
