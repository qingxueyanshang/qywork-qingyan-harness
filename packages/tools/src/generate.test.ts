/**
 * 生成：`generate.ts` 的 `generate_image`、`generate_video`、`generate_audio`、`retrieve_media`、`generateMedia`、`landFiles`，
 * 工具卡片上的进度（阶段与重试，`@qywork/core` 的 `taskPhaseLabel` 与重试文字），以及 `index.ts` 中按类别注册的逻辑。
 *
 * 端口使用记录调用的模拟实现：此处验证工具一侧的行为，包括输入的读取、参数的解析、
 * 产物的写入位置、已存在的输出路径在调用接口之前被拒绝、视频任务记录的写入与删除时机。
 */

import { beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { canvasRunLabel } from '@qywork/core'
import { treeFs } from './files/tree-fs.ts'
import { type MediaCall, type MediaCallResult, MediaPort } from './generate/port.ts'
import {
  generateAudioTool,
  generateImageTool,
  generateMedia,
  generateVideoTool,
  landFiles,
  MEDIA_TOOLS,
  resumeMedia,
  retrieveMediaTool,
  taskHeldElsewhere,
} from './generate.ts'
import { registerBuiltinTools } from './index.ts'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 7])

let calls: MediaCall[] = []
let answer: MediaCallResult = { ok: true, provider: 'qwen', model: 'qwen-image-3.0', files: [] }
/** 端口返回之前执行的操作：视频测试在此触发任务号回调。 */
let during: (call: MediaCall) => Promise<void> = async () => {}
/** 端口给出的显示名称，键为「类别|接口|型号」。 */
let names: Record<string, string> = {}

function ctx(root: string): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([
      provide(MediaPort, {
        displayName: (type, provider, model) => names[`${type}|${provider}|${model}`],
        parameterTable: () => '',
        async generate(call) {
          calls.push(call)
          await during(call)
          return answer
        },
      }),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

const run = (root: string, args: Record<string, unknown>) => generateImageTool.fn(args, ctx(root))

beforeEach(() => {
  calls = []
  during = async () => {}
  names = {}
  answer = {
    ok: true,
    provider: 'qwen',
    model: 'qwen-image-3.0',
    files: [{ bytes: PNG, mime: 'image/png' }],
  }
})

/** 只替代安卓宿主端点，沿用生成端口桩。项目标识与授权文件所在的目录不同。 */
async function authorizedTree(
  run: (f: { root: string; original: string; revoked: boolean }) => Promise<void>,
) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'qy-gen-tree-')))
  const original = join(home, 'original')
  const transfer = join(home, 'tree-transfer')
  await mkdir(original)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const savedHome = process.env.QYWORK_HOME!
  const socket = process.env.QYWORK_HOST_SOCKET
  const fetch = globalThis.fetch
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOME = home
    process.env.QYWORK_HOST_SOCKET = join(home, 'socket')
    const id = 'c'.repeat(64)
    const fixture = { root: treeFs.root(id), original, revoked: false }
    globalThis.fetch = (async (url, init) => {
      expect(url).toBe('http://host/tree')
      const req = JSON.parse(String(init?.body))
      expect(req.id).toBe(id)
      expect(req.path).not.toMatch(/(?:^|\/)\.\.(?:\/|$)|^\/|\\/)
      const error = (code: string) => Response.json({ code, message: code }, { status: 403 })
      if (fixture.revoked) return error('EACCES')
      const path = join(original, req.path)
      const file = join(transfer, req.file ?? '')
      try {
        switch (req.op) {
          case 'stat': {
            const info = await stat(path)
            return Response.json({ kind: info.isFile() ? 'file' : 'dir', size: info.size })
          }
          case 'read':
            await writeFile(file, await readFile(path), { flag: 'wx' })
            break
          case 'mkdir':
            await mkdir(path)
            break
          case 'write': {
            const bytes = await readFile(file)
            if (req.expected === undefined) await writeFile(path, bytes, { flag: 'wx' })
            else {
              const current = new Bun.CryptoHasher('sha256')
                .update(await readFile(path))
                .digest('hex')
              if (req.expected !== current) return error('ESTALE')
              await writeFile(path, bytes)
            }
            break
          }
          case 'delete':
            await fs.unlink(path)
            break
          default:
            throw new Error(`未预期的目录请求：${req.op}`)
        }
        return Response.json({})
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (!code) throw err
        return error(code)
      }
    }) as typeof fetch
    await run(fixture)
    if (await fs.stat(transfer).catch(() => null)) expect(await readdir(transfer)).toEqual([])
  } finally {
    globalThis.fetch = fetch
    Object.defineProperty(process, 'platform', platform)
    process.env.QYWORK_HOME = savedHome
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
  }
}

