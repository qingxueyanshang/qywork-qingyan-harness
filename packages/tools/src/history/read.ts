/**
 * `read_history`：按需读取已折叠的会话历史。
 *
 * 本工具与上下文压缩配合。压缩是投影而不是删除：`messages` 与 `steps` 保持不变，
 * 折叠的只是本次请求发送的内容。但摘要生成之后模型只掌握结论，
 * 没有本工具就无法取回原文：数据保存在库中，却没有消费者。
 *
 * 摘要正文中的 `[message:…]` / `[action:…]` 标记是入口，模型据此取回原文。
 *
 * 与 `read_resource` 的分工：`read_resource` 读取工具产出的正文（超过投递上限而落盘的 `rs_xxx`），
 * 本工具读取会话历史本身（用户说过什么、模型说过什么、哪一步调用了什么工具、得到什么结果）。
 * 两者不重叠，也不互为后备：`rs_xxx` 在本工具中无法查询，反之亦然。
 *
 * 边界：读取量使用与 `read_file` 同一份投递额度。单条超出额度时投递头部，
 * 完整内容存入正文库，由 `read_resource` 续读：历史条目没有范围参数，不存储则无法完整读取。
 */

import {
  chargeBatchBudget,
  type DeclaredText,
  DelegatePort,
  outcomeTokens,
  recordBatchSpent,
  type ToolContext,
  type ToolSpec,
} from '@qywork/agent/loop'
import { deliverReadable } from '../sink.ts'
import { resolveSubagentRef } from '../subagent.ts'
import { HistoryPort } from './port.ts'

/** 一次搜索最多返回的命中条数。更多的命中模型无法读完，只会耗尽预算。 */
const MAX_HITS = 40

/** 单条命中的摘录长度。足以判断是否为目标条目，需要更多内容时按 id 取全文。 */
const HIT_EXCERPT = 200

