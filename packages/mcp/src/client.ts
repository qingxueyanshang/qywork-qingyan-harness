/** 进程宿主按已核验的配置选择传输。原生宿主直接向协议层提供自己的传输。 */
import { isHttpSpec, type McpServerSpec } from '@qywork/core'
import { McpProtocol } from './protocol.ts'
import { HttpTransport, type McpTransport, StdioTransport } from './transport.ts'

export {
  CLIENT_PROTOCOL_VERSION,
  KNOWN_VERSION_LIST,
  type McpCallResult,
  type McpContentBlock,
  type McpServerCapabilities,
  McpTimeoutError,
  type McpToolAnnotations,
  type McpToolDef,
  SUPPORTED_CAPABILITIES,
} from './protocol.ts'
export interface McpClientOptions {
  name: string
  spec: McpServerSpec
  cwd?: string
  onLog?: (line: string) => void
  transport?: McpTransport
}

export class McpClient extends McpProtocol {
  constructor(options: McpClientOptions) {
    const { name, spec, cwd } = options
    super({
      name,
      kind: isHttpSpec(spec) ? 'http' : 'stdio',
      ...(options.onLog ? { onLog: options.onLog } : {}),
      transport:
        options.transport ??
        (isHttpSpec(spec)
          ? new HttpTransport(name, spec)
          : new StdioTransport(name, spec, cwd ?? process.cwd())),
    })
  }
}