describe('安卓授权目录生成与取回', () => {
  test('多种参考文件使用原件，生成端口可按路径重新读取，结束即释放交接文件', async () => {
    await authorizedTree(async ({ root, original }) => {
      await mkdir(root, { recursive: true })
      const inputs = ['首帧.jpg', '参考.png', '片段.mp4', '旁白.wav']
      const source = [JPEG, PNG, Buffer.from('video'), Buffer.from('RIFF')]
      for (const [index, name] of inputs.entries()) {
        await writeFile(join(original, name), source[index]!)
        await writeFile(join(root, name), '私有文件')
      }
      during = async (call) => {
        expect(call.inputs.map((i) => i.role)).toEqual([
          'first_frame',
          'reference',
          'video',
          'audio',
        ])
        expect(call.inputs.map((i) => i.mime)).toEqual([
          'image/jpeg',
          'image/png',
          'video/mp4',
          'audio/wav',
        ])
        for (const [i, input] of call.inputs.entries()) {
          expect(input.bytes).toEqual(new Uint8Array(source[i]!))
          expect(await readFile(input.path)).toEqual(Buffer.from(source[i]!))
        }
      }
      const out = await generateVideoTool.fn(
        {
          prompt: '测试',
          first_frame: inputs[0],
          images: [inputs[1]],
          videos: [inputs[2]],
          audios: [inputs[3]],
          output: '结果.png',
        },
        ctx(root),
      )
      expect(out.status).toBe('success')
      expect(calls).toHaveLength(1)
      for (const input of calls[0]!.inputs) expect(await Bun.file(input.path).exists()).toBe(false)
      expect(await readFile(join(original, '结果.png'))).toEqual(Buffer.from(PNG))
      expect((await readdir(root)).sort()).toEqual(inputs.sort())
    })
  })

  test('任务号与产物保存在授权子目录，重名不覆盖，取回沿用同一任务', async () => {
    await authorizedTree(async ({ root, original }) => {
      const dir = join(original, '作品', '片段')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, '镜头.task.json'), '已有任务')
      const path = '作品/片段/镜头-2.task.json'
      const task = { taskId: 'queued', provider: 'demo', model: 'clip' }
      during = async (call) => {
        await call.onSubmit?.(task)
        expect(JSON.parse(await readFile(join(original, path), 'utf8'))).toMatchObject(task)
        await call.onTask?.({ ...task, taskId: 'accepted' })
      }
      answer = { ok: false, pendingTaskId: 'accepted', message: '等待中断' }
      const pending = await generateVideoTool.fn(
        { prompt: '测试', output: '作品/片段/镜头' },
        ctx(root),
      )
      expect(pending.data).toMatchObject({ record: path })
      expect(JSON.parse(await readFile(join(original, path), 'utf8'))).toMatchObject({
        taskId: 'accepted',
        ownerPid: process.pid,
        output: '作品/片段/镜头',
      })
      expect(await taskHeldElsewhere(join(root, path))).toBe(false)
      await writeFile(join(dir, '镜头.mp4'), '保留')
      during = async () => {}
      answer = {
        ok: true,
        provider: 'demo',
        model: 'clip',
        files: [{ mime: 'video/mp4', bytes: Uint8Array.of(1, 2, 3) }],
      }
      const out = await retrieveMediaTool.fn({ path }, ctx(root))
      expect(calls.map((call) => call.resumeTaskId)).toEqual([undefined, 'accepted'])
      expect(out.fileChanges?.map((f) => f.path)).toEqual(['作品/片段/镜头-2.mp4'])
      expect(await readFile(join(dir, '镜头.mp4'), 'utf8')).toBe('保留')
      expect(await readFile(join(dir, '镜头.task.json'), 'utf8')).toBe('已有任务')
      expect(await readFile(join(dir, '镜头-2.mp4'))).toEqual(Buffer.from([1, 2, 3]))
      expect(await Bun.file(join(original, path)).exists()).toBe(false)
      expect(await fs.stat(root).catch(() => null)).toBeNull()
    })
  })

  test('拒绝覆盖已存在的目标，并发新建的产物各自保留原字节', async () => {
    await authorizedTree(async ({ root, original }) => {
      await writeFile(join(original, '海报.png'), '保留')
      expect(await run(root, { prompt: '测试', output: '海报.png' })).toMatchObject({
        status: 'failure',
        errorKind: 'file_exists',
      })
      expect(calls).toHaveLength(0)
      const values = [1, 2, 3].map((n) => Uint8Array.of(n))
      const files = await Promise.all(
        values.map(
          async (bytes) => (await landFiles(root, [{ bytes, mime: 'image/png' }], '海报'))[0]!,
        ),
      )
      expect(files.map((f) => f.path).sort()).toEqual(['海报-2.png', '海报-3.png', '海报-4.png'])
      for (const [index, file] of files.entries())
        expect(await readFile(join(original, file.path))).toEqual(Buffer.from(values[index]!))
      expect(await readFile(join(original, '海报.png'), 'utf8')).toBe('保留')
      expect(await fs.stat(root).catch(() => null)).toBeNull()
    })
  })

  test('未接收的画布产物按原记录再次交付，页面素材路径仍相对项目，不重复下载', async () => {
    await authorizedTree(async ({ root, original }) => {
      await writeFile(join(original, '原图.jpg'), JPEG)
      const c = ctx(root)
      const common = { roots: root, media: c.port(MediaPort)!, signal: c.signal }
      const data = Buffer.from('<html></html>')
      answer = {
        ok: true,
        provider: 'demo',
        model: 'art',
        files: [{ bytes: data, mime: 'text/html' }],
      }
      const result = await generateMedia({
        ...common,
        type: 'art',
        prompt: '测试',
        inputs: [{ role: 'reference', path: '原图.jpg' }],
        params: {},
        output: '页面/示例',
        attach: async () => false,
      })
      expect(result.ok).toBe(true)
      expect(calls[0]?.inputs[0]).toMatchObject({ path: join(root, '原图.jpg'), bytes: JPEG })
      expect(calls[0]?.outputDir).toBe(join(root, '页面'))
      const record = '页面/示例.task.json'
      expect(JSON.parse(await readFile(join(original, record), 'utf8')).landed.files[0].path).toBe(
        '页面/示例.html',
      )
      expect(await resumeMedia({ ...common, record })).toEqual(result)
      expect(calls).toHaveLength(1)
      expect(await readdir(join(original, '页面'))).toEqual(['示例.html'])
      expect(await readFile(join(original, '页面', '示例.html'))).toEqual(data)
    })
  })

  test('提交后撤销授权不会在私有目录落盘，恢复授权后仍可按原编号取回', async () => {
    await authorizedTree(async (f) => {
      const { root, original } = f
      during = async (call) => {
        await call.onTask?.({ provider: 'demo', model: 'm', taskId: 'saved' })
        f.revoked = true
      }
      await expect(run(root, { prompt: '海报', output: '图集/猫' })).rejects.toThrow('EACCES')
      const path = '图集/猫.task.json'
      expect(JSON.parse(await readFile(join(original, path), 'utf8')).taskId).toBe('saved')
      await expect(retrieveMediaTool.fn({ path }, ctx(root))).rejects.toThrow('EACCES')
      expect(calls).toHaveLength(1)
      expect(await readdir(join(original, '图集'))).toEqual(['猫.task.json'])
      expect(await fs.stat(root).catch(() => null)).toBeNull()
      f.revoked = false
      during = async () => {}
      const out = await retrieveMediaTool.fn({ path }, ctx(root))
      expect(calls[1]?.resumeTaskId).toBe('saved')
      expect(out.status).toBe('success')
      expect(await readFile(join(original, '图集', '猫.png'))).toEqual(Buffer.from(PNG))
      expect(await readdir(join(original, '图集'))).toEqual(['猫.png'])
    })
  })

  test('按编号取回默认写入授权目录，安卓私有项目不经过授权目录接口', async () => {
    await authorizedTree(async (f) => {
      const args = { task: 'queued', type: 'image', provider: 'demo', model: 'm' }
      const result = await retrieveMediaTool.fn(args, ctx(f.root))
      const path = result.fileChanges![0]!.path
      expect(path).toMatch(/^generated\/.+\.png$/)
      expect(await readFile(join(f.original, path))).toEqual(Buffer.from(PNG))
      expect(await fs.stat(f.root).catch(() => null)).toBeNull()
      f.revoked = true
      const local = await mkdtemp(join(tmpdir(), 'qy-gen-private-'))
      await writeFile(join(local, '输入.jpg'), JPEG)
      expect(
        (await run(local, { images: ['输入.jpg'], prompt: '编辑', output: '图片' })).status,
      ).toBe('success')
      expect(await readFile(join(local, '图片.png'))).toEqual(Buffer.from(PNG))
    })
  })

  test('提交前任务记录发生并发修改时拒绝保存，不清理其他写入者的文件', async () => {
    await authorizedTree(async ({ root, original }) => {
      const path = join(original, '海报.task.json')
      const write = treeFs.write
      const mocked = spyOn(treeFs, 'write').mockImplementation(async (abs, bytes, expected) => {
        if (expected) await writeFile(path, '其他内容')
        await write(abs, bytes, expected)
      })
      try {
        during = async (call) => {
          await call.onSubmit?.({ provider: 'demo', model: 'm', taskId: 'new-task' })
        }
        await expect(run(root, { prompt: '测试', output: '海报' })).rejects.toThrow('ESTALE')
        expect(await readFile(path, 'utf8')).toBe('其他内容')
      } finally {
        mocked.mockRestore()
      }
    })
  })

  test('撤销目录授权后拒绝读取，不使用同名私有文件，不提交生成', async () => {
    await authorizedTree(async (f) => {
      await mkdir(f.root, { recursive: true })
      await writeFile(join(f.root, '原图.jpg'), JPEG)
      f.revoked = true
      await expect(run(f.root, { prompt: '修改', images: ['原图.jpg'] })).rejects.toThrow('EACCES')
      expect(calls).toHaveLength(0)
      expect(await readdir(f.root)).toEqual(['原图.jpg'])
    })
  })
})

