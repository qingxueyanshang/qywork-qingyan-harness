/**
 * 最终协议请求体的有界分段前缀指纹与跨请求比对。
 *
 * 本模块只读遍历适配器已构造的请求体，不修改请求体与请求头，不落盘任何正文、思考签名、
 * 媒体字节或凭证。持久化指纹按固定步长归并，单条记录最多保存 64 段哈希与 8 个断点下标。
 */

import type {
  ProviderKind,
  ProviderRequestId,
  WirePrefixChangeKind,
  WirePrefixComparison,
  WirePrefixFingerprint,
} from '@qywork/core'
import { wyhash } from '#text-bytes'

/** 落盘分段哈希上限；条目数不超过此值时步长为 1，可定位到精确消息下标。 */
export const MAX_PREFIX_SEGMENTS = 64

/** 落盘缓存断点下标上限；各协议断点数量均为个位数。 */
export const MAX_CACHE_CONTROL_SLOTS = 8

/** 适配器在 `request_prepared` 时提供的内存读数：落盘只写有界 `fingerprint`。 */
export interface PreparedWirePrefix {
  fingerprint: WirePrefixFingerprint
  /** 内存中的逐条归一化哈希，仅供同一 run 内精确比对，不写入账本。 */
  itemHashes: string[]
}

export interface PreviousWirePrefix {
  requestId: ProviderRequestId
  routeKey: string
  fingerprint: WirePrefixFingerprint
  /** 同一 run 内存中保留的逐条哈希；跨 run 从账本读取时缺省。 */
  itemHashes?: readonly string[]
}

export interface CurrentWirePrefix {
  routeKey: string
  fingerprint: WirePrefixFingerprint
  itemHashes: readonly string[]
}

/** 同一会话内判定两条请求属于同一路线的键，口径与缓存未命中归因一致。 */
export function wirePrefixRouteKey(
  providerName: string | null | undefined,
  providerKind: ProviderKind | null | undefined,
  model: string,
): string {
  return JSON.stringify([providerName ?? null, providerKind ?? null, model])
}

function hashString(text: string): string {
  return wyhash(text).toString(36)
}

function hashJson(value: unknown): string {
  // 协议中的内联媒体可能占数百 MB。先对字节串取指纹，避免为比较单条消息分配完整的混合编码副本。
  const json = JSON.stringify(value, (key, field) =>
    typeof field === 'string' && (key === 'data' || field.startsWith('data:'))
      ? `${field.length}:${hashString(field)}`
      : field,
  )
  return hashString(json ?? 'null')
}

function hashSegment(hashes: readonly string[]): string {
  return hashString(hashes.join('\u0000'))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 仅移除当前层对象自身的 `cache_control` 字段，不进入子对象（保留 schema 与 tool_use.input 中同名业务字段）。 */
function omitOwnCacheControl(record: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(record, 'cache_control')) return record
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'cache_control') continue
    out[key] = value
  }
  return out
}

/** 仅在协议允许挂断点的顶层条目数组（如 `system[]`、`tools[]`）上剥离本层 `cache_control`。 */
function stripEntryArrayCacheControl(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  let changed = false
  const out = value.map((entry) => {
    if (!isRecord(entry) || !Object.hasOwn(entry, 'cache_control')) return entry
    changed = true
    return omitOwnCacheControl(entry)
  })
  return changed ? out : value
}

/**
 * 判定一条协议消息是否在协议允许的断点位置带有 `cache_control`：
 * - Anthropic：`message.content[]` 各顶层内容块自身；
 * - Chat Completions：消息自身或 `message.content[]` 各顶层内容块自身。
 * 不扫描 `tool_use.input`、`tool_calls` 参数或嵌套业务对象。
 */
function messageHasProtocolCacheControl(message: unknown, allowMessageLevel: boolean): boolean {
  if (!isRecord(message)) return false
  if (allowMessageLevel && Object.hasOwn(message, 'cache_control')) return true
  if (!Array.isArray(message.content)) return false
  return message.content.some((block) => isRecord(block) && Object.hasOwn(block, 'cache_control'))
}

/**
 * 仅在协议允许的断点位置剥离本层 `cache_control`，并还原仅因挂载断点而把纯文本包装为
 * 单元素文本块的形态，使断点滚动不误报为前序消息内容变化，同时完整保留 `tool_use.input` 等嵌套字段。
 */
function normalizeBreakpointMessage(message: unknown, allowMessageLevel: boolean): unknown {
  if (!isRecord(message)) return message
  const base = allowMessageLevel ? omitOwnCacheControl(message) : message
  if (!Array.isArray(base.content)) return base
  const strippedContent = base.content.map((block) =>
    isRecord(block) ? omitOwnCacheControl(block) : block,
  )
  if (strippedContent.length === 1 && isRecord(strippedContent[0])) {
    const only = strippedContent[0]
    if (only.type === 'text' && typeof only.text === 'string' && Object.keys(only).length === 2) {
      return { ...base, content: only.text }
    }
  }
  return { ...base, content: strippedContent }
}

