/**
 * 生成端口、参数表快照与生成花费的记账。
 *
 * 覆盖范围：`media.ts` 的 `makeMediaPort`（模型选择、发送前校验、接口错误的转述与诊断中的失败码、调用的日志标识交给适配器、
 * 成功时返回花费）与 `operationOf`，经由云端的提交在应答到达之前停止时的任务记录（`ai/media/adapters/qywork.ts` 提供任务号，
 * `tools/generate.ts` 的 `generateMedia` 与 `resumeMedia` 保留或删除记录），
 * `prompt.ts` 中「可用的生成模型」一节，`session.ts` 按 `mediaEnabled` 注册画布与生成工具，
 * 以及 `session/media-spend.ts` 与 `session/turn/drive.ts` 将生成花费写入本轮 usage、`runs` 行与账本。
 *
 * 端口的对端是本机模拟的百炼端点：参数不合法时该端点不得收到任何请求。
 * 记账一组另行启动模拟的对话接口，按脚本先调用图片生成工具、再结束本轮，执行完整的一轮。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide } from '@qywork/agent'
import { lookupMediaModel, validateMediaCall } from '@qywork/ai'
import {
  type AgentEvent,
  applyCanvasOps,
  emptyCanvas,
  log,
  type MediaInputRole,
  runCosts,
} from '@qywork/core'
import { ContentStore, getRun, Store } from '@qywork/store'
import {
  CanvasPort,
  generateMedia,
  type MediaPort,
  OfficePort,
  resumeMedia,
  VideoDecoderPort,
} from '@qywork/tools'
import type { QyConfig } from './config.ts'
import { listMediaModels } from './config.ts'
import { makeMediaPort, operationOf } from './media.ts'
import { buildTailNotes, mediaCatalog, mediaParameterTable } from './prompt.ts'
import { makeToolContext } from './session/tool-context.ts'
import { changedContext } from './session/turn/known-context.ts'
import { prepareTurn } from './session/turn/prepare.ts'
import type { SessionState } from './session/types.ts'
import { Session } from './session.ts'

const blobs = new ContentStore(':memory:')

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1])

let server: ReturnType<typeof Bun.serve>
let hits: string[] = []
let reply: (req: Request) => Response | Promise<Response> = () => Response.json({})
/** 对话接口的回复，按调用次序给出 SSE 正文。 */
let chat: () => string = () => ''

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/files/out.jpg') return new Response(JPEG)
      if (path.endsWith('/chat/completions')) {
        return new Response(chat(), { headers: { 'content-type': 'text/event-stream' } })
      }
      hits.push(path)
      return reply(req)
    },
  })
})
afterAll(() => server.stop(true))
beforeEach(() => {
  hits = []
  reply = () =>
    Response.json({
      output: {
        choices: [
          { message: { content: [{ image: `http://127.0.0.1:${server.port}/files/out.jpg` }] } },
        ],
      },
    })
})

const config = (over: Partial<QyConfig> = {}): QyConfig => ({
  providers: {
    qwen: {
      kind: 'openai_chat_completions',
      apiKey: 'sk-qwen',
      baseUrl: `http://127.0.0.1:${server.port}/compatible-mode/v1`,
      models: {},
      media: {
        'qwen-image-3.0': { kind: 'dashscope_images' },
        'wan2.7-image': { kind: 'dashscope_images' },
      },
    },
  },
  mediaDefaults: { image: { provider: 'qwen', model: 'qwen-image-3.0' } },
  ...over,
})

const signal = () => new AbortController().signal
const call = (over: Record<string, unknown> = {}) => ({
  type: 'image' as const,
  prompt: '一只猫',
  inputs: [],
  params: {},
  ...over,
})