describe('generate_image', () => {
  test('部分返回时仍保存图片，回执同时提示缺少的张数', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-partial-'))
    const reason = '部分图片生成失败：内容审核未通过'
    const warning = `请求 4 张，实际返回 1 张；${reason}`
    if (!answer.ok) throw new Error('测试需要成功的图片产物')
    answer = { ...answer, warning: reason }
    const out = await run(root, { prompt: '海报', params_json: '{"n":4}' })
    expect(out.status).toBe('success')
    expect(out.message).toContain(warning)
    expect(out.data).toMatchObject({ warning })
    expect(out.fileChanges).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })

  test('未提供输出路径时写入 generated/，结果只含路径不含字节', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    const out = await run(root, { prompt: '一只猫', params_json: '{"size":"1024*1536"}' })
    expect(out.status).toBe('success')
    expect(calls[0]).toEqual({
      onImageResult: expect.any(Function),
      onSubmit: expect.any(Function),
      onTask: expect.any(Function),
      onStatus: expect.any(Function),
      onRetry: expect.any(Function),
      onDownload: expect.any(Function),
      type: 'image',
      prompt: '一只猫',
      inputs: [],
      params: { size: '1024*1536' },
      outputDir: join(root, 'generated'),
      workspaceRoot: root,
      logFields: {
        conversation: 'cv_test',
        run: 'rn_test',
        tool: 'generate_image',
        record: expect.stringMatching(/^generated\/\d{8}-\d{6}\.task\.json$/),
      },
    })
    const [name] = await readdir(join(root, 'generated'))
    expect(name).toMatch(/^\d{8}-\d{6}\.png$/)
    expect(out.fileChanges).toEqual([
      { path: `generated/${name}`, changeType: 'created', additions: 1, deletions: 0 },
    ])
    expect(JSON.stringify(out.data)).not.toContain('base64')
    expect(new Uint8Array(await readFile(join(root, 'generated', name!)))).toEqual(PNG)
  })

  /** 产物在会话中只经由回复中的路径链接展示；说明中不写明时，模型会以 Markdown 图片嵌入或多次写出同一路径。 */
  test('三个生成工具的说明均写明产物以路径链接展示、不以图片嵌入', () => {
    for (const tool of Object.values(MEDIA_TOOLS)) {
      expect(tool.description).toContain('回复中以 Markdown 链接写出生成文件的工作区路径')
      expect(tool.description).toContain('不得以 Markdown 图片形式嵌入')
    }
  })

  test('提供参考图时按编辑请求发送，图片按字节与类型读取', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    await writeFile(join(root, 'cat.jpg'), JPEG)
    await run(root, {
      prompt: '加一顶帽子',
      images: ['cat.jpg'],
      provider: 'qwen',
      model: 'qwen-image-3.0',
    })
    expect(calls[0]?.inputs).toEqual([
      { role: 'reference', bytes: JPEG, mime: 'image/jpeg', path: join(root, 'cat.jpg') },
    ])
    expect(calls[0]?.provider).toBe('qwen')
  })

  /** 生成按次计费：无法写入的调用必须在产生费用之前拒绝。 */
  test('输出路径已存在时不调用接口、不覆盖', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    await writeFile(join(root, 'logo.png'), 'old')
    const out = await run(root, { prompt: 'x', output: 'logo.png' })
    expect(out.status).toBe('failure')
    expect(out.errorKind).toBe('file_exists')
    expect(calls).toHaveLength(0)
    expect(await readFile(join(root, 'logo.png'), 'utf8')).toBe('old')
  })

  test('分层 SVG 与预览图按各自格式保存', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    const svg = new TextEncoder().encode('<svg/>')
    const saved = await landFiles(
      root,
      [
        { mime: 'image/svg+xml', bytes: svg },
        { mime: 'image/png', bytes: PNG },
      ],
      'poster.png',
    )
    expect(saved.map((file) => file.path)).toEqual(['poster.svg', 'poster-2.png'])
    expect(await readFile(join(root, 'poster.svg'), 'utf8')).toBe('<svg/>')
  })

  test('多张时自第二张起追加序号，重名时序号继续递增', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    await mkdir(join(root, 'out'))
    await writeFile(join(root, 'out', 'a-2.png'), 'taken')
    answer = {
      ok: true,
      provider: 'qwen',
      model: 'qwen-image-3.0',
      files: Array.from({ length: 4 }, () => ({ bytes: PNG, mime: 'image/png' })),
    }
    const out = await run(root, { prompt: 'x', output: 'out/a.png' })
    expect(out.fileChanges).toEqual(
      ['out/a.png', 'out/a-3.png', 'out/a-4.png', 'out/a-5.png'].map((path) => ({
        path,
        changeType: 'created',
        additions: 1,
        deletions: 0,
      })),
    )
    expect(await readFile(join(root, 'out', 'a-2.png'), 'utf8')).toBe('taken')
  })

  /**
   * 原始失败形状：模型把 params_json 直接写成对象，旧解析按 `String(对象)` 得到 `[object Object]`，
   * 报「必须是一个 JSON 对象」后模型改写重发。对象与对应的 JSON 文本含义相同，照常接受。
   */
  test('params_json 直接传对象时与 JSON 文本同样生效；形状不符时报出实际收到的类型', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    const out = await run(root, { prompt: '一只猫', params_json: { size: '1024*1536' } })
    expect(out.status).toBe('success')
    expect(calls[0]?.params).toEqual({ size: '1024*1536' })
    const bad = await run(root, { prompt: '一只猫', params_json: '[1]' })
    expect(bad.message).toContain('params_json 须为 JSON 对象，收到的是数组')
    expect(calls).toHaveLength(1)
  })

  test('参数、指定模型或参考图类型不合法时不调用接口', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    await writeFile(join(root, 'a.txt'), 'x')
    expect((await run(root, { prompt: 'x', params_json: '[1]' })).errorKind).toBe(
      'invalid_tool_arguments',
    )
    expect((await run(root, { prompt: 'x', provider: 'qwen' })).errorKind).toBe(
      'invalid_tool_arguments',
    )
    expect((await run(root, { prompt: 'x', images: ['a.txt'] })).errorKind).toBe(
      'invalid_tool_arguments',
    )
    expect(calls).toHaveLength(0)
  })

  /**
   * 原始失败形状：云端型号生成成功时回执为「已生成 1 张（qywork / <型号 id>）」，型号 id 含上游渠道的标识。
   * 端口给出显示名称时回执只写该名称；没有时为「接口 / 型号」。
   */
  test('回执中的模型：有显示名称时只写该名称，没有时为接口 / 型号', async () => {
    const plain = await run(await mkdtemp(join(tmpdir(), 'qy-gen-')), { prompt: '一只猫' })
    expect(plain.message).toContain('已生成 1 张（qwen / qwen-image-3.0）')
    names['image|qwen|qwen-image-3.0'] = '云端图像'
    const named = await run(await mkdtemp(join(tmpdir(), 'qy-gen-')), { prompt: '一只猫' })
    expect(named.message).toContain('已生成 1 张（云端图像）')
    expect(named.message).not.toContain('qwen-image-3.0')
  })

  test('端口的失败消息原样交给模型，工作区不留下文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
    answer = { ok: false, message: '没有发出请求：\n- 参数 n 的值 9 不合法：范围 1–6' }
    const out = await run(root, { prompt: 'x' })
    expect(out.status).toBe('failure')
    expect(out.message).toContain('范围 1–6')
    // 提交之前写入的任务记录随失败删除；输出目录在写入记录时创建，其中不留下文件。
    expect(await readdir(root)).toEqual(['generated'])
    expect(await readdir(join(root, 'generated'))).toEqual([])
  })
})

