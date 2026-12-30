/** 授权目录的附件请求：原件字节、局部读取、版本、撤权和发送期间的临时文件。 */
import { expect, spyOn, test } from 'bun:test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { globalScopeRoot, materialize } from '@qywork/agent'
import { type ChatRequest, DEFAULT_DENSITY } from '@qywork/ai'
import { treeFs } from '@qywork/tools'
import { treeAttachmentMeta, withAttachments } from './attachments.ts'

test('授权目录在发送时重新核对来源，发送结束或读取失败都释放临时文件', async () => {
  const base = globalScopeRoot()
  const id = 'a'.repeat(64)
  const root = treeFs.root(id)
  const transfers = join(base, 'tree-transfer')
  const socket = process.env.QYWORK_HOST_SOCKET
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const sample =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const source = new Map([
    ['目录/图.png', Buffer.from(sample, 'base64')],
    ['clip.mp4', Buffer.from('some bytes')],
  ])
  const video = join(root, 'clip.mp4')
  let revoked = false
  const mock = spyOn(globalThis, 'fetch').mockImplementation((async (url, init) => {
    expect(String(url)).toBe('http://host/tree')
    const req = JSON.parse(String(init?.body))
    expect(req.id).toBe(id)
    if (revoked) return Response.json({ code: 'EACCES', message: '已撤销' }, { status: 403 })
    const bytes = source.get(req.path)
    if (req.op === 'stat')
      return Response.json({ name: req.path, kind: 'file', size: bytes!.length, mtimeMs: 1 })
    expect(req.file).toMatch(/^[0-9a-f-]{36}$/)
    const local = join(transfers, req.file)
    if (req.op === 'read')
      await writeFile(
        local,
        bytes!.subarray(
          req.offset ?? 0,
          req.length === undefined ? undefined : (req.offset ?? 0) + req.length,
        ),
        { flag: 'wx' },
      )
    else if (req.op === 'write') source.set(req.path, await readFile(local))
    else throw new Error('不应调用其他文件操作')
    return Response.json({})
  }) as typeof fetch)
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOST_SOCKET = 'test'
    const image = {
      path: '目录/图.png',
      name: '图.png',
      type: 'image' as const,
      mime: 'image/png',
      size: 0,
    }
    const list = await withAttachments(root, '读取', [image])
    expect(list).toMatchObject([
      { type: 'image', source: { kind: 'base64', data: sample } },
      { type: 'text', text: '读取\n（附件 图.png：目录/图.png）' },
    ])
    expect(treeAttachmentMeta(join(root, image.path))?.image).toEqual({ width: 1, height: 1 })
    expect((await treeFs.read(video, 5, 3)).toString()).toBe('byt')
    await treeFs.write(join(root, '文件.txt'), '新文件')
    expect(source.get('文件.txt')!.toString()).toBe('新文件')
    expect(await readdir(transfers)).toEqual([])
    await expect(
      treeFs.rename(video, join(treeFs.root('b'.repeat(64)), 'other.mp4')),
    ).rejects.toThrow('不能移入其他项目')
    const req: ChatRequest = {
      model: 'example',
      system: [],
      maxOutputTokens: null,
      tools: [],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'video',
              mimeType: 'video/mp4',
              source: { kind: 'path', path: video },
              meta: { bytes: 10, seconds: 4, size: { width: 640, height: 480 }, audio: false },
            },
          ],
        },
      ],
    }
    {
      await using files = new AsyncDisposableStack()
      const sent = await materialize(
        req,
        { image: true, video: DEFAULT_DENSITY.video!, mediaPaths: true },
        null,
        async (path, scope) =>
          revoked ? null : scope ? { local: await treeFs.stage(path, scope) } : path,
        files,
      )
      const content = sent.messages[0]!.content
      if (
        typeof content === 'string' ||
        content[0]?.type !== 'video' ||
        content[0].source.kind !== 'path'
      )
        throw new Error('缺少视频')
      const uploaded = content[0].source
      expect(await readFile(uploaded.path, 'utf8')).toBe('some bytes')
      expect(await uploaded.check?.()).toBeTrue()
      revoked = true
      expect(await uploaded.check?.()).toBeFalse()
    }
    await expect(treeFs.read(video)).rejects.toThrow('已撤销')
    expect(await readdir(transfers)).toEqual([])
    expect(await withAttachments(root, '检查', [image])).toEqual([
      { type: 'text', text: '检查\n（附件 图.png 已不存在，跳过）', invalidImages: ['图.png'] },
    ])
    expect(treeAttachmentMeta(join(root, image.path))).toBeUndefined()
  } finally {
    mock.mockRestore()
    Object.defineProperty(process, 'platform', platform)
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
  }
})
