/** 只接受本机审批端口提供的服务引用。地址、认证头和撤销判定均留在原生端。 */
import { boundExecutedOutcome } from '../../../packages/agent/src/delivery.ts'
import { sanitizeToolName, type ToolSpec } from '../../../packages/agent/src/registry.ts'
import { McpProtocol } from '../../../packages/mcp/src/protocol.ts'
import { toolSpec } from '../../../packages/mcp/src/tool-spec.ts'
import type { McpTransport, TransportHandlers } from '../../../packages/mcp/src/transport.ts'
import { file } from './native.ts'

interface Approved {
  name: string
  revision: string
  transport: 'http'
}
interface Reply {
  session?: string
  message?: Record<string, unknown>
}
function transport(workspaceId: string, server: Approved): McpTransport {
  const abort = new AbortController()
  let handlers: TransportHandlers
  let session = '',
    version = ''
  const invoke = (method: 'POST' | 'DELETE', signal: AbortSignal, body?: string) =>
    file<Reply>(
      'mcp.request',
      {
        workspaceId,
        name: server.name,
        revision: server.revision,
        method,
        session,
        version,
        body,
      },
      signal,
    )
  return {
    async start(value) {
      handlers = value
    },
    afterInitialize(value) {
      version = value
    },
    deadReason: () => (abort.signal.aborted ? '服务已停止' : null),
    async send(payload, signal) {
      const request = new AbortController()
      const cancel = () => request.abort()
      abort.signal.throwIfAborted()
      signal?.throwIfAborted()
      abort.signal.addEventListener('abort', cancel, { once: true })
      signal?.addEventListener('abort', cancel, { once: true })
      let reply: Reply
      try {
        reply = await invoke('POST', request.signal, JSON.stringify(payload))
        request.signal.throwIfAborted()
      } finally {
        abort.signal.removeEventListener('abort', cancel)
        signal?.removeEventListener('abort', cancel)
      }
      if (payload.method === 'initialize' && reply.session) session = reply.session
      if (payload.method === undefined || payload.id === undefined) return
      if (
        !reply.message ||
        reply.message.id !== payload.id ||
        reply.message.jsonrpc !== '2.0' ||
        typeof reply.message.method === 'string' ||
        (!('result' in reply.message) && !('error' in reply.message))
      )
        throw new Error('MCP 响应与请求不匹配')
      handlers.onMessage(reply.message)
    },
    async stop() {
      abort.abort()
      handlers?.onClose('服务已停止')
      // 撤销授权后不再允许发送 DELETE，不能因此阻止本机会话释放。
      if (session) await invoke('DELETE', AbortSignal.timeout(3000)).catch(() => {})
    },
  }
}

export async function openMobileMcp(workspaceId: string, signal?: AbortSignal) {
  const approved = await file<Approved[]>('mcp.list', { workspaceId }, signal)
  const tools: ToolSpec[] = []
  const clients: McpProtocol[] = []
  const failures: string[] = []
  const names = new Set<string>()
  const release = async () => {
    await Promise.all(clients.map((c) => c.stop()))
  }
  const cancel = () => {
    void release().catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (const server of approved) {
      signal?.throwIfAborted()
      if (server.transport !== 'http' || !server.name || !server.revision) continue
      const client = new McpProtocol({
        name: server.name,
        kind: 'http',
        transport: transport(workspaceId, server),
      })
      clients.push(client)
      try {
        await client.start()
        const definitions = await client.listTools()
        if (!definitions.length) throw new Error('没有可调用工具')
        const specs = definitions.map((def) =>
          toolSpec(
            client,
            def,
            (name, tool) => sanitizeToolName(`mcp__${name}__${tool}`),
            boundExecutedOutcome,
          ),
        )
        const ids = new Set(specs.map((s) => s.name))
        if (ids.size !== specs.length || specs.some((spec) => names.has(spec.name)))
          throw new Error('工具名冲突')
        for (const spec of specs) {
          names.add(spec.name)
          tools.push(spec)
        }
      } catch (error) {
        await client.stop().catch(() => {})
        clients.pop()
        failures.push(`${server.name}：${error instanceof Error ? error.message : '连接失败'}`)
      }
    }
    signal?.throwIfAborted()
    return { tools, failures, release }
  } catch (error) {
    await release()
    throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}
