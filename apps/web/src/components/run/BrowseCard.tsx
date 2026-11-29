import type { ContextGroup, RequestItem } from '@qywork/core'
import { CONTEXT_GROUPS } from '@qywork/core'
import { For, Show } from 'solid-js'
import { GROUP_COLOR, GROUP_LABEL } from '../../lib/context-groups.ts'
import { compact } from '../../lib/step-view.ts'
import {
  IconBolt,
  IconBrain,
  IconChat,
  IconChevron,
  IconCompress,
  IconFileText,
  IconFolder,
  IconLayers,
  IconOutput,
  IconPlug,
  IconSteps,
  IconWrench,
} from '../Icons.tsx'
import type { RunMonitor } from './controller.ts'
import { signed } from './format.ts'
import { totalScale } from './model.ts'

/** 分组的图标。颜色不在图标上：分组颜色只由名称前的色块表示，图标与其他界面图标同为灰色。 */
const GROUP_ICON: Record<ContextGroup, typeof IconChat> = {
  historyMessages: IconChat,
  executionRecords: IconSteps,
  intermediateContent: IconOutput,
  systemTools: IconWrench,
  mcpTools: IconPlug,
  systemPrompt: IconFileText,
  memory: IconBrain,
  skills: IconBolt,
  summary: IconCompress,
  workspaceState: IconFolder,
}

/** 条目是工具定义的分组：这两组的条目附本会话的调用次数，并可按次数排序。 */
const TOOL_GROUPS: ReadonlySet<ContextGroup> = new Set(['systemTools', 'mcpTools'])

/**
 * 上下文浏览：选中请求的占比条与十个分组。行集与行序固定（`CONTEXT_GROUPS`），零值也显示，
 * 与输入区的上下文浮层相同；每行给出相对上一次请求的变化量。
 *
 * 点开一个分组列出其中的条目。条目由服务端按账本现状重建，一律是估算值；没有条目的分组不可展开。
 * 占比条以趋势图的纵轴上限为全长，两者的长度可以直接比较；竖线是该请求的触发线。
 */
export function BrowseCard(props: { monitor: RunMonitor }) {
  const m = props.monitor
  const r = () => m.selected()
  const scale = () => totalScale(m.requests())
  const items = () => {
    const it = m.items()
    return it && it.requestId === r()?.id ? it : null
  }
  const itemsOf = (g: ContextGroup) => (items()?.items ?? []).filter((i) => i.group === g)
  const added = () => new Set(items()?.diff?.added.map((i) => i.id) ?? [])
  const calls = () => new Map((m.series()?.tools ?? []).map((t) => [t.toolName, t.calls]))

  const sorted = (g: ContextGroup): RequestItem[] => {
    const list = [...itemsOf(g)]
    if (TOOL_GROUPS.has(g) && m.sort() === 'calls') {
      const c = calls()
      return list.sort((a, b) => (c.get(b.label ?? '') ?? 0) - (c.get(a.label ?? '') ?? 0))
    }
    return list.sort((a, b) => b.tokens - a.tokens)
  }

  return (
    <section class="run-card run-a-browse">
      <header class="run-card-head">
        <IconLayers size={14} />
        <span class="run-card-title">上下文浏览</span>
        <Show when={r()}>
          <span class="run-card-note">第 {m.index() + 1} 次请求</span>
        </Show>
        <span class="run-card-right seg">
          <button
            type="button"
            class="seg-item"
            classList={{ active: m.sort() === 'tokens' }}
            onClick={() => m.setSort('tokens')}
          >
            占用
          </button>
          <button
            type="button"
            class="seg-item"
            classList={{ active: m.sort() === 'calls' }}
            onClick={() => m.setSort('calls')}
          >
            次数
          </button>
        </span>
      </header>
      <div class="run-bar-wrap">
        <div class="run-bar" role="img" aria-label="选中请求的上下文占比条">
          <Show when={r()}>
            {(req) => (
              <For each={CONTEXT_GROUPS}>
                {(g) => (
                  <Show when={req().breakdown[g] > 0}>
                    <i
                      style={{
                        width: `${(req().breakdown[g] / scale()) * 100}%`,
                        background: GROUP_COLOR[g],
                      }}
                    />
                  </Show>
                )}
              </For>
            )}
          </Show>
        </div>
        <Show when={r()?.compactAt}>
          {(at) => (
            <span
              class="run-bar-tick"
              style={{ left: `${Math.min(100, (at() / scale()) * 100)}%` }}
              data-tip={`触发线 ${compact(at())}`}
            />
          )}
        </Show>
      </div>
      <ul class="run-groups">
        <For each={CONTEXT_GROUPS}>
          {(g) => {
            const Icon = GROUP_ICON[g]
            const value = () => r()?.breakdown[g] ?? 0
            const delta = () => {
              const p = m.previous()
              return p ? value() - p.breakdown[g] : null
            }
            const expandable = () => itemsOf(g).length > 0
            const open = () => m.expanded() === g && expandable()
            return (
              <li>
                <button
                  type="button"
                  class="run-group"
                  aria-expanded={open()}
                  disabled={!expandable()}
                  onClick={() => m.toggle(g)}
                >
                  <i class="run-swatch" style={{ background: GROUP_COLOR[g] }} />
                  <span class="run-tile">
                    <Icon size={13} />
                  </span>
                  <span class="run-group-name truncate">{GROUP_LABEL[g]}</span>
                  <span class="run-group-value">
                    {r()?.estimated ? '≈' : ''}
                    {compact(value())}
                  </span>
                  <span class="run-group-delta" classList={{ zero: !delta() }}>
                    {delta() === null ? '' : signed(delta()!)}
                  </span>
                  <span class="run-group-chev">
                    <Show when={expandable()}>
                      <IconChevron size={10} dir={open() ? 'down' : 'right'} />
                    </Show>
                  </span>
                </button>
                <Show when={open()}>
                  <ul class="run-items">
                    <For each={sorted(g)}>
                      {(it) => (
                        <li class="run-item" classList={{ unused: isUnused(g, it, calls()) }}>
                          <span class="run-item-name truncate" data-tip={it.label ?? undefined}>
                            {it.label ?? GROUP_LABEL[g]}
                          </span>
                          <span class="run-item-value">≈{compact(it.tokens)}</span>
                          <span class="run-item-note">{itemNote(g, it, calls(), added())}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </li>
            )
          }}
        </For>
      </ul>
    </section>
  )
}

/** 工具定义在本会话中从未调用过。 */
function isUnused(g: ContextGroup, it: RequestItem, calls: Map<string, number>): boolean {
  return TOOL_GROUPS.has(g) && it.label !== null && (calls.get(it.label) ?? 0) === 0
}

/** 条目行末尾的说明：工具定义写调用次数，其余条目写这次新进入或已收纳。 */
function itemNote(
  g: ContextGroup,
  it: RequestItem,
  calls: Map<string, number>,
  added: Set<string>,
): string {
  if (TOOL_GROUPS.has(g)) {
    const n = it.label === null ? 0 : (calls.get(it.label) ?? 0)
    return n > 0 ? `${n} 次` : '未调用'
  }
  if (added.has(it.id)) return '新进入'
  return it.state === 'condensed' ? '已收纳' : ''
}