describe('生成端口', () => {
  test('Gemini 与 Grok 图片生成通过同一端口返回文件与费用', async () => {
    const models = [
      {
        id: 'gemini-3.1-flash-image',
        kind: 'gemini_images' as const,
        body: {
          id: 'google-task',
          status: 'completed',
          steps: [
            {
              type: 'model_output',
              content: [
                {
                  type: 'image',
                  mime_type: 'image/jpeg',
                  data: Buffer.from(JPEG).toString('base64'),
                },
              ],
            },
          ],
          usage: {
            total_input_tokens: 100,
            total_output_tokens: 1000,
            total_thought_tokens: 0,
            output_tokens_by_modality: [{ modality: 'image', tokens: 1000 }],
          },
        },
        cost: 0.06005,
      },
      {
        id: 'grok-imagine-image-2.0',
        kind: 'xai_images' as const,
        body: {
          data: [{ b64_json: Buffer.from(JPEG).toString('base64') }],
          usage: { cost_in_usd_ticks: 400000000 },
        },
        cost: 0.04,
      },
    ]
    for (const model of models) {
      reply = () => Response.json(model.body)
      const cfg: QyConfig = {
        providers: {
          native: {
            kind: 'openai_chat_completions',
            apiKey: 'test-key',
            baseUrl: `http://127.0.0.1:${server.port}/v1beta`,
            models: {},
            media: { [model.id]: { kind: model.kind } },
          },
        },
        mediaDefaults: { image: { provider: 'native', model: model.id } },
      }
      expect(listMediaModels(cfg)).toMatchObject([
        { provider: 'native', model: model.id, output: 'image' },
      ])
      const spends: { cost: number; kind: string; quantity: number | null }[] = []
      const result = await makeMediaPort(cfg, (s) => spends.push(s)).generate(call(), signal())
      expect(result).toMatchObject({
        ok: true,
        model: model.id,
        files: [{ bytes: JPEG, mime: 'image/jpeg' }],
      })
      expect(spends).toHaveLength(1)
      expect(spends[0]!.kind).toBe(model.kind)
      expect(spends[0]!.quantity).toBe(1)
      expect(spends[0]!.cost).toBeCloseTo(model.cost, 8)
    }
  })

  test('未指定模型时使用默认模型，结果为已下载的字节', async () => {
    const out = await makeMediaPort(config()).generate(
      call({ params: { size: '832*1248' } }),
      signal(),
    )
    expect(out).toEqual({
      ok: true,
      provider: 'qwen',
      model: 'qwen-image-3.0',
      files: [{ bytes: JPEG, mime: 'image/jpeg' }],
    })
    expect(hits).toEqual(['/api/v1/services/aigc/multimodal-generation/generation'])
  })

  /** 生成按次计费：参数错误的调用不得发出。 */
  test('参数不合法时不发送请求，消息中给出合法取值', async () => {
    const out = await makeMediaPort(config()).generate(
      call({ params: { n: 9, quality: 'high' } }),
      signal(),
    )
    expect(out.ok).toBe(false)
    expect(!out.ok && out.message).toContain('范围 1–6')
    expect(!out.ok && out.message).toContain('可用参数：size')
    expect(hits).toEqual([])
  })

  test('指定的模型不存在、没有默认模型、接口未配置 key 时，分别说明修改方法', async () => {
    const port = makeMediaPort(config())
    const missing = await port.generate(call({ provider: 'qwen', model: '没有' }), signal())
    expect(!missing.ok && missing.message).toContain(
      '可选：qwen / qwen-image-3.0、qwen / wan2.7-image',
    )
    const noDefault = await makeMediaPort(config({ mediaDefaults: {} })).generate(call(), signal())
    expect(!noDefault.ok && noDefault.message).toContain('没有默认的图像模型')
    const noKey = config()
    delete noKey.providers.qwen!.apiKey
    noKey.providers.qwen!.baseUrl = 'https://api.example.com/compatible-mode/v1'
    const keyless = await makeMediaPort(noKey).generate(call(), signal())
    expect(!keyless.ok && keyless.message).toContain('未配置 API Key')
    expect(hits).toEqual([])
  })

  /** 原始失败形状：本机的模型服务不设 key 时对话可用，同一接口的生成以「未配置 API Key」失败。 */
  test('本机地址的接口不要求 key，与对话请求相同', async () => {
    const local = config()
    delete local.providers.qwen!.apiKey
    const out = await makeMediaPort(local).generate(call(), signal())
    expect(out.ok).toBe(true)
    expect(hits.length).toBeGreaterThan(0)
  })

  test('已下架的型号不提交、不列给大模型；已提交的任务仍可取回', async () => {
    const cfg = config()
    cfg.providers.qwen!.media!['qwen-image-3.0']!.delisted = true
    const out = await makeMediaPort(cfg).generate(call(), signal())
    expect(out).toMatchObject({ ok: false, executed: false })
    expect(!out.ok && out.message).toContain('已下架')
    expect(hits).toEqual([])
    const text = makeMediaPort(cfg).parameterTable('image')
    expect(text).not.toContain('qwen-image-3.0')
    expect(text).toContain('wan2.7-image')
    const resumed = await makeMediaPort(cfg).generate(
      call({
        resumeImageResult: { sources: [{ url: `http://127.0.0.1:${server.port}/files/out.jpg` }] },
      }),
      signal(),
    )
    expect(resumed).toMatchObject({ ok: true, files: [{ bytes: JPEG }] })
    expect(hits).toEqual([])
  })

  test('接口报错时附带模型名与接口原文', async () => {
    reply = () =>
      Response.json({ code: 'InvalidParameter', message: 'size 不合法' }, { status: 400 })
    const out = await makeMediaPort(config()).generate(call(), signal())
    expect(!out.ok && out.message).toBe(
      'qwen / qwen-image-3.0：提交失败：HTTP 400 请求无效：size 不合法',
    )
  })

  /**
   * 原始失败形状：云端型号报错时消息为「qywork / <型号 id>：HTTP 400 …」，型号 id 含上游的标识。
   * 接口下保存了显示名称时，报错与可选模型只写该名称，不出现型号 id。
   */
  test('保存了显示名称的模型：报错与可选模型只写该名称，不出现型号 id', async () => {
    reply = () =>
      Response.json({ code: 'InvalidParameter', message: 'size 不合法' }, { status: 400 })
    const named = config()
    named.providers.qwen!.media!['qwen-image-3.0'] = {
      kind: 'dashscope_images',
      displayName: '云端图像',
    }
    const port = makeMediaPort(named)
    const out = await port.generate(call(), signal())
    expect(!out.ok && out.message).toBe('云端图像：提交失败：HTTP 400 请求无效：size 不合法')
    const missing = await port.generate(call({ provider: 'qwen', model: '没有' }), signal())
    expect(!missing.ok && missing.message).toContain('可选：云端图像、qwen / wan2.7-image')
    expect(!missing.ok && missing.message).not.toContain('qwen-image-3.0')
    expect(port.displayName('image', 'qwen', 'qwen-image-3.0')).toBe('云端图像')
    expect(port.displayName('image', 'qwen', 'wan2.7-image')).toBeUndefined()
  })

  /**
   * 原始失败形状：画布运行记录与工具结果中只有报错文字与请求诊断，没有失败码，无法判断为什么没有重试、为什么显示这句话。
   * 诊断带上失败码（`MediaError.code`）。
   */
  test('接口报错时诊断带上失败码', async () => {
    reply = () =>
      Response.json({ code: 'InvalidParameter', message: 'size 不合法' }, { status: 400 })
    const out = await makeMediaPort(config()).generate(call(), signal())
    expect(!out.ok && out.diagnostic).toMatchObject({
      stage: 'generate',
      kind: 'http',
      outcome: 'rejected',
      status: 400,
      errorCode: 'invalid_request',
    })
  })

  /**
   * 原始失败形状：生成端口不把发起方的标识交给适配器，重试日志无法对应到画布卡片或工具调用。
   * 调用的日志标识（`MediaCall.logFields`）随运行选项交给适配器；日志不含接口密钥与提示词。本用例的日志照常写出。
   */
  test('调用的日志标识交给适配器：被限流时的重试日志带上它，不含接口密钥与提示词', async () => {
    jest.useFakeTimers()
    const random = spyOn(Math, 'random').mockReturnValue(0)
    const warn = spyOn(log, 'warn')
    try {
      const accepted = reply
      let left = 1
      reply = (req) =>
        left-- > 0
          ? Response.json(
              { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded' },
              { status: 429 },
            )
          : accepted(req)
      const key = 'sk-qwen-mark-0a7c'
      const prompt = '提示词特征串-port-mark-4c8b'
      const cfg = config()
      cfg.providers.qwen!.apiKey = key
      const logFields = { canvas: 'board.canvas.json', node: 'n5', record: 'generated/e.task.json' }
      const work = makeMediaPort(cfg).generate(call({ prompt, logFields }), signal())
      const media = () => warn.mock.calls.filter(([scope]) => scope === 'media')
      for (let i = 0; i < 20_000 && media().length === 0; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      jest.advanceTimersByTime(4_000)
      expect((await work).ok).toBe(true)
      expect(media()).toEqual([
        [
          'media',
          'HTTP 429 请求过多：Requests rate limit exceeded；4 秒后第 1 次重试',
          { stage: 'generate', host: `127.0.0.1:${server.port}`, ...logFields },
        ],
      ])
      const written = JSON.stringify(warn.mock.calls)
      expect(written).not.toContain(key)
      expect(written).not.toContain(prompt)
    } finally {
      jest.useRealTimers()
      random.mockRestore()
      warn.mockRestore()
    }
  })

  /**
   * 原始失败形状：取得任务号之后的失败与上游报告的任务失败没有请求诊断，诊断中也就没有失败码。
   * 两者带诊断与失败码，本轮是否允许再次提交图片按诊断的结果判定：任务仍可取回时不允许；
   * 上游报告任务失败是终态，没有可取回的结果，允许再次提交。经云端生成图片（`qywork_images`）的两种失败各一次。
   */
  test.each([
    [
      '查询被拒绝，任务仍可取回',
      () => Response.json({ error: { message: 'denied' } }, { status: 401 }),
      '任务查询失败：HTTP 401 未授权：denied（可按原编号 mj_00000000000000e1 继续查询，请勿重复提交）',
      { stage: 'query', kind: 'http', outcome: 'available', status: 401, errorCode: 'auth_failed' },
      false,
    ],
    [
      '上游报告任务失败',
      () =>
        Response.json({
          status: 'failed',
          error: '上游额度不足，请联系管理员',
          taskCreated: true,
          refunded: true,
          unknownReason: null,
          credits: 0,
          files: 0,
        }),
      '生成失败，积分已退回：上游额度不足，请联系管理员',
      {
        stage: 'query',
        kind: 'http',
        outcome: 'failed',
        status: 200,
        errorCode: 'insufficient_quota',
      },
      true,
    ],
  ] as const)(
    '%s：诊断带失败码，本轮能否再次提交图片生成按诊断的结果判定',
    async (_name, answer, message, diagnostic, resubmits) => {
      reply = (req) => {
        const path = new URL(req.url).pathname
        if (req.method === 'POST' && path === '/v1/media/jobs')
          return Response.json({ id: 'mj_00000000000000e1' }, { status: 201 })
        if (path === '/v1/media/jobs/mj_00000000000000e1') return answer()
        return new Response('not found', { status: 404 })
      }
      const port = makeMediaPort({
        providers: {
          cloud: {
            kind: 'openai_chat_completions',
            apiKey: 'qk-device',
            baseUrl: `http://127.0.0.1:${server.port}`,
            models: {},
            media: { 'gpt-image-2': { kind: 'qywork_images' } },
          },
        },
        mediaDefaults: { image: { provider: 'cloud', model: 'gpt-image-2' } },
      })
      const out = await port.generate(call(), signal())
      expect(!out.ok && out.message).toBe(`cloud / gpt-image-2：${message}`)
      expect(!out.ok && out.diagnostic).toMatchObject(diagnostic)
      const again = await port.generate(call(), signal())
      if (resubmits) {
        expect(!again.ok && again.message).toBe(`cloud / gpt-image-2：${message}`)
      } else {
        expect(again).toMatchObject({ ok: false, executed: false })
        expect(!again.ok && again.message).toStartWith('本轮图片结果尚未确认')
      }
      expect(hits.filter((path) => path === '/v1/media/jobs')).toHaveLength(resubmits ? 2 : 1)
    },
  )

  /**
   * 接口答复中没有图片是终态，没有可取回的结果：本轮可以再次提交。
   * 每次失败的生成写一行日志，带发起方的日志标识；端口拒绝提交时同样写一行。
   */
  test('接口答复中没有图片：本轮可以再次提交，失败写入日志', async () => {
    const warn = spyOn(log, 'warn')
    try {
      reply = () => Response.json({ output: { choices: [] } })
      const port = makeMediaPort(config())
      const logFields = { canvas: 'a.canvas.json', node: 'n1' }
      const out = await port.generate(call({ logFields }), signal())
      expect(out).toMatchObject({ ok: false })
      const again = await port.generate(call({ logFields }), signal())
      expect(!again.ok && again.message).toBe(!out.ok && out.message)
      expect(hits).toHaveLength(2)
      expect(warn.mock.calls).toHaveLength(2)
      expect(warn.mock.calls[0]).toMatchObject([
        'media',
        expect.stringMatching(/^生成失败：/),
        { provider: 'qwen', model: 'qwen-image-3.0', ...logFields },
      ])
    } finally {
      warn.mockRestore()
    }
  })

  test('成功时按接口返回的计量给出花费（记账与本次调用各一份，数值相同），失败时不给出', async () => {
    reply = () =>
      Response.json({
        output: {
          choices: [
            { message: { content: [{ image: `http://127.0.0.1:${server.port}/files/out.jpg` }] } },
          ],
        },
        usage: {
          output_image_count: 1,
          input_image_count: 0,
          output_image_type: 'qima_output_2k',
        },
      })
    const spends: unknown[] = []
    const own: unknown[] = []
    await makeMediaPort(config(), (s) => spends.push(s)).generate(
      { ...call(), onSpend: (s) => own.push(s) },
      signal(),
    )
    expect(own).toEqual(spends)
    expect(spends).toEqual([
      {
        kind: 'dashscope_images',
        provider: 'qwen',
        model: 'qwen-image-3.0',
        output: 'image',
        quantity: 1,
        cost: 0.18,
        currency: 'CNY',
        at: expect.any(Number),
      },
    ])

    reply = () => Response.json({ code: 'InvalidParameter', message: 'x' }, { status: 400 })
    await makeMediaPort(config(), (s) => spends.push(s)).generate(
      { ...call(), onSpend: (s) => own.push(s) },
      signal(),
    )
    expect(spends).toHaveLength(1)
    expect(own).toHaveLength(1)
  })
})

/** 对话接口的 SSE 正文：第一次请求调用 `tool`（缺省为图片生成工具），下一次请求结束本轮。 */
function chatTurn(
  turn: number,
  tool: { name: string; args: Record<string, unknown> } = {
    name: 'generate_image',
    args: { prompt: '一只猫' },
  },
): string {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`
  if (turn === 1) {
    return (
      chunk({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_img',
                  type: 'function',
                  function: {
                    name: tool.name,
                    arguments: JSON.stringify(tool.args),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }) +
      chunk({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }) +
      'data: [DONE]\n\n'
    )
  }
  return (
    chunk({ choices: [{ delta: { content: '画好了' }, finish_reason: null }] }) +
    chunk({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 3 },
    }) +
    'data: [DONE]\n\n'
  )
}

/**
 * 经由云端的生成在提交应答到达之前停止。原始失败形状：提交请求已发出、云端可能已建立任务并扣费，停止后任务记录中没有任务号，
 * 记录被删除，结果无法取回。经生成端口与 `generateMedia` 执行，任务记录写在临时工作区中。
 */
describe('经由云端的提交在应答到达之前停止', () => {
  const cloud = (): QyConfig => ({
    providers: {
      cloud: {
        kind: 'openai_chat_completions',
        apiKey: 'qk-device',
        baseUrl: `http://127.0.0.1:${server.port}`,
        models: {},
        media: { 'gpt-image-2': { kind: 'qywork_images' } },
      },
    },
    mediaDefaults: { image: { provider: 'cloud', model: 'gpt-image-2' } },
  })
  const records = async (root: string) =>
    (await readdir(join(root, 'generated')).catch(() => [])).filter((f) => f.endsWith('.task.json'))

  async function start() {
    const root = await mkdtemp(join(tmpdir(), 'qywork-cloud-stop-'))
    const stop = new AbortController()
    const waiting = Promise.withResolvers<void>()
    const done = generateMedia({
      roots: root,
      media: makeMediaPort(cloud()),
      signal: stop.signal,
      type: 'image',
      prompt: '一只猫',
      inputs: [],
      params: {},
      onRetry: (retry) => {
        if (retry) waiting.resolve()
      },
    }).catch((err: unknown) => ({ thrown: err }))
    return { root, stop, done, waiting: waiting.promise }
  }

  test('提交请求已发出、应答到达之前停止：任务号写入任务记录；取回时云端答复不存在，删除记录', async () => {
    const arrived = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    reply = async (req) => {
      if (req.method === 'POST') {
        const form = await req.formData()
        arrived.resolve((JSON.parse(String(form.get('request'))) as { id: string }).id)
        await release.promise
        return Response.json({}, { status: 201 })
      }
      return Response.json({ error: { code: 'not_found', message: '任务不存在' } }, { status: 404 })
    }
    const { root, stop, done } = await start()
    try {
      const id = await arrived.promise
      stop.abort()
      expect(await done).toMatchObject({ thrown: expect.anything() })
      const [file] = await records(root)
      const record = JSON.parse(await readFile(join(root, 'generated', file!), 'utf8'))
      expect(record).toMatchObject({ type: 'image', taskId: id, provider: 'cloud' })
      const resumed = await resumeMedia({
        roots: root,
        media: makeMediaPort(cloud()),
        signal: signal(),
        record: `generated/${file}`,
      })
      expect(resumed).toMatchObject({
        ok: false,
        message: 'cloud / gpt-image-2：任务未建立，未扣费',
      })
      expect(await records(root)).toEqual([])
    } finally {
      release.resolve()
    }
  })

  test('被拒绝后等待重试期间停止：任务号不写入，任务记录删除；提交被明确拒绝时同样删除', async () => {
    reply = () =>
      Response.json(
        { type: 'error', error: { type: 'rate_limited', code: 'rate_limited', message: 'busy' } },
        { status: 429 },
      )
    const waited = await start()
    await waited.waiting
    waited.stop.abort()
    expect(await waited.done).toMatchObject({ thrown: expect.anything() })
    expect(await records(waited.root)).toEqual([])
    expect(hits.filter((path) => path === '/v1/media/jobs')).toHaveLength(1)

    reply = () =>
      Response.json(
        {
          type: 'error',
          error: {
            type: 'insufficient_credits',
            code: 'insufficient_credits',
            message: '积分不足',
          },
        },
        { status: 402 },
      )
    const refused = await start()
    expect(await refused.done).toMatchObject({
      ok: false,
      message: expect.stringContaining('积分不足'),
    })
    expect(await records(refused.root)).toEqual([])
  })
})

