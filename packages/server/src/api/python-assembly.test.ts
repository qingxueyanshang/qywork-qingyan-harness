/** 安卓自检、真实本地监听器、握手、工具目录、会话及交互终端。只用隔离数据和本地应答。 */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { until } from '@qywork/core/until.test-helper'
import { createConversation, Store, upsertWorkspace } from '@qywork/store'
import { serve } from '../server.ts'

const runtime = process.env.QYWORK_TEST_WASI
for (const enabled of [false, true])
  test.skipIf(enabled && !runtime)(
    `安卓本机 Python ${enabled ? '已随包提供' : '资源缺失'}时握手、工具目录和终端权限一致`,
    async () => {
      const folder = await mkdtemp(join(tmpdir(), 'python-server-'))
      const workspace = join(folder, 'project')
      await mkdir(workspace)
      const home = process.env.QYWORK_HOME,
        socket = process.env.QYWORK_HOST_SOCKET,
        main = Bun.main
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      const requests: string[] = []
      const provider = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          requests.push(await req.text())
          const tool = requests.length === 1
          const frames = [
            { type: 'response.created', response: { id: 'fixture' } },
            ...(tool
              ? [
                  {
                    type: 'response.output_item.added',
                    output_index: 0,
                    item: {
                      type: 'function_call',
                      id: 'fc1',
                      call_id: 'call1',
                      name: 'run_python',
                    },
                  },
                  {
                    type: 'response.function_call_arguments.delta',
                    item_id: 'fc1',
                    delta: JSON.stringify({ code: 'import sys;print(sys.platform,6*7)' }),
                  },
                  {
                    type: 'response.output_item.done',
                    output_index: 0,
                    item: { type: 'function_call' },
                  },
                ]
              : [{ type: 'response.output_text.delta', delta: '结束' }]),
            {
              type: 'response.completed',
              response: {
                id: 'fixture',
                status: 'completed',
                usage: { input_tokens: 10, output_tokens: 4 },
              },
            },
          ]
          return new Response(
            frames.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      let handle: ReturnType<typeof serve> | undefined
      const sockets: WebSocket[] = []
      const store = new Store({ path: join(folder, 'isolated.sqlite3') })
      try {
        Object.defineProperty(process, 'platform', { value: 'android' })
        process.env.QYWORK_HOME = folder
        process.env.QYWORK_HOST_SOCKET = join(folder, 'absent-host')
        Reflect.set(Bun, 'main', join(enabled ? dirname(runtime!) : folder, 'index.js'))
        const ws = upsertWorkspace(store, workspace, 'fixture')
        const cv = createConversation(store, { workspaceId: ws.id, provider: 'test', model: 'm' })
        const h = serve({
          store,
          workspaceRoot: workspace,
          host: '127.0.0.1',
          port: 0,
          config: {
            mode: 'auto',
            mediaEnabled: false,
            browserEnabled: false,
            officeEnabled: false,
            active: { provider: 'test', model: 'm' },
            providers: {
              test: {
                kind: 'openai_responses',
                apiKey: 'sk-fixture',
                baseUrl: `http://127.0.0.1:${provider.port}/v1`,
                models: { m: {} },
              },
            },
          },
        })
        handle = h
        const origin = `http://127.0.0.1:${h.port}`
        const connect = async (source: string) => {
          const client = new WebSocket(`ws://127.0.0.1:${h.port}/stream`, {
            headers: { origin: source },
          })
          sockets.push(client)
          const frames: { type: string; capabilities?: { features: { mobilePython: boolean } } }[] =
            []
          client.onmessage = (e) => frames.push(JSON.parse(String(e.data)))
          client.onopen = () =>
            client.send(JSON.stringify({ type: 'hello', origin: 'mobile', token: h.token }))
          await until(() => frames.length !== 0, '握手响应', 20000)
          expect(frames[0]?.type).toBe('hello.ok')
          expect(frames[0]?.capabilities?.features.mobilePython).toBe(enabled && source === origin)
          return client
        }
        const request = (path: string, source = origin, body?: object) =>
          fetch(`${origin}/api/${path}?ws=${ws.id}`, {
            method: path === 'tools' ? 'GET' : 'POST',
            headers: { origin: source, authorization: `Bearer ${h.token}` },
            ...(body ? { body: JSON.stringify(body) } : {}),
          })
        const names = async (source: string) =>
          (
            (await (await request('tools', source)).json()) as { tools: { name: string }[] }
          ).tools.map((t) => t.name)
        const other = 'https://other.invalid'
        await connect(other)
        expect(await names(other)).not.toContain('run_python')
        expect((await request('python/terminal', other)).status).toBe(403)
        const client = await connect(origin)
        const tools = await names(origin)
        expect(tools.includes('run_python')).toBe(enabled)
        expect(tools).not.toContain('run_command')
        const response = await request('python/terminal')
        if (!enabled) {
          expect(response.status).toBe(403)
          return
        }
        expect(response.status).toBe(200)
        const reader = response.body!.getReader()
        let stream = ''
        async function wait(text: string) {
          while (!stream.includes(text)) {
            const next = await reader.read()
            if (next.done) throw Error(stream)
            stream += new TextDecoder().decode(next.value)
          }
        }
        await wait('>>>')
        const { id } = JSON.parse(stream.split('\n')[0]!)
        const body = { id, action: 'write', text: 'print(17*23)\n' }
        expect((await request('python/terminal/input', other, body)).status).toBe(403)
        expect((await request('python/terminal/input', origin, body)).status).toBe(200)
        await wait('391')
        client.send(
          JSON.stringify({
            type: 'message.send',
            entry: 'android',
            clientRequestId: 'local-check',
            conversationId: cv.id,
            content: '计算',
          }),
        )
        await until(() => requests.length >= 2, '工具回执进入下一次请求', 12000)
        expect(
          JSON.parse(requests[0]!).tools.some((t: { name: string }) => t.name === 'run_python'),
        ).toBe(true)
        expect(requests[1]).toContain('wasi 42')
        await h.stop()
        handle = undefined
        // 计算结果之后可能还有交互提示符，须持续读取至退出帧。
        await wait('exitCode')
        const exit = stream
          .trim()
          .split('\n')
          .map((row) => JSON.parse(row))
          .find((frame) => 'exitCode' in frame)
        expect(exit.exitCode).not.toBe(0)
      } finally {
        for (const client of sockets) client.close()
        await handle?.stop()
        await provider.stop(true)
        store.close()
        Object.defineProperty(process, 'platform', platform)
        Reflect.set(Bun, 'main', main)
        if (home === undefined) delete process.env.QYWORK_HOME
        else process.env.QYWORK_HOME = home
        if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
        else process.env.QYWORK_HOST_SOCKET = socket
      }
    },
    45000,
  )
