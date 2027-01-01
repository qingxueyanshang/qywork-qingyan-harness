/** MCP 与进程宿主共用同一套工具命名、权限与投递规则。 */
import { boundExecutedOutcome, sanitizeToolName, type ToolSpec } from '@qywork/agent'
import type { McpClient, McpToolDef } from './client.ts'
import { toolSpec } from './tool-spec.ts'

export { permissionLabel, renderContent } from './tool-spec.ts'

export function toolName(server: string, tool: string): string {
  return sanitizeToolName(`mcp__${server}__${tool}`)
}

export function toolNamePrefix(server: string): string {
  return sanitizeToolName(`mcp__${server}__`)
}

export function specFor(client: McpClient, def: McpToolDef): ToolSpec {
  return toolSpec(client, def, toolName, boundExecutedOutcome)
}
