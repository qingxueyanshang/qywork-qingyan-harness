/**
 * 准备阶段：解析本轮的模型与规格，冻结非对话上下文（扩展工具、技能、记忆、项目说明文件、待办、运行环境）。
 * 在写入 run 行之前完成，抛出时不留下任何记录。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DelegatePort, softLimit } from '@qywork/agent'
import { buildAdapter } from '@qywork/ai'
import type { ConversationId, WorkflowProjection } from '@qywork/core'
import { deviceFeatures, foldWorkflow } from '@qywork/core'
import {
  createConversation,
  getConversation,
  getWorkspace,
  latestTodos,
  listWorkflowRecords,
  type Store,
  setConversationModel,
  workflowIdsOf,
} from '@qywork/store'
import {
  CloudSkillPort,
  conversationTempDir,
  displayPath,
  isCloudSkillDir,
  LockedSkillsPort,
  listScopedEntries,
  OfficePort,
  scanSkills,
  scopeRoots,
  treeFs,
} from '@qywork/tools'
import {
  compactPercentFor,
  type ModelRef,
  modelLabel,
  modelSpecOf,
  NO_MODEL_MESSAGE,
  profileOf,
  type QyConfig,
  resolveModel,
} from '../../config.ts'
import { contextPanel, envelopeFromRegistry } from '../../context-panel.ts'
import { describeEnvironment, ensureWorkspacePython } from '../../environment.ts'
import { findPython, OfficeStatusPort } from '../../office.ts'
import { type AssignableModel, assignmentCatalog, buildTailNotes } from '../../prompt.ts'
import { loadExtensionTools } from '../extension-tools.ts'
import { executionMode } from '../permission.ts'
import type { AskOptions, SessionState } from '../types.ts'
import { videoReaderFor } from '../video-reader.ts'
import { type KnownContext, registeredMediaCatalog } from './known-context.ts'
import type { TurnPlan } from './state.ts'

/** 只从本轮配置中提取可分配的型号；端点、凭证与已下架的旧编号不属于模型清单。 */
function assignableModels(config: QyConfig, current: ModelRef): AssignableModel[] {
  return Object.entries(config.providers).flatMap(([provider, stored]) =>
    Object.entries(stored.models)
      .filter(([, m]) => !m.delisted)
      .map(([model]) => {
        const ref = { provider, model }
        const contextWindow = modelSpecOf(config, ref)?.contextWindow
        return {
          ...ref,
          label: modelLabel(config, ref),
          current: current.provider === provider && current.model === model,
          ...(contextWindow ? { contextWindow } : {}),
        }
      }),
  )
}