describe('生成花费', () => {
  /**
   * 原始失败形状：一轮中生成了图片，读数条、「运行」面板与账本均不显示这笔花费。
   * 此处执行完整的一轮：花费随本轮 usage 事件与收尾事件发出，写入 `runs` 行，收尾时记入账本；
   * 账本中 `run` 类型的行仍只记录模型调用。
   */
  test('一次图片生成的花费计入本轮 usage、runs 行与账本', async () => {
    let turn = 0
    chat = () => chatTurn(++turn)
    reply = () =>
      Response.json({
        output: {
          choices: [
            { message: { content: [{ image: `http://127.0.0.1:${server.port}/files/out.jpg` }] } },
          ],
        },
        usage: { output_image_count: 1, input_image_count: 0, output_image_type: 'qima_output_1k' },
      })
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config: {
        ...config(),
        active: { provider: 'qwen', model: 'qwen-test' },
        providers: {
          qwen: { ...config().providers.qwen!, models: { 'qwen-test': {} } },
        },
        mode: 'full',
      },
      workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-media-spend-')),
      signal: new AbortController().signal,
    })
    try {
      const events: AgentEvent[] = []
      for await (const ev of s.ask('画一只猫')) events.push(ev)
      const finished = events.find((e) => e.type === 'run.finished')
      if (finished?.type !== 'run.finished') throw new Error('没有收尾事件')
      const spend = {
        kind: 'dashscope_images',
        provider: 'qwen',
        model: 'qwen-image-3.0',
        output: 'image',
        quantity: 1,
        cost: 0.18,
        currency: 'CNY',
      }
      expect(finished.usage.media).toEqual([expect.objectContaining(spend)])
      expect(runCosts(finished.usage)).toEqual({ CNY: 0.18 })
      // 轮次运行期间已发出一次携带该笔花费的 usage 事件。
      expect(events.some((e) => e.type === 'usage' && e.usage.media?.length === 1)).toBe(true)
      expect(getRun(store, finished.runId)?.usage.media).toEqual([expect.objectContaining(spend)])
      expect(
        store.db
          .query('SELECT kind, run_id, model, cost, currency FROM usage_ledger ORDER BY kind')
          .all(),
      ).toEqual([
        {
          kind: 'media',
          run_id: finished.runId,
          model: 'qwen-image-3.0',
          cost: 0.18,
          currency: 'CNY',
        },
        { kind: 'run', run_id: finished.runId, model: 'qwen-test', cost: 0, currency: 'USD' },
      ])
    } finally {
      await s.dispose()
      store.close()
    }
  })

  /**
   * 原始失败形状：画布生成归画布所有，本轮停止后照常完成，花费在轮次结束之后经本轮的生成端口到达。
   * 记账放在轮次收尾时，这笔花费不进入账本，`runs.media_usage` 被只含这一笔的列表覆盖，本轮先前的花费随之丢失。
   */
  test('轮次结束之后到达的画布生成花费仍记入该轮的 runs 行与账本，不覆盖先前的花费', async () => {
    let turn = 0
    chat = () =>
      chatTurn(++turn, { name: 'run_canvas', args: { path: 'board.canvas.json', node: ['海报'] } })
    reply = () =>
      Response.json({
        output: {
          choices: [
            { message: { content: [{ image: `http://127.0.0.1:${server.port}/files/out.jpg` }] } },
          ],
        },
        usage: { output_image_count: 1, input_image_count: 0, output_image_type: 'qima_output_1k' },
      })
    const board = applyCanvasOps(emptyCanvas(), [
      { op: 'add_generate', output: 'image', name: '海报' },
    ])
    if (!board.ok) throw new Error(board.error)
    // 端口在本轮内完成一次生成后结束等待，留下生成端口：本轮结束之后由它完成第二次生成。
    let held: MediaPort | undefined
    const canvas = {
      read: async () => ({ path: 'board.canvas.json', doc: board.doc, states: {} }),
      run: async (_path: string, _node: string, media: MediaPort, runSignal: AbortSignal) => {
        held = media
        await media.generate(call(), runSignal)
        return {
          ok: false,
          message: '已停止等待；该卡的生成照常进行，结束后写回画布',
          pending: false,
        }
      },
    } as unknown as CanvasPort
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config: {
        ...config(),
        active: { provider: 'qwen', model: 'qwen-test' },
        providers: {
          qwen: { ...config().providers.qwen!, models: { 'qwen-test': {} } },
        },
        mode: 'full',
      },
      workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-media-late-')),
      signal: new AbortController().signal,
      ports: new Ports([provide(CanvasPort, canvas)]),
    })
    try {
      const events: AgentEvent[] = []
      for await (const ev of s.ask('生成海报')) events.push(ev)
      const finished = events.find((e) => e.type === 'run.finished')
      if (finished?.type !== 'run.finished') throw new Error('没有收尾事件')
      expect(finished.usage.media).toHaveLength(1)

      expect(await held!.generate(call(), signal())).toMatchObject({ ok: true })
      const spend = expect.objectContaining({ model: 'qwen-image-3.0', cost: 0.18 })
      expect(getRun(store, finished.runId)?.usage.media).toEqual([spend, spend])
      expect(
        store.db
          .query("SELECT run_id, cost FROM usage_ledger WHERE kind = 'media' ORDER BY id")
          .all(),
      ).toEqual([
        { run_id: finished.runId, cost: 0.18 },
        { run_id: finished.runId, cost: 0.18 },
      ])
    } finally {
      await s.dispose()
      store.close()
    }
  })
})