describe('按类别注册', () => {
  test('没有图像模型时不注册图像生成工具', () => {
    const none = new ToolRegistry()
    registerBuiltinTools(none)
    expect(none.has('generate_image')).toBe(false)
    const image = new ToolRegistry()
    registerBuiltinTools(image, new Ports(), { media: ['image'] })
    expect(image.has('generate_image')).toBe(true)
  })
})

test('输出路径未写扩展名时按实际格式补全', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qy-gen-'))
  const out = await run(root, { prompt: 'x', output: 'generated/panda' })
  expect(out.fileChanges?.map((c) => c.path)).toEqual(['generated/panda.png'])
})

describe('generate_video', () => {
  const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])
  const video = (root: string, args: Record<string, unknown>) =>
    generateVideoTool.fn(args, ctx(root))
  const submitted = async (call: MediaCall) => {
    await call.onTask?.({ taskId: 'task-1', provider: 'qwen', model: 'wan3.0-video' })
  }

  test('输入按用途读取；提交即写入任务记录，落盘成功后删除', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    await writeFile(join(root, 'a.png'), PNG)
    await writeFile(join(root, 'b.png'), PNG)
    answer = {
      ok: true,
      provider: 'qwen',
      model: 'wan3.0-video',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    }
    let recordDuring = ''
    during = async (call) => {
      await submitted(call)
      recordDuring = await readFile(join(root, 'clips', 'bloom.task.json'), 'utf8')
    }
    const out = await video(root, {
      prompt: '花开',
      first_frame: 'a.png',
      last_frame: 'b.png',
      params_json: '{"resolution":"480P"}',
      output: 'clips/bloom',
    })
    expect(calls[0]?.inputs.map((i) => i.role)).toEqual(['first_frame', 'last_frame'])
    expect(JSON.parse(recordDuring)).toMatchObject({
      type: 'video',
      provider: 'qwen',
      model: 'wan3.0-video',
      taskId: 'task-1',
      params: { resolution: '480P' },
      output: 'clips/bloom',
      ownerPid: process.pid,
    })
    expect(out.fileChanges?.map((c) => c.path)).toEqual(['clips/bloom.mp4'])
    expect((await readdir(join(root, 'clips'))).sort()).toEqual(['bloom.mp4'])
  })

  /** 远端任务仍存在（如等待超时）：保留记录，消息中告知模型取回方式。 */
  test('可接续的失败保留任务记录；终态失败删除记录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    during = submitted
    answer = { ok: false, message: '查询任务被拒绝：HTTP 404', pendingTaskId: 'task-1' }
    const pending = await video(root, { prompt: '海浪', output: 'wave' })
    expect(pending.message).toContain('wave.task.json')
    expect(pending.message).toContain('retrieve_media')
    expect(await readdir(root)).toEqual(['wave.task.json'])

    answer = { ok: false, message: '远端任务失败：不合规' }
    const failed = await video(root, { prompt: '海浪', output: 'wave2' })
    expect(failed.status).toBe('failure')
    expect(await readdir(root)).toEqual(['wave.task.json'])
  })

  test('按任务记录取回：不重新提交，写入记录中的输出位置，取回后删除记录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    await writeFile(
      join(root, 'wave.task.json'),
      JSON.stringify({
        provider: 'qwen',
        model: 'wan3.0-video',
        taskId: 'task-7',
        params: { seconds: '28' },
        output: 'wave',
      }),
    )
    let recordDuring = ''
    during = async () => {
      recordDuring = await readFile(join(root, 'wave.task.json'), 'utf8')
    }
    answer = {
      ok: true,
      provider: 'qwen',
      model: 'wan3.0-video',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    }
    names['video|qwen|wan3.0-video'] = '云端视频'
    const out = await retrieveMediaTool.fn({ path: 'wave.task.json' }, ctx(root))
    expect(out.status).toBe('success')
    // 取回的类别取自任务记录（记录没有类别、有任务号时为视频），回执按该类别取得显示名称。
    expect(out.message).toContain('已生成产物（云端视频）')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      provider: 'qwen',
      model: 'wan3.0-video',
      resumeTaskId: 'task-7',
      params: { seconds: '28' },
    })
    expect(JSON.parse(recordDuring).ownerPid).toBe(process.pid)
    expect(out.fileChanges?.map((c) => c.path)).toEqual(['wave.mp4'])
    expect(await readdir(root)).toEqual(['wave.mp4'])
  })

  /**
   * 原始失败形状：任务已在远端成功，本地记录与画布版本已删除，retrieve_media 只接受记录路径，
   * 模型没有查询远端的途径，只能按画布状态推测远端结果。
   */
  test('按任务号取回：登记记录后只查询与下载，不重新提交，产物写入默认位置', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    answer = {
      ok: true,
      provider: 'qywork',
      model: 'qy-0000000000000001',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    }
    const out = await retrieveMediaTool.fn(
      {
        task: 'mj_937588aa77e448a1',
        type: 'video',
        provider: 'qywork',
        model: 'qy-0000000000000001',
      },
      ctx(root),
    )
    expect(out.status).toBe('success')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      type: 'video',
      provider: 'qywork',
      model: 'qy-0000000000000001',
      resumeTaskId: 'mj_937588aa77e448a1',
    })
    expect(calls[0]!.inputs).toEqual([])
    const written = out.fileChanges?.map((c) => c.path) ?? []
    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(/^generated\/.+\.mp4$/)
    expect(await readdir(join(root, 'generated'))).toEqual([written[0]!.slice('generated/'.length)])
  })

  test('按任务号取回：path 与 task 须二选一，给出 task 时须有类别、接口与模型，否则不调用接口', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    for (const args of [
      {},
      { path: 'a.task.json', task: 'mj_1' },
      { task: 'mj_1', type: 'video', provider: 'qywork' },
      { task: 'mj_1', type: 'art', provider: 'qywork', model: 'm' },
    ]) {
      const out = await retrieveMediaTool.fn(args, ctx(root))
      expect([out.status, out.errorKind]).toEqual(['failure', 'invalid_tool_arguments'])
    }
    expect(calls).toHaveLength(0)
    expect(await readdir(root)).toEqual([])
  })

  test('任务记录的归属：仅归属进程是另一个仍在运行的进程时视为被持有', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    const record = join(root, 'wave.task.json')
    const write = (ownerPid?: number) =>
      writeFile(
        record,
        JSON.stringify({ provider: 'qwen', model: 'm', taskId: 't', output: 'wave', ownerPid }),
      )
    const other = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'])
    try {
      await write(other.pid)
      expect(await taskHeldElsewhere(record)).toBe(true)
      await write(process.pid)
      expect(await taskHeldElsewhere(record)).toBe(false)
      await write()
      expect(await taskHeldElsewhere(record)).toBe(false)
    } finally {
      other.kill()
      await other.exited
    }
    await write(other.pid)
    expect(await taskHeldElsewhere(record)).toBe(false)
  })

  test('取回与生成缺少输入时拒绝；任务记录无效时不提交生成', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports(), { media: ['video'] })
    expect(generateVideoTool.parameters.properties).not.toHaveProperty('resume')
    for (const name of ['generate_video', 'retrieve_media']) {
      expect(await registry.execute(name, {}, ctx(root))).toMatchObject({
        status: 'failure',
        executed: false,
        errorKind: 'invalid_tool_arguments',
      })
    }
    await writeFile(join(root, 'invalid.task.json'), '{}')
    for (const path of ['invalid.task.json', 'missing.task.json']) {
      expect((await registry.execute('retrieve_media', { path }, ctx(root))).status).toBe('failure')
    }
    expect(calls).toEqual([])
  })

  test('参考视频必须是视频文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    await writeFile(join(root, 'a.png'), PNG)
    const out = await video(root, { prompt: 'x', videos: ['a.png'] })
    expect(out.errorKind).toBe('invalid_tool_arguments')
    expect(calls).toHaveLength(0)
  })
})

