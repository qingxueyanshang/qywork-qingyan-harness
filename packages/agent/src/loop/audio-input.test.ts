/** 覆盖音频内联限制、媒体预算、上下文估算与视频引用在混合消息中的保留。 */
import { expect, test } from 'bun:test'
import { mkdtemp, realpath, rename, stat, writeFile } from 'node:fs/promises'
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
import { boundExecutedOutcome, openBatchBudget, outcomeTokens } from '../delivery.ts'
import { audioMetaOf } from '../media-duration.ts'
import { mp4Bytes } from '../mp4.test-helper.ts'
import { mediaFileVersion } from '../ports/media-path.ts'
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
  videoMessage,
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

test('客户端引用的视频不受内联上限影响，超限恢复保留同条音频、图片与视频', async () => {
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
    density,
    imagesRejected: false,
    videosRejected: false,
    deferredInputs: new Set([audio.source]),
  })
  const tooLarge = assembleMessages([user], (m) => m, {
    caps: limited,
    definitions: null,
    replay: reasoningReplay(spec),
    envelope: '',
  })
  expect(tooLarge.messages[0]!.content).toEqual([audio, video, image])
  const { messages } = assembleMessages([user, { role: 'assistant', content: '完成' }], (m) => m, {
    caps,
    definitions: null,
    replay: reasoningReplay(spec),
    envelope: '',
  })
  expect(messages[0]!.content).toEqual([audio, video, image])
  const version = mediaFileVersion(await stat(song))
  const data = { audios: [{ path: song, mime: 'audio/mp4', meta: audio.meta, version }] }
  const outcome = { status: 'success', message: '读取音频', data }
  const blocks = toolMessageContent('read_file', outcome)
  expect(blocks).toEqual([
    { type: 'text', text: expect.not.stringContaining('audios') },
    { ...audio, source: { kind: 'path', path: song, version } },
  ])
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

test('第三方工具仅保留普通结果与内联图片，回放不赋予文件读取权限', () => {
  const record = {
    path: 'sample.wav',
    mime: 'audio/wav',
    version: 'record',
    meta: { bytes: 4, seconds: 1 },
  }
  const images = [{ data: 'AQI=', mime: 'image/png' }]
  const outcome = {
    status: 'success' as const,
    message: '音视频说明',
    data: { note: '说明', images, audios: [record], videos: [record] },
  }
  const ctx = { state: openBatchBudget(new Map(), 50_000, 1000), sink: null, density }
  for (const toolName of ['demo__media', 'mcp__sample__media']) {
    const bounded = boundExecutedOutcome(ctx, outcome, { toolName, sourceType: 'external' })
    expect(bounded.data).toEqual({ note: '说明', images })
    for (const content of [
      toolMessageContent(toolName, outcome),
      toolMessageContent('read_history', { ...outcome, data: { ...outcome.data, tool: toolName } }),
    ]) {
      expect(Array.isArray(content) && content.map((b) => b.type)).toEqual(['text', 'image'])
      expect(JSON.stringify(content)).not.toContain(record.path)
    }
  }
})

test('工具音频按当前权限及原文件版本发送，旧记录、撤权和等长替换只返回说明', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qy-audio-version-'))
  const path = join(await realpath(dir), 'clip.wav')
  await writeFile(path, Buffer.from([1, 2, 3, 4]))
  const entry = {
    path,
    mime: 'audio/wav',
    version: mediaFileVersion(await stat(path)),
    meta: audioMetaOf(path),
  }
  const send = async (resolve: (path: string) => Promise<string | null>) => {
    const content = toolMessageContent('read_history', {
      status: 'success',
      message: '音频',
      data: { tool: 'read_file', audios: [entry] },
    })
    const m = await materialize(
      req([{ role: 'tool', toolCallId: 'c', content }]),
      caps,
      null,
      resolve,
    )
    return (m.messages[0]!.content as ContentBlock[])[1]
  }
  expect(await send(realpath)).toMatchObject({
    type: 'audio',
    source: { kind: 'base64', data: 'AQIDBA==' },
  })
  expect(await send(async () => null)).toMatchObject({ type: 'text' })
  expect(await send(async () => join(dir, 'another.wav'))).toMatchObject({ type: 'text' })
  await rename(path, join(dir, 'original.wav'))
  await writeFile(path, Buffer.from([4, 3, 2, 1]))
  expect(await send(realpath)).toMatchObject({
    type: 'text',
    text: expect.stringContaining('重新读取'),
  })
  expect(
    toolMessageContent('read_file', {
      status: 'success',
      message: '音频',
      data: { audios: [{ path, mime: 'audio/wav' }] },
    }),
  ).toMatchObject([{ type: 'text' }, { type: 'text', text: expect.stringContaining('文件版本') }])
})

test('视频音轨与独立音频分开投递，收纳或切换协议时整批移出，保留区可恢复', () => {
  const message = videoMessage({
    items: [{ type: 'video_read_call', start_seconds: 1, end_seconds: 3 }],
    versions: { id: 'v1' },
    media: [
      {
        mime: 'audio/wav',
        bytes: 8000,
        seconds: 2,
        size: null,
        contentHash: 'hash',
        resourceId: 'voice',
      },
    ],
  })
  const rules = {
    caps: { ...caps, audio: { ...caps.audio!, maxDecodedBytes: 4000 } },
    definitions: null,
    replay: reasoningReplay(spec),
    envelope: '',
  }
  const audio: WireMessage = {
    role: 'user',
    content: [
      {
        type: 'audio',
        source: { kind: 'base64', data: 'QUJD' },
        mimeType: 'audio/wav',
        meta: { bytes: 3, seconds: 1 },
      },
    ],
  }
  const raw = [audio, message]
  expect(assembleMessages(raw, (m) => m, rules).messages).toEqual(raw)
  const folded = condenseMessage(message)
  expect(folded.content).toContain('1–3 秒')
  expect(folded.videoReplay).toBeUndefined()
  expect(
    assembleMessages(raw, (m) => m, { ...rules, caps: { ...caps, video: null } }).messages,
  ).toEqual([audio, folded])
  expect(assembleMessages(raw, (m) => m, rules).messages[1]).toEqual(message)
})
