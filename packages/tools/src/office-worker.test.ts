/** 覆盖 office-worker.ts 的 readNativeVideo：来源隔离、协议、调用目录清理、取消与诊断。 */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OfficePort } from './office/port.ts'
import {
  officeRunDir,
  readNativeVideo,
  releaseMediaRun,
  type WorkerScope,
} from './office-worker.ts'

const app = { available: false, reason: '' }
const port: OfficePort = {
  python: process.execPath,
  worker: join(import.meta.dir, 'office-worker.test-helper.ts'),
  apps: { docx: app, xlsx: app, pptx: app },
  enabled: () => true,
  videoDecoder: true,
}

async function setup() {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'decoder-worker-'))
  const controller = new AbortController()
  const scope: WorkerScope = {
    workspaceRoot,
    conversationId: 'video',
    runId: 'test',
    signal: controller.signal,
  }
  const path = join(workspaceRoot, 'authorized.mp4')
  const dir = officeRunDir(workspaceRoot, scope.conversationId, scope.runId)
  return { controller, scope, path, dir }
}

const meta = { type: 'video_metadata_call', execution: 'client' }
const room = 1024 * 1024

test('原生视频读取仅传递已绑定的路径和解码参数，返回内层结果并释放调用目录', async () => {
  const { scope, path, dir } = await setup()
  expect(await readNativeVideo(scope, port, path, meta, room)).toEqual({
    width: 160,
    height: 120,
    source_fps: 8,
    has_audio: true,
    duration_seconds: 4,
  })
  const call = {
    type: 'video_read_call',
    start_seconds: 1,
    end_seconds: 3,
    modalities: ['frames'],
    frames: {
      fps: 2,
      crop: { x: 0, y: 0, width: 80, height: 60 },
      size: { width: 40, height: 30 },
    },
    compression: 0.05,
  }
  const output = await readNativeVideo(
    scope,
    port,
    path,
    {
      ...call,
      frames: {
        ...call.frames,
        path: 'other.mp4',
        crop: { ...call.frames.crop, path: 'other.mp4' },
      },
      execution: 'client',
      status: 'completed',
      video_id: 'fake',
      path: 'other.mp4',
      action: 'write',
      call_dir: 'external',
      workspace: 'other',
      max_inline_bytes: 9999999,
    },
    12345,
  )
  expect(output).toEqual({
    frames: [{ timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,/9j/' }],
  })
  const requests = (await readFile(join(dir, 'requests.jsonl'), 'utf8')).trim().split('\n')
  expect(requests).toHaveLength(2)
  const body = JSON.parse(requests[1] ?? '')
  expect(body.call).toEqual(call)
  expect(body.max_inline_bytes).toBe(12345)
  expect(body.action).toBe('video_read')
  expect(body.path).toBe(path)
  expect(body.workspace).toBe(scope.workspaceRoot)
  expect(await readdir(dir)).toEqual(['requests.jsonl'])
})

test('视频任务目录各级均拒绝链接，写入和清理不影响链接目标', async () => {
  for (const depth of [0, 1, 2, 3]) {
    const { scope, path } = await setup()
    const parts = ['.tmp', scope.conversationId, 'office', scope.runId]
    const parent = join(scope.workspaceRoot, ...parts.slice(0, depth))
    await mkdir(parent, { recursive: true })
    const target = await mkdtemp(join(tmpdir(), 'video-other-'))
    const keep = join(target, ...parts.slice(depth + 1))
    await mkdir(keep, { recursive: true })
    await writeFile(join(keep, 'keep.txt'), 'keep')
    await symlink(
      target,
      join(parent, parts[depth]!),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(await readNativeVideo(scope, port, path, meta, room)).toBe('本地视频读取失败。')
    await releaseMediaRun(scope)
    expect(await readdir(keep)).toEqual(['keep.txt'])
    expect(await readFile(join(keep, 'keep.txt'), 'utf8')).toBe('keep')
  }
})

test('未启用、无解码器、非客户端调用及取消不启动 worker', async () => {
  const { scope, controller, path } = await setup()
  for (const disabled of [
    { ...port, videoDecoder: false },
    { ...port, enabled: () => false },
  ]) {
    expect(await readNativeVideo(scope, disabled, path, meta, room)).toContain('不可用')
  }
  expect(
    await readNativeVideo(scope, port, path, { ...meta, execution: 'server' }, room),
  ).toContain('无效')
  expect(
    await readNativeVideo(
      scope,
      port,
      path,
      {
        type: 'video_read_call',
        start_seconds: 1,
        end_seconds: 2,
        modalities: Array(1000000),
      },
      room,
    ),
  ).toContain('无效')
  controller.abort()
  expect(await readNativeVideo(scope, port, path, meta, room)).toContain('取消')
  expect(await readdir(scope.workspaceRoot)).toEqual([])
})

test('执行程序失败时不向模型转发文件路径、调用目录或标准错误', async () => {
  const { scope, dir } = await setup()
  const broken = join(scope.workspaceRoot, 'broken.mp4')
  const result = await readNativeVideo(scope, port, broken, meta, room)
  expect(result).toBe('本地视频读取失败。')
  expect(await readdir(dir)).toEqual(['requests.jsonl'])
  expect(
    await readNativeVideo(
      scope,
      { ...port, worker: join(scope.workspaceRoot, 'absent.ts') },
      broken,
      meta,
      room,
    ),
  ).toBe('本地视频读取失败。')
})