describe('画布与生成开关', () => {
  /** 有画布通道的会话注册的工具名。 */
  const names = async (
    over: Partial<QyConfig>,
    office?: OfficePort,
    decoder?: VideoDecoderPort,
  ) => {
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config: config(over),
      workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-media-switch-')),
      signal: signal(),
      ports: new Ports([
        provide(CanvasPort, {} as CanvasPort),
        ...(office ? [provide(OfficePort, office)] : []),
        ...(decoder ? [provide(VideoDecoderPort, decoder)] : []),
      ]),
    })
    const list = (
      s as unknown as { state: { registry: { schemas(): { name: string }[] } } }
    ).state.registry
      .schemas()
      .map((t) => t.name)
    store.close()
    return list
  }

  /** 设置页「画布与生成」分组标题上的开关写入 `mediaEnabled`；会话据此决定是否注册这组工具。 */
  test('mediaEnabled 为 false 时不注册画布与生成工具；缺省时按启用处理', async () => {
    const tools = [
      'create_canvas',
      'read_canvas',
      'edit_canvas',
      'run_canvas',
      'retrieve_canvas',
      'cancel_canvas',
      'generate_image',
    ]
    expect(await names({})).toEqual(expect.arrayContaining(tools))
    expect(await names({ mediaEnabled: true })).toEqual(expect.arrayContaining(tools))
    const off = await names({ mediaEnabled: false })
    for (const name of tools) expect(off).not.toContain(name)
    expect(off).toContain('read_file')
  })

  test('取帧工具要求独立解码和画布端口，不受 Office 开关影响', async () => {
    const office = (videoDecoder: boolean): OfficePort => ({
      python: process.execPath,
      worker: 'worker.py',
      apps: {
        docx: { available: true, reason: '' },
        xlsx: { available: true, reason: '' },
        pptx: { available: true, reason: '' },
      },
      videoDecoder,
      enabled: () => true,
    })
    const decoder: VideoDecoderPort = {
      capture: async () => {
        throw new Error('仅检查注册')
      },
    }
    expect(await names({}, office(true))).not.toContain('capture_canvas_frame')
    expect(await names({ officeEnabled: false }, undefined, decoder)).toContain(
      'capture_canvas_frame',
    )
    expect(await names({ mediaEnabled: false }, undefined, decoder)).not.toContain(
      'capture_canvas_frame',
    )
    expect(await names({}, office(false))).not.toContain('capture_canvas_frame')
    expect(await names({})).not.toContain('capture_canvas_frame')
    expect(await names({ mediaEnabled: false }, office(true))).not.toContain('capture_canvas_frame')
  })
})