test('只配置视频模型时只注册视频生成工具', () => {
  const registry = new ToolRegistry()
  registerBuiltinTools(registry, new Ports(), { media: ['video'] })
  expect(registry.has('generate_video')).toBe(true)
  expect(registry.has('retrieve_media')).toBe(true)
  expect(registry.has('generate_image')).toBe(false)
  const imagesOnly = new ToolRegistry()
  registerBuiltinTools(imagesOnly, new Ports(), { media: ['image'] })
  expect(imagesOnly.has('retrieve_media')).toBe(true)
})

test('仅配置音频模型时可按任务号取回全部音频文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qy-audio-results-'))
  const registry = new ToolRegistry()
  registerBuiltinTools(registry, new Ports(), { media: ['audio'] })
  answer = {
    ok: true,
    provider: 'test',
    model: 'sample',
    files: [1, 2].map((n) => ({ bytes: Uint8Array.of(n), mime: 'audio/mpeg' })),
  }
  const res = await registry.execute(
    'retrieve_media',
    { task: 'task-1', type: 'audio', provider: 'test', model: 'sample' },
    ctx(root),
  )
  expect(res.status).toBe('success')
  expect(res.fileChanges?.map((f) => f.path)).toEqual([
    expect.stringMatching(/\.mp3$/),
    expect.stringMatching(/-2\.mp3$/),
  ])
  expect(calls.map((c) => c.resumeTaskId)).toEqual(['task-1'])
})

test('多文件工具回执列出每份文件的路径与类型', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qy-tool-results-'))
  const source = 'https://example.com/input'
  const params_json = JSON.stringify({ source })
  const c = ctx(root)
  const files = ['video/mp4', 'application/x-subrip', 'audio/mpeg'].map((mime, i) => ({
    mime,
    bytes: Uint8Array.of(i + 1),
  }))
  answer = { ok: true, provider: 'test', model: 'sample', files }
  const out = await generateVideoTool.fn({ prompt: '', params_json, output: 'clip.mp4' }, c)
  const paths = ['clip.mp4', 'clip-2.srt', 'clip-3.mp3']
  expect(out.data).toMatchObject({
    files: files.map((f, i) => ({ path: paths[i], mime: f.mime, bytes: 1 })),
  })
  expect(out.fileChanges?.map((f) => f.path)).toEqual(paths)
  answer = { ok: true, provider: 'test', model: 'sample', files: files.slice(-1) }
  expect((await generateAudioTool.fn({ params_json }, c)).status).toBe('success')
  expect(calls.map((c) => [c.prompt, c.params])).toEqual([
    ['', { source }],
    ['', { source }],
  ])
})

describe('generate_audio', () => {
  test('文本作为 prompt 交给端口，产物按格式补全扩展名', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gena-'))
    const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46])
    answer = {
      ok: true,
      provider: 'qwen',
      model: 'qwen3-tts-flash',
      files: [{ bytes: WAV, mime: 'audio/wav' }],
    }
    const { generateAudioTool } = await import('./generate.ts')
    const out = await generateAudioTool.fn(
      { text: '你好', params_json: '{"voice":"Cherry"}', output: 'voice/hello' },
      ctx(root),
    )
    expect(calls[0]).toMatchObject({
      type: 'audio',
      prompt: '你好',
      inputs: [],
      params: { voice: 'Cherry' },
    })
    expect(out.fileChanges?.map((c) => c.path)).toEqual(['voice/hello.wav'])
  })

  /**
   * 原始失败形状：《寄给今天》4 段音色的回执只有路径没有秒数，模型自行读取文件头，又被流式占位的 WAV 头误导为约 13.5 小时。
   * 样本按实际返回的两种格式构造：千问语音合成修正头部后的 WAV（22050 Hz 单声道 16bit），带 ID3 标签的 MPEG-2 Layer III MP3。
   */
  test('回执与结果数据给出音频的实际时长', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gena-'))
    const pcm = 22050 * 2 * 3.68
    const wav = Buffer.alloc(44 + pcm)
    wav.write('RIFF', 0, 'latin1')
    wav.writeUInt32LE(36 + pcm, 4)
    wav.write('WAVEfmt ', 8, 'latin1')
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(22050, 24)
    wav.writeUInt32LE(44100, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36, 'latin1')
    wav.writeUInt32LE(pcm, 40)
    const id3 = Buffer.alloc(91)
    id3.write('ID3', 0, 'latin1')
    id3[3] = 3
    id3[9] = 81
    const frame = Buffer.alloc(104)
    Buffer.from([0xff, 0xf3, 0x40, 0xc0]).copy(frame)
    const mp3 = Buffer.concat([id3, ...Array.from({ length: 192 }, () => frame)])
    const { generateAudioTool } = await import('./generate.ts')
    const said = async (bytes: Buffer, mime: string, workspace = root) => {
      answer = {
        ok: true,
        provider: 'qwen',
        model: 'qwen-audio-3.1-tts-flash',
        files: [{ bytes: new Uint8Array(bytes), mime }],
      }
      return generateAudioTool.fn({ text: '你好' }, ctx(workspace))
    }
    const a = await said(wav, 'audio/wav')
    expect(a.message).toMatch(/generated\/\d{8}-\d{6}(-\d+)?\.wav（3\.68 秒）$/)
    expect((a.data as { files: { duration?: number }[] }).files[0]?.duration).toBe(3.68)
    const b = await said(mp3, 'audio/mpeg')
    expect(b.message).toMatch(/\.mp3（5\.02 秒）$/)
    await authorizedTree(async ({ root, original }) => {
      const audio = await said(wav, 'audio/wav', root)
      expect(audio.message).toMatch(/\.wav（3\.68 秒）$/)
      expect(await readFile(join(original, audio.fileChanges![0]!.path))).toEqual(wav)
    })
  })
})

