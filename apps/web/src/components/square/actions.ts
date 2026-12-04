/**
 * 条目的操作与安装进度状态，按类型一个处理器（新增类型时编译器要求在此补一项）。
 * 列表行、画廊卡、详情页与左栏底锚的传输任务共享同一份状态。
 *
 * 结果只显示在一处：创作广场打开时显示在发起操作的行内状态带或详情页状态带；
 * 操作结束时创作广场已关闭，才改用全局通知送达。
 */

import type { SquareDetail, SquareInstallStage, SquareKind, SquareMetaByKind } from '@qywork/core'
import { createSignal } from 'solid-js'
import { openFileInPanel } from '../../lib/store/files.ts'
import {
  askInChat,
  explainApiError,
  invalidateExtensions,
  openSettings,
} from '../../lib/store/index.ts'
import {
  formatBytes,
  installSquareItem,
  isSquareDialogOpen,
  pushSquareNotice,
  setSquareOpen,
  uninstallSquareItem,
} from '../../lib/store/square.ts'

export interface ActionOutcome {
  ok: boolean
  text: string
  tone: 'accent' | 'warning' | 'danger'
  actionLabel?: string
  onAction?: () => void
}

export interface SquareAction {
  label: string
  /** 操作进行中按钮显示的文字。 */
  busy: string
  /**
   * 已安装在本机时按钮改为「卸载」。只有安装后占用名称的类型（`isSquareNamedKind`）有此项：
   * 其余类型可重复安装，没有已安装状态。
   */
  uninstall?: true
  /** 需要详情才能判定的条件；带条件的操作只在详情页显示。 */
  when?: (d: SquareDetail) => boolean
  /**
   * 执行操作，返回带语义与后续动作的结果；关闭弹窗且无需保留行内结果时返回 null。
   */
  run: (
    id: string,
    detail: () => Promise<SquareDetail>,
    onProgress: (
      stage: SquareInstallStage,
      done: number,
      total: number,
      bytes: number,
      totalBytes: number,
    ) => void,
  ) => Promise<ActionOutcome | null>
}

/** 文字放入输入框后关闭弹窗：输入框在弹窗之下，填入的文字即是结果。 */
function toComposer(text: string): null {
  askInChat(text)
  setSquareOpen(false)
  return null
}

function makeInstall(
  label: string,
  opts?: {
    uninstall?: true
    tone?: 'accent' | 'warning'
    nextAction?: (res: {
      message: string
      canvas?: string
    }) => { label: string; run: () => void } | undefined
  },
): SquareAction {
  return {
    label,
    busy: `${label}中…`,
    ...(opts?.uninstall ? { uninstall: true as const } : {}),
    run: async (id, _detail, onProgress) => {
      let stage: SquareInstallStage = 'fetch'
      let done = 0
      let total = 0
      let bytes = 0
      let totalBytes = 0
      const res = await installSquareItem(id, {
        onEvent: (ev) => {
          if (ev.type === 'stage') {
            stage = ev.stage
            onProgress(stage, done, total, bytes, totalBytes)
          } else if (ev.type === 'progress') {
            done = ev.done
            total = ev.total
            bytes = ev.bytes
            totalBytes = ev.totalBytes
            onProgress(stage, done, total, bytes, totalBytes)
          }
        },
      })
      const next = opts?.nextAction?.(res)
      return {
        ok: true,
        text: res.message,
        tone: opts?.tone ?? 'accent',
        ...(next ? { actionLabel: next.label, onAction: next.run } : {}),
      }
    },
  }
}