export async function prepareTurn(
  session: SessionState,
  existing: ConversationId | undefined,
  options: AskOptions | undefined,
): Promise<TurnPlan> {
  const { store, config } = session.opts
  // 必须在下方的准备步骤之前取值：写入 run 之前的扩展装配与目录扫描同样是用户的等待时间。
  const startedAt = options?.startedAt ?? Date.now()

  // 模型优先级：本轮显式指定 > 会话当前模型 > 配置默认。
  // 会话是权威：config 只在会话尚无模型时作为回退，否则用户在界面上切换模型后，
  // 下一轮又会被配置文件中的默认值静默覆盖。使用 `||` 而不是 `??`：未配置模型的会话
  // provider/model 存储为空串，空串须视为未设置并继续回退。
  const prior = existing ? getConversation(store, existing) : undefined
  const features = deviceFeatures(process.platform)
  let treeName: string | undefined
  if (treeFs.owns(session.opts.workspaceRoot)) {
    const project = getWorkspace(store, session.workspaceId as never, 'listed')
    if (!project || (await treeFs.stat(project.rootPath).catch(() => null))?.kind !== 'dir') {
      throw new Error('授权文件夹不可用，请在执行设备上重新选择')
    }
    treeName = project.name
  }
  const model = options?.model || prior?.model || config.active?.model
  // 三处均无法取得模型表示用户尚未配置模型：在启动 run 之前于此处拒绝，不创建会话、不发送请求。
  // 服务端已在 `run-control` 中预先拦截并返回结构化的 `no_model`；此处是 CLI 与直接调用的后备处理。
  if (!model) throw new Error(NO_MODEL_MESSAGE)

  /*
   * 会话记录了接口名时按记录的接口与模型发送，不再按模型 id 反查：两个接口配置同一
   * 模型 id 时反查结果取决于枚举顺序，出错时端点、key 与价目表都会改变，且不会报错。
   * 单轮显式 `--model` 与没有记录接口的会话按 `resolveModel` 的裸模型名规则解析：默认接口配置了该模型时取默认接口。
   */
  const target: string | ModelRef =
    !options?.model && prior?.provider ? { provider: prior.provider, model } : model
  // 思考强度：派发子 agent 时传入的档位优先，否则取配置中「接口 × 模型」对应的条目。
  // 不保存会话级的第二份，也不共用一个全局值：档位集合因模型而异（见 `StoredModel.effort`），
  // 套用全局值必然不匹配。
  const resolvedTarget = resolveModel(config, target)
  const effort = options?.effort ?? resolvedTarget?.effort
  /*
   * 本轮的规格只在此处解析一次：工具上下文、摘要与记账都使用这一份。各自重新解析时，
   * 轮次进行中保存配置会使它们取得不同的规格，接口被删除时记账步骤抛出异常。
   * 在创建会话之前解析：无法解析、已下架或缺少 key 时抛出，不留下空会话。
   */
  const profile = profileOf(config, target)
  const adapter = buildAdapter({
    ...profile,
    ...videoReaderFor(
      session.ports.get(OfficePort),
      session.opts.workspaceRoot,
      config,
      session.opts.signal,
    ),
  })
  // `profileOf` 在无法解析时已抛出，此处的接口必然存在。
  const ref = { provider: resolvedTarget?.provider ?? '', model }

  const conversationId =
    existing ??
    createConversation(store, {
      workspaceId: session.workspaceId as never,
      // 新会话记录本轮解析出的接口：`--model` 指定的模型不在默认接口下时，记录默认接口会使下一轮把它发往默认接口。
      ...ref,
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.sourceRef ? { sourceRef: options.sourceRef } : {}),
      ...(options?.parentConversationId
        ? { parentConversationId: options.parentConversationId }
        : { mode: features.fullAccess ? (config.mode ?? 'auto') : 'auto' }),
    }).id
  /*
   * 创建时没有默认模型的会话没有记录接口与模型，本轮按默认模型发送。写回本轮的接口与模型：上下文面板与手动压缩
   * 只读取会话行，不写回时两者对一个能正常对话的会话报告未选择模型。本轮显式指定的模型只作用于本轮，不写回。
   */
  if (prior && !prior.provider && !options?.model) setConversationModel(store, conversationId, ref)

  const conversation = getConversation(store, conversationId)

  /*
   * 冻结本 run 的非对话上下文。
   *
   * 这一步必须在写入 run 之前完成：扩展工具、技能、记忆与待办只读取一次，随后与 run
   * 同行写入数据库。loop 内任何一次 provider 请求都不再临时重新计算，重启也从同一份快照
   * 重建，因此上下文字节不会随执行波次变化。
   */
  /*
   * 自动压缩比例在此解析一次，一轮之内不变：触发判定、压缩、请求行的触发线与写给模型的百分比都取这一个值。
   * 配置不合法时在写入轮次之前抛出配置错误，不改用缺省值。
   */
  const compactPercent = compactPercentFor(config, adapter.spec)
  if (!session.extensions) {
    await loadExtensionTools(session, adapter.spec.density)
  }
  const roots = scopeRoots(session.opts.workspaceRoot)
  // 内置技能只在装配方提供云端技能端口时列入（本轮经云端接口发送）；经其他接口发送时只列出名称，标明本轮不可用。
  const cloudSkills = session.ports.get(CloudSkillPort)?.packages ?? []
  const lockedSkills = session.ports.get(LockedSkillsPort)?.packages ?? []
  const skills = await scanSkills(roots, cloudSkills).catch(() => [])
  // 只读目录只含本机路径：内置技能的目录是虚拟路径，由读取工具按云端技能路径识别。
  session.skillDirs = skills.filter((s) => !isCloudSkillDir(s.dir)).map((s) => s.dir)
  const memories = await listScopedEntries(roots).catch(() => [])
  const projectInstructions = session.registry.has('read_file')
    ? await projectInstructionFiles(session.opts.workspaceRoot)
    : []
  const assignmentTools = ['subagent', 'workflow', 'define_role'].filter((name) =>
    session.registry.has(name),
  )
  const canAssignModels = assignmentTools.length > 0
  const assignment = canAssignModels
    ? assignmentCatalog(
        assignableModels(config, ref),
        assignmentTools.filter(
          (name) => session.registry.has('load_tool') && session.registry.get(name)?.deferred,
        ),
      )
    : undefined
  const media = registeredMediaCatalog(session)
  // 角色、外部 CLI、本会话已有的子 agent：模型据此按 id 引用，不推测名称。
  // 所用模型按名称写出（`modelLabel`）：云端型号的 id 是编号，只写 id 时无法判断是哪一个模型。
  const delegate = canAssignModels ? session.ports.get(DelegatePort) : undefined
  const team = await delegate?.targets()
  const subagents = await delegate?.subagents()
  const delegateFacts =
    team && subagents
      ? {
          team: {
            ...team,
            roles: team.roles.map((role) =>
              role.provider && role.model
                ? {
                    ...role,
                    label: modelLabel(config, { provider: role.provider, model: role.model }),
                  }
                : role,
            ),
          },
          subagents: subagents.map((item) => ({ ...item, label: modelLabel(config, item) })),
        }
      : {}
  // 运行环境随快照冻结。auto 模式下工作区 Python 环境在此确保存在，命令中的 python 与 pip 指向它
  // （tools `commandEnv`）；完全访问模式不创建，装入全局还是工作区由模型选择。
  const mode = executionMode(store, conversationId)
  // 跟进消息注入时与本轮快照比较，见 changedContext。
  const known: KnownContext = { mediaVersion: media?.version, operator: options?.operator, mode }
  const shell = features.shell && session.registry.has('run_command')
  const python = shell ? findPython(config) : null
  const venvError =
    python && mode === 'auto'
      ? await ensureWorkspacePython(session.opts.workspaceRoot, python)
      : null
  const environment = shell
    ? await describeEnvironment(
        session.opts.workspaceRoot,
        python,
        venvError,
        mode,
        features.office ? session.ports.get(OfficeStatusPort)?.status() : undefined,
      )
    : ''
  // 本轮开始时的上下文占用：与面板、运行中读数和压缩触发同一口径，不另行估算。
  const context = await contextPanel(
    store,
    conversationId,
    {
      id: adapter.spec.id,
      contextWindow: adapter.spec.contextWindow,
      providerName: resolvedTarget?.provider ?? '',
      providerKind: adapter.kind,
    },
    compactPercent,
    () =>
      envelopeFromRegistry(
        session.registry,
        adapter,
        resolvedTarget?.provider ?? '',
        session.opts.extraSystem,
      ),
  )
  const contextSnapshot = buildTailNotes({
    workspaceRoot: session.opts.workspaceRoot,
    operator: known.operator,
    tools: session.registry,
    ...(treeName !== undefined ? { treeName } : {}),
    environment,
    // 触发线按本轮的比例计算，不取面板的值：面板显示的是上一轮请求行的触发线，设置修改后两者不同。
    context: {
      used: context.total,
      window: context.limit,
      compactAt: softLimit({
        contextWindow: adapter.spec.contextWindow,
        compactPercent,
      }),
    },
    ...(shell
      ? {
          tempDir: displayPath(
            session.opts.workspaceRoot,
            conversationTempDir(session.opts.workspaceRoot, conversationId),
          ),
        }
      : {}),
    platform: process.platform,
    mode,
    ...(projectInstructions.length ? { projectInstructions } : {}),
    skills,
    ...(lockedSkills.length
      ? { lockedSkills: lockedSkills.map(({ name, description }) => ({ name, description })) }
      : {}),
    memories,
    ...(assignment ? { assignmentNote: assignment.note } : {}),
    ...delegateFacts,
    ...(media ? { mediaNote: media.note } : {}),
    pendingMcp: session.extensions?.mcpConfig.pending ?? [],
    todos: latestTodos(store, conversationId),
    // 未执行完毕的任务图随快照一并冻结。没有派发通道时不存在任务图，无需查询。
    ...(canAssignModels ? { workflows: unfinishedWorkflows(store, conversationId) } : {}),
  })
  return {
    startedAt,
    model,
    conversationId,
    conversation,
    target,
    resolvedTarget,
    effort,
    profile,
    adapter,
    compactPercent,
    known,
    assignmentTable: assignment?.detail,
    contextSnapshot,
  }
}