function buildSegments(itemHashes: readonly string[]): {
  itemStride: number
  segmentHashes: string[]
} {
  const count = itemHashes.length
  if (count === 0) return { itemStride: 1, segmentHashes: [] }
  if (count <= MAX_PREFIX_SEGMENTS) {
    return { itemStride: 1, segmentHashes: [...itemHashes] }
  }
  const itemStride = Math.ceil(count / MAX_PREFIX_SEGMENTS)
  const segmentHashes: string[] = []
  for (let from = 0; from < count; from += itemStride) {
    segmentHashes.push(hashSegment(itemHashes.slice(from, Math.min(from + itemStride, count))))
  }
  return { itemStride, segmentHashes }
}

/** 从各协议的最终请求体提取有界分段前缀指纹。绝不修改 `body`。 */
export function fingerprintWireBody(protocol: ProviderKind, body: object): PreparedWirePrefix {
  const record = body as Record<string, unknown>
  const itemHashes: string[] = []
  const rawItemHashes: string[] = []
  const cacheControlSlots: number[] = []

  let systemHash: string
  let toolsHash: string

  if (protocol === 'gemini_generate_content') {
    systemHash = hashJson(record.systemInstruction ?? null)
    toolsHash = hashJson(record.tools ?? null)
    const items = Array.isArray(record.contents) ? record.contents : []
    for (const item of items) {
      const h = hashJson(item)
      itemHashes.push(h)
      rawItemHashes.push(h)
    }
  } else if (protocol === 'openai_responses') {
    const items = Array.isArray(record.input) ? record.input : []
    // 首条开发者消息属于系统指令。对话中的 additional_tools 也带有 developer 角色，仍按原位置比较。
    const first = items[0]
    const leading = first?.type === 'message' && first.role === 'developer'
    systemHash = hashJson(
      leading ? [record.instructions ?? null, first] : (record.instructions ?? null),
    )
    toolsHash = hashJson(record.tools ?? null)
    for (let i = leading ? 1 : 0; i < items.length; i++) {
      const h = hashJson(items[i])
      itemHashes.push(h)
      rawItemHashes.push(h)
    }
  } else if (protocol === 'openai_chat_completions') {
    const all = Array.isArray(record.messages) ? record.messages : []
    let split = 0
    while (split < all.length) {
      const role = (all[split] as { role?: unknown } | null)?.role
      if (role !== 'system' && role !== 'developer') break
      split++
    }
    const systemItems = all.slice(0, split)
    const convItems = all.slice(split)
    systemHash = hashJson(
      systemItems.map((item) =>
        messageHasProtocolCacheControl(item, true) ? normalizeBreakpointMessage(item, true) : item,
      ),
    )
    toolsHash = hashJson(stripEntryArrayCacheControl(record.tools ?? null))
    for (let idx = 0; idx < convItems.length; idx++) {
      const item = convItems[idx]
      const raw = hashJson(item)
      rawItemHashes.push(raw)
      if (messageHasProtocolCacheControl(item, true)) {
        if (cacheControlSlots.length < MAX_CACHE_CONTROL_SLOTS) cacheControlSlots.push(idx)
        itemHashes.push(hashJson(normalizeBreakpointMessage(item, true)))
      } else {
        itemHashes.push(raw)
      }
    }
  } else {
    systemHash = hashJson(stripEntryArrayCacheControl(record.system ?? null))
    toolsHash = hashJson(stripEntryArrayCacheControl(record.tools ?? null))
    const items = Array.isArray(record.messages) ? record.messages : []
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]
      const raw = hashJson(item)
      rawItemHashes.push(raw)
      if (messageHasProtocolCacheControl(item, false)) {
        if (cacheControlSlots.length < MAX_CACHE_CONTROL_SLOTS) cacheControlSlots.push(idx)
        itemHashes.push(hashJson(normalizeBreakpointMessage(item, false)))
      } else {
        itemHashes.push(raw)
      }
    }
  }

  const { itemStride, segmentHashes } = buildSegments(itemHashes)
  return {
    fingerprint: {
      protocol,
      systemHash,
      toolsHash,
      itemCount: itemHashes.length,
      itemStride,
      segmentHashes,
      rawItemsHash: hashSegment(rawItemHashes),
      cacheControlSlots,
    },
    itemHashes,
  }
}