export const ACTIONS: Record<SquareKind, SquareAction> = {
  work: {
    label: '使用提示词',
    busy: '使用提示词',
    when: (d) => Boolean((d.meta as SquareMetaByKind['work']).prompt),
    run: async (_id, detail) =>
      toComposer(((await detail()).meta as SquareMetaByKind['work']).prompt ?? ''),
  },
  canvas: makeInstall('导入', {
    nextAction: (res) =>
      res.canvas
        ? {
            label: '打开画布',
            run: () => {
              openFileInPanel(res.canvas!)
              setSquareOpen(false)
            },
          }
        : undefined,
  }),
  plugin: makeInstall('安装', { uninstall: true, tone: 'warning' }),
  skill: makeInstall('安装', { uninstall: true }),
  mcp: makeInstall('添加', {
    uninstall: true,
    nextAction: () => ({
      label: '前往配置',
      run: () => {
        setSquareOpen(false)
        openSettings('mcp')
      },
    }),
  }),
  pet: makeInstall('添加'),
  skin: makeInstall('应用'),
}

/** 一个条目上的操作：实时阶段、下载进度、结果以及是否已被打开的弹窗展示过。 */
export interface SquareOperation {
  id: string
  kind: SquareKind
  title: string
  busy: boolean
  /** 进行中的是安装还是卸载，决定按钮与左栏任务卡的文字。 */
  mode: 'install' | 'uninstall'
  stage: SquareInstallStage | null
  done: number
  total: number
  bytes: number
  totalBytes: number
  result: ActionOutcome | null
  /** 操作完成后本机是否已有该项；未完成过安装或卸载时不给出，以条目读取时的标注为准。 */
  installed?: boolean
  seen: boolean
}

/**
 * 各条目的操作，按条目 id。放在组件之外：切换类型、打开详情与关闭弹窗期间持续保留，
 * 关窗期间完成的结果经全局通知送达。
 */
const [operations, setOperations] = createSignal<Readonly<Record<string, SquareOperation>>>({})

const putOperation = (id: string, op: SquareOperation) =>
  setOperations((all) => ({ ...all, [id]: op }))

export function activeOperations(): SquareOperation[] {
  return Object.values(operations()).filter((op) => op.busy)
}

export function operationOf(id: string): SquareOperation | undefined {
  return operations()[id]
}

export function operationPercent(op: SquareOperation): number {
  if (op.stage === 'verify' || op.stage === 'apply') return 100
  if (op.totalBytes > 0) return Math.min(100, Math.round((op.bytes / op.totalBytes) * 100))
  if (op.total > 0) return Math.min(100, Math.round((op.done / op.total) * 100))
  return 0
}

export function operationProgressLabel(op: SquareOperation): string {
  if (op.mode === 'uninstall') return '正在卸载…'
  switch (op.stage) {
    case 'fetch':
      return '正在获取条目信息…'
    case 'download': {
      if (op.totalBytes > 0) {
        return `下载文件 ${op.done}/${op.total} · ${formatBytes(op.bytes)} / ${formatBytes(op.totalBytes)}`
      }
      if (op.total > 0) return `下载文件 ${op.done}/${op.total}…`
      return '正在下载文件…'
    }
    case 'verify':
      return '正在校验文件 SHA-256…'
    case 'apply':
      return '正在写入本机配置…'
    default:
      return '正在处理…'
  }
}

/**
 * 弹窗打开时调用：清除此前在弹窗打开期间已被看过的已结束操作，保留进行中的操作以及
 * 关窗期间刚结束尚未查看的结果（并标记为已查看）。已结束操作的安装状态一并清除，
 * 之后以本机服务读取到的标注为准。
 */
export function forgetFinishedActions(): void {
  setOperations((all) => {
    const next: Record<string, SquareOperation> = {}
    for (const [id, op] of Object.entries(all)) {
      if (op.busy) {
        next[id] = op
      } else if (!op.seen) {
        next[id] = { ...op, seen: true }
      }
    }
    return next
  })
}

/** 清空全部操作记录，供测试隔离。 */
export function resetSquareActions(): void {
  setOperations({})
}