describe('生成模型清单与参数表', () => {
  async function catalogSession(allowedTools?: string[]) {
    const cfg = config({ active: { provider: 'qwen', model: 'chat' } })
    cfg.providers.qwen!.models.chat = {}
    cfg.providers.qwen!.media!['clip/old'] = { kind: 'openai_videos', displayName: '视频模型' }
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config: cfg,
      signal: signal(),
      workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-catalog-')),
      ports: new Ports([provide(CanvasPort, {} as CanvasPort)]),
      ...(allowedTools ? { allowedTools, member: true } : {}),
    })
    const state = (s as unknown as { state: SessionState }).state
    const plan = await prepareTurn(state, undefined, undefined)
    return { state, plan, cfg, store }
  }

  test('同数量换型号改变内容版本；跟进消息只通知一次，加载定义取得当前表', async () => {
    const { state, cfg, plan, store } = await catalogSession()
    try {
      const snapshot = plan.contextSnapshot[0]!.content
      const version = plan.known.mediaVersion
      expect(snapshot).toContain(`版本 ${version}`)
      expect(snapshot).toContain(
        '视频：1 个，没有默认模型，须写明 provider 与 model；generate_video',
      )
      expect(snapshot).not.toContain('clip/old')
      expect(changedContext(state, plan.known)).toBeNull()
      const rows = cfg.providers.qwen!.media!
      rows['clip/new'] = rows['clip/old']!
      delete rows['clip/old']
      const changed = changedContext(state, plan.known)
      expect(plan.known.mediaVersion).not.toBe(version)
      expect(changed).toContain('clip/new')
      expect(changed).not.toContain('clip/old')
      expect(changed).not.toContain('prompt_extend')
      expect(changedContext(state, plan.known)).toBeNull()
      expect(plan.contextSnapshot[0]!.content).toBe(snapshot)
      const ctx = makeToolContext(
        state,
        'rn_load' as never,
        () => {},
        plan.target,
        plan.adapter,
        plan.conversationId,
      )
      const result = await state.registry.execute(
        'load_tool',
        { names: ['generate_video'] },
        { ...ctx, emit: () => {} },
      )
      expect(result.status).toBe('success')
      expect(result.message).toContain('model `clip/new`')
      expect(result.message).toContain('没有默认模型，须写明 provider 与 model')
      expect(result.message).not.toContain('qwen-image-3.0')
      expect(result.message).not.toContain('sk-qwen')
      expect(result.message).not.toContain('127.0.0.1')
    } finally {
      store.close()
    }
  })

  test.each(['generate_video', 'edit_canvas', 'read_file'])(
    '白名单角色 %s 仅收到获准类别的完整参数表',
    async (tool) => {
      const { state, plan, cfg, store } = await catalogSession([tool])
      try {
        const note = plan.contextSnapshot.find((n) =>
          n.content.startsWith('## 可用的生成模型'),
        )?.content
        expect(state.registry.schemas().map((t) => t.name)).toEqual([tool])
        if (tool === 'read_file') {
          expect(note).toBeUndefined()
        } else {
          expect(note).toContain(makeMediaPort(cfg).parameterTable('video'))
          expect(note).not.toContain('load_tool')
          if (tool === 'edit_canvas')
            expect(note).toContain(makeMediaPort(cfg).parameterTable('image'))
          else expect(note).not.toContain('qwen-image-3.0')
        }
      } finally {
        store.close()
      }
    },
  )

  /** 原始失败形状：参数表合计数千字写入每一轮的快照，随每次请求携带，代码任务同样承担。 */
  test('快照按类别列出模型与默认标记，不含参数表；参数表由该类别的 mediaParameterTable 给出', () => {
    const notes = buildTailNotes({
      workspaceRoot: '/w',
      platform: 'linux',
      mode: 'auto',
      mediaNote: mediaCatalog(listMediaModels(config()), new Set(['image'])).note,
    })
    const text = notes.map((n) => n.content).join('\n')
    expect(text).toContain('图像：2 个，有默认模型；generate_image')
    expect(text).not.toContain('qwen-image-3.0')
    expect(text).not.toContain('wan2.7-image')
    expect(text).not.toContain('prompt_extend')
    expect(text).toContain('用 load_tool 读取对应生成工具的模型与参数表')
    // 清单排在工作区状态行之前：清单排在最后时，紧随其后的用户请求会被模型视为清单的一部分。
    expect(text.indexOf('可用的生成模型')).toBeLessThan(text.indexOf('工作区：'))

    const table = makeMediaPort(config()).parameterTable('image')
    expect(table).toContain('model `wan2.7-image`：生成、修改，参考图最多 9 张')
    expect(table).toContain('model `qwen-image-3.0`（默认）：生成、修改，参考图最多 3 张')
    expect(table).toContain('  - prompt_extend：true | false')
    expect(table).not.toContain('generate_video')
  })

  /**
   * 原始失败形状（2026-11-19 真实模型回归）：配置中没有默认的生成模型，模型添加画布生成卡时省略 provider 与 model，
   * 15 次中 7 次首次 edit_canvas 被跳过。该类别没有默认模型时在标题上写明。
   */
  test('类别中没有默认模型时，标题写明须写出 provider 与 model', () => {
    const cfg = config()
    cfg.mediaDefaults = {}
    const { note } = mediaCatalog(listMediaModels(cfg), new Set(['image']))
    expect(note).toContain('图像：2 个，没有默认模型，须写明 provider 与 model；generate_image')
    const text = makeMediaPort(cfg).parameterTable('image')
    expect(text).toStartWith(
      '## 当前可用的图像模型与参数（没有默认模型，须写明 provider 与 model）',
    )
    const rows = text.split('\n').filter((line) => line.startsWith('- 名称'))
    expect(rows).toHaveLength(2)
    expect(rows.some((line) => line.includes('（默认）'))).toBe(false)
  })

  /** 每行写明界面上的名称：保存的显示名称，没有时为目录名称；大模型向用户提及模型时使用该名称。 */
  test('每个模型附上界面上的名称：保存的显示名称优先，没有时为目录名称', () => {
    const named = config()
    named.providers.qwen!.media!['qwen-image-3.0'] = {
      kind: 'dashscope_images',
      displayName: '云端图像',
    }
    const text = makeMediaPort(named).parameterTable('image')
    expect(text).toContain('- 名称「云端图像」；provider `qwen`；model `qwen-image-3.0`（默认）')
    const wan = lookupMediaModel('wan2.7-image', 'dashscope_images').displayName
    expect(text).toContain(`- 名称「${wan}」；provider \`qwen\`；model \`wan2.7-image\``)
    expect(text).toContain('向用户提及模型时优先使用名称')
  })

  test('没有生成模型时不输出该节', () => {
    const notes = buildTailNotes({ workspaceRoot: '/w', platform: 'linux', mode: 'auto' })
    expect(notes.map((n) => n.content).join('\n')).not.toContain('可用的生成模型')
  })

  test('参数表中登记了指代写法的模型额外输出一行写法，未登记的不输出', () => {
    const text = mediaParameterTable(
      [
        {
          provider: 'ark',
          model: 'doubao-seedance-2-5-260628',
          kind: 'ark_videos',
          output: 'video',
          isDefault: true,
        },
        {
          provider: 'qwen',
          model: 'wan3.0-video',
          kind: 'dashscope_videos',
          output: 'video',
          isDefault: false,
        },
        {
          provider: 'qwen',
          model: 'kling/kling-v3-video-generation',
          kind: 'dashscope_videos',
          output: 'video',
          isDefault: false,
        },
      ],
      'video',
    )
    expect(text).toContain(
      '提示词中指代参考素材：图像写「@图片1」「@图片2」，视频写「@视频1」「@视频2」',
    )
    expect(text).toContain('图像写「图1」「图2」')
    const kling = text.slice(text.indexOf('kling/kling-v3-video-generation'))
    expect(kling.split('\n- ')[0]).not.toContain('指代参考素材')
  })

  test('工具说明与生成端口使用同一份引用要求，缺少引用不上传文件', async () => {
    const cfg = config()
    const v = cfg.providers.qwen!
    v.media = {
      demo: {
        kind: 'qywork_videos',
        spec: {
          cloud: {
            unit: 'request',
            unitPrice: 1,
            spec: {
              operations: ['video_to_video'],
              inputs: {
                maxImages: 2,
                maxVideos: 1,
                transport: 'json',
                requiredMentions: ['image', 'video'],
              },
              mention: { image: '@image{n}', video: '@video{n}' },
              params: [],
              meter: {},
            },
          },
        },
      },
    }
    const port = makeMediaPort(cfg)
    const table = mediaParameterTable(listMediaModels(cfg), 'video')
    expect(table).toContain('图像须逐项引用，写「@image1」「@image2」')
    expect(table).toContain('视频须逐项引用')
    const result = await port.generate(
      {
        type: 'video',
        provider: 'qwen',
        model: 'demo',
        prompt: '图二 图三',
        params: {},
        inputs: [
          { role: 'video', path: 'move.mp4', bytes: new Uint8Array(20), mime: 'video/mp4' },
          { role: 'reference', path: 'a.jpg', bytes: JPEG, mime: 'image/jpeg' },
          { role: 'reference', path: 'b.jpg', bytes: JPEG, mime: 'image/jpeg' },
        ],
      },
      signal(),
    )
    expect(result).toMatchObject({
      ok: false,
      executed: false,
      message: expect.stringContaining('@image1、@image2、@video1'),
    })
    expect(hits).toHaveLength(0)
  })

  test('云端生成型号在参数表中列出计费方式与单价，按次与按秒区分清楚', () => {
    const baseSpec = {
      operations: ['text_to_video', 'reference_to_video'] as (
        | 'text_to_video'
        | 'reference_to_video'
      )[],
      inputs: { maxImages: 10, maxVideos: 0, transport: 'multipart' as const },
      params: [
        {
          name: 'duration',
          type: 'integer' as const,
          min: 5,
          max: 15,
          description: '时长（秒）',
        },
      ],
      meter: { seconds: 'duration', resolution: 'resolution' },
    }
    const text = mediaParameterTable(
      [
        {
          provider: 'qywork',
          model: 'qy-video-fixed',
          kind: 'qywork_videos',
          output: 'video',
          displayName: '示例按次视频',
          isDefault: false,
          spec: { cloud: { spec: baseSpec, unit: 'request', unitPrice: 7.5 } },
        },
        {
          provider: 'qywork',
          model: 'qy-video-tiered',
          kind: 'qywork_videos',
          output: 'video',
          displayName: '示例按秒视频',
          isDefault: false,
          spec: {
            cloud: {
              spec: baseSpec,
              unit: 'second',
              unitPrice: { '480p': 0.3, '720p': 0.35 },
            },
          },
        },
      ],
      'video',
    )
    expect(text).toContain(
      'model `qy-video-fixed`：文生视频、参考素材生视频，参考图最多 10 张；按次计费，7.5 积分/次',
    )
    expect(text).toContain(
      'model `qy-video-tiered`：文生视频、参考素材生视频，参考图最多 10 张；按秒计费，480p 0.3 积分/秒、720p 0.35 积分/秒',
    )
  })
})

