import type { ProviderRequest, Run, SpendOutput, UsageLedgerRow } from '@qywork/core'
import { CLOUD_PROVIDER, formatMoney, MEDIA_OUTPUT_UNIT } from '@qywork/core'
import { createMemo, createResource, For, Show } from 'solid-js'
import { createChargeWait, createRunAmount } from '../../lib/conversation-usage.ts'
import { loaded } from '../../lib/resource.ts'
import { cacheTip, estimatedCharge, requestOutcome, stopReasonLabel } from '../../lib/step-view.ts'
import { isLocalExecution } from '../../lib/store/devices.ts'
import { client, modelName, openSettings, state } from '../../lib/store/index.ts'
import { IconChevron, IconRows } from '../Icons.tsx'
import { clockOf, money, NA, num } from './format.ts'

/** 清单中的一行：本会话或子会话的一轮，或不属于任何轮次的账本条目。 */
export interface RunListRow {
  at: number
  run: Run | null
  name: string
  extra: UsageLedgerRow | null
}

/**
 * 轮次：本会话轮次、子会话轮次与不属于任何轮次的条目按时间倒序合为一列，展开一行查看该轮逐次请求的明细。
 * 同一时刻只展开一行：每次查看的是单轮明细，不并排比较多轮。
 */
export function RunsCard(props: {
  rows: RunListRow[]
  charges: Record<string, number> | undefined
  revision: string
  picked: string | null
  onPick: (id: string) => void
}) {
  // 按行键渲染，不按行对象渲染：每次重新读取 `rows` 都是新对象，按对象渲染时每行随之重建，
  // 展开行的逐请求表回到空白、读取完成后再出现。
  const byKey = createMemo(
    () =>
      new Map(
        props.rows.map((row) => [row.run ? `run:${row.run.id}` : `extra:${row.extra!.id}`, row]),
      ),
  )
  return (
    <section class="run-card run-a-runs">
      <header class="run-card-head">
        <IconRows size={14} />
        <span class="run-card-title">轮次</span>
      </header>
      <ul class="run-list">
        <For each={[...byKey().keys()]}>
          {(k) => {
            const row = () => byKey().get(k)!
            return (
              <Show when={row().run} fallback={<ExtraRow entry={row().extra!} />}>
                {(r) => (
                  <RunRow
                    run={r()}
                    charges={props.charges}
                    revision={props.revision}
                    name={row().name}
                    open={props.picked === r().id}
                    onPick={() => props.onPick(r().id)}
                  />
                )}
              </Show>
            )
          }}
        </For>
      </ul>
    </section>
  )
}

/**
 * 每轮一行。**该行即该轮的完整标题**：开始时间、模型、执行步数与耗时、
 * 是否出错、金额。
 *
 * 模型名与步数耗时不放入展开区：放入后同一轮会有两个标题。
 * 展开区只放需要展开才查看的内容：逐请求明细。
 */
function RunRow(props: {
  charges: Record<string, number> | undefined
  run: Run
  revision: string
  name: string
  open: boolean
  onPick: () => void
}) {
  const r = () => props.run
  const mark = () => runMark(r())
  const amount = createRunAmount(
    () => props.run.usage,
    'panel',
    () => state.activeConversation,
  )
  /** 执行完毕后才显示耗时。运行中的轮次由「进行中」标记表示，不重复显示耗时。 */
  const elapsed = () => {
    const end = r().finishedAt
    return end === null ? null : `${((end - r().createdAt) / 1000).toFixed(1)}s`
  }

  return (
    <li>
      <button class="run-row" type="button" aria-expanded={props.open} onClick={props.onPick}>
        <IconChevron size={10} dir={props.open ? 'down' : 'right'} />
        <span class="run-when">{clockOf(r().createdAt)}</span>
        {/* 派发对象。本会话自身的轮次不显示该字段：这些行属于用户当前查看的会话。 */}
        <Show when={props.name}>{(name) => <span class="run-role truncate">{name()}</span>}</Show>
        {/* 宽度不足时模型名最先截断，收缩顺序见 run.css 的 `.run-row`。 */}
        <span class="run-model truncate">{modelName(r().provider, r().model)}</span>
        <span class="run-meta">{r().stepCount} 步</span>
        <Show when={elapsed()}>{(e) => <span class="run-meta">{e()}</span>}</Show>
        <Show when={mark()}>
          {(m) => (
            <span class="run-mark" classList={{ bad: m().bad }} data-tip={m().text}>
              {m().text}
            </span>
          )}
        </Show>
        <span class="run-money">
          {amount() ?? (r().provider === CLOUD_PROVIDER && r().finishedAt === null ? '' : NA)}
        </span>
      </button>
      <Show when={props.open}>
        <RequestLedger run={props.run} revision={props.revision} charges={props.charges} />
      </Show>
    </li>
  )
}