function excerpt(value: string, query: string): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  if (flat.length <= HIT_EXCERPT) return flat
  // 命中可能位于长条目末尾。展示命中本身而不是无关的条目开头。
  const needle = query.replace(/\s+/gu, ' ').trim().toLowerCase()
  const at = Math.max(0, flat.toLowerCase().indexOf(needle))
  const before = Math.min(48, Math.max(0, HIT_EXCERPT - needle.length))
  const start = Math.min(Math.max(0, at - before), flat.length - HIT_EXCERPT)
  const end = start + HIT_EXCERPT
  return `${start ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

export function makeHistoryTool(
  replay: (ctx: ToolContext, texts: DeclaredText[]) => Promise<string | null>,
): ToolSpec {
  return {
    name: 'read_history',
    description:
      '读取被压缩折叠的会话历史原文。上下文压缩后的摘要中带有 [message:xxx] 与 ' +
      '[action:xxx] 标记，传入标记中的 id 返回该条目的完整内容。' +
      'id 未知时传 query 检索（返回命中行与对应 id）。' +
      '已压缩的工具结果、图片已缩小或移出的工具结果带有 step_id，传入 step_id 返回完整的参数、结果与图片。' +
      '读取范围是本会话与本会话派发的子 agent 的历史，范围外的 id 返回不存在；' +
      '工具保存到磁盘的较长输出（rs_xxx）用 read_resource 读取。' +
      '传 subagent（本会话子 agent 的 id 或名称）时读取该子 agent 的历史，其余参数含义不变。',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '消息 id，来自摘要中的 [message:xxx]' },
        step_id: {
          type: 'string',
          description:
            '执行记录 id，来自摘要中的 [action:xxx] 或工具结果中的 step_id，形如 <runId>:<stepId>',
        },
        query: {
          type: 'string',
          description: '在整条会话历史中搜索该子串，返回命中项与各自的 id。id 未知时使用。',
        },
        subagent: {
          type: 'string',
          description:
            '本会话子 agent 的 id 或名称。填写时读取该子 agent 的历史，不填时读取本会话的历史。',
        },
      },
      additionalProperties: false,
    },
    verb: '读取',
    object: () => '历史原文',
    category: 'context',
    facet: '中间内容',
    summary: '按编号读取压缩前的会话原文',
    targetExtractor: (a) =>
      typeof a.message_id === 'string'
        ? a.message_id
        : typeof a.step_id === 'string'
          ? a.step_id
          : typeof a.query === 'string'
            ? a.query
            : null,
    // 读取的是本会话的账本，不访问工作区，也不访问网络。
    permissionEffect: 'internal_control',
    parallelSafe: true,

    async fn(args, ctx) {
      let subagent = typeof args.subagent === 'string' ? args.subagent.trim() : ''
      // 有派发通道时按 id 或名称解析，未找到时列出本会话的子 agent；成员会话没有派发通道，只按 id 读取。
      const delegate = ctx.port(DelegatePort)
      if (subagent && delegate) {
        const found = await resolveSubagentRef(delegate, subagent)
        if ('error' in found)
          return { status: 'failure', message: found.error, errorKind: 'not_found' }
        subagent = found.id
      }
      const port = ctx.port(HistoryPort)
      const history = subagent ? port?.forSubagent(subagent) : port
      if (subagent && port && !history) {
        return {
          status: 'failure',
          message: `本会话中没有子 agent ${subagent}`,
          errorKind: 'not_found',
        }
      }
      if (!history) {
        // 如实说明没有该通道，不要报告「未找到」：后者会使模型认为 id 写错，
        // 进而用多轮推测一个无法取得的 id。
        return {
          status: 'failure',
          message: '本次执行没有会话账本，无法读取历史',
          errorKind: 'history_unavailable',
        }
      }

      const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : ''
      const stepId = typeof args.step_id === 'string' ? args.step_id.trim() : ''
      const query = typeof args.query === 'string' ? args.query.trim() : ''

      if (!messageId && !stepId && !query) {
        return {
          status: 'failure',
          message: `需提供 message_id、step_id、query 之一${subagent ? '；读取子 agent 的历史同样需要其中一项，id 未知时用 query 检索' : ''}`,
        }
      }

      if (messageId) {
        const m = history.message(messageId)
        if (!m) {
          return {
            status: 'failure',
            message: `本会话中没有消息 ${messageId}`,
            errorKind: 'not_found',
          }
        }
        const message = `读取消息 ${messageId}（${m.role === 'user' ? '用户' : '助手'}）`
        return deliverReadable(ctx, {
          toolName: 'read_history',
          sourceType: 'history:message',
          whole: { message, data: { role: m.role, content: m.content } },
          body: m.content,
          partial: (head, note) => ({
            message: message + note,
            data: { role: m.role, content: head, truncated: true },
          }),
        })
      }

      if (stepId) {
        const st = history.step(stepId)
        if (!st) {
          return {
            status: 'failure',
            message: `本会话中没有执行记录 ${stepId}`,
            errorKind: 'not_found',
          }
        }
        if (st.texts?.length) {
          const reason = await replay(ctx, st.texts)
          if (reason) return { status: 'failure', message: reason }
        }
        const images = st.images ?? []
        const videos = st.videos ?? []
        const audios = st.audios ?? []
        const kinds = [
          images.length ? '图片' : '',
          videos.length ? '视频' : '',
          audios.length ? '音频' : '',
        ].filter(Boolean)
        const message = `读取执行记录 ${stepId}（${st.tool} · ${st.status}${kinds.length ? `，含${kinds.join('与')}` : ''}）`
        // 图片按宽高、附带文本块按声明的特征计数计入额度，与原结果相同（在 `outcomeTokens` 中计算）。
        const media = {
          ...(images.length ? { images } : {}),
          ...(videos.length ? { videos } : {}),
          ...(audios.length ? { audios } : {}),
          ...(st.texts?.length ? { texts: st.texts } : {}),
        }
        return deliverReadable(ctx, {
          toolName: 'read_history',
          sourceType: 'history:step',
          whole: {
            message,
            data: {
              tool: st.tool,
              status: st.status,
              args: st.args,
              outcome: st.outcome,
              ...media,
            },
          },
          // 超出额度时参数与结果按原文顺序拼接为一段续读内容，头部放入 content。
          body: `${st.args}\n${st.outcome}`,
          partial: (head, note) => ({
            message: message + note,
            data: { tool: st.tool, status: st.status, content: head, truncated: true, ...media },
          }),
        })
      }

      const hits = history.search(query, MAX_HITS)
      if (hits.length === 0) {
        return { status: 'success', message: `历史中没有「${query}」`, data: { hits: [] } }
      }
      const lines = hits.map(
        (h) => `[${h.kind === 'message' ? 'message' : 'action'}:${h.id}] ${excerpt(h.line, query)}`,
      )
      // 命中数达到上限时明确说明：模型据此判断是否缩小 query 的范围；
      // 不说明时该结果会被视为全部命中。
      const found = `命中 ${hits.length} 条${hits.length >= MAX_HITS ? '（已达上限，可能还有更多）' : ''}`
      // 超出额度时从末尾开始减少条数：命中可以用更窄的 query 重新搜索，因此不保存正文。
      const outcomeOf = (kept: number) => ({
        message: kept < lines.length ? `${found}，上下文剩余空间仅能容纳前 ${kept} 条` : found,
        data: { hits: lines.slice(0, kept) },
      })
      for (let kept = lines.length; kept > 1; kept--) {
        const outcome = outcomeOf(kept)
        if (chargeBatchBudget(ctx, outcomeTokens(outcome, ctx.density)).ok) {
          return { status: 'success', ...outcome }
        }
      }
      // 一条都无法容纳时仍返回第一条：报告失败的回合不产出结果，超出的部分由下一次发送前的压缩回收。
      const first = outcomeOf(1)
      if (!chargeBatchBudget(ctx, outcomeTokens(first, ctx.density)).ok) {
        recordBatchSpent(ctx, outcomeTokens(first, ctx.density))
      }
      return { status: 'success', ...first }
    },
  }
}