describe('视频：由输入推断操作', () => {
  const input = (role: MediaInputRole) => ({
    role,
    bytes: new Uint8Array([1]),
    mime: role === 'video' ? 'video/mp4' : role === 'audio' ? 'audio/wav' : 'image/png',
    path: `/w/${role}`,
  })

  test('各种输入组合对应的操作', () => {
    expect(operationOf('video', [])).toEqual({ operation: 'text_to_video' })
    expect(operationOf('video', [input('first_frame')])).toEqual({ operation: 'image_to_video' })
    expect(operationOf('video', [input('first_frame'), input('last_frame')])).toEqual({
      operation: 'first_last_frame',
    })
    expect(operationOf('video', [input('reference')])).toEqual({ operation: 'reference_to_video' })
    expect(operationOf('video', [input('video'), input('reference')])).toEqual({
      operation: 'video_to_video',
    })
    expect(operationOf('image', [input('reference')])).toEqual({ operation: 'edit' })
  })

  test('尾帧与参考组合由具体型号校验，重复帧仍直接拒绝', () => {
    expect(operationOf('video', [input('last_frame')])).toEqual({
      operation: 'first_last_frame',
    })
    expect(operationOf('video', [input('first_frame'), input('reference')])).toEqual({
      operation: 'reference_to_video',
    })
    expect(operationOf('video', [input('first_frame'), input('first_frame')])).toMatchObject({
      problem: expect.any(String),
    })
  })

  test('参考音频参与操作推断，组合限制由型号决定', () => {
    expect(operationOf('video', [input('reference'), input('audio')])).toEqual({
      operation: 'reference_to_video',
    })
    expect(operationOf('video', [input('video'), input('audio')])).toEqual({
      operation: 'video_to_video',
    })
    expect(operationOf('video', [input('audio')])).toEqual({
      operation: 'reference_to_video',
    })
    expect(operationOf('video', [input('first_frame'), input('audio')])).toMatchObject({
      operation: 'reference_to_video',
    })
    const counts = { images: 0, videos: 0, audios: 1 }
    for (const [id, kind] of [
      ['wan3.0-video-prime', 'dashscope_videos'],
      ['doubao-seedance-2-5-260628', 'ark_videos'],
    ] as const) {
      expect(
        validateMediaCall(lookupMediaModel(id, kind), 'reference_to_video', {}, counts),
      ).toEqual([])
    }
    expect(
      validateMediaCall(
        lookupMediaModel('doubao-seedance-2-0-260128', 'ark_videos'),
        'reference_to_video',
        {},
        counts,
      ),
    ).toContain('参考音频必须与参考图或参考视频同时提供')
  })
})