/** 端到端测试中模型请求 `.mp3`，百炼返回 WAV：按请求原样落盘时文件名与内容不一致。 */
test('请求的扩展名与实际格式不符时改为实际格式的扩展名，无法识别的扩展名原样保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qy-gena-'))
  const { generateAudioTool } = await import('./generate.ts')
  answer = {
    ok: true,
    provider: 'qwen',
    model: 'qwen3-tts-flash',
    files: [{ bytes: new Uint8Array([0x52]), mime: 'audio/wav' }],
  }
  const wav = await generateAudioTool.fn({ text: '晚安', output: 'goodnight.mp3' }, ctx(root))
  expect(wav.fileChanges?.map((c) => c.path)).toEqual(['goodnight.wav'])
  const kept = await generateAudioTool.fn({ text: '晚安', output: 'raw.bin' }, ctx(root))
  expect(kept.fileChanges?.map((c) => c.path)).toEqual(['raw.bin'])
  answer = {
    ok: true,
    provider: 'qwen',
    model: 'qwen-image-3.0',
    files: [{ bytes: JPEG, mime: 'image/jpeg' }],
  }
  const jpeg = await run(root, { prompt: 'x', output: 'cat.jpeg' })
  expect(jpeg.fileChanges?.map((c) => c.path)).toEqual(['cat.jpeg'])
})

describe('generateMedia / landFiles', () => {
  test('临时文件占用结束后保存原始字节；无法取得所有权时不删除文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-busy-'))
    const open = fs.open
    const failure = Object.assign(new Error('temporary file busy'), { code: 'EPERM' })
    const mocked = spyOn(fs, 'open')
    try {
      mocked.mockRejectedValueOnce(failure).mockImplementation(open)
      const save = landFiles(root, [{ bytes: PNG, mime: 'image/png' }], 'generated/same')
      if (process.platform === 'win32') {
        const files = await save
        expect(files.map((file) => file.path)).toEqual(['generated/same.png'])
        expect(new Uint8Array(await readFile(join(root, files[0]!.path)))).toEqual(PNG)
        expect(await readdir(join(root, 'generated'))).toEqual(['same.png'])
      } else {
        await expect(save).rejects.toBe(failure)
        expect(await readdir(join(root, 'generated'))).toEqual([])
      }

      const part = join(root, 'generated', 'held.png.part')
      await writeFile(part, 'other writer')
      mocked.mockRejectedValue(failure)
      await expect(
        landFiles(root, [{ bytes: PNG, mime: 'image/png' }], 'generated/held'),
      ).rejects.toBe(failure)
      expect(await readFile(part, 'utf8')).toBe('other writer')
      expect((await readdir(join(root, 'generated'))).includes('held.png')).toBe(false)
    } finally {
      mocked.mockRestore()
    }
  })

  test('同名产物并发落盘各自保留原始字节，不删除其他写入者的临时文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-concurrent-'))
    await mkdir(join(root, 'generated'))
    const part = join(root, 'generated', 'same.png.part')
    await writeFile(part, '正在由其他调用写入')
    const bytes = Array.from({ length: 12 }, (_, i) => new Uint8Array([...PNG, i]))
    const outputs = await Promise.all(
      bytes.map((data) => landFiles(root, [{ bytes: data, mime: 'image/png' }], 'generated/same')),
    )
    expect(new Set(outputs.map((files) => files[0]!.path)).size).toBe(12)
    for (const [i, files] of outputs.entries()) {
      expect(new Uint8Array(await readFile(join(root, files[0]!.path)))).toEqual(bytes[i]!)
    }
    expect(await readFile(part, 'utf8')).toBe('正在由其他调用写入')
    expect(
      (await readdir(join(root, 'generated'))).filter((name) => name.endsWith('.part')),
    ).toEqual(['same.png.part'])
  })
  const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])

  test('同一秒内并发两次未指定输出路径的视频生成，各自拥有独立的任务记录与产物', async () => {
    setSystemTime(new Date(2026, 8, 29, 10, 10, 10))
    try {
      const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
      answer = {
        ok: true,
        provider: 'qwen',
        model: 'wan',
        files: [{ bytes: MP4, mime: 'video/mp4' }],
      }
      let submitted = 0
      let recorded = 0
      let bothSubmitted: () => void = () => {}
      const barrier = new Promise<void>((resolve) => {
        bothSubmitted = resolve
      })
      let records: string[] = []
      during = async (call) => {
        await call.onTask?.({ taskId: `task-${++submitted}`, provider: 'qwen', model: 'wan' })
        if (++recorded === 2) {
          const dir = join(root, 'generated')
          records = await Promise.all(
            (await readdir(dir)).map((f) => readFile(join(dir, f), 'utf8')),
          )
          bothSubmitted()
        }
        await barrier
      }
      const video = (args: Record<string, unknown>) => generateVideoTool.fn(args, ctx(root))
      const [a, b] = await Promise.all([video({ prompt: '一' }), video({ prompt: '二' })])
      expect(records.map((r) => JSON.parse(r).taskId).sort()).toEqual(['task-1', 'task-2'])
      expect(a.status).toBe('success')
      expect(b.status).toBe('success')
      expect((await readdir(join(root, 'generated'))).sort()).toEqual([
        '20260929-101010-2.mp4',
        '20260929-101010.mp4',
      ])
    } finally {
      setSystemTime()
    }
  })

  test('generateMedia 按路径读取输入，取得任务号时回报记录的工作区路径', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-genv-'))
    await writeFile(join(root, 'a.png'), PNG)
    const seen: string[] = []
    const outcome = await generateMedia({
      roots: root,
      media: {
        displayName: () => undefined,
        parameterTable: () => '',
        async generate(call) {
          await call.onTask?.({ taskId: 't', provider: 'ark', model: 'seedance' })
          return { ok: false, message: '等待超时', pendingTaskId: 't' }
        },
      },
      signal: new AbortController().signal,
      type: 'video',
      prompt: '走',
      inputs: [{ role: 'first_frame', path: 'a.png' }],
      params: {},
      output: 'clips/walk',
      onTask: ({ record }) => {
        seen.push(record)
      },
    })
    expect(seen).toEqual(['clips/walk.task.json'])
    expect(outcome).toEqual({
      ok: false,
      executed: true,
      message: '等待超时',
      record: 'clips/walk.task.json',
    })
  })

  /**
   * 经由云端的图片与音频生成同样由适配器返回任务号。原始失败形状：只有视频的任务号写入任务记录，提交结果未知而查询也失败时，
   * 报错写「仍可取回」，记录却在结束时被删除，无法取回。
   */
  test.each([
    ['image', generateImageTool],
    ['audio', generateAudioTool],
  ] as const)(
    '%s：任务号写入任务记录，可接续的失败保留记录，按记录取回时按任务号查询同一类别',
    async (type, tool) => {
      const root = await mkdtemp(join(tmpdir(), 'qy-gen-task-'))
      during = async (call) => {
        await call.onTask?.({ taskId: 'mj_0123456789abcdef', provider: 'cloud', model: 'm' })
      }
      answer = {
        ok: false,
        message: '提交时连接被断开（远端任务 mj_0123456789abcdef 仍可取回）',
        pendingTaskId: 'mj_0123456789abcdef',
      }
      const out = await tool.fn({ prompt: 'x', text: 'x', output: 'cloud' }, ctx(root))
      expect(out.status).toBe('failure')
      expect(out.message).toContain('cloud.task.json')
      expect(JSON.parse(await readFile(join(root, 'cloud.task.json'), 'utf8'))).toMatchObject({
        type,
        provider: 'cloud',
        model: 'm',
        taskId: 'mj_0123456789abcdef',
      })

      calls = []
      during = async () => {}
      answer = {
        ok: true,
        provider: 'cloud',
        model: 'm',
        files: [{ bytes: PNG, mime: 'image/png' }],
      }
      expect((await retrieveMediaTool.fn({ path: 'cloud.task.json' }, ctx(root))).status).toBe(
        'success',
      )
      expect(calls[0]).toMatchObject({ type, resumeTaskId: 'mj_0123456789abcdef' })
    },
  )

  test('art：当前页面（HTML）作为参考输入读取为 text/html，产物写入 generated/<时间>.html；其他类别不接受 HTML', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-art-'))
    await mkdir(join(root, 'generated'))
    await writeFile(join(root, 'generated', '白模.html'), '<html></html>')
    await writeFile(join(root, 'a.png'), PNG)
    const seen: MediaCall[] = []
    const media = {
      displayName: () => undefined,
      parameterTable: () => '',
      async generate(call: MediaCall): Promise<MediaCallResult> {
        seen.push(call)
        return {
          ok: true,
          provider: 'relay',
          model: 'chat',
          files: [{ bytes: new TextEncoder().encode('<html>新</html>'), mime: 'text/html' }],
        }
      },
    }
    const inputs = [
      { role: 'reference' as const, path: 'generated/白模.html' },
      { role: 'reference' as const, path: 'a.png' },
    ]
    const common = { roots: root, media, signal: new AbortController().signal, params: {}, inputs }
    const outcome = await generateMedia({ ...common, type: 'art', prompt: '降低镜头' })
    if (!outcome.ok) throw new Error(outcome.message)
    expect(seen[0]!.inputs.map((i) => i.mime)).toEqual(['text/html', 'image/png'])
    expect(outcome.files[0]!.path).toMatch(/^generated\/\d{8}-\d{6}\.html$/)
    expect(await readFile(join(root, outcome.files[0]!.path), 'utf8')).toBe('<html>新</html>')

    const refused = await generateMedia({ ...common, type: 'image', prompt: '海报' })
    expect(refused).toMatchObject({ ok: false, executed: false })
    expect(seen).toHaveLength(1)
  })

  test('landFiles 不覆盖已有文件，返回工作区相对路径', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-land-'))
    await mkdir(join(root, 'generated'))
    await writeFile(join(root, 'generated', 'v_尾帧.png'), 'taken')
    const landed = await landFiles(root, [{ bytes: PNG, mime: 'image/png' }], 'generated/v_尾帧')
    expect(landed).toEqual([
      { path: 'generated/v_尾帧-2.png', mime: 'image/png', bytes: PNG.length },
    ])
  })
})

