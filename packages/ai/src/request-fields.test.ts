/**
 * 覆盖 `request-fields.ts`：内置目录中每个型号经其协议的适配器发出的请求体，顶层字段都在名单内；Gemini 型号另经
 * Gemini 原生协议发送一次（目录中这些型号的协议不是该协议），检查顶层字段与 `generationConfig` 的字段。
 * 每个型号按「不指定思考档位」与「指定第一个可用档位」各发送一次，带系统提示词、工具、输出上限与缓存键，
 * 覆盖各适配器全部按条件出现的字段。上游返回 400，适配器在读取响应前已发出请求体。
 */
import { expect, test } from 'bun:test'
import type { ProviderKind } from '@qywork/core'
import { builtinCatalog } from './catalog.ts'
import { buildAdapter } from './factory.ts'
import { GEMINI_GENERATION_FIELDS, REQUEST_FIELDS } from './request-fields.ts'

type Body = Record<string, unknown>

/** 每个型号以 `kind` 协议、按两种思考档位各发送一次，返回收到的请求体。 */
async function bodiesOf(kindOf: (provider: ProviderKind) => ProviderKind | null) {
  let body: Body = {}
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      body = (await req.json()) as Body
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'rejected' } },
        { status: 400 },
      )
    },
  })
  const sent: { label: string; kind: ProviderKind; body: Body }[] = []
  try {
    for (const spec of builtinCatalog()) {
      const kind = kindOf(spec.provider)
      if (!kind || (kind !== spec.provider && spec.vendor !== 'google')) continue
      for (const effort of [undefined, spec.effortLevels[0]]) {
        body = {}
        const adapter = buildAdapter({
          model: spec.id,
          kind,
          apiKey: 'test',
          baseUrl: `http://127.0.0.1:${server.port}`,
        })
        try {
          for await (const _ of adapter.stream({
            model: spec.id,
            system: [{ text: '系统提示词' }],
            messages: [{ role: 'user', content: '你好' }],
            maxOutputTokens: 1000,
            tools: [
              {
                name: 'read_file',
                description: '读取文件',
                parameters: { type: 'object', properties: { path: { type: 'string' } } },
              },
            ],
            ...(effort ? { effort } : {}),
            cacheKey: 'conversation',
          })) {
            // 只需要请求体，不读取响应。
          }
        } catch {
          // 上游返回 400，请求体已收到。
        }
        sent.push({ label: `${kind} ${spec.id}`, kind, body })
      }
    }
  } finally {
    await server.stop(true)
  }
  return sent
}

test('各适配器发出的顶层字段都在云端网关的名单内', async () => {
  const outside: string[] = []
  for (const { label, kind, body } of await bodiesOf((provider) => provider)) {
    expect(Object.keys(body).length).toBeGreaterThan(0)
    for (const key of Object.keys(body)) {
      if (!REQUEST_FIELDS[kind].includes(key)) outside.push(`${label}：${key}`)
    }
  }
  expect(outside).toEqual([])
}, 60_000)

test('Gemini 原生协议发出的顶层字段与 generationConfig 的字段都在名单内', async () => {
  const sent = await bodiesOf(() => 'gemini_generate_content')
  expect(sent.length).toBeGreaterThan(0)
  const outside: string[] = []
  for (const { label, body } of sent) {
    for (const key of Object.keys(body)) {
      if (!REQUEST_FIELDS.gemini_generate_content.includes(key)) outside.push(`${label}：${key}`)
    }
    const config = (body.generationConfig ?? {}) as Body
    expect(Object.keys(config)).toContain('maxOutputTokens')
    for (const key of Object.keys(config)) {
      if (!GEMINI_GENERATION_FIELDS.includes(key)) outside.push(`${label}：generationConfig.${key}`)
    }
  }
  expect(outside).toEqual([])
}, 60_000)