/**
 * 本会话中尚未完成的任务图。
 *
 * 折叠失败的任务图（首次派发的参数已不合法）整条跳过：该任务图无法继续执行，
 * 将错误信息写入运行上下文只会使模型尝试修复一份它无法读取的记录。
 */
function unfinishedWorkflows(store: Store, conversationId: ConversationId): WorkflowProjection[] {
  const records = listWorkflowRecords(store, conversationId)
  const out: WorkflowProjection[] = []
  for (const workflowId of workflowIdsOf(records)) {
    const folded = foldWorkflow(records, workflowId)
    if (folded.ok && folded.projection.phase !== 'completed') out.push(folded.projection)
  }
  return out
}

/** 仓库写给编码 agent 的说明文件，按此顺序列出。 */
const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const

/** 工作区根目录中存在的项目说明文件与行数。只读取根目录：子目录中的同名文件属于各自的模块，由模型按需查找。 */
export async function projectInstructionFiles(
  workspaceRoot: string,
): Promise<{ file: string; lines: number }[]> {
  const found: { file: string; lines: number }[] = []
  for (const file of PROJECT_INSTRUCTION_FILES) {
    const path = join(workspaceRoot, file)
    const bytes = await (treeFs.owns(workspaceRoot) ? treeFs.read(path) : readFile(path)).catch(
      () => null,
    )
    const text = bytes?.toString('utf8') ?? null
    if (text === null) continue
    // 末尾的换行不另计一行。
    const lines = text === '' ? 0 : text.replace(/\r?\n$/, '').split('\n').length
    found.push({ file, lines })
  }
  return found
}
