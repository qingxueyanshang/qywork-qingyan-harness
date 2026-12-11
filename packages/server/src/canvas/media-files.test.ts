/** 本机云端任务接口、生成端口、多文件落盘、画布回写及工作区预览与原文件读取。 */
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { Ports, provide, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import {
  type CanvasGenerateNode,
  type CloudModelSpec,
  canvasFileKind,
  emptyCanvas,
  serializeCanvas,
} from '@qywork/core'
import { makeMediaPort } from '@qywork/runtime'
import { MEDIA_TOOLS, MediaPort } from '@qywork/tools'
import { openRaw, preview } from '../files.ts'
import { CanvasService } from './service.ts'

const mp3 = (n: number) => ({
  bytes: Buffer.from([0x49, 0x44, 0x33, n]),
  mime: 'audio/mpeg',
  ext: '.mp3',
})
const subtitle = '1\n00:00:01,000 --> 00:00:02,000\n字幕\n'
const container = Buffer.from('\0\0\0\x18ftypisom')
const samples = {
  audio: [mp3(1), mp3(2)],
  video: [
    { bytes: Buffer.from(subtitle), mime: 'application/x-subrip', ext: '.srt' },
    { bytes: container, mime: 'audio/mp4', ext: '.m4a' },
    { bytes: container, mime: 'video/mp4', ext: '.mp4' },
    { bytes: Buffer.from([0xff, 0xf1, 0x50, 0x80]), mime: 'audio/aac', ext: '.aac' },
  ],
}

test.each(['audio', 'video'] as const)(
  '%s：仅传 URL 参数，逐项下载并按实际类型写回画布',
  async (output) => {
    const root = await mkdtemp(join(tmpdir(), 'qy-media-files-'))
    const path = 'media.canvas.json'
    const files = samples[output]
    const params = { source: 'https://example.com/input' }
    const submissions: unknown[] = []
    const downloads: string[] = []
    let job = ''
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const pathname = new URL(req.url).pathname
        const base = '/v1/media/jobs'
        if (req.method === 'POST' && pathname === base) {
          const request = JSON.parse(String((await req.formData()).get('request')))
          submissions.push(request)
          job = `${base}/${request.id}`
          return Response.json({ id: request.id })
        }
        if (pathname === job)
          return Response.json({ status: 'succeeded', credits: 1, files: files.length })
        const index = files.findIndex((_, i) => pathname === `${job}/files/${i}`)
        const file = files[index]
        if (!file) return new Response(null, { status: 404 })
        downloads.push(pathname)
        return new Response(file.bytes, { headers: { 'content-type': file.mime } })
      },
    })
    try {
      const spec: CloudModelSpec = {
        operations: [output === 'audio' ? 'speech' : 'text_to_video'],
        inputs: { transport: 'json', maxImages: 0, maxVideos: 0 },
        params: [
          {
            name: 'source',
            label: '输入地址',
            type: 'string',
            inputUrl: true,
            description: '源文件地址',
          },
          { name: 'note', label: '描述', type: 'string', description: '补充描述' },
        ],
        meter: {},
      }
      const linked: CloudModelSpec = {
        ...spec,
        params: spec.params.map((p) => (p.inputUrl ? { ...p, sourcePrompt: false } : p)),
      }
      const media = makeMediaPort({
        providers: {
          test: {
            kind: 'openai_chat_completions',
            baseUrl: server.url.origin,
            models: {},
            media: {
              linked: {
                kind: output === 'audio' ? 'qywork_speech' : 'qywork_videos',
                spec: { cloud: { spec: linked, unit: 'request', unitPrice: 1 } },
              },
              sample: {
                kind: output === 'audio' ? 'qywork_speech' : 'qywork_videos',
                spec: { cloud: { spec, unit: 'request', unitPrice: 1 } },
              },
            },
          },
        },
      })
      const ctx: ToolContext = {
        workspaceRoot: root,
        conversationId: 'cv_test',
        runId: 'rn_test',
        model: 'test',
        contextWindow: 200000,
        density: DEFAULT_DENSITY,
        vision: null,
        state: new Map(),
        sink: null,
        signal: AbortSignal.timeout(10000),
        port: new Ports([provide(MediaPort, media)]).get,
        emit: () => {},
        requestPermission: async () => ({ allowed: true }),
      }
      const invoke = (args: Record<string, unknown>) =>
        MEDIA_TOOLS[output].fn(
          { provider: 'test', model: 'sample', params_json: JSON.stringify(args) },
          ctx,
        )
      for (const invalid of [
        { note: params.source },
        { source: 'https://' },
        { source: 'file:///input' },
      ]) {
        expect(await invoke(invalid)).toMatchObject({
          status: 'failure',
          executed: false,
          message: expect.stringContaining('源文件 URL'),
        })
      }
      expect(submissions).toHaveLength(0)
      const svc = new CanvasService({
        publish: () => {},
        paramSpecsOf: (_, pick) => (pick?.model === 'linked' ? linked.params : spec.params),
      })
      await writeFile(join(root, path), serializeCanvas(emptyCanvas()))
      const { refs } = await svc.docs.apply(root, path, [
        {
          op: 'add_generate',
          ref: '$g',
          output,
          provider: 'test',
          model: 'sample',
          params: { note: params.source },
        },
      ])
      const id = refs.$g!
      const run = () => svc.runs.run({ id: 'ws', root }, path, id, { media })
      await expect(run()).rejects.toThrow('提示词为空')
      await svc.docs.apply(root, path, [{ op: 'update', id, params }])
      const result = await (await run()).done
      if (!result.ok) throw new Error(result.message)
      expect(submissions).toEqual([expect.objectContaining({ prompt: '', params })])
      expect(downloads).toEqual(files.map((_, i) => `${job}/files/${i}`))
      const paths = result.outputs.map((o) => o.path)
      expect(paths.map((p) => extname(p))).toEqual(files.map((f) => f.ext))
      expect(new Set(paths).size).toBe(files.length)
      for (const [i, p] of paths.entries()) {
        const f = files[i]!
        const raw = await openRaw(join(root, p), p)
        expect(raw?.mime).toBe(f.mime)
        expect(Buffer.from(await raw!.body.arrayBuffer())).toEqual(f.bytes)
        const kind = f.ext === '.srt' ? 'text' : f.ext === '.mp4' ? 'video' : 'audio'
        expect(canvasFileKind(p)).toBe(kind)
        expect(await preview(join(root, p), p)).toMatchObject({
          kind,
          ...(f.ext === '.srt' ? { content: subtitle } : {}),
        })
      }
      const receipt = await invoke(params)
      expect(receipt.status).toBe('success')
      expect(receipt.fileChanges?.map((f) => extname(f.path))).toEqual(files.map((f) => f.ext))
      expect(submissions).toHaveLength(2)
      expect(submissions[1]).toMatchObject({ prompt: '', params })
      const reopened = new CanvasService({ publish: () => {} })
      const { doc } = await reopened.docs.read(root, path)
      const card = doc.nodes.find((n) => n.id === id) as CanvasGenerateNode
      const primary = paths[output === 'audio' ? 0 : 2]!
      expect(result.current).toBe(primary)
      expect(card.versions.find((v) => v.id === card.current)?.path).toBe(primary)
      expect(card.versions.map((v) => v.path)).toEqual(output === 'audio' ? paths : [primary])
      expect(doc.nodes.flatMap((n) => (n.type === 'file' ? [n.path] : []))).toEqual(
        output === 'audio' ? [] : paths.filter((p) => p !== primary),
      )
      const draft = '保留卡片中的原文'
      await svc.docs.apply(root, path, [{ op: 'update', id, prompt: draft }])
      for (const model of ['linked', 'sample', 'linked', 'sample']) {
        await svc.docs.apply(root, path, [{ op: 'update', id, provider: 'test', model, params }])
        const r = await (await run()).done
        if (!r.ok) throw new Error(r.message)
        const expected = model === 'linked' ? '' : draft
        expect(submissions.at(-1)).toMatchObject({ model, prompt: expected, params })
        const saved = (await reopened.docs.read(root, path)).doc.nodes.find(
          (n) => n.id === id,
        ) as CanvasGenerateNode
        expect(saved.prompt).toBe(draft)
        expect(saved.versions.find((v) => v.id === saved.current)?.made.prompt).toBe(expected)
      }
    } finally {
      server.stop(true)
    }
  },
)