describe('生成模型协议映射', () => {
  test('百炼素材上传失败作为生成失败返回，不提交视频任务', async () => {
    reply = () => new Response('upload denied', { status: 403 })
    const cfg = config()
    cfg.providers.qwen!.media!['wan3.0-video-prime'] = { kind: 'dashscope_videos' }
    const out = await makeMediaPort(cfg).generate(
      {
        type: 'video',
        provider: 'qwen',
        model: 'wan3.0-video-prime',
        prompt: '音乐',
        params: {},
        inputs: [
          { role: 'audio', bytes: new Uint8Array([1]), mime: 'audio/wav', path: '/w/a.wav' },
        ],
      },
      signal(),
    )
    expect(!out.ok && out.message).toContain(
      '素材上传失败，未提交生成：HTTP 403 禁止访问：upload denied',
    )
    expect(hits).toEqual(['/api/v1/uploads'])
  })
  const image = (role: MediaInputRole = 'reference') => ({
    role,
    bytes: JPEG,
    mime: 'image/jpeg',
    path: '/w/input.jpg',
  })
  const mappedConfig = (
    model: string,
    kind: NonNullable<QyConfig['providers'][string]['media']>[string]['kind'],
  ): QyConfig => ({
    providers: {
      relay: {
        kind: 'openai_chat_completions',
        apiKey: 'test',
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        models: {},
        media: { [model]: { kind } },
      },
    },
    mediaDefaults: { video: { provider: 'relay', model } },
  })

  test('Prime 两张参考图通过校验并发送，时长、尺寸与声音设置完整保留，成功后下载产物', async () => {
    let body: Record<string, unknown> = {}
    reply = async (req) => {
      if (req.method === 'POST') {
        body = (await req.json()) as Record<string, unknown>
        return Response.json({ id: 'wan-task' })
      }
      if (req.url.endsWith('/content'))
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } })
      return Response.json({ status: 'completed', seconds: '20' })
    }
    const result = await makeMediaPort(
      mappedConfig('wan3.0-video-prime', 'openai_videos'),
    ).generate(
      {
        type: 'video',
        prompt: '两个人物对战',
        inputs: [image(), image()],
        params: { resolution: '480P', ratio: '9:16', duration: 20, audio: false },
      },
      signal(),
    )
    expect(result.ok).toBe(true)
    expect(body).toEqual({
      model: 'wan3.0-video-prime',
      prompt: '两个人物对战',
      metadata: {
        input: {
          prompt: '两个人物对战',
          media: [
            {
              type: 'reference_image',
              url: `data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`,
            },
            {
              type: 'reference_image',
              url: `data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`,
            },
          ],
        },
        parameters: {
          resolution: '480P',
          ratio: '9:16',
          duration: 20,
          audio: false,
          watermark: false,
        },
      },
    })
    expect(hits).toEqual(['/v1/videos', '/v1/videos/wan-task', '/v1/videos/wan-task/content'])
  })

  test('Seedance 2.5 的单独音频能到达第三方接口，2.0 的同类输入在发送前拒绝', async () => {
    let body: Record<string, unknown> = {}
    reply = async (req) => {
      body = (await req.json()) as Record<string, unknown>
      return Response.json({ error: { message: 'request captured' } }, { status: 400 })
    }
    const input = {
      role: 'audio' as const,
      bytes: new Uint8Array([1]),
      mime: 'audio/mpeg',
      path: '/w/voice.mp3',
    }
    const generate = (model: string) =>
      makeMediaPort(mappedConfig(model, 'openai_videos')).generate(
        {
          type: 'video',
          prompt: '随音乐生成',
          inputs: [input],
          params: { duration: 10, generate_audio: true },
        },
        signal(),
      )
    await generate('doubao-seedance-2-5-260628')
    expect(hits).toHaveLength(1)
    expect(body.metadata).toMatchObject({
      duration: 10,
      generate_audio: true,
      content: [
        { type: 'text', text: '随音乐生成' },
        {
          type: 'audio_url',
          role: 'reference_audio',
          audio_url: { url: 'data:audio/mp3;base64,AQ==' },
        },
      ],
    })
    hits = []
    const bad = await generate('doubao-seedance-2-0-260128')
    expect(!bad.ok && bad.message).toContain('参考音频必须')
    expect(hits).toHaveLength(0)
  })

  test('Grok 尾帧单独输入和帧与参考图组合会发送，万相仍保留互斥限制', async () => {
    let body: Record<string, unknown> = {}
    reply = async (req) => {
      body = (await req.json()) as Record<string, unknown>
      return Response.json({ message: 'captured' }, { status: 400 })
    }
    for (const inputs of [
      [image('last_frame')],
      [image('first_frame'), image('last_frame'), image()],
    ]) {
      await makeMediaPort(mappedConfig('grok-imagine-video-1.5', 'xai_videos')).generate(
        { type: 'video', prompt: '动作', inputs, params: { resolution: '720p' } },
        signal(),
      )
      expect(body.last_frame).toMatchObject({ url: expect.stringContaining('data:image/jpeg') })
    }
    expect(body.reference_images).toHaveLength(1)
    expect(hits).toHaveLength(2)
    hits = []
    const bad = await makeMediaPort(mappedConfig('wan3.0-video-prime', 'openai_videos')).generate(
      { type: 'video', prompt: '动作', inputs: [image('first_frame'), image()], params: {} },
      signal(),
    )
    expect(!bad.ok && bad.message).toContain('首尾帧不能')
    expect(hits).toHaveLength(0)
  })

  test('Veo 经第三方接口传递首帧和参数，千问多图兼容请求使用 JSON 并保留所有参考图', async () => {
    let body: Record<string, unknown> = {}
    reply = async (req) => {
      body = (await req.json()) as Record<string, unknown>
      return Response.json({ message: 'captured' }, { status: 400 })
    }
    await makeMediaPort(mappedConfig('veo-3.1-generate-preview', 'openai_videos')).generate(
      {
        type: 'video',
        prompt: '动作',
        inputs: [image('first_frame')],
        params: { durationSeconds: 8, resolution: '1080p', aspectRatio: '9:16' },
      },
      signal(),
    )
    expect(body).toMatchObject({
      seconds: '8',
      images: [expect.stringContaining('data:image/jpeg')],
      metadata: { durationSeconds: 8, resolution: '1080p', aspectRatio: '9:16' },
    })
    const cfg = mappedConfig('qwen-image-3.0', 'openai_images')
    await makeMediaPort(cfg).generate(
      {
        type: 'image',
        provider: 'relay',
        model: 'qwen-image-3.0',
        prompt: '合成',
        inputs: [image(), image()],
        params: { size: '1024x1024', prompt_extend: false },
      },
      signal(),
    )
    expect(hits.at(-1)).toBe('/v1/images/generations')
    expect(body).toMatchObject({
      size: '1024x1024',
      image: [expect.any(String), expect.any(String)],
      prompt_extend: false,
    })
  })
})