/** 创作广场已关闭时把结果送到全局通知；打开时结果已在行内显示，不再重复。 */
function noticeIfHidden(kind: SquareKind, title: string, label: string, outcome: ActionOutcome) {
  if (isSquareDialogOpen()) return
  if (outcome.ok) {
    pushSquareNotice({
      tone: outcome.tone,
      title: kind === 'plugin' ? `插件「${title}」：${outcome.text}` : outcome.text,
      ...(outcome.actionLabel && outcome.onAction
        ? { actionLabel: outcome.actionLabel, onAction: outcome.onAction }
        : {}),
    })
  } else {
    pushSquareNotice({ tone: 'danger', title: `${label}「${title}」失败`, detail: outcome.text })
  }
}

/**
 * 一个条目上的操作：进行状态、进度、结果与按钮文字。同一条目的列表行、画廊卡与详情页共享同一份状态。
 * 已安装的插件、技能与 MCP 按钮为「卸载」（`canUninstall`），由调用方确认后调用 `uninstall`。
 */
export function createActionRunner(
  id: string,
  kind: SquareKind,
  title: string,
  action: SquareAction,
  installed: () => boolean,
) {
  const op = () => operations()[id]
  const busy = () => op()?.busy === true
  const result = () => op()?.result ?? null
  const isInstalled = () => op()?.installed ?? installed()
  const canUninstall = () => action.uninstall === true && isInstalled()

  const begin = (mode: SquareOperation['mode']) =>
    putOperation(id, {
      id,
      kind,
      title,
      busy: true,
      mode,
      stage: mode === 'install' ? 'fetch' : null,
      done: 0,
      total: 0,
      bytes: 0,
      totalBytes: 0,
      result: null,
      ...(op()?.installed !== undefined ? { installed: op()!.installed } : {}),
      seen: false,
    })

  const finish = (
    mode: SquareOperation['mode'],
    outcome: ActionOutcome | null,
    installedAfter: boolean | undefined,
  ) => {
    putOperation(id, {
      id,
      kind,
      title,
      busy: false,
      mode,
      stage: null,
      done: 0,
      total: 0,
      bytes: 0,
      totalBytes: 0,
      result: outcome,
      ...(installedAfter !== undefined ? { installed: installedAfter } : {}),
      seen: isSquareDialogOpen(),
    })
    if (outcome) noticeIfHidden(kind, title, mode === 'install' ? action.label : '卸载', outcome)
  }

  const run = async (detail: () => Promise<SquareDetail>) => {
    begin('install')
    let outcome: ActionOutcome | null = null
    try {
      outcome = await action.run(id, detail, (stage, count, total, bytes, totalBytes) => {
        const cur = operations()[id]
        if (!cur?.busy) return
        putOperation(id, { ...cur, stage, done: count, total, bytes, totalBytes })
      })
    } catch (e) {
      outcome = { ok: false, tone: 'danger', text: explainApiError(e, `${action.label}失败`) }
    }
    finish('install', outcome, action.uninstall && outcome?.ok ? true : op()?.installed)
    // 插件、技能与 MCP 的变更使设置页的列表重新读取。
    if (action.uninstall && outcome?.ok) invalidateExtensions()
  }

  const uninstall = async () => {
    begin('uninstall')
    let outcome: ActionOutcome
    try {
      const res = await uninstallSquareItem(id)
      outcome = { ok: true, text: res.message, tone: kind === 'plugin' ? 'warning' : 'accent' }
    } catch (e) {
      outcome = { ok: false, tone: 'danger', text: explainApiError(e, '卸载失败') }
    }
    finish('uninstall', outcome, outcome.ok ? false : op()?.installed)
    if (outcome.ok) invalidateExtensions()
  }

  return {
    op,
    busy,
    result,
    run,
    uninstall,
    canUninstall,
    progressLabel: () => (op() ? operationProgressLabel(op()!) : ''),
    percent: () => (op() ? operationPercent(op()!) : 0),
    label: () => {
      if (busy()) return op()?.mode === 'uninstall' ? '卸载中…' : action.busy
      return canUninstall() ? '卸载' : action.label
    },
    disabled: busy,
  }
}

export type ActionRunner = ReturnType<typeof createActionRunner>
