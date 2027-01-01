/**
 * 派发一个子 agent。
 *
 * 子 agent 是本会话中的实体：首次派发按种类创建（角色 / 临时 / 外部 CLI），
 * 返回其 id；之后填写该 id 再次派发，即在其上下文中继续。三种种类均可续接。
 * 两个及以上子 agent 使用 `workflow`，本工具一次只派发一个，不并行。
 *
 * 派发后立即返回。本次调用只答复是否已派发，产出由派发通道在子 agent 完成后
 * 作为一条消息送入本会话。
 *
 * 失败通过返回值表达。无法派发（目标不存在、外部 CLI 未安装）时如实返回 failure 并附原因，
 * 不抛异常：注册表会把异常归并为一句「工具执行出错」，模型无法据此调整做法。
 */

import {
  DelegatePort,
  definePort,
  type SubagentHandoff,
  type SubagentHandoffFile,
  type SubagentSummary,
  TodoPort,
  type ToolContext,
  type ToolSpec,
} from '@qywork/agent/loop'
import { EFFORT_ORDER, isEffortLevel, parseSubagentTarget, SUBAGENT_KIND_LABEL } from '@qywork/core'
import { idArg } from './args.ts'

const STATUS_LABEL: Record<SubagentSummary['status'], string> = {
  running: '执行中',
  idle: '空闲',
  awaiting_user: '等待用户回复',
  failed: '上次未成功',
}

/**
 * 把模型填写的子 agent 引用解析为本会话子 agent 的 id：先按 id 精确匹配，再按名称精确匹配且唯一。
 * `subagent`、`stop_subagent`、`read_history` 共用此解析。
 *
 * 未找到或名称重复时，错误列出本会话全部子 agent 的名称、id 与状态。不要改为只报告「没有」：
 * id 较长，错一位即无法匹配，模型没有清单时只能继续推测 id。不做近似匹配，不替模型选择。
 */
export async function resolveSubagentRef(
  delegate: DelegatePort,
  ref: string,
): Promise<{ id: string; name: string } | { error: string }> {
  const all = await delegate.subagents()
  const byId = all.find((s) => s.id === ref)
  if (byId) return { id: byId.id, name: byId.name }
  const named = all.filter((s) => s.name === ref)
  if (named.length === 1) return { id: named[0]!.id, name: named[0]!.name }
  const listing = all.length
    ? `本会话的子 agent：${all.map((s) => `${s.name}（${s.id}，${STATUS_LABEL[s.status]}）`).join('；')}`
    : '本会话还没有子 agent'
  return {
    error: named.length
      ? `本会话有 ${named.length} 个名为「${ref}」的子 agent，请改用 id。${listing}`
      : `本会话中没有子 agent ${ref}。${listing}`,
  }
}

const MAX_HANDOFF_CONCLUSIONS = 20
const MAX_HANDOFF_FILES = 20

/**
 * 校验并整理 `handoff` 参数。只有显式声明 `mode: 'continuation'` 且至少包含一条结论或一个文件时才通过，
 * 避免未意图交接的调用或畸形结构进入派发通道。
 */
function parseHandoff(
  raw: unknown,
): { ok: true; handoff?: SubagentHandoff } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'handoff 必须是对象' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.mode !== 'continuation') {
    return {
      ok: false,
      error: 'handoff.mode 必须为 continuation；独立评审或非接续任务不得填写 handoff',
    }
  }
  let conclusions: string[] | undefined
  if (obj.conclusions !== undefined) {
    if (!Array.isArray(obj.conclusions)) {
      return { ok: false, error: 'handoff.conclusions 必须是字符串数组' }
    }
    if (obj.conclusions.length > MAX_HANDOFF_CONCLUSIONS) {
      return {
        ok: false,
        error: `handoff.conclusions 最多填写 ${MAX_HANDOFF_CONCLUSIONS} 条`,
      }
    }
    const items: string[] = []
    for (const item of obj.conclusions) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'handoff.conclusions 的每一项都必须是字符串' }
      }
      const trimmed = item.trim()
      if (trimmed) items.push(trimmed)
    }
    if (items.length) conclusions = items
  }
  let files: SubagentHandoffFile[] | undefined
  if (obj.files !== undefined) {
    if (!Array.isArray(obj.files)) {
      return { ok: false, error: 'handoff.files 必须是数组' }
    }
    if (obj.files.length > MAX_HANDOFF_FILES) {
      return {
        ok: false,
        error: `handoff.files 最多填写 ${MAX_HANDOFF_FILES} 个文件`,
      }
    }
    const entries: SubagentHandoffFile[] = []
    for (const entry of obj.files) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, error: 'handoff.files 的每一项都必须是对象' }
      }
      const rec = entry as Record<string, unknown>
      const path = typeof rec.path === 'string' ? rec.path.trim() : ''
      if (!path) {
        return { ok: false, error: 'handoff.files 的每一项都必须填写非空 path' }
      }
      const optionalText = (
        field: 'lines' | 'version' | 'summary',
      ): { ok: true; value?: string } | { ok: false; error: string } => {
        const val = rec[field]
        if (val === undefined || val === null) return { ok: true }
        if (typeof val !== 'string') {
          return { ok: false, error: `handoff.files.${field} 必须是字符串` }
        }
        const trimmed = val.trim()
        return trimmed ? { ok: true, value: trimmed } : { ok: true }
      }
      const lines = optionalText('lines')
      if (!lines.ok) return lines
      const version = optionalText('version')
      if (!version.ok) return version
      const summary = optionalText('summary')
      if (!summary.ok) return summary
      entries.push({
        path,
        ...(lines.value ? { lines: lines.value } : {}),
        ...(version.value ? { version: version.value } : {}),
        ...(summary.value ? { summary: summary.value } : {}),
      })
    }
    if (entries.length) files = entries
  }
  if (!conclusions?.length && !files?.length) {
    return { ok: false, error: 'handoff 至少需要提供一条结论或一个文件' }
  }
  return {
    ok: true,
    handoff: {
      mode: 'continuation',
      ...(conclusions ? { conclusions } : {}),
      ...(files ? { files } : {}),
    },
  }
}