/**
 * 不属于任何轮次的条目（手动画布生成、独立压缩摘要）。
 *
 * **列出该条目是为了使合计与清单一致**：这项费用已实际产生，但不在任何轮次的 usage 中。
 * 它没有 run，因此没有展开区与折叠符号；占位元素使时间列保持对齐。
 */
function ExtraRow(props: { entry: UsageLedgerRow }) {
  return (
    <li>
      <div class="run-row static">
        <span class="run-gap" />
        <span class="run-when">{clockOf(props.entry.occurredAt)}</span>
        <span class="run-mark">{KIND_LABEL[props.entry.kind] ?? props.entry.kind}</span>
        <span class="run-money">
          {props.entry.cost > 0 ? formatMoney(props.entry.cost, props.entry.currency) : NA}
        </span>
      </div>
    </li>
  )
}

/**
 * 展开后显示的明细：该轮逐次请求的用量与金额。
 *
 * **展开区只有这张表。** 轮次行已显示时间、模型、步数、耗时、是否出错与金额；会话流末尾的读数条
 * 已显示停止原因与报错正文，此处不重复显示。
 * 某一次请求出错时，错误记在该请求行的「结果」列，不在轮次上另行显示。
 *
 * **真源是 `provider_requests` 而不是 `usage.turns`。** 只有它能给出该轮的请求次数：它在**发出之前**
 * 就写入一行，连接层失败后的重发是独立一行（`retry_index`）。`usage.turns` 只在取得 usage 回报
 * 时才写入，已发出但无回执的请求不在其中。
 *
 * 云端金额按请求号取结算值，重发各自计费。其余按 `turnIndex` 与取得用量的请求对齐。
 *
 * **列序与第三方接口后台一致。** 请求编号之后是账单字段：
 * 输入 → 输出 → 命中 → 写入 → 金额 → 结果，便于逐行对照。
 */
