/**
 * 运行面板的状态：请求序列、选中的请求、该请求的消息条目，以及趋势图与浏览列表的显示方式。
 * 各卡片经参数取得同一个对象，不各自读取接口，也不各自保存选中项。
 */

import type {
  ContextGroup,
  ConversationId,
  MonitorRequest,
  ProviderRequestId,
  RequestItemsResponse,
} from '@qywork/core'
import { type Accessor, createEffect, createResource, createSignal, on } from 'solid-js'
import { loaded } from '../../lib/resource.ts'
import { client, runFocus, setRunFocus } from '../../lib/store/index.ts'
import { pickedIndex } from './model.ts'
import { type RequestSeries, readSeries } from './series.ts'

export type TrendMode = 'total' | 'delta'
export type ToolSort = 'tokens' | 'calls'

export interface RunMonitor {
  series: Accessor<RequestSeries | undefined>
  seriesError: Accessor<unknown>
  retry: () => void
  requests: Accessor<MonitorRequest[]>
  /** 选中请求的下标；没有请求时为 -1。 */
  index: Accessor<number>
  selected: Accessor<MonitorRequest | null>
  previous: Accessor<MonitorRequest | null>
  /** 点选一次请求。传入 null 回到跟随最后一次请求。 */
  pick: (id: ProviderRequestId | null) => void
  items: Accessor<RequestItemsResponse | undefined>
  mode: Accessor<TrendMode>
  setMode: (m: TrendMode) => void
  sort: Accessor<ToolSort>
  setSort: (s: ToolSort) => void
  /** 浏览列表中展开的分组，同一时刻只展开一个。 */
  expanded: Accessor<ContextGroup | null>
  toggle: (g: ContextGroup) => void
}

export function createRunMonitor(
  key: Accessor<{ scope: ConversationId | null; revision: string }>,
): RunMonitor {
  const [data, { refetch }] = createResource<
    RequestSeries | undefined,
    { scope: ConversationId | null; revision: string }
  >(key, (k, info) => (k.scope === null ? undefined : readSeries(api, k.scope, info.value ?? null)))
  const series = () => loaded(data)
  const requests = () => series()?.requests ?? []

  /** 用户点选的请求。为 null 时跟随最后一次请求，运行中新的请求到达后选中项随之移动。 */
  const [picked, setPicked] = createSignal<ProviderRequestId | null>(null)
  const [mode, setMode] = createSignal<TrendMode>('total')
  const [sort, setSort] = createSignal<ToolSort>('tokens')
  const [expanded, setExpanded] = createSignal<ContextGroup | null>(null)

  // 切换会话时回到跟随最后一次请求：上一个会话的请求编号在新会话中不存在。
  createEffect(
    on(
      () => key().scope,
      () => {
        setPicked(null)
        setExpanded(null)
      },
      { defer: true },
    ),
  )

  // 读数条请求选中某一轮：取该轮最后一次主请求。序列读取完成之前保留请求，读取完成后无论是否找到都清除。
  createEffect(() => {
    const runId = runFocus()
    const s = series()
    if (runId === null || !s || s.conversationId !== key().scope) return
    const last = s.requests.findLast((r) => r.runId === runId)
    if (last) setPicked(last.id === s.requests.at(-1)?.id ? null : last.id)
    setRunFocus(null)
  })

  const index = () => pickedIndex(requests(), picked())
  const selected = () => requests()[index()] ?? null
  const previous = () => requests()[index() - 1] ?? null

  // 进行中的请求结束后条目随之变化，因此键中包含状态。
  const [itemData] = createResource(
    () => {
      const r = selected()
      return r ? `${r.id}:${r.status}` : null
    },
    (k) => {
      const id = k.slice(0, k.lastIndexOf(':'))
      return client.api<RequestItemsResponse>(`/api/requests/${encodeURIComponent(id)}/items`)
    },
  )

  return {
    series,
    seriesError: () => data.error,
    retry: () => void refetch(),
    requests,
    index,
    selected,
    previous,
    pick: (id) => {
      const list = requests()
      setPicked(id !== null && id === list.at(-1)?.id ? null : id)
    },
    items: () => loaded(itemData),
    mode,
    setMode,
    sort,
    setSort,
    expanded,
    toggle: (g) => setExpanded((cur) => (cur === g ? null : g)),
  }
}

const api = <T>(path: string) => client.api<T>(path)
