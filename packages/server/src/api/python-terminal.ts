/** 本机交互解释器。输出连接持有进程，断开即结束；没有查询其他终端或重连旧进程的接口。 */
import { type ApiHandler, json } from './types.ts'

interface Session {
  write(text: string): void
  end(): void
  done: Promise<{ exitCode: number }>
}
interface Host {
  terminal(
    signal: AbortSignal,
    output: (channel: 'stdout' | 'stderr', text: string) => void,
  ): Promise<Session>
}

const path = '/api/python/terminal'
export function createPythonTerminalApi(host: Host | null): ApiHandler {
  const active = new Map<
    string,
    { workspace: string; session: Session; stop: AbortController; signal: AbortSignal }
  >()
  return async (url, req, d) => {
    if (url.pathname !== path && url.pathname !== `${path}/input`) return null
    if (
      !host ||
      process.platform !== 'android' ||
      d.remoteClient !== false ||
      d.renderRequest ||
      !d.pairing.verify(d.token, false)
    )
      return json({ error: 'forbidden', message: '仅可使用本机隔离 Python' }, 403)
    if (req.method !== 'POST') return json({ error: 'method' }, 405)
    const workspace = d.workspaceId
    if (
      !workspace ||
      url.searchParams.getAll('ws').length !== 1 ||
      url.searchParams.get('ws') !== workspace
    )
      return json({ error: 'workspace' }, 400)
    if (url.pathname !== path) {
      const body = (await req.json().catch(() => null)) as {
        id?: unknown
        text?: unknown
        action?: unknown
      } | null
      const entry = typeof body?.id === 'string' ? active.get(body.id) : undefined
      if (!entry || entry.workspace !== workspace || entry.signal.aborted)
        return json({ error: 'not_found' }, 404)
      try {
        if (body?.action === 'write' && typeof body.text === 'string')
          entry.session.write(body.text)
        else if (body?.action === 'end') entry.session.end()
        else if (body?.action === 'stop') entry.stop.abort()
        else return json({ error: 'invalid' }, 400)
        return json({ ok: true })
      } catch {
        return json({ error: 'closed' }, 409)
      }
    }
    const id = crypto.randomUUID()
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, req.signal])
    let cancelled = false
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const send = (event: object) => {
            if (cancelled || req.signal.aborted) return
            if ((controller.desiredSize ?? 0) <= 0) {
              stop.abort()
              return
            }
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
          }
          const run = async () => {
            signal.throwIfAborted()
            const session = await host.terminal(signal, (channel, text) => {
              if (!signal.aborted) send({ channel, text })
            })
            if (!signal.aborted) {
              active.set(id, { workspace, session, stop, signal })
              send({ id })
            }
            const { exitCode } = await session.done
            send({ exitCode })
          }
          void run()
            .catch(() => send({ error: '隔离 Python 运行失败' }))
            .finally(() => {
              active.delete(id)
              if (!cancelled) controller.close()
            })
        },
        cancel() {
          cancelled = true
          stop.abort()
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }),
    )
    return new Response(stream, {
      headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' },
    })
  }
}
