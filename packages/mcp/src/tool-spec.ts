/** 原生宿主和进程宿主共用的工具权限、参数、调用和投递。 */
import type { ToolSpec } from '@qywork/agent/loop'
import {
  type McpCallResult,
  type McpProtocol,
  McpTimeoutError,
  type McpToolDef,
} from './protocol.ts'
/** 权限 scope 中使用的目标字符串。裁决层据此识别对应的 server 与工具。 */
export function permissionLabel(server: string, tool: string): string {
  return `mcp:${server}/${tool}`
}

export function toolSpec(
  client: McpProtocol,
  def: McpToolDef,
  toolName: (server: string, tool: string) => string,
  boundExecutedOutcome: typeof import('@qywork/agent').boundExecutedOutcome,
): ToolSpec {
  const server = client.name
  const destructive = def.annotations?.destructiveHint === true

  return {
    name: toolName(server, def.name),
    description: `[MCP ${server}] ${def.description ?? def.name}`,
    // inputSchema 原样交给模型，不做修正：修改第三方 schema 后，
    // 模型按修改后的结构传参，server 按其自身的结构校验，两侧不一致。
    parameters: normalizeSchema(def.inputSchema),
    // 理由相同：适配器不得将其重排为 strict 结构。
    strict: false,

    // 恒为「调用」。MCP 工具是外部 server 提供的能力，不是本机执行的动作；
    // 动作与下方的权限维度相互独立，不互相推导。
    verb: '调用',
    // 显示「server／工具」，不显示 target：target 是带 `mcp:` 前缀的权限范围。
    object: () => `${server}／${def.name}`,
    // 一律归入「MCP 调用」：该类别的作用是不与内置分类混排；
    // 第三方 server 提供什么、属于哪个领域，本地无法判断，推测填入的类别可能错误。
    category: 'mcp_call',
    facet: `MCP ${server}`,
    summary: def.description?.trim() || def.name,
    // target 同时承载权限 scope（scope = `<effect>:<target>`）。
    // 不要为了卡片显示而去除 `mcp:` 前缀：去除后，名为 `github` 的插件的
    // `search` 与该 server 的 `search` 会产生同一个 scope 字符串。
    targetExtractor: () => permissionLabel(server, def.name),

    // 权限效果直接声明：采纳 destructive 的 hint（更严格，记为 delete），
    // 不采纳 readOnlyHint（会更宽松）。默认 execute。
    permissionEffect: destructive ? 'delete' : 'execute',

    // 不并行。MCP server 是外部进程，其并发处理方式无法预知，
    // 而并行带来的收益远小于并发调用冲突的排查成本。
    parallelSafe: false,

    async fn(args, ctx) {
      if (ctx.signal?.aborted) return { status: 'failure', executed: false, message: '已取消' }
      try {
        const res = await client.callTool(def.name, args, ctx.signal)
        const images = imagesOf(res)
        const text = renderContent(res)

        const data = {
          ...(res.structuredContent !== undefined
            ? { structuredContent: res.structuredContent }
            : {}),
          // 图片的 base64 直接进入工具结果的图像块，不写入磁盘：工具结果本身即可携带
          // 字节（`agent` 的 `toolResultContent`），中间再写入一次磁盘只会多一个存储位置。
          ...(images.length ? { images } : {}),
        }

        // 正文与 structuredContent 一并按本轮剩余额度确定：超出额度时完整存入正文库、回执保留地址，
        // 不在此处按字符截断丢弃尾部。
        return boundExecutedOutcome(
          ctx,
          {
            // isError 表示工具执行失败，不是协议错误。此处原样传递，
            // 模型取得失败详情后才能修改参数重试。
            status: res.isError ? 'failure' : 'success',
            executed: true,
            message: text || (res.isError ? 'MCP 工具报告失败但没有给出内容' : '完成'),
            ...(Object.keys(data).length ? { data } : {}),
            ...(res.isError ? { errorKind: 'mcp_tool_error' } : {}),
          },
          { toolName: toolName(server, def.name), sourceType: 'mcp' },
        )
      } catch (err) {
        return {
          status: 'failure',
          // 协议层失败（超时、进程退出）无法判定副作用是否发生。
          // 保守取 true：崩溃恢复与重试都依赖该字段，判定必须偏保守。
          executed: true,
          message: `MCP 调用失败（${server}/${def.name}）：${err instanceof Error ? err.message : String(err)}`,
          errorKind: err instanceof McpTimeoutError ? 'timeout' : 'mcp_transport_error',
        }
      }
    },
  }
}

/**
 * 单张图片的上限。超过时不携带，只在正文中保留占位行。
 *
 * 与 `tools/files.ts` 的图片上限取同一个值：同一张图片经由 `read_file` 或 MCP
 * 读取，不应得到两种结果。
 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/**
 * MCP 结果中的图片，交给工具结果的图像块。
 *
 * 取全部图片，而不是只取第一张：一次调用返回多张图片是 MCP 的常规用法（一组截图、一份图表
 * 的多个视图），只取第一张会静默丢弃其余图片。
 */
function imagesOf(res: McpCallResult): { data: string; mime: string }[] {
  const out: { data: string; mime: string }[] = []
  for (const block of res.content) {
    if (block.type !== 'image' || typeof block.data !== 'string' || !block.data) continue
    // base64 每 4 个字符对应 3 字节，足以判断上限，无需先解码。
    if ((block.data.length * 3) / 4 > MAX_IMAGE_BYTES) continue
    out.push({ data: block.data, mime: block.mimeType ?? 'image/png' })
  }
  return out
}

/**
 * 将 MCP 的内容块渲染为一段文本。
 *
 * 图片行是占位而不是丢弃：实际字节经 `imagesOf` 进入图像块，此处保留一行，使
 * 模型知道正文的该位置是一张图片。音频没有对应的内容块，只保留占位。
 */
export function renderContent(res: McpCallResult): string {
  const parts: string[] = []
  for (const block of res.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'image' || block.type === 'audio') {
      parts.push(`[${block.type}：${block.mimeType ?? '未知类型'}，${sizeOf(block.data)}]`)
    } else if (block.type === 'resource') {
      const r = block.resource as { uri?: string; text?: string } | undefined
      parts.push(r?.text ?? `[resource：${r?.uri ?? '未知'}]`)
    } else if (block.type === 'resource_link') {
      parts.push(`[resource_link：${String(block.uri ?? '未知')}]`)
    } else {
      // 未知块类型不能丢弃：MCP 今后增加新类型时，丢弃会使模型收到
      // 静默缺少一段的结果，比保留一行占位更难排查。
      parts.push(`[${block.type}]`)
    }
  }
  return parts.join('\n').trim()
}

function sizeOf(data: unknown): string {
  if (typeof data !== 'string') return '大小未知'
  // base64 每 4 个字符对应 3 字节。
  return `约 ${Math.round((data.length * 3) / 4 / 1024)} KB`
}

/**
 * 规范化为一个合法的 JSON Schema 对象。
 *
 * 部分 server 给出的 inputSchema 缺少 `type`，或整体为 null。直接交给 provider 会被
 * 400 拒绝，而错误信息只说明「tools[3].parameters 无效」，需要逐个检查才能找到对应的
 * server 与工具。
 */
function normalizeSchema(schema: unknown): Record<string, unknown> {
  if (typeof schema !== 'object' || schema === null) {
    return { type: 'object', properties: {} }
  }
  const s = { ...(schema as Record<string, unknown>) }
  if (s.type !== 'object') s.type = 'object'
  if (typeof s.properties !== 'object' || s.properties === null) s.properties = {}
  return s
}
