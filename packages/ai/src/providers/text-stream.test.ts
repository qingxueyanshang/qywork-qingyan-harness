/** 覆盖文本宿主传输、共享 Chat Completions、SSE、请求头、前缀与 UTF-8 指纹。 */
import { expect, test } from 'bun:test'
import {
  CLIENT_VERSION_HEADER,
  REQUEST_GROUP_HEADER,
  REQUEST_INPUT_HEADER,
  REQUEST_PROGRESS_HEADER,
} from '@qywork/core'
import pkg from '../../package.json' with { type: 'json' }
import {
  buildTextAdapter,
  type ChatRequest,
  lookupModel,
  ProviderError,
  type TextStream,
} from '../text.ts'
import { utf8Length, wyhash } from '../transfer/text-bytes.ts'

const spec = lookupModel('example-text', 'openai_chat_completions')
const encode = new TextEncoder()
const prompt = '核对单据🔖'
function request(): ChatRequest {
  return {
    model: spec.id,
    maxOutputTokens: 100,
    system: [{ text: '文本校验' }],
    messages: [{ role: 'user', content: prompt }],
    tools: [
      {
        name: 'read_file',
        description: '读取文本',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    cloudAttempt: () => ({ requestId: 'pr_1', groupId: 'pr_group', userInput: '标记' }),
  }
}

async function collect(stream: TextStream, req = request()) {
  const out = []
  for await (const event of buildTextAdapter(spec, stream).stream(req)) out.push(event)
  return out
}

test('字节指纹与原生实现逐位相同，覆盖多字节字符及 16、48 字节分界', () => {
  for (let i = 0; i < 195; i++) {
    for (const text of ['123456789'.repeat(22).slice(0, i), '资料é📝'.repeat(40).slice(0, i)]) {
      expect(wyhash(text)).toBe(Bun.hash.wyhash(text))
      expect(utf8Length(text)).toBe(Buffer.byteLength(text))
    }
  }
})

test('文本宿主按最终 JSON 计算请求标识，跨字节解析工具参数及用量，终止帧即释放传输', async () => {
  let hash: bigint | undefined
  let length: number | undefined
  let released = false
  let afterDone = false
  const req = request()
  const attempt = req.cloudAttempt!
  req.cloudAttempt = (h, n) => {
    hash = h
    length = n
    return attempt(h, n)
  }
  const events = await collect(async function* (body, headers) {
    expect(hash).toBe(Bun.hash.wyhash(body))
    expect(length).toBe(Buffer.byteLength(body))
    expect(headers).toMatchObject({
      [REQUEST_PROGRESS_HEADER]: 'pr_1',
      [REQUEST_GROUP_HEADER]: 'pr_group',
      [REQUEST_INPUT_HEADER]: '标记',
      [CLIENT_VERSION_HEADER]: pkg.version,
    })
    expect(headers.authorization).toBeUndefined()
    expect(headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(body)).toMatchObject({
      model: spec.id,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 100,
    })
    try {
      yield { status: 200, headers: { 'X-Qywork-Request-Id': 'receipt' } }
      const first = { index: 0, id: 'r', function: { name: 'read_file', arguments: '{"path":"单' } }
      const second = { index: 0, function: { arguments: '据.txt"}' } }
      const data = [
        { choices: [{ delta: { tool_calls: [first] } }] },
        { choices: [{ delta: { tool_calls: [second] }, finish_reason: 'tool_calls' }] },
        {
          usage: {
            prompt_tokens: 11,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        },
      ]
        .map((item) => `data: ${JSON.stringify(item)}\r\n\r\n`)
        .join('')
      for (const byte of encode.encode(`${data}data: [DONE]\n\n`))
        yield { bytes: Uint8Array.of(byte) }
      afterDone = true
    } finally {
      released = true
    }
  }, req)
  expect(events.find((e) => e.type === 'request_prepared')?.wirePrefix?.fingerprint.itemCount).toBe(
    1,
  )
  expect(events.find((e) => e.type === 'response_started')?.cloudRequestId).toBe('receipt')
  expect(events.find((e) => e.type === 'tool_calls')?.calls).toEqual([
    { id: 'r', name: 'read_file', arguments: { path: '单据.txt' } },
  ])
  expect(events.find((e) => e.type === 'usage')?.usage).toMatchObject({
    inputTokens: 9,
    outputTokens: 4,
    cachedTokens: 2,
    source: 'provider',
  })
  expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'tool_use' })
  expect(released).toBe(true)
  expect(afterDone).toBe(false)
})

test('文本宿主不发送缺少尝试编号的请求，也不接收错误协议或媒体', async () => {
  let sent = false
  const send: TextStream = async function* () {
    sent = true
    yield { status: 200, headers: {} }
  }
  const req = request()
  delete req.cloudAttempt
  await expect(collect(send, req)).rejects.toMatchObject({ code: 'invalid_request' })
  expect(() => buildTextAdapter({ ...spec, provider: 'openai_responses' }, send)).toThrow(
    ProviderError,
  )
  expect(buildTextAdapter(spec, send).spec.vision).toBe(false)
  expect(buildTextAdapter({ ...spec, vision: true }, send).spec.vision).toBe(true)
  await expect(
    collect(send, {
      ...request(),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QQ==' } },
          ],
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'invalid_request' })
  expect(sent).toBe(false)
})

test('视觉型号只发送有效内联图片，工具观察消息排在整批回执之后', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const valid = {
    type: 'image',
    mimeType: 'image/png',
    source: { kind: 'base64', data: png },
  } as const
  const bodies: string[] = []
  const send: TextStream = async function* (body) {
    bodies.push(body)
    yield { status: 200, headers: {} }
    yield {
      bytes: encode.encode(
        'data: {"choices":[{"delta":{"content":"已接收"},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
      ),
    }
  }
  const visual = lookupModel('deepseek-flash', 'openai_chat_completions')
  const req: ChatRequest = {
    ...request(),
    model: visual.id,
    messages: [
      { role: 'user', content: '检查页面' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'a', name: 'view_office', arguments: { path: '样本.pptx' } },
          { id: 'b', name: 'list_dir', arguments: {} },
        ],
      },
      { role: 'tool', toolCallId: 'a', content: [{ type: 'text', text: '第一页' }, valid] },
      { role: 'tool', toolCallId: 'b', content: '文件清单' },
    ],
  }
  const adapter = buildTextAdapter(visual, send)
  await Array.fromAsync(adapter.stream(req))
  const sent = JSON.parse(bodies[0]!)
  expect(sent.messages.slice(-3)).toMatchObject([
    { role: 'tool', tool_call_id: 'a' },
    { role: 'tool', tool_call_id: 'b' },
    { role: 'user' },
  ])
  expect(sent.messages.at(-1).content.at(-1)).toEqual({
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${png}` },
  })
  expect(bodies[0]!.split(png)).toHaveLength(2)
  for (const vision of [null, false])
    await expect(
      buildTextAdapter({ ...visual, vision }, send)
        .stream(req)
        .next(),
    ).rejects.toMatchObject({ code: 'invalid_request' })
  for (const block of [
    { ...valid, mimeType: 'image/jpeg' },
    { ...valid, source: { kind: 'base64', data: png.slice(0, 40) } },
    { ...valid, source: { kind: 'url', url: 'https://example.invalid/page' } },
    { ...valid, source: { kind: 'path', path: 'p.png' } },
    { type: 'video', source: valid.source, mimeType: 'video/mp4', meta: null },
    { type: 'audio', source: valid.source, mimeType: 'audio/mpeg', meta: null },
  ] as const) {
    await expect(
      adapter.stream({ ...req, messages: [{ role: 'user', content: [block] }] }).next(),
    ).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(bodies).toHaveLength(1)
})

test('文本宿主保留拒绝状态和云端编号，未收到终止原因时报告断流', async () => {
  const error = encode.encode('{"error":{"message":"bad input"}}')
  await expect(
    collect(async function* () {
      yield { status: 400, headers: { 'x-qywork-request-id': 'rejected' } }
      yield { bytes: error }
    }),
  ).rejects.toMatchObject({
    status: 400,
    transport: { status: 400, cloudRequestId: 'rejected', bytes: error.length },
  })
  await expect(
    collect(async function* () {
      yield { status: 200, headers: {} }
      yield {
        bytes: encode.encode(': alive\n\ndata: {"choices":[{"delta":{"content":"片段"}}]}\n\n'),
      }
    }),
  ).rejects.toMatchObject({ code: 'network_error', transport: { keepAliveLines: 1 } })
})

test('文本宿主在响应头交付后关闭生成器，释放尚未读取的正文', async () => {
  let released = false
  const adapter = buildTextAdapter(spec, async function* () {
    try {
      yield { status: 200, headers: {} }
    } finally {
      released = true
    }
  })
  for await (const event of adapter.stream(request())) if (event.type === 'response_started') break
  expect(released).toBe(true)
})