describe('generate_video 的参考音频', () => {
  test('audios 按 wav / mp3 读取、用途为 audio；非音频文件在调用接口之前被拒绝', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gena-'))
    await writeFile(join(root, 'a.png'), PNG)
    await writeFile(join(root, 'v.wav'), 'RIFF')
    await writeFile(join(root, 'v.txt'), 'x')
    answer = { ok: false, message: '在此终止' }
    await generateVideoTool.fn({ prompt: '说话', images: ['a.png'], audios: ['v.wav'] }, ctx(root))
    expect(calls[0]?.inputs.map((i) => [i.role, i.mime])).toEqual([
      ['reference', 'image/png'],
      ['audio', 'audio/wav'],
    ])
    const bad = await generateVideoTool.fn(
      { prompt: '说话', images: ['a.png'], audios: ['v.txt'] },
      ctx(root),
    )
    expect(bad.errorKind).toBe('invalid_tool_arguments')
    expect(bad.message).toContain('wav / mp3 音频')
    expect(calls).toHaveLength(1)
  })
})

test('generate_audio 将有序 WAV 与 OGG Opus 参考音频交给统一生成入口，视频入口仍拒绝 OGG', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qy-audio-next-'))
  await writeFile(join(root, 'a.wav'), 'RIFF')
  await writeFile(join(root, 'b.opus'), 'OggS\0OpusHead')
  answer = { ok: false, message: '在此终止' }
  await generateAudioTool.fn(
    {
      text: '@voice1 和 @voice2 对话',
      audios: ['a.wav', 'b.opus'],
      provider: 'qwen',
      model: 'qwen-audio-3.1-tts-next',
    },
    ctx(root),
  )
  expect(calls[0]).toMatchObject({
    type: 'audio',
    prompt: '@voice1 和 @voice2 对话',
    model: 'qwen-audio-3.1-tts-next',
  })
  expect(calls[0]?.inputs.map((i) => [i.role, i.mime])).toEqual([
    ['audio', 'audio/wav'],
    ['audio', 'audio/ogg'],
  ])
  expect(calls[0]?.inputs[1]?.bytes).toEqual(new Uint8Array(Buffer.from('OggS\0OpusHead')))
  const bad = await generateVideoTool.fn({ prompt: '说话', audios: ['b.opus'] }, ctx(root))
  expect(bad.errorKind).toBe('invalid_tool_arguments')
  expect(calls).toHaveLength(1)
})

