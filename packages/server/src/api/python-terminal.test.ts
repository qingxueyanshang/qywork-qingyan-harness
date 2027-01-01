/** 终端的本机身份、工作区、请求生命周期与失效输入检查。实际解释器由 tools 的 host.test.ts 验证。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import { createPythonTerminalApi } from './python-terminal.ts'
import type { ApiRequestDeps } from './types.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'android' })
})
afterAll(() => {
  Object.defineProperty(process, 'platform', platform)
})
const url = 'http://localhost/api/python/terminal'
function request(
  handler: ReturnType<typeof createPythonTerminalApi>,
  options: {
    ws?: string
    query?: string
    token?: string
    remote?: boolean
    render?: boolean
    body?: object
    signal?: AbortSignal
  } = {},
) {
  const ws = options.ws ?? 'one'
  const target = new URL(url + (options.body ? '/input' : '') + (options.query ?? `?ws=${ws}`))
  const req = new Request(target.href, {
    method: 'POST',
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return handler(target, req, {
    workspaceId: ws,
    token: options.token ?? 'local',
    pairing: { verify: (token: string) => token === 'local' },
    remoteClient: options.remote === true,
    renderRequest: options.render === true,
  } as ApiRequestDeps)
}

test('终端缺少宿主、请求来自远程或渲染页、项目不唯一时不启动进程', async () => {
  let started = 0
  const handler = createPythonTerminalApi({
    async terminal() {
      started++
      throw Error('不应启动')
    },
  })
  expect((await request(createPythonTerminalApi(null)))?.status).toBe(403)
  for (const options of [{ remote: true }, { render: true }, { token: 'other' }])
    expect((await request(handler, options))?.status).toBe(403)
  for (const query of ['', '?ws=one&ws=two', '?ws=two'])
    expect((await request(handler, { query }))?.status).toBe(400)
  expect(started).toBe(0)
})

test('跨项目、远控、断开连接和旧标识都不能写入交互解释器', async () => {
  const lines: string[] = []
  let stopped = 0
  const handler = createPythonTerminalApi({
    async terminal(signal) {
      const result = Promise.withResolvers<{ exitCode: number }>()
      signal.addEventListener('abort', () => {
        stopped++
        result.resolve({ exitCode: 1 })
      })
      return {
        done: result.promise,
        write(text) {
          lines.push(text)
        },
        end() {
          result.resolve({ exitCode: 0 })
        },
      }
    },
  })
  for (const action of ['cancel', 'abort', 'stop', 'end']) {
    const requestLife = new AbortController()
    const response = await request(handler, { signal: requestLife.signal })
    expect(response?.status).toBe(200)
    const reader = response!.body!.getReader()
    const { id } = JSON.parse(new TextDecoder().decode((await reader.read()).value))
    const body = { id, action: 'write', text: '3+5\n' }
    expect((await request(handler, { body, remote: true }))?.status).toBe(403)
    expect((await request(handler, { body, ws: 'other' }))?.status).toBe(404)
    expect((await request(handler, { body }))?.status).toBe(200)
    const count = stopped
    if (action === 'cancel') await reader.cancel()
    else if (action === 'abort') requestLife.abort()
    else {
      expect((await request(handler, { body: { id, action } }))?.status).toBe(200)
      const exit = JSON.parse(new TextDecoder().decode((await reader.read()).value))
      expect(exit.exitCode).toBe(action === 'stop' ? 1 : 0)
    }
    if (action !== 'end') await until(() => stopped === count + 1, '断开后停止进程')
    if (action !== 'cancel') expect((await reader.read()).done).toBe(true)
    expect((await request(handler, { body }))?.status).toBe(404)
  }
  expect(lines).toEqual(Array(4).fill('3+5\n'))
})