/** 可分配模型的本轮只读清单，含显示名称、接口、型号与窗口。 */
export const AssignableModelsPort = definePort<string>('assignableModels')

export function deferredAssignment(brief: string): NonNullable<ToolSpec['deferred']> {
  return { brief, detail: (ctx) => ctx.port(AssignableModelsPort) ?? null }
}

export const subagentTool: ToolSpec = {
  name: 'subagent',
  deferred: deferredAssignment(
    '委派单项任务或向已有子 agent 发送压缩命令；多个任务用 workflow，点名模型时按可分配模型清单选取接口与型号',
  ),
  description:
    '控制已有内置子 agent 时，只填 subagent 和 command。compact 直接整理子会话上下文并等待执行结果，不发送对话；摘要可能产生费用。' +
    '把一项任务委派给一个子 agent。派发后立即返回，子 agent 完成后回执会作为一条消息送到本会话，不要为了等待回执反复调用。' +
    '目标由填写的字段决定：填 role 按角色新建，填 cli 派给外部 CLI，只填 name 新建临时子 agent，填 subagent 续接本会话已有的子 agent；' +
    '这几项只填写其中一项，新建时返回 subagentId。' +
    '之后向同一个子 agent 派发任务时将 subagent 填为该 id 或名称，子 agent 在自己的会话中继续，三种种类均可续接。' +
    '向正在执行的角色或临时子 agent 派发时，任务作为补充指令送入它正在执行的一轮，在它的下一步生效；' +
    '它结束前未读取的补充指令在回执中列出。外部 CLI 执行中再次派发返回「正在执行」，收到其回执后再派发。' +
    '一次只派发一个，两个及以上用 workflow。' +
    '子 agent 无法读取本会话的内容，背景需写入 task；仅当有意交由同模型内置子 agent 接续当前任务时，可用 handoff 显式交接已核实的结论以及当前工作区内的文件路径与版本（服务端会核对同模型、同工作区与磁盘版本；独立评审、其他模型与外部 CLI 禁止填写 handoff）。',
  parameters: {
    type: 'object',
    properties: {
      role: {
        type: 'string',
        description: '角色 id，运行上下文「角色」清单中的一项。填写即按该角色新建子 agent。',
      },
      name: {
        type: 'string',
        description:
          '子 agent 的名称。没有 role、cli、subagent 时按该名称新建临时子 agent；与 role / cli 同填时为新子 agent 的名称，' +
          '不填时使用角色名或 CLI 名；续接已有子 agent 时可选，填写后改为该名称。',
      },
      cli: {
        type: 'string',
        description: '外部 CLI 的 id，运行上下文清单中的一项。填写即派给该 CLI。',
      },
      subagent: {
        type: 'string',
        description:
          '本会话已有子 agent 的 id 或名称（上一次派发返回的 subagentId，或运行上下文「本会话的子 agent」清单中的 id 与名称）。' +
          '填写后在该子 agent 的上下文中继续，不再填 role、cli；本次任务与其现有名称不符时同时填写 name。',
      },
      command: {
        type: 'string',
        enum: ['compact'],
        description: '压缩指定的内置子会话。仅与 subagent 同用，不能与 task 或派发参数同用。',
      },
      task: {
        type: 'string',
        description: '交给子 agent 的任务。子 agent 无法读取本会话，因此背景需在此写完整。',
      },
      parentTodo: {
        type: 'string',
        description:
          '本次子任务产出归属的父待办，逐字复制当前清单中的 content。' +
          '当前有未完成待办时必填；返回后该条仍保持未完成，等待当前会话验收。',
      },
      provider: {
        type: 'string',
        description: '仅在填写 model 时填写：逐字使用可分配模型清单中同一行的 provider 参数。',
      },
      model: {
        type: 'string',
        description:
          '用户指定模型时填写：按名称在可分配模型清单中确定对应的一行，逐字使用该行的 model 参数，并同时填写对应 provider。' +
          '写在 task 正文中不生效，子 agent 不会自行切换模型。' +
          '不填时使用当前会话的模型（角色指定了模型时使用角色的模型）。只在新建时生效；外部 CLI 使用其自身的模型，填写会被拒绝。',
      },
      effort: {
        type: 'string',
        enum: [...EFFORT_ORDER],
        description:
          '用户指定思考强度时填写，写在 task 正文中不生效。只作用于本次派发，新建与续接均可填写。' +
          '不填时，子 agent 使用角色的模型时取角色设定的档位，否则取模型配置中该模型的档位。' +
          '所用模型不支持该档位时派发被拒绝并列出可选档位；外部 CLI 按其命令行参数传入，没有该参数的 CLI 拒绝。',
      },
      handoff: {
        type: 'object',
        description:
          '仅在有意将当前工作交由同模型内置子 agent 接续时填写：显式交接已核实的结论以及工作区内的文件路径与版本。' +
          '独立评审、审查、复核、其他模型与外部 CLI 禁止填写（传入会被拒绝）；不填时不共享父会话结论。' +
          '服务端会按当前工作区与磁盘哈希核对每个文件：版本变化或无法核实时要求子 agent 重读并作废对应文件要点；' +
          '即使版本未变，也不代表子 agent 已掌握文件全文。',
        properties: {
          mode: {
            type: 'string',
            enum: ['continuation'],
            description: '交接模式，固定填 continuation，表明本次为有意接续而非独立评审。',
          },
          conclusions: {
            type: 'array',
            items: { type: 'string' },
            description: '父会话已核实的简明结论与约束要点。',
          },
          files: {
            type: 'array',
            description: '交接给子 agent 的工作区文件位置与版本；不得填写工作区外路径或凭证文件。',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '当前工作区内的文件路径。' },
                lines: { type: 'string', description: '可选：关键行范围或区段说明（如 40-120）。' },
                version: {
                  type: 'string',
                  description:
                    '可选：预期内容 SHA-256（完整或不少于 8 位前缀，可带 sha256:）；省略时按父会话读取记录核对。',
                },
                summary: {
                  type: 'string',
                  description:
                    '可选：对该文件已核实的要点；文件版本变化或无法核实时不会传达给子 agent。',
                },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
        required: ['mode'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  verb: (a) => (a.command === 'compact' ? '压缩' : '派发'),
  category: 'collab',
  facet: '协作',
  summary: '派发子 agent 执行任务',
  targetExtractor: (a) =>
    typeof a.subagent === 'string' && a.subagent
      ? a.subagent
      : typeof a.name === 'string' && a.name
        ? a.name
        : typeof a.role === 'string' && a.role
          ? a.role
          : typeof a.cli === 'string'
            ? a.cli
            : null,
  // 子 agent 使用自己的工具集，权限在其会话中逐次裁决；
  // 外部 CLI 是本机上的另一个进程。两者都属于启动一项会改动本机的操作。
  permissionEffect: 'execute',
  // 一次只派发一个：同一轮内的多次调用串行执行。并行只能使用 workflow。
  parallelSafe: false,

  requires: [DelegatePort],
  async fn(args: Record<string, unknown>, ctx: ToolContext) {
    const delegate = ctx.port(DelegatePort)
    if (!delegate) {
      // 正常情况下不会执行到此处：没有派发通道时本工具不注册。
      return { status: 'failure' as const, message: '当前执行不支持子 agent' }
    }

    if (args.command != null) {
      const ref = idArg(args.subagent)
      if (
        args.command !== 'compact' ||
        !ref ||
        Object.entries(args).some(
          ([key, value]) => value != null && key !== 'command' && key !== 'subagent',
        )
      ) {
        return {
          status: 'failure',
          executed: false,
          errorKind: 'invalid_args',
          message: '压缩命令只接受 subagent 与 command: compact，不可同时派发任务。',
        }
      }
      const target = await resolveSubagentRef(delegate, ref)
      if ('error' in target) return { status: 'failure', executed: false, message: target.error }
      const receipt = await delegate.compact(target.id, ctx.signal)
      const data = { subagentId: target.id, name: target.name, command: 'compact', ...receipt }
      if (!receipt.ok) {
        return {
          status: 'failure',
          executed: !!receipt.runId,
          subject: target.name,
          message: receipt.message,
          data,
        }
      }
      return {
        status: 'success',
        subject: target.name,
        message: receipt.phase === 'done' ? '子会话上下文已压缩' : '子会话本次未执行压缩',
        data,
      }
    }

    const target = parseSubagentTarget(args)
    if (!target.ok) return { status: 'failure' as const, message: target.error }
    const task = typeof args.task === 'string' ? args.task.trim() : ''
    const parentTodo = typeof args.parentTodo === 'string' ? args.parentTodo.trim() : ''
    const provider = idArg(args.provider)
    const model = idArg(args.model)
    const effort = args.effort ?? undefined
    if (effort !== undefined && !isEffortLevel(effort)) {
      return {
        status: 'failure' as const,
        message: `effort 必须是 ${EFFORT_ORDER.join('、')} 之一`,
      }
    }
    if (!task) return { status: 'failure' as const, message: '需写明交给子 agent 的任务' }
    if (provider && !model) {
      return { status: 'failure' as const, message: '指定 provider 时必须同时指定 model' }
    }
    const parsedHandoff = parseHandoff(args.handoff)
    if (!parsedHandoff.ok) {
      return {
        status: 'failure' as const,
        executed: false,
        message: parsedHandoff.error,
        errorKind: 'invalid_args',
      }
    }

    /*
     * 子任务与父清单的归属在派发之前确定。返回之后再依靠自然语言推测归属
     * 会使验收对象发生偏移；但归属不等于验收，子 agent 返回 success 不能代替父会话标记完成。
     *
     * 只在存在未完成清单时要求归属：没有清单的短任务照常可以派发。内容必须唯一且逐字匹配，
     * 不接受模糊匹配，也不静默替模型选择一条。
     */
    const unfinished =
      ctx
        .port(TodoPort)
        ?.read()
        ?.filter((todo) => todo.status !== 'completed') ?? []
    // 校验失败时列出当前未完成的待办：模型据此逐字复制，不必另行读取清单。
    const listing = `当前未完成：${unfinished.map((todo) => `「${todo.content}」`).join('、')}`
    if (unfinished.length > 0 && !parentTodo) {
      return {
        status: 'failure' as const,
        message: `当前有未完成待办；请用 parentTodo 逐字绑定本次子任务成功后即可完成的待办。${listing}`,
        errorKind: 'invalid_plan',
      }
    }
    if (parentTodo) {
      const matches = unfinished.filter((todo) => todo.content === parentTodo)
      if (matches.length !== 1) {
        return {
          status: 'failure' as const,
          message:
            matches.length === 0
              ? `parentTodo 不在当前未完成清单中：${parentTodo}。${unfinished.length ? listing : '当前没有未完成待办'}`
              : `当前清单里有多条同名待办，无法确定归属：${parentTodo}`,
          errorKind: 'invalid_plan',
        }
      }
    }

    let dispatchTarget = target.target
    if ('subagent' in dispatchTarget) {
      const found = await resolveSubagentRef(delegate, dispatchTarget.subagent)
      if ('error' in found) return { status: 'failure' as const, message: found.error }
      dispatchTarget = { ...dispatchTarget, subagent: found.id }
    }
    const res = await delegate.dispatch({
      target: dispatchTarget,
      task,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(parsedHandoff.handoff ? { handoff: parsedHandoff.handoff } : {}),
      // 进度显示在本次调用的卡片上。无法取得卡片 id 时照常执行，只是没有运行期状态。
      runId: ctx.runId,
      ...(ctx.stepId ? { stepId: ctx.stepId } : {}),
    })
    // 种类取自派发结果：续接时参数中只有 id，无法判定派发的种类。
    const kindLabel = res.kind ? SUBAGENT_KIND_LABEL[res.kind] : '子 agent'
    const who = res.name ? `${kindLabel} ${res.name}` : kindLabel
    // 派发时的事实附在消息之后：续接未成功、角色已不存在。它是给模型的输入，不是产出。
    const note = res.note ? `；${res.note}` : ''
    if (!res.ok || !res.subagentId) {
      return {
        status: 'failure' as const,
        message: `${who} 无法派发：${res.error ?? '未说明原因'}${note}`,
      }
    }
    const head = res.injected
      ? `${who}（subagentId ${res.subagentId}）正在执行，本次任务已作为补充指令送入它正在执行的一轮，在它的下一步生效；回执在它结束后送达`
      : `已派出${who}（subagentId ${res.subagentId}），回执会作为一条消息送到本会话`
    return {
      status: 'success' as const,
      message: `${parentTodo ? `${head}；父待办 ${parentTodo} 仍未完成` : head}${note}`,
      data: {
        subagentId: res.subagentId,
        ...(res.kind ? { kind: res.kind } : {}),
        ...(res.name ? { name: res.name } : {}),
      },
    }
  },
}
