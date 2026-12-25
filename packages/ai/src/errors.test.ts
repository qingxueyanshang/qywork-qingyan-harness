/**
 * Provider 错误归类。
 *
 * 分类结果决定三件事：**是否重试**、
 * **是否压缩后重发**、**向用户显示哪条引导**。误判的代价不在于文案，
 * 而在于一次网络波动终止整轮任务，或一次参数错误引发持续计费的压缩循环。
 *
 * 标记为「Bun 实测」的文案是 2026-08 在一台网络不稳定的机器上
 * 连续请求 `api.deepseek.com` 时**实际收到**的，不是依据文档编写的。
 */

import { describe, expect, test } from 'bun:test'
import { APIConnectionError } from 'openai'
import {
  classifyProviderError,
  classifyStreamError,
  ProviderError,
  streamErrorAt,
  streamErrorOf,
  transportFailureKind,
} from './errors.ts'
import { drainAdapter, FAULT_PROTOCOLS, withFault } from './providers/fault-server.test-helper.ts'
import { asError } from './providers/openai-responses.ts'

const P = 'openai_responses' as const

function http(status: number, message = 'boom'): Error & { status: number } {
  return Object.assign(new Error(message), { status })
}

function transport(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

describe('传输层失败必须可重试', () => {
  /**
   * 本组覆盖传输层失败的重试判定。
   *
   * 判据必须按 **Bun** 的文案编写。按 Node/undici 编写的正则
   * （`/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i`）无法匹配下面三条真实
   * 失败中的任何一条，它们会全部归入 `internal_error` 且不可重试，
   * 一次网络波动就会终止整轮 run。
   */
  test('Bun 实测：The operation timed out.', () => {
    const e = classifyProviderError(P, transport('ETIMEDOUT', 'The operation timed out.'))
    expect(e.code).toBe('network_error')
    expect(e.timedOut).toBe(true)
  })

  test('Bun 实测：The socket connection was closed unexpectedly.', () => {
    const e = classifyProviderError(P, new Error('The socket connection was closed unexpectedly.'))
    expect(e.code).toBe('network_error')
    expect(e.timedOut).toBe(false)
  })

  test('第三方接口实测：Upstream HTTP/2 stream failed', () => {
    const e = classifyProviderError(P, new Error('Upstream HTTP/2 stream failed'))
    expect(e.code).toBe('network_error')
    expect(e.message).toBe('网络连接中断')
  })

  /**
   * 证书错误判定为可重试是**权衡后的选择**：它既可能是握手时遇到网络波动（重试可恢复），
   * 也可能是代理或自签名证书未被信任（重试无效）。误判为不可重试的代价更大，
   * 因此判定为可重试；但文案必须同时指出两种可能，否则代理配置错误的用户会转而排查网络。
   */
  test('Bun 实测：unknown certificate verification error', () => {
    const e = classifyProviderError(
      P,
      transport('UNKNOWN_CERTIFICATE_VERIFICATION_ERROR', 'unknown certificate verification error'),
    )
    expect(e.code).toBe('network_error')
    expect(e.message).toMatch(/证书|代理/)
  })

  test('code 优先于文案：文案无线索时也能依据 code 识别', () => {
    const e = classifyProviderError(P, transport('ECONNRESET', 'read'))
    expect(e.code).toBe('network_error')
  })

  test('仍能识别 Node 的错误文案', () => {
    for (const m of [
      'fetch failed',
      'connect ECONNREFUSED 127.0.0.1:443',
      'getaddrinfo ENOTFOUND',
    ]) {
      const e = classifyProviderError(P, new Error(m))
      expect(e.code).toBe('network_error')
    }
  })

  /** 不能把所有错误都归为网络错误：真正的内部错误应保留为 internal_error。 */
  test('无关错误不被误判为网络问题', () => {
    const e = classifyProviderError(P, new Error('Cannot read properties of undefined'))
    expect(e.code).toBe('internal_error')
  })
})

/**
 * 三个分支的分界。
 *
 * 重点是 `ECONNREFUSED`（未建立连接）与 `ECONNRESET`（建立连接后被重置）：
 * 两者形式相近、含义相反，最容易被归入同一分支。
 */
describe('传输失败分为三个分支：无法连接 / 网络连接中断 / 超时', () => {
  const shapeOf = (err: unknown) => classifyProviderError(P, err).message

  test('未建立连接 → 无法连接服务器', () => {
    for (const err of [
      transport('ECONNREFUSED', 'connect'),
      transport('ConnectionRefused', 'Unable to connect.'),
      transport('ENOTFOUND', 'dns'),
      transport('EHOSTUNREACH', ''),
      transport('EAI_AGAIN', ''),
      new Error('getaddrinfo ENOTFOUND api.deepseek.com'),
      new Error('fetch failed'),
      new Error('Connection error.'),
    ]) {
      expect(shapeOf(err)).toBe('无法连接服务器')
    }
  })

  test('建立连接后断开 → 网络连接中断', () => {
    for (const err of [
      transport('ECONNRESET', 'read'),
      transport('EPIPE', ''),
      transport('ERR_SOCKET_CLOSED', ''),
      // Bun 实测的文案，`code` 为空，只能依据文案识别。
      new Error('The socket connection was closed unexpectedly.'),
      new Error('socket hang up'),
    ]) {
      expect(shapeOf(err)).toBe('网络连接中断')
    }
  })

  test('超时 → 请求超时', () => {
    for (const err of [
      transport('ETIMEDOUT', 'The operation timed out.'),
      transport('UND_ERR_HEADERS_TIMEOUT', ''),
      // SDK 自身的 60 秒超时产生该文案，没有 code。
      new Error('Request timed out.'),
    ]) {
      expect(shapeOf(err)).toBe('请求超时')
    }
  })

  test('三个分支均可重试，均归入 network_error', () => {
    for (const err of [
      transport('ECONNREFUSED', ''),
      transport('ECONNRESET', ''),
      transport('ETIMEDOUT', ''),
    ]) {
      const e = classifyProviderError(P, err)
      expect(e.code).toBe('network_error')
    }
  })
})

describe('SDK 包装保留具体的传输失败原因', () => {
  test.each([
    [
      'UNKNOWN_CERTIFICATE_VERIFICATION_ERROR',
      'unknown certificate verification error',
      'TLS 握手失败',
      false,
    ],
    ['ECONNRESET', 'The socket connection was closed unexpectedly.', '网络连接中断', false],
    [
      'ConnectionRefused',
      'Unable to connect. Is the computer able to access the url?',
      '无法连接服务器',
      false,
    ],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND api.example.com', '无法连接服务器', false],
    ['ETIMEDOUT', 'The operation timed out.', '请求超时', true],
    ['', 'unknown certificate verification error', 'TLS 握手失败', false],
    ['', 'The socket connection was closed unexpectedly.', '网络连接中断', false],
    ['', 'The operation timed out.', '请求超时', true],
  ] as const)('%s / %s', (code, message, expected, timedOut) => {
    const raw = transport(code, message)
    const wrapped = new APIConnectionError({ cause: raw })
    const e = classifyProviderError('openai_chat_completions', wrapped)
    expect(e.code).toBe('network_error')
    expect(e.message).toContain(expected)
    expect(e.timedOut).toBe(timedOut)
    expect(e.cause).toBe(wrapped)
    expect(wrapped.cause).toBe(raw)
  })

  test('多层包装中的泛化连接码不能掩盖底层证书原因', () => {
    for (const raw of [
      transport('UNKNOWN_CERTIFICATE_VERIFICATION_ERROR', 'read'),
      new Error('unknown certificate verification error'),
    ]) {
      const wrapped = Object.assign(new Error('Connection error.', { cause: raw }), {
        code: 'ConnectionError',
      })
      const e = classifyProviderError(P, new APIConnectionError({ cause: wrapped }))
      expect(e.message).toContain('TLS 握手失败')
    }
  })

  test('传输失败的类别：证书、断开、超时、无法连接；不是传输失败时为 null', () => {
    const kind = (code: string, message: string) => transportFailureKind(transport(code, message))
    expect(
      kind('UNKNOWN_CERTIFICATE_VERIFICATION_ERROR', 'unknown certificate verification error'),
    ).toBe('tls')
    expect(kind('ECONNRESET', 'read')).toBe('closed')
    expect(kind('', 'The operation timed out.')).toBe('timeout')
    expect(kind('ConnectionRefused', 'Unable to connect.')).toBe('unreachable')
    expect(transportFailureKind(new Error('invalid json'))).toBeNull()
  })

  test('底层文案没有线索时依据错误码识别连接重置', () => {
    const wrapped = new APIConnectionError({
      cause: transport('ECONNRESET', 'read'),
    })
    expect(classifyProviderError(P, wrapped).message).toBe('网络连接中断')
  })

  test('原因链成环仍能识别具体错误并结束遍历', () => {
    const raw = transport('ECONNRESET', 'read')
    const wrapped = new APIConnectionError({ cause: raw })
    raw.cause = wrapped
    expect(classifyProviderError(P, wrapped).message).toBe('网络连接中断')
  })

  test('HTTP 拒绝和用户取消仍优先于传输原因', () => {
    const raw = transport('UNKNOWN_CERTIFICATE_VERIFICATION_ERROR', 'read')
    const rejected = Object.assign(http(400, 'invalid max_tokens'), { cause: raw })
    expect(classifyProviderError(P, rejected).code).toBe('invalid_request')
    const aborted = new Error('aborted', { cause: raw })
    aborted.name = 'AbortError'
    expect(classifyProviderError(P, aborted).message).toBe('已取消')
  })

  test('已分类的原因保持原实例和超时标记', () => {
    const original = new ProviderError({
      code: 'network_error',
      message: '请求超时',
      provider: P,
      timedOut: true,
    })
    const wrapped = new APIConnectionError({ cause: original })
    expect(classifyProviderError(P, wrapped)).toBe(original)
  })
})

describe('用户中断不是错误', () => {
  test('AbortError 不报告为网络问题，也不重发', () => {
    const err = new Error('aborted')
    err.name = 'AbortError'
    const e = classifyProviderError(P, err)
    // internal_error 不在 agent/loop/attempt.ts 的重发表中：用户主动停止的请求不应被自动重发。
    expect(e.code).toBe('internal_error')
    expect(e.message).toBe('已取消')
  })
})

describe('按用户的下一步动作分类', () => {
  test('流内 error 事件按事件中的 type / code 分类，不依据状态码', () => {
    const byType = (type: string) => classifyStreamError(P, { type, message: 'provider 原话' }).code
    const byCode = (code: string) => classifyStreamError(P, { code, message: 'provider 原话' }).code

    expect(byType('rate_limit_error')).toBe('rate_limited')
    expect(byCode('rate_limit_exceeded')).toBe('rate_limited')
    expect(byType('too_many_requests')).toBe('rate_limited')
    expect(byType('authentication_error')).toBe('auth_failed')
    expect(byType('permission_error')).toBe('auth_failed')
    expect(byCode('invalid_api_key')).toBe('auth_failed')
    expect(byType('not_found_error')).toBe('model_not_found')
    expect(byCode('model_not_found')).toBe('model_not_found')
    expect(byType('invalid_request_error')).toBe('invalid_request')
    expect(byCode('bad_request')).toBe('invalid_request')
    expect(byCode('insufficient_quota')).toBe('insufficient_quota')
    expect(byType('overloaded_error')).toBe('provider_unavailable')
    expect(byType('server_error')).toBe('provider_unavailable')
    expect(byType('api_error')).toBe('provider_unavailable')
    expect(byType('第三方接口自定义的错误码')).toBe('provider_unavailable')
  })

  /** 分类码只表示错误类别，不包含 provider 的报错内容。原文丢失后无法从其他位置取回。 */
  test('流内 error 保留事件原文与结构化字段', () => {
    const e = classifyStreamError(P, {
      type: 'overloaded_error',
      message: 'Overloaded',
      code: 'x_overloaded',
    })
    expect(e.code).toBe('provider_unavailable')
    expect(e.message).toBe('Overloaded')
    expect(e.detail).toMatchObject({
      providerType: 'overloaded_error',
      providerCode: 'x_overloaded',
    })
    // 没有 HTTP 状态码：流内错误不伪造状态码，账本据此区分请求被拒绝与建立连接后出错。
    expect(e.status).toBeUndefined()
  })

  /**
   * 原始失败形状：容量分类只认 HTTP 400 / 413 / 422，上游以流内错误事件报告上下文超限时归为暂时不可用，重发 5 次后失败而不压缩。
   * 云端网关先行返回响应头之后，上游的超限答复以这种形式到达（错误码 `context_length_exceeded`）。
   */
  test('流内 error 报告上下文超限时归为 context_overflow 并带容量事实，输出上限的参数校验不在其中', () => {
    const prompt = 'prompt is too long: 250000 tokens > 200000 maximum'
    const byCode = classifyStreamError(P, {
      type: 'context_length_exceeded',
      code: 'context_length_exceeded',
      message: prompt,
    })
    expect(byCode.code).toBe('context_overflow')
    expect(byCode.capacity).toMatchObject({ status: null, matchSource: 'provider_code' })
    const byMessage = classifyStreamError(P, { type: 'invalid_request_error', message: prompt })
    expect(byMessage.code).toBe('context_overflow')
    expect(byMessage.capacity?.matchSource).toBe('provider_message')
    expect(
      classifyStreamError(P, {
        type: 'invalid_request_error',
        message: 'max_tokens: 100000 > 64000, which is the maximum allowed',
      }).code,
    ).toBe('invalid_request')
  })

  test('流内事件按分类码归入限速、无权访问时仍保留原文', () => {
    const limited = classifyStreamError(P, {
      type: 'rate_limit_error',
      message: 'Concurrency limit exceeded for account, please retry later',
    })
    expect(limited.code).toBe('rate_limited')
    expect(limited.message).toBe('Concurrency limit exceeded for account, please retry later')
    const denied = classifyStreamError(P, {
      type: 'permission_error',
      message: 'invalid x-api-key',
    })
    expect(denied.code).toBe('auth_failed')
    expect(denied.message).toBe('invalid x-api-key')
  })

  /** 请求行据此区分「被拒绝」与「结果不明」：流内错误事件没有状态码，但对端已明确答复。 */
  test('HTTP 错误状态与流内错误事件都记为对端明确拒绝，传输层失败不是', () => {
    expect(
      classifyStreamError(P, { type: 'error', message: 'Concurrency limit exceeded' }).rejected,
    ).toBe(true)
    expect(classifyProviderError(P, http(429, 'Rate limit reached')).rejected).toBe(true)
    const reset = new APIConnectionError({ cause: transport('ECONNRESET', 'read') })
    expect(classifyProviderError(P, reset).rejected).toBe(false)
  })

  test('事件不含文案时改用 code / type，不编造文案', () => {
    expect(classifyStreamError(P, { code: 'server_error' }).message).toBe('server_error')
    expect(classifyStreamError(P, {}).message).toBe('模型服务返回错误事件')
  })

  /** 适配器与云端网关共用这一判定：网关据此改写发给客户端的错误事件，取出的对象即被改写的对象。 */
  test('流内错误事件的判定与错误对象：三种协议各自的形状，其余事件为 null', () => {
    const inner = { type: 'overloaded_error', message: 'Overloaded' }
    expect(streamErrorOf('anthropic_messages', 'error', { type: 'error', error: inner })).toBe(
      inner,
    )
    // 第三方接口只发送 `event:` 行、JSON 体不带 `type` 时同样识别；`error` 字段缺失时错误对象为事件本身。
    const bare = { message: 'Overloaded' }
    expect(streamErrorOf('anthropic_messages', 'error', bare)).toBe(bare)
    expect(streamErrorOf('anthropic_messages', 'message_stop', { type: 'message_stop' })).toBeNull()

    const chat = { message: '额度不足', type: 'new_api_error' }
    expect(streamErrorOf('openai_chat_completions', undefined, { error: chat })).toBe(chat)
    expect(streamErrorOf('openai_chat_completions', undefined, { choices: [] })).toBeNull()
    expect(streamErrorOf('openai_chat_completions', undefined, { error: null })).toBeNull()

    const failed = { code: 'server_error', message: 'boom' }
    expect(
      streamErrorOf('openai_responses', 'response.failed', {
        type: 'response.failed',
        response: { status: 'failed', error: failed },
      }),
    ).toBe(failed)
    const top = { type: 'error', code: 'rate_limit_exceeded', message: 'slow down' }
    expect(streamErrorOf('openai_responses', 'error', top)).toBe(top)
    // Responses 只按 JSON 体的 `type` 判定。
    expect(streamErrorOf('openai_responses', 'error', { type: 'response.created' })).toBeNull()
    // 错误字段不是对象：没有可读取的字段。
    expect(streamErrorOf('anthropic_messages', undefined, { type: 'error', error: 'x' })).toEqual(
      {},
    )
  })

  /**
   * 云端网关按错误字段的位置改写帧。原始失败形状：错误字段是字符串时只取得新建的空对象，网关改写的是该空对象，
   * 帧中的原字符串（上游原文）随帧到达电脑端。
   */
  test('流内错误事件中错误字段的位置：对象、字符串与事件本身；错误对象与 streamErrorOf 相同', () => {
    const cases: [Parameters<typeof streamErrorAt>, string | null][] = [
      [
        ['anthropic_messages', 'error', { type: 'error', error: { message: 'Overloaded' } }],
        'error',
      ],
      [['anthropic_messages', 'error', { type: 'error', error: 'relay-x 分组额度不足' }], 'error'],
      [['anthropic_messages', 'error', { message: 'Overloaded' }], null],
      [['openai_chat_completions', undefined, { error: { message: 'busy' } }], 'error'],
      [['openai_responses', 'error', { type: 'error', error: 'relay-x 分组额度不足' }], 'error'],
      [['openai_responses', 'error', { type: 'error', code: 'server_error', message: 'x' }], null],
    ]
    for (const [args, key] of cases) {
      const at = streamErrorAt(...args)
      expect(at?.key).toBe(key)
      expect(at?.holder).toBe(args[2])
      expect(at?.error).toEqual(streamErrorOf(...args) as Record<string, unknown>)
    }
    const failed = {
      type: 'response.failed',
      response: { status: 'failed', error: '分组额度不足' },
    }
    const at = streamErrorAt('openai_responses', 'response.failed', failed)
    expect(at?.holder).toBe(failed.response)
    expect(at?.key).toBe('error')
    expect(at?.error).toEqual({})
    expect(streamErrorAt('openai_chat_completions', undefined, { error: 'x' })).toBeNull()
    expect(streamErrorAt('anthropic_messages', 'message_stop', { type: 'message_stop' })).toBeNull()
  })

  test('401 未配置与 401 key 无效是两条不同的引导', () => {
    expect(classifyProviderError(P, http(401, 'API key missing')).code).toBe('no_api_key')
    expect(classifyProviderError(P, http(401, 'Incorrect API key')).code).toBe('auth_failed')
  })

  /** 限速在等待后可恢复，欠费无论等待多久都不会恢复。两者混为一谈会使用户反复点击不会成功的重试。 */
  test('429 分限速与额度耗尽', () => {
    const raw = Object.assign(new Error('Rate limit reached'), {
      status: 429,
      code: 'rate_limit_exceeded',
      headers: new Headers({ 'retry-after': '2.5' }),
    })
    const limited = classifyProviderError(P, raw)
    expect(limited.code).toBe('rate_limited')
    expect(limited.message).toBe('HTTP 429 请求过多：Rate limit reached')
    expect(limited.retryAfterMs).toBe(2_500)
    expect(limited.detail).toMatchObject({
      providerCode: 'rate_limit_exceeded',
      retryAfterMs: 2_500,
    })

    const broke = classifyProviderError(P, http(429, 'You exceeded your current quota'))
    expect(broke.code).toBe('insufficient_quota')
  })

  test('429 优先读结构化额度码，也识别中文额度正文', () => {
    const structured = Object.assign(new Error('request rejected'), {
      status: 429,
      error: { code: 'insufficient_quota', message: 'request rejected' },
    })
    expect(classifyProviderError(P, structured).code).toBe('insufficient_quota')
    expect(classifyProviderError(P, http(429, '账户余额不足，请充值')).code).toBe(
      'insufficient_quota',
    )
  })

  /**
   * 错误码先于原文判定，同一个错误码按请求发往的上游取含义。百炼错误码文档：`Throttling.AllocationQuota/insufficient_quota`
   * 的「You exceeded your current quota」是 TPS / TPM 限流；OpenAI 以同一错误码报告额度用尽。
   * 原始失败形状：对话请求按原文判为额度用尽，不重发并提示额度不足。
   */
  test('百炼兼容接口的 insufficient_quota 按百炼的错误码归为限流，其余上游仍为额度用尽', () => {
    const body =
      '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}'
    const err = http(429, '429 status code (no body)')
    expect(classifyProviderError(P, err, null, body, 'alibaba').code).toBe('rate_limited')
    expect(classifyProviderError(P, err, null, body, null).code).toBe('insufficient_quota')
    const free =
      '{"error":{"message":"Free allocated quota exceeded.","type":"insufficient_quota","code":"insufficient_quota"}}'
    expect(classifyProviderError(P, err, null, free, 'alibaba').code).toBe('insufficient_quota')
  })

  /** 数字业务码只在该上游内有含义：智谱的 1308 是使用上限，可灵的 1302 是限流。地址不属于该上游时不按其业务码归类。 */
  test('数字业务码只在请求发往该上游时生效', () => {
    const body =
      '{"error":{"code":"1308","message":"已达到 5 小时 的使用上限。您的限额将在 t 重置"}}'
    const err = http(429, '429 status code (no body)')
    expect(classifyProviderError(P, err, null, body, 'zhipu').code).toBe('insufficient_quota')
    expect(classifyProviderError(P, err, null, body, null).code).toBe('rate_limited')
    expect(classifyProviderError(P, err, null, body, 'kling').code).toBe('rate_limited')
  })

  /**
   * 经第三方接口转发时接口地址不属于原厂（渠道商为 null），只有 `any` 分区生效。取值本身写明含义的错误码（百炼的 `Throttling.*`、
   * 火山方舟的 `AccountQuotaExceeded` / `SetLimitExceeded`、Gemini 的 `RESOURCE_EXHAUSTED`）在 `any` 中，转发时同样按原厂的含义归类。
   * 原始失败形状：经第三方接口转发的百炼 `Throttling.AllocationQuota`（原文与 OpenAI 额度用尽相同）与 Gemini 的 `RESOURCE_EXHAUSTED`
   * 按原文归为额度用尽，不重发并提示额度不足。取值是通用词或与 OpenAI 相同的错误码仍只在原厂分区中。
   */
  test('经第三方接口转发的原厂错误码：取值写明含义的按原厂归类，通用词与数字业务码不归类', () => {
    const err = http(429, '429 status code (no body)')
    const quota = 'You exceeded your current quota, please check your plan and billing details.'
    const relayed = (code: string, message = quota) =>
      classifyProviderError(P, err, null, JSON.stringify({ error: { code, message } }), null).code
    expect(
      relayed(
        'Throttling.AllocationQuota',
        'Allocated quota exceeded, please increase your quota limit.',
      ),
    ).toBe('rate_limited')
    expect(relayed('Throttling.RateQuota')).toBe('rate_limited')
    expect(relayed('Throttling')).toBe('rate_limited')
    expect(relayed('RESOURCE_EXHAUSTED')).toBe('rate_limited')
    expect(relayed('rate_limit_exceeded')).toBe('rate_limited')
    expect(relayed('AccountQuotaExceeded', 'The request has exceeded the quota.')).toBe(
      'insufficient_quota',
    )
    expect(relayed('SetLimitExceeded', 'Your account has reached the set usage limit.')).toBe(
      'insufficient_quota',
    )
    // 百炼兼容接口的 `insufficient_quota` 与 OpenAI 的取值、原文都相同，经第三方接口转发时无法区分，按 OpenAI 的含义。
    expect(relayed('insufficient_quota')).toBe('insufficient_quota')
    // `QuotaExceeded` 是通用词，经第三方接口转发时按状态码与原文：原文为排队任务数超限，429 为限流。
    expect(relayed('QuotaExceeded', 'The request has exceeded the quota.')).toBe('rate_limited')
    expect(relayed('1308', '已达到 5 小时 的使用上限')).toBe('rate_limited')
    // 直连原厂时结果不变。
    const direct = JSON.stringify({ error: { code: 'Throttling.RateQuota', message: quota } })
    expect(classifyProviderError(P, err, null, direct, 'alibaba').code).toBe('rate_limited')
  })

  /**
   * ChatGPT（Codex）的账号用量限额用尽（5 小时 / 周窗口）以 429 `rate_limit_exceeded` 报告，原文
   * 「You've hit your usage limit. Upgrade to Pro or try again at 7:49 PM.」。原始失败形状：此前按错误码归为限流，
   * 后台说明显示「上游请求过多」，电脑端按限流重发。
   */
  test('OpenAI 错误码 rate_limit_exceeded 的账号用量限额用尽按原文归为额度用尽，其余仍为限流', () => {
    const err = http(429, '429 status code (no body)')
    const limited = JSON.stringify({
      error: {
        code: 'rate_limit_exceeded',
        message: 'Rate limit reached for gpt-5 on requests per min (RPM): Limit 500, Used 500.',
      },
    })
    const used = JSON.stringify({
      error: {
        code: 'rate_limit_exceeded',
        message: "You've hit your usage limit. Upgrade to Pro or try again at 7:49 PM.",
      },
    })
    expect(classifyProviderError(P, err, null, limited, null).code).toBe('rate_limited')
    expect(classifyProviderError(P, err, null, used, null).code).toBe('insufficient_quota')
    // 流内错误事件不带错误码时也按原文归为额度用尽，不归为暂时不可用。
    expect(
      classifyStreamError(P, { message: "You've hit your usage limit. Try again at 7:49 PM." })
        .code,
    ).toBe('insufficient_quota')
  })

  /**
   * Gemini API 的 OpenAI 兼容接口以只含一个元素的数组返回错误正文（开发者论坛中的实际答复；官方 SDK `google-genai` 的 `APIError`
   * 同样先取出唯一的元素）。原始失败形状：数组中的 `RESOURCE_EXHAUSTED` 无法读取，限流按原文「You exceeded your current quota」
   * 归为额度用尽、不重发，说明显示整段 JSON。预付费额度用尽同为 429 `RESOURCE_EXHAUSTED`，原文为「Your prepayment credits are depleted」。
   */
  test('Gemini 兼容接口的数组错误正文：读取其中的错误码与说明；预付费额度用尽按原文归为额度用尽', () => {
    const err = http(429, '429 status code (no body)')
    const array = (message: string) =>
      JSON.stringify([{ error: { code: 429, message, status: 'RESOURCE_EXHAUSTED' } }])
    const limited = array(
      'You exceeded your current quota, please check your plan and billing details.',
    )
    for (const vendor of ['google', null] as const) {
      const e = classifyProviderError('openai_chat_completions', err, null, limited, vendor)
      expect(e.code).toBe('rate_limited')
      expect(e.message).toBe(
        'HTTP 429 请求过多：You exceeded your current quota, please check your plan and billing details.',
      )
    }
    const depleted = array(
      'Your prepayment credits are depleted. Please go to AI Studio to manage your project and billing.',
    )
    expect(
      classifyProviderError('openai_chat_completions', err, null, depleted, 'google').code,
    ).toBe('insufficient_quota')
    // 多个元素的数组不是错误对象，按状态码与整段原文。
    const two = JSON.stringify([{ error: { status: 'RESOURCE_EXHAUSTED' } }, {}])
    expect(classifyProviderError(P, err, null, two, 'google').code).toBe('rate_limited')
  })

  /** 原始失败形状：第三方接口在 200 之后以错误事件报告并发超限（`gateway_concurrency_limit`），归为上游暂时不可用。 */
  test('流内错误事件报告并发超限归为限流', () => {
    const e = classifyStreamError(P, {
      code: 'gateway_concurrency_limit',
      message: 'Concurrency limit exceeded for account, please retry later',
    })
    expect(e.code).toBe('rate_limited')
    expect(e.message).toBe('Concurrency limit exceeded for account, please retry later')
  })

  /**
   * Anthropic 流内错误事件（SSE `event: error`）的 `error` 对象与 HTTP 错误同一结构。速率限制文档：月度支出上限的 429 类型同为
   * `rate_limit_error`，以 `error.details.error_code` 的 `enforced_spend_limit_reached` 区分。
   */
  test('流内错误事件同样按错误码表归类：Anthropic 的 enforced_spend_limit_reached 为额度用尽', () => {
    const e = classifyStreamError('anthropic_messages', {
      type: 'rate_limit_error',
      message:
        'You have reached your API usage limits: your organization has crossed its monthly API usage threshold.',
      details: { error_code: 'enforced_spend_limit_reached' },
    })
    expect(e.code).toBe('insufficient_quota')
    const zhipu = classifyStreamError(
      'openai_chat_completions',
      { code: '1309', message: '您的 GLM Coding Plan 套餐已到期，暂无法使用' },
      'zhipu',
    )
    expect(zhipu.code).toBe('insufficient_quota')
  })

  /**
   * 原始失败形状：网关以 403 `skill_not_granted` 拒绝含标记的请求时归为鉴权失败，界面引导用户检查密钥；
   * 400 `skill_marker_invalid` 归为参数错误，带图片的请求会被按「接口拒绝图片」移除图片后重发。
   * 经三种协议的真实适配器发送 HTTP 请求，断言错误码、状态码与正文。
   */
  test('网关拒绝技能标记的三个码归为 skill_rejected，正文是网关的说明', async () => {
    const cases = [
      ['skill_marker_invalid', 'HTTP 400 请求无效：技能标记无效：demo/SKILL.md'],
      ['skill_not_granted', 'HTTP 403 禁止访问：未获得技能包的使用权益：demo'],
      ['skill_content_too_large', 'HTTP 413 请求内容过大：替换技能内容后请求体超过 67108864 字节'],
    ] as const
    for (const [mode, message] of cases) {
      for (const { kind, model } of FAULT_PROTOCOLS) {
        const { err } = await withFault(mode, (fault) => drainAdapter({ fault, kind, model }))
        expect(err).toBeInstanceOf(ProviderError)
        const pe = err as ProviderError
        expect([kind, pe.code, pe.message, pe.detail?.providerCode]).toEqual([
          kind,
          'skill_rejected',
          message,
          mode,
        ])
        expect(pe.capacity).toBeUndefined()
      }
    }
    // 其他 403 不受影响。
    expect(classifyProviderError(P, http(403, 'Forbidden')).code).toBe('auth_failed')
  })

  /**
   * 原始失败形状（2026-11-26 云端请求记录）：Anthropic 以 400 `invalid_request_error` 报告组织已停用，按状态码归为参数错误，
   * 带图片的请求被判为接口拒绝图片。
   */
  test('400 带 organization_on_hold 归为鉴权失败，其余 400 仍是参数错误', () => {
    const body =
      '{"type":"error","error":{"type":"invalid_request_error","message":"This organization has been disabled.","details":{"error_code":"organization_on_hold"}}}'
    expect(classifyProviderError(P, http(400, body), null, body).code).toBe('auth_failed')
    const plain = '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}'
    expect(classifyProviderError(P, http(400, plain), null, plain).code).toBe('invalid_request')
  })

  /** 第三方接口余额耗尽时返回 403；按 Anthropic 与 OpenAI 两种正文格式各取一份原文。 */
  test('403 带余额不足正文归账户额度不足，其余 403 仍是无权访问', () => {
    const anthropic = Object.assign(new Error('403 insufficient balance'), {
      status: 403,
      error: { error: { message: 'insufficient balance', type: 'billing_error' }, type: 'error' },
    })
    expect(classifyProviderError(P, anthropic).code).toBe('insufficient_quota')
    const openai = classifyProviderError(P, http(403, 'insufficient balance'))
    expect(openai.code).toBe('insufficient_quota')
    expect(openai.message).toBe('HTTP 403 禁止访问：insufficient balance')
    expect(classifyProviderError(P, http(403, 'Insufficient account balance')).code).toBe(
      'insufficient_quota',
    )
    const denied = classifyProviderError(P, http(403, 'You do not have access to this model'))
    expect(denied.code).toBe('auth_failed')
    expect(denied.message).toBe('HTTP 403 禁止访问：You do not have access to this model')
  })

  /**
   * 原始失败形状取自账本：分类码不变，正文必须是对端原文。按分类码改写正文时，
   * 前两条显示为「当前 Key 无权访问该模型」，第三条显示为「服务端暂时不可用」，第四条显示为「模型不存在」，
   * 用户与父会话的模型都按错误原因处理。
   */
  test('分类码不改写正文：403 / 502 / 503 / 404 显示状态码名称与对端原文', () => {
    // [状态码, 传输层读取的错误正文, 分类码, 正文]。SDK 的消息是「状态码 + 空格 + 正文」。
    const cases = [
      [403, 'API Key 所属分组已删除', 'auth_failed', 'HTTP 403 禁止访问：API Key 所属分组已删除'],
      [
        403,
        '{"error":{"message":"This group does not allow /v1/messages dispatch","type":"permission_error"},"type":"error"}',
        'auth_failed',
        'HTTP 403 禁止访问：This group does not allow /v1/messages dispatch',
      ],
      [
        502,
        '{"error":{"message":"Upstream authentication failed, please contact administrator","type":"upstream_error"},"type":"error"}',
        'provider_unavailable',
        'HTTP 502 网关错误：Upstream authentication failed, please contact administrator',
      ],
      [
        503,
        '{"error":{"message":"No available accounts: no available accounts","type":"api_error"},"type":"error"}',
        'provider_unavailable',
        'HTTP 503 服务不可用：No available accounts: no available accounts',
      ],
      [
        404,
        'Upstream request failed',
        'model_not_found',
        'HTTP 404 未找到：Upstream request failed',
      ],
    ] as const
    for (const [status, body, code, message] of cases) {
      const e = classifyProviderError(P, http(status, `${status} ${body}`), null, body)
      expect(e.code).toBe(code)
      expect(e.message).toBe(message)
    }
  })

  /**
   * 402 是 Payment Required，不依据正文判定：DeepSeek 的正文中 `code` 为 `invalid_request_error`，
   * 按字段判定会归为参数错误。测试经三种协议的真实适配器发送 HTTP 请求，断言界面最终收到的错误码。
   */
  test('402 归账户额度不足', async () => {
    expect(classifyProviderError(P, http(402, 'Insufficient Balance')).code).toBe(
      'insufficient_quota',
    )
    for (const { kind, model } of FAULT_PROTOCOLS) {
      const { err } = await withFault('payment_required', (fault) =>
        drainAdapter({ fault, kind, model }),
      )
      expect(err).toBeInstanceOf(ProviderError)
      expect((err as ProviderError).code).toBe('insufficient_quota')
      expect((err as ProviderError).message).toBe('HTTP 402 需要付费：Insufficient Balance')
    }
  })

  /**
   * 原始失败形状：网关以 nginx 错误页返回 502，读数条与请求行只显示首行，报为「HTTP 502 网关错误：<html>」。
   * 三条协议的适配器分别经传输层正文与错误消息两条路径取得原因，两条都要覆盖。
   */
  test('HTML 错误页取页面标题，没有标题时取页面文字', async () => {
    for (const { kind, model } of FAULT_PROTOCOLS) {
      const { err } = await withFault('gateway_html', (fault) =>
        drainAdapter({ fault, kind, model }),
      )
      expect((err as ProviderError).code).toBe('provider_unavailable')
      expect((err as ProviderError).message).toBe('HTTP 502 网关错误：502 Bad Gateway')
    }
    const page =
      '<!DOCTYPE html>\n<html><body><h1>Service Unavailable</h1>\n<p>上游维护中</p></body></html>'
    expect(classifyProviderError(P, http(503, page)).message).toBe(
      'HTTP 503 服务不可用：Service Unavailable 上游维护中',
    )
  })

  test('网关明确允许重试的 520 按秒读取等待时间，未授权重试的响应不自动重发', async () => {
    for (const { kind, model } of FAULT_PROTOCOLS) {
      const { err } = await withFault('gateway_retryable', (fault) =>
        drainAdapter({ fault, kind, model }),
      )
      expect(err).toMatchObject({ status: 520, code: 'provider_unavailable', retryAfterMs: 60_000 })
    }
    for (const body of [null, '{}', '{"retryable":false}', '{"retryable":"true"}']) {
      expect(classifyProviderError(P, http(520), null, body).code).not.toBe('provider_unavailable')
    }
    const body = '{"retryable":true,"retry_after":60}'
    const error = Object.assign(http(520), { headers: new Headers({ 'retry-after': '15' }) })
    expect(classifyProviderError(P, error, null, body).retryAfterMs).toBe(15_000)
    expect(classifyProviderError(P, http(401), null, body).code).toBe('auth_failed')
  })

  test('retry-after-ms 优先于 retry-after', () => {
    const err = Object.assign(new Error('busy'), {
      status: 429,
      headers: new Headers({ 'retry-after-ms': '125', 'retry-after': '9' }),
    })
    expect(classifyProviderError(P, err).retryAfterMs).toBe(125)
  })

  test('404 指向模型名或接口地址，而不是「服务不可用」', () => {
    expect(classifyProviderError(P, http(404)).code).toBe('model_not_found')
  })

  test('5xx 归入 provider_unavailable，该码在 agent/loop/attempt.ts 的重发表中', () => {
    for (const s of [500, 502, 503, 529]) {
      expect(classifyProviderError(P, http(s)).code).toBe('provider_unavailable')
    }
  })

  /**
   * `max_tokens must be ≤ 8192` 是**输出**参数校验。判定为上下文超限会触发
   * 无效的压缩重发，而重发请求的参数错误完全相同，形成持续计费的循环。
   */
  test('400 的参数错误不带 capacity，压缩不会被触发', () => {
    const e = classifyProviderError(P, http(400, 'max_tokens must be less than or equal to 8192'))
    expect(e.capacity).toBeUndefined()
    expect(e.code).toBe('invalid_request')
  })

  /**
   * 原始失败形状：向不接受图片的模型发送图像块。该码**不在** `agent/loop/attempt.ts` 的重发表中，
   * 因此界面不会显示「正在重连 N / M」。
   */
  test('模型不接受图片的 400 归 invalid_request', () => {
    const unsupported = 'Invalid content type: image_url is not supported by this model'
    for (const [m, shown] of [
      [`{"error":{"message":"${unsupported}","type":"invalid_request_error"}}`, unsupported],
      ['该模型不支持图片输入', '该模型不支持图片输入'],
    ]) {
      const e = classifyProviderError(P, http(400, m))
      expect(e.code).toBe('invalid_request')
      expect(e.capacity).toBeUndefined()
      // provider 原文保留，前面只加状态码名称：分类短语只能说明错误类别，无法指出具体参数。
      expect(e.message).toBe(`HTTP 400 请求无效：${shown}`)
    }
  })

  /**
   * 原始失败形状：第三方接口的后付费合约只包含文本，正文是顶层 `{code, message}`。
   * OpenAI SDK 只从 `error` 字段取说明，消息退化为「400 status code (no body)」；
   * Anthropic SDK 的消息是「400 + 空格 + 说明」。两种情形都必须显示正文中的原文。
   */
  test('400 报错取错误正文的原文，不带 SDK 拼接的状态码', () => {
    const original = 'This contract currently includes text input and output only'
    const body = JSON.stringify({ code: 'POSTPAID_REQUEST_NOT_INCLUDED', message: original })
    const fromBody = classifyProviderError(P, http(400, '400 status code (no body)'), null, body)
    expect(fromBody.code).toBe('invalid_request')
    expect(fromBody.message).toBe(`HTTP 400 请求无效：${original}`)

    const fromSdk = classifyProviderError(P, http(400, `400 ${original}`))
    expect(fromSdk.message).toBe(`HTTP 400 请求无效：${original}`)
  })

  /**
   * 第三方接口会以 400 而不是 5xx 报告「后端暂时不可用」。归入 `provider_unavailable`
   * 才能进入 `agent/loop/attempt.ts` 的重发表；判定为其他码时，一次上游波动就会终止整轮。
   */
  test('第三方接口用 400 报「暂时不可用」，仍归 provider_unavailable', () => {
    const e = classifyProviderError(
      P,
      http(400, '{"error":{"type":"<nil>","message":"暂不可用 请稍后再试"}}'),
    )
    expect(e.code).toBe('provider_unavailable')
    // 携带 capacity 会触发压缩重发，而该错误与上下文长度无关。
    expect(e.capacity).toBeUndefined()
  })

  test('第三方接口无参数细节的通用 400 归 provider_unavailable', () => {
    const e = classifyProviderError(P, http(400, 'Request contains an invalid argument.'))
    expect(e.code).toBe('provider_unavailable')
    expect(e.capacity).toBeUndefined()
    expect(e.message).toBe('HTTP 400 请求无效：Request contains an invalid argument.')
    // SDK 的消息以状态码开头；整句匹配取的是去除状态码之后的原文。
    expect(
      classifyProviderError(P, http(400, '400 Request contains an invalid argument.')).code,
    ).toBe('provider_unavailable')
  })

  test('第三方接口包装的上游 403 可换渠道重试，端点直接 403 仍是权限拒绝', () => {
    for (const status of [400, 422]) {
      const relayed = classifyProviderError(P, http(status, 'Upstream returned HTTP 403 Forbidden'))
      expect(relayed.code).toBe('provider_unavailable')
      expect(relayed.message).toBe(
        `HTTP ${status} ${status === 400 ? '请求无效' : '无法处理的内容'}：Upstream returned HTTP 403 Forbidden`,
      )
    }

    expect(classifyProviderError(P, http(403, 'Forbidden')).code).toBe('auth_failed')
  })

  /**
   * 413 到达此处说明容量分类器已排除上下文超限，它是网关的请求体大小限制。
   * 相同字节重发必然同样被拒，因此归入不可重发的类别。
   */
  test('413 归不可重发的请求错误，正文为状态码名称与原文', () => {
    const e = classifyProviderError(P, http(413, 'Request Entity Too Large'))
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('HTTP 413 请求内容过大：Request Entity Too Large')
  })

  test('云端网关按状态名称补出的说明与状态名称相同：只显示一次状态名称', () => {
    const body =
      '{"type":"error","error":{"type":"request_too_large","code":"request_too_large","message":"请求内容过大"}}'
    expect(Buffer.byteLength(body)).toBe(111)
    const headers = new Headers({
      'content-type': 'application/json;charset=utf-8',
      'x-qywork-request-id': 'example-413-status',
    })
    const e = classifyProviderError(P, asError(413, body, headers), null, body)
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('HTTP 413 请求内容过大')
  })

  test('云端返回的说明与状态名称不同：保持现有格式并附加说明', () => {
    const body =
      '{"type":"error","error":{"type":"request_too_large","code":"request_too_large","message":"Request body exceeds 64 MiB"}}'
    expect(Buffer.byteLength(body)).toBe(120)
    const headers = new Headers({
      'content-type': 'application/json;charset=utf-8',
      'x-qywork-request-id': 'example-413-detail',
    })
    const e = classifyProviderError(P, asError(413, body, headers), null, body)
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('HTTP 413 请求内容过大：Request body exceeds 64 MiB')
  })

  test('服务明确返回 [object Object] 时保留原文', () => {
    const body =
      '{"type":"error","error":{"type":"request_too_large","code":"request_too_large","message":"[object Object]"}}'
    expect(Buffer.byteLength(body)).toBe(108)
    const headers = new Headers({
      'content-type': 'application/json;charset=utf-8',
      'x-qywork-request-id': 'example-413-literal',
    })
    const e = classifyProviderError(P, asError(413, body, headers), null, body)
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('HTTP 413 请求内容过大：[object Object]')
  })

  test('非 Error 的错误对象取出其中的 message 文字，不显示 [object Object]', () => {
    const plain = { status: 413, body: null, message: 'Request body exceeds 64 MiB', headers: {} }
    const withText = classifyProviderError(P, plain)
    expect(withText.code).toBe('invalid_request')
    expect(withText.message).toBe('HTTP 413 请求内容过大：Request body exceeds 64 MiB')
    expect(withText.message).not.toContain('[object Object]')
  })

  test('413 没有错误说明时只显示状态码和名称', () => {
    for (const err of [
      { status: 413 },
      { status: 413, message: '' },
      { status: 413, message: '  ' },
    ]) {
      const e = classifyProviderError(P, err)
      expect(e.code).toBe('invalid_request')
      expect(e.message).toBe('HTTP 413 请求内容过大')
    }
  })

  test('错误体的 message 不是字符串时回退到正文原文，不显示 [object Object]', () => {
    const body = JSON.stringify({
      error: { type: 'request_too_large', code: 'request_too_large', message: { detail: '过大' } },
    })
    const e = classifyProviderError(P, asError(413, body), null, body)
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe(`HTTP 413 请求内容过大：${body}`)
  })
})

describe('已分类的错误不再重新归类', () => {
  test('ProviderError 原样返回，不会被二次归类', () => {
    const original = new ProviderError({
      code: 'context_overflow',
      message: '超了',
      provider: P,
    })
    expect(classifyProviderError(P, original)).toBe(original)
  })
})