describe('工具卡片上的进度', () => {
  /** 记录 `progress` 通道输出的上下文。 */
  const recording = (root: string) => {
    const lines: string[] = []
    const context = ctx(root)
    context.emit = (channel, delta) => {
      if (channel === 'progress') lines.push(delta)
    }
    return { context, lines }
  }
  const retry = (attempt: number) => ({ attempt, max: 5, reason: 'HTTP 429 请求过多：busy' })
  /** 工具卡片的显示规则（web 的 `collapseCarriageReturns`）：每行显示最后一个回车符之后的文字。 */
  const collapsed = (text: string) =>
    text
      .split('\n')
      .map((line) => line.slice(line.lastIndexOf('\r') + 1))
      .join('\n')

  /**
   * 不经画布直接调用生成工具时，对话的工具卡片是重试唯一的显示位置；写法与画布卡片的标签、悬停提示同源。
   * 原始失败形状：三个生成工具都不接收重试回报，重试期间工具卡片没有任何输出。
   */
  test.each([
    ['generate_image', generateImageTool],
    ['generate_video', generateVideoTool],
    ['generate_audio', generateAudioTool],
  ] as const)(
    '%s：进入重试等待时输出一行「第 N/M 次重试 · 上次失败：原因」，等待结束与重复的回报不输出',
    async (_, tool) => {
      const root = await mkdtemp(join(tmpdir(), 'qy-gen-retry-'))
      const { context, lines } = recording(root)
      during = async (call) => {
        call.onRetry?.(retry(1))
        call.onRetry?.(retry(1))
        call.onRetry?.(null)
        call.onRetry?.(retry(2))
      }
      await tool.fn({ prompt: 'x', text: 'x' }, context)
      const label = canvasRunLabel('image', { state: 'running', startedAt: 0, retry: retry(1) })
      expect(label).toBe('第 1/5 次重试')
      expect(lines).toEqual([
        `${label} · 上次失败：HTTP 429 请求过多：busy\n`,
        '第 2/5 次重试 · 上次失败：HTTP 429 请求过多：busy\n',
      ])
    },
  )

  /**
   * 上游状态用画布卡片已有的名称；同一阶段的不同原词只输出一次，无法识别的状态不输出。
   * 原始失败形状：工具卡片逐行输出上游的原词（`PENDING`、`queued`、`RUNNING`）。
   */
  test('generate_video 与 retrieve_media 的上游状态输出为「排队中 / 生成中」', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-phase-'))
    during = async (call) => {
      for (const status of ['PENDING', 'queued', 'RUNNING', 'processing', 'weird']) {
        call.onStatus?.(status)
      }
    }
    const made = recording(root)
    await generateVideoTool.fn({ prompt: 'x' }, made.context)
    expect(made.lines).toEqual(['排队中\n', '生成中\n'])

    await writeFile(
      join(root, 'wave.task.json'),
      JSON.stringify({ type: 'video', provider: 'qwen', model: 'v', taskId: 't', output: 'wave' }),
    )
    const fetched = recording(root)
    await retrieveMediaTool.fn({ path: 'wave.task.json' }, fetched.context)
    expect(fetched.lines).toEqual(['排队中\n', '生成中\n'])
  })

  /**
   * 原始失败形状：41 MB 的成片下载约 48 分钟未完成，工具卡片一直显示「生成中」，用户无法判断是否仍在下载，停止了对话。
   */
  test('generate_video 与 retrieve_media 下载结果时显示已下载与总大小，在同一行原地刷新', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-download-'))
    const MB = 1024 * 1024
    during = async (call) => {
      call.onStatus?.('RUNNING')
      call.onDownload?.(0, 41 * MB)
      call.onDownload?.(0.04 * MB, 41 * MB)
      call.onDownload?.(12.3 * MB, 41 * MB)
      call.onDownload?.(41 * MB, 41 * MB)
      call.onRetry?.(retry(1))
    }
    const made = recording(root)
    await generateVideoTool.fn({ prompt: 'x' }, made.context)
    expect(made.lines).toEqual([
      '生成中\n',
      '\r下载中 0.0 / 41.0 MB',
      '\r下载中 12.3 / 41.0 MB',
      '\r下载中 41.0 / 41.0 MB',
      '\n第 1/5 次重试 · 上次失败：HTTP 429 请求过多：busy\n',
    ])
    expect(collapsed(made.lines.join(''))).toBe(
      '生成中\n下载中 41.0 / 41.0 MB\n第 1/5 次重试 · 上次失败：HTTP 429 请求过多：busy\n',
    )
    expect(
      canvasRunLabel('video', {
        state: 'running',
        startedAt: 0,
        phase: 'running',
        download: { received: 12.3 * MB, total: 41 * MB },
      }),
    ).toBe('下载中 30%')
    expect(
      canvasRunLabel('video', {
        state: 'running',
        startedAt: 0,
        download: { received: 12.3 * MB },
      }),
    ).toBe('下载中 12.3 MB')

    await writeFile(
      join(root, 'wave.task.json'),
      JSON.stringify({ type: 'video', provider: 'qwen', model: 'v', taskId: 't', output: 'wave' }),
    )
    during = async (call) => call.onDownload?.(5 * MB, null)
    const fetched = recording(root)
    await retrieveMediaTool.fn({ path: 'wave.task.json' }, fetched.context)
    expect(fetched.lines).toEqual(['\r下载中 5.0 MB'])
  })

  /**
   * 经由云端的任务在云端一侧被上游拒绝后重试，取回时由云端任务的查询回报。原始失败形状：取回不接收重试回报，工具卡片不显示重试。
   */
  test('retrieve_media 取回时显示远端一侧的重试', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-resume-retry-'))
    await writeFile(
      join(root, 'cloud.task.json'),
      JSON.stringify({
        type: 'image',
        provider: 'cloud',
        model: 'm',
        taskId: 'mj_1',
        output: 'cloud',
      }),
    )
    during = async (call) => {
      call.onRetry?.(retry(3))
    }
    const { context, lines } = recording(root)
    await retrieveMediaTool.fn({ path: 'cloud.task.json' }, context)
    expect(lines).toEqual(['第 3/5 次重试 · 上次失败：HTTP 429 请求过多：busy\n'])
  })

  /**
   * 原始失败形状：重试日志只有阶段与主机，同一执行中并行的多次生成无法区分，也无法对应到工具调用。
   * 三个生成工具与 retrieve_media 的调用带会话、执行、工具名与任务记录的路径（`MediaCall.logFields`）。
   */
  test('生成工具与 retrieve_media 的调用带会话、执行、工具名与任务记录路径的日志标识', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-gen-fields-'))
    for (const [name, tool] of [
      ['generate_image', generateImageTool],
      ['generate_video', generateVideoTool],
      ['generate_audio', generateAudioTool],
    ] as const) {
      calls = []
      await tool.fn({ prompt: 'x', text: 'x', output: `out/${name}` }, ctx(root))
      expect(calls[0]?.logFields).toEqual({
        conversation: 'cv_test',
        run: 'rn_test',
        tool: name,
        record: `out/${name}.task.json`,
      })
    }
    await writeFile(
      join(root, 'wave.task.json'),
      JSON.stringify({ type: 'video', provider: 'qwen', model: 'v', taskId: 't', output: 'wave' }),
    )
    calls = []
    await retrieveMediaTool.fn({ path: 'wave.task.json' }, ctx(root))
    expect(calls[0]?.logFields).toEqual({
      conversation: 'cv_test',
      run: 'rn_test',
      tool: 'retrieve_media',
      record: 'wave.task.json',
    })
  })
})