function RequestLedger(props: {
  run: Run
  revision: string
  charges: Record<string, number> | undefined
}) {
  // 已结束的轮次只在待核对的尝试发生变化时重新读取明细。
  const [data] = createResource(
    () =>
      `${props.run.id}:${
        props.run.finishedAt === null
          ? props.revision
          : props.run.usage.turns
              .filter((t) => t.usageStatus === 'pending')
              .map((t) => t.cloudAttemptId)
              .join(',')
      }`,
    () => client.api<{ requests: ProviderRequest[] }>(`/api/runs/${props.run.id}/requests`),
  )
  const requests = () => loaded(data)?.requests ?? []
  /** 该轮中的生成（图像、视频、语音）。每次生成一行，排在模型请求之后。 */
  const media = () => props.run.usage?.media ?? []

  return (
    <Show when={requests().length > 0 || media().length > 0}>
      <div class="run-detail">
        <table class="run-req">
          <thead>
            <tr>
              {/* 列名写「请求」而不是 `#`：轮次行上的「N 步」是 steps 表的行数
                  （每段思考、每段正文、每次工具调用各一条），此处计数的是模型往返次数，
                  两个数值不相等。列名写明计数对象，避免两者被误认为同一计数。 */}
              <th>请求</th>
              <th>输入</th>
              <th>输出</th>
              <th>命中</th>
              <th>写入</th>
              <th>金额</th>
              <th>结果</th>
            </tr>
          </thead>
          <tbody>
            <For each={requests()}>
              {(q) => {
                // 输入按**包含缓存命中**的口径显示，与第三方接口后台账单一致。
                const input =
                  q.providerInputTokens === null
                    ? null
                    : q.providerInputTokens + (q.providerCachedTokens ?? 0)
                const outcome = requestOutcome(q)
                const turn = () => props.run.usage.turns.find((t) => t.cloudAttemptId === q.id)
                const tip = () =>
                  cacheTip(
                    (props.charges?.[q.id] != null || turn()?.costUsd != null) &&
                      estimatedCharge(props.run.usage, q.id, q.diagnostic?.usageEstimated),
                    !q.diagnostic?.usageEstimated &&
                      q.diagnostic?.cacheReadMissing &&
                      turn()?.usageStatus !== 'partial',
                  )
                const platform = q.providerName === CLOUD_PROVIDER
                const sending = platform && (q.status === 'pending' || q.status === 'in_flight')
                const pendingUsage = () =>
                  !!q.diagnostic?.usagePending || turn()?.usageStatus === 'pending'
                const waiting = createChargeWait(
                  () => {
                    if (!platform || sending) return
                    if (
                      !pendingUsage() &&
                      (props.charges?.[q.id] != null || turn()?.costUsd != null)
                    )
                      return
                    if (q.status === 'received' || q.cloudRequestId)
                      return q.completedAt ?? turn()?.at
                  },
                  () => state.activeConversation,
                  pendingUsage,
                  () => q.id,
                )
                const hold = () => sending || waiting() === ''
                const result = () => (waiting() === '' ? '进行中' : outcome)
                return (
                  <tr>
                    {/* 重发是同一请求编号下的第 N 次尝试，编号必须标出重发序号，否则两行无法区分。 */}
                    <td>
                      {q.turnIndex + 1}
                      {q.retryIndex > 0 ? `.${q.retryIndex + 1}` : ''}
                    </td>
                    <Show
                      when={!hold()}
                      fallback={
                        <>
                          <td />
                          <td />
                          <td />
                          <td />
                          <td />
                        </>
                      }
                    >
                      <Show
                        when={waiting() !== '正在核对'}
                        fallback={<td colSpan={5}>正在核对</td>}
                      >
                        <td>{num(input)}</td>
                        <td>{num(q.providerOutputTokens)}</td>
                        <td data-tip={tip()}>
                          {tip() || q.diagnostic?.cacheReadMissing || q.diagnostic?.usageEstimated
                            ? '—'
                            : num(q.providerCachedTokens)}
                        </td>
                        <td>{num(q.providerCacheWriteTokens)}</td>
                        <td>
                          {waiting() ?? requestAmount(q, props.run.usage, props.charges?.[q.id])}
                        </td>
                      </Show>
                    </Show>
                    <td class="run-req-out" data-tip={result()}>
                      {result()}
                    </td>
                  </tr>
                )
              }}
            </For>
            {/* 生成行：请求列显示类别，模型名放在 title 中：面板较窄，表格宽度增加十余像素即会裁切最右一列；
                按模型统计的费用在「用量」页。输出列显示接口返回的数量（张 / 秒 / 字符，Art 为输出 token），没有输入与缓存数据。
                生成模型只有成功的生成才有对应行（各服务商对失败的生成均不计费）；Art 收到用量即有对应行（对话接口对不完整的回复
                同样计费），页面是否取得由画布卡片与工具回执报告。结果列表示请求已完成并计费，显示「已完成」。 */}
            <For each={media()}>
              {(m) => (
                <tr data-tip={modelName(m.provider, m.model)}>
                  <td>{MEDIA_REQUEST[m.output]}</td>
                  <td>{NA}</td>
                  <td>
                    {m.quantity === null
                      ? NA
                      : `${m.quantity.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${MEDIA_OUTPUT_UNIT[m.output]}`}
                  </td>
                  <td>{NA}</td>
                  <td>{NA}</td>
                  <td>{m.cost > 0 ? formatMoney(m.cost, m.currency) : NA}</td>
                  <td class="run-req-out">已完成</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  )
}

/**
 * 逐请求表的金额。
 *
 * 没有用量回报的行显示 N/A：金额按请求编号取自用量记录，被拒绝后重发的两行编号相同，不判定时重发取得的金额会同时显示在被拒绝的那一行。
 * 接口回报的 token 全为 0 时金额为 0：任何单价乘以 0 都是 0。其余金额为 0 的情形是没有单价，金额不明，显示 N/A。
 */
function requestAmount(q: ProviderRequest, usage: Run['usage'], credits?: number): string {
  if (credits !== undefined || q.providerName === CLOUD_PROVIDER) {
    const turn = usage?.turns.find((t) => t.cloudAttemptId === q.id)
    const amount = credits ?? turn?.costUsd
    if (amount == null)
      return q.diagnostic?.usageEstimated || turn?.usageStatus === 'partial' ? '—' : NA
    const estimated = estimatedCharge(usage, q.id, q.diagnostic?.usageEstimated)
    return formatMoney(amount, 'CREDIT') + (estimated ? '（估算）' : '')
  }
  if (q.providerInputTokens === null) return NA
  const cost = usage?.turns.find((t) => t.turnIndex === q.turnIndex)?.costUsd ?? 0
  const currency = usage?.currency ?? 'USD'
  if (cost > 0) return formatMoney(cost, currency)
  const tokens = [q.providerOutputTokens, q.providerCachedTokens, q.providerCacheWriteTokens]
  return q.providerInputTokens === 0 && tokens.every((n) => (n ?? 0) === 0)
    ? formatMoney(0, currency)
    : NA
}

/**
 * 账本入口行。**只显示一个数值**：项目所属设备近 30 天的费用合计。
 *
 * 它是近期费用的入口，明细在设置的「用量」页。该行不显示加载态与错误态：
 * 取得数值之前显示 `N/A`，行高保持不变；完整的加载态与错误态在「用量」页中显示。
 */
export function LedgerLink(props: { revision: string }) {
  const [data] = createResource(
    () => props.revision,
    () => client.api<{ totals: { cost: Record<string, number> } }>('/api/usage?days=30'),
  )
  const cost = () => {
    const c = loaded(data)?.totals.cost
    return c ? money(c) : NA
  }

  return (
    <button class="run-ledger" type="button" onClick={() => openSettings('usage')}>
      <span class="run-ledger-label">
        {isLocalExecution() ? '本机运行' : '远程设备'} · 近 30 天
      </span>
      <span class="run-ledger-cost">{cost()}</span>
      <IconChevron size={11} dir="right" />
    </button>
  )
}

/**
 * 决定该行是否显示标记以及显示哪一个。**最多一个**：三个标记同时出现时，该行会超出金额列。
 * 正常完成的轮次不显示标记，没有标记即表示正常。
 */
function runMark(r: Run): { text: string; bad?: boolean } | null {
  // 中文名称与会话流的收尾条共用同一张映射表，不要在此处直接显示英文代码。
  // 红色按 run 状态判定：等待用户回复的轮次执行正确（`done`），不是出错。
  if (r.stopReason && r.stopReason !== 'completed') {
    const text = stopReasonLabel(r.stopReason)
    return text ? { text, bad: r.status !== 'done' } : null
  }
  if (r.finishedAt === null) return { text: '进行中' }
  return null
}

/** 逐请求表中生成行与联网搜索行的请求列：生成显示类别，名称与模型库页签、画布的新建菜单一致。 */
const MEDIA_REQUEST: Record<SpendOutput, string> = {
  image: '图像',
  video: '视频',
  audio: '音频',
  art: 'Art',
  text: '文本',
  search: '联网搜索',
  fetch: '网页读取',
}

/** 账本中非轮次条目的中文名称。键取自 `UsageKind`。 */
const KIND_LABEL: Record<string, string> = {
  media: '画布生成',
  summary: '压缩摘要',
}