/** 比较同会话相邻两笔主请求的最终协议前缀。 */
export function compareWirePrefix(
  previous: PreviousWirePrefix | null,
  current: CurrentWirePrefix,
): WirePrefixComparison {
  const curFp = current.fingerprint
  if (
    !previous ||
    previous.routeKey !== current.routeKey ||
    previous.fingerprint.protocol !== curFp.protocol
  ) {
    return {
      previousRequestId: previous?.requestId ?? null,
      status: 'incomparable',
      firstChangedSlot: null,
      sharedPrefixItems: null,
      previousItemCount: previous?.fingerprint.itemCount ?? null,
      currentItemCount: curFp.itemCount,
      cacheBreakpointsRolled: false,
    }
  }

  const prevFp = previous.fingerprint
  const prevSlots = prevFp.cacheControlSlots
  const curSlots = curFp.cacheControlSlots
  // 仅依据断点下标是否发生移除或位置变更判定滚动；普通正文改写会改变 rawItemsHash，
  // 不得在内容本已变化时误标为断点滚动。
  const slotsRolled =
    prevSlots.some((slot) => !curSlots.includes(slot)) ||
    (prevFp.itemCount === curFp.itemCount &&
      (prevSlots.length !== curSlots.length || prevSlots.some((slot, i) => slot !== curSlots[i])))

  if (prevFp.systemHash !== curFp.systemHash) {
    return {
      previousRequestId: previous.requestId,
      status: 'system_changed',
      firstChangedSlot: 'system',
      sharedPrefixItems: 0,
      previousItemCount: prevFp.itemCount,
      currentItemCount: curFp.itemCount,
      cacheBreakpointsRolled: slotsRolled,
    }
  }

  if (prevFp.toolsHash !== curFp.toolsHash) {
    return {
      previousRequestId: previous.requestId,
      status: 'tools_changed',
      firstChangedSlot: 'tools',
      sharedPrefixItems: 0,
      previousItemCount: prevFp.itemCount,
      currentItemCount: curFp.itemCount,
      cacheBreakpointsRolled: slotsRolled,
    }
  }

  const curItems = current.itemHashes
  if (previous.itemHashes || prevFp.itemStride === 1) {
    const prevItems = previous.itemHashes ?? prevFp.segmentHashes
    const sharedLimit = Math.min(prevItems.length, curItems.length)
    for (let i = 0; i < sharedLimit; i++) {
      if (prevItems[i] !== curItems[i]) {
        const status: WirePrefixChangeKind =
          curItems.length < prevItems.length ? 'prefix_replaced_or_shrunk' : 'prior_item_mutated'
        return {
          previousRequestId: previous.requestId,
          status,
          firstChangedSlot: `item[${i}]`,
          sharedPrefixItems: i,
          previousItemCount: prevItems.length,
          currentItemCount: curItems.length,
          cacheBreakpointsRolled: slotsRolled,
        }
      }
    }
    if (curItems.length < prevItems.length) {
      return {
        previousRequestId: previous.requestId,
        status: 'prefix_truncated',
        firstChangedSlot: `item[${curItems.length}]`,
        sharedPrefixItems: curItems.length,
        previousItemCount: prevItems.length,
        currentItemCount: curItems.length,
        cacheBreakpointsRolled: slotsRolled,
      }
    }
  } else {
    const stride = prevFp.itemStride
    for (let k = 0; k < prevFp.segmentHashes.length; k++) {
      const from = k * stride
      const to = Math.min(from + stride, prevFp.itemCount)
      if (to > curItems.length) {
        return {
          previousRequestId: previous.requestId,
          status: 'prefix_truncated',
          firstChangedSlot: `item[${curItems.length}]`,
          sharedPrefixItems: Math.min(from, curItems.length),
          previousItemCount: prevFp.itemCount,
          currentItemCount: curItems.length,
          cacheBreakpointsRolled: slotsRolled,
        }
      }
      if (hashSegment(curItems.slice(from, to)) !== prevFp.segmentHashes[k]) {
        const status: WirePrefixChangeKind =
          curItems.length < prevFp.itemCount ? 'prefix_replaced_or_shrunk' : 'prior_item_mutated'
        return {
          previousRequestId: previous.requestId,
          status,
          firstChangedSlot: to - from === 1 ? `item[${from}]` : `items[${from}..${to - 1}]`,
          sharedPrefixItems: from,
          previousItemCount: prevFp.itemCount,
          currentItemCount: curItems.length,
          cacheBreakpointsRolled: slotsRolled,
        }
      }
    }
  }

  // 仅当全部归一化条目完全一致且条数相同时，rawItemsHash 变化才反映同一消息内断点块位移动。
  const intraMessageBreakpointRolled =
    curFp.itemCount === prevFp.itemCount &&
    (prevSlots.length > 0 || curSlots.length > 0) &&
    prevFp.rawItemsHash !== curFp.rawItemsHash
  const cacheBreakpointsRolled = slotsRolled || intraMessageBreakpointRolled
  const status: WirePrefixChangeKind = cacheBreakpointsRolled
    ? 'cache_breakpoint_rolled'
    : curFp.itemCount === prevFp.itemCount
      ? 'identical'
      : 'append_only'
  return {
    previousRequestId: previous.requestId,
    status,
    firstChangedSlot: null,
    sharedPrefixItems: prevFp.itemCount,
    previousItemCount: prevFp.itemCount,
    currentItemCount: curFp.itemCount,
    cacheBreakpointsRolled,
  }
}