test('音频生成只接受音频用途，数量由模型目录校验', () => {
  expect(operationOf('audio', [])).toEqual({ operation: 'speech' })
  expect(
    operationOf('audio', [
      { role: 'audio', bytes: new Uint8Array([1]), mime: 'audio/wav', path: '/w/a.wav' },
    ]),
  ).toEqual({ operation: 'speech' })
  expect(
    operationOf('audio', [
      { role: 'reference', bytes: new Uint8Array([1]), mime: 'image/png', path: '/w/a' },
    ]),
  ).toEqual({ problem: '音频生成只接受参考音频' })
})

test('Next 参考音频通过生成端口；数量、类型、大小、文本及音色引用错误均在提交前拒绝', async () => {
  const id = 'qwen-audio-3.1-tts-next'
  const cfg = config()
  cfg.providers.qwen!.media![id] = { kind: 'dashscope_speech' }
  cfg.providers.qwen!.media!['qwen-audio-3.1-tts-flash'] = { kind: 'dashscope_speech' }
  cfg.providers.qwen!.media!['qwen3-tts-flash'] = { kind: 'dashscope_speech' }
  const input = {
    role: 'audio' as const,
    bytes: new Uint8Array(Buffer.from('RIFF\0\0\0\0WAVE')),
    mime: 'audio/wav',
    path: '/w/a.wav',
  }
  const base = {
    type: 'audio' as const,
    provider: 'qwen',
    model: id,
    prompt: '@voice1 说你好',
    inputs: [input],
    params: {},
  }
  let sent: unknown
  reply = async (req) => {
    sent = await req.json()
    return Response.json({
      output: { audio: { data: Buffer.from(input.bytes).toString('base64') } },
      usage: { duration: 10 },
    })
  }
  const port = makeMediaPort(cfg)
  const out = await port.generate(base, signal())
  expect(out.ok).toBe(true)
  expect(hits).toEqual(['/api/v1/services/audio/tts/SpeechSynthesizer'])
  expect(sent).toMatchObject({
    model: id,
    input: {
      text_prompt: '@voice1 说你好',
      references: [{ audio_data: expect.stringContaining('data:audio/wav;base64,') }],
    },
  })
  for (const change of [
    { inputs: [input, input, input, input] },
    { inputs: [{ ...input, mime: 'audio/pcm' }] },
    { inputs: [{ ...input, bytes: new Uint8Array(10 * 1024 * 1024 + 1) }] },
    { prompt: '长'.repeat(3001) },
    { prompt: '@voice2 说你好' },
    { prompt: '@voice0 说你好' },
    { prompt: '@voice1 说你好', inputs: [] },
    { model: 'qwen-audio-3.1-tts-flash' },
    { model: 'qwen3-tts-flash' },
  ]) {
    expect(await port.generate({ ...base, ...change }, signal())).toMatchObject({
      ok: false,
      executed: false,
    })
  }
  expect(hits).toHaveLength(1)
})
