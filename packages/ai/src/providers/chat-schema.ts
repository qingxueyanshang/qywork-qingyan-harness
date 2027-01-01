import type { ModelSpec } from '../catalog.ts'
import type { ToolSchema, WireToolCall } from '../types.ts'

/**
 * 将本仓库编写的工具 schema 重排为 strict 形状。
 *
 * strict 使端点按 schema 约束采样，模型无法生成不符合形状的参数。OpenAI 协议对 strict
 * 有两条硬性要求：每个 object 都须设置 `additionalProperties: false`，且 `properties` 中
 * 每个键都须列入 `required`；可选参数通过在 `type` 中加入 `null` 表达。
 *
 * 缺少其中任一条即等于未开启。实测（2026-08-20，grok-4.6）：只添加 `strict: true`
 * 而保留可选属性时，端点不报错，静默降级为尽力而为，`offset` 仍返回字符串 `"1.0"`；
 * 两条均满足后三次采样均为整数。因此此处不能只发送标志位。
 *
 * 只用于 `ToolSchema.strict` 为真的工具（本仓库自行编写的工具）。第三方 schema 不转换，理由见该字段的注释。
 * 模型按该形状返回的参数由 `restoreStrictCalls` 还原为原 schema 的形状。
 */
export function strictify(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (props) {
    const required = new Set((schema.required as string[] | undefined) ?? [])
    const next: Record<string, Record<string, unknown>> = {}
    for (const [key, value] of Object.entries(props)) {
      const child = strictify(value)
      next[key] = required.has(key) ? child : nullable(child)
    }
    out.properties = next
    out.required = Object.keys(props)
    out.additionalProperties = false
  }
  if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf.map(strictify)
  const items = schema.items as Record<string, unknown> | undefined
  if (items) out.items = strictify(items)
  return out
}

/** 可选参数改为必填；类型与枚举均须允许 null，否则无关参数仍被迫取实际值。 */
function nullable(node: Record<string, unknown>): Record<string, unknown> {
  const type = node.type
  if (!addsNull(node)) return node
  if (Array.isArray(node.anyOf)) return { ...node, anyOf: [...node.anyOf, { type: 'null' }] }
  return {
    ...node,
    type: [type, 'null'],
    ...(Array.isArray(node.enum) && !node.enum.includes(null)
      ? { enum: [...node.enum, null] }
      : {}),
  }
}

/** 可选的单一类型和 anyOf 都要能表示缺省。参数还原使用同一判据。 */
function addsNull(node: Record<string, unknown>): boolean {
  if (Array.isArray(node.anyOf)) return !node.anyOf.some((v) => v.type === 'null')
  return typeof node.type === 'string' && node.type !== 'null'
}

/** 该工具是否以 strict 形状发送。两条 OpenAI 协议的发送与参数还原（`restoreStrictCalls`）共用此判据。 */
export function sendsStrict(tool: ToolSchema, mode: ModelSpec['chatToolSchema']): boolean {
  return tool.strict === true && mode === 'openai_strict'
}

/**
 * 将以 strict 形状发送的工具的调用参数还原为原 schema 的形状。`tools` 与 `mode` 须与发送该请求时相同。
 *
 * strict 形状下模型以 `null` 表示不提供的可选参数，没有省略该键的写法。不要改为由各工具自行识别 `null`：
 * 工具按原 schema 读取参数，以 `!== undefined` 判断是否提供的检查会把 `null` 当作已提供。
 * 其余工具（第三方 schema、`native` 规则）的参数原样交付。
 */
export function restoreStrictCalls(
  calls: WireToolCall[],
  tools: ToolSchema[],
  mode: ModelSpec['chatToolSchema'],
): WireToolCall[] {
  const schemas = new Map(
    tools.filter((t) => sendsStrict(t, mode)).map((t) => [t.name, t.parameters]),
  )
  return calls.map((c) => {
    const schema = schemas.get(c.name)
    if (!schema) return c
    return { ...c, arguments: omitStrictNulls(c.arguments, schema) as Record<string, unknown> }
  })
}

/**
 * 只删除由 `strictify` 引入的 null。内置 anyOf 各分支均为封闭对象，按键集唯一匹配才还原其可选参数。
 * 原 schema 已允许 null 的属性与必填属性保留 `null`，schema 未声明的键原样保留。
 */
function omitStrictNulls(value: unknown, schema: Record<string, unknown>): unknown {
  const items = schema.items as Record<string, unknown> | undefined
  if (Array.isArray(value)) return items ? value.map((v) => omitStrictNulls(v, items)) : value
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(schema.anyOf)) {
    const keys = Object.keys(value)
    const matching = schema.anyOf.filter(
      (branch) =>
        branch.properties &&
        keys.every((key) => Object.hasOwn(branch.properties, key)) &&
        branch.required?.every((key: string) => Object.hasOwn(value, key)),
    )
    return matching.length === 1 ? omitStrictNulls(value, matching[0]) : value
  }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!props) return value
  const required = new Set((schema.required as string[] | undefined) ?? [])
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    const child = props[key]
    if (child && v === null && !required.has(key) && addsNull(child)) continue
    out[key] = child ? omitStrictNulls(v, child) : v
  }
  return out
}
