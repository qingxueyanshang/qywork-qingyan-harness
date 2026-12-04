/**
 * 条目的操作与安装进度状态，按类型一个处理器（新增类型时编译器要求在此补一项）。
 * 列表行、画廊卡、详情页与左栏底锚的传输任务共享同一份状态。
 */

import type { SquareDetail, SquareInstallStage, SquareKind, SquareMetaByKind } from '@qywork/core'
import { createSignal } from 'solid-js'
import { openFileInPanel } from '../../lib/store/files.ts'
import { askInChat, explainApiError, openSettings } from '../../lib/store/index.ts'
import {
  formatBytes,
  installSquareItem,
  isSquareDialogOpen,
  pushSquareNotice,
  setSquareOpen,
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
   * 条目已安装在本机时按钮显示的文字，按钮随之不可点击。只有安装后占用名称的类型（`isSquareNamedKind`）有此项：
   * 其余类型可重复安装。
   */
  done?: string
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

/** 文字放入输入框后关闭弹窗：输入框在弹窗之下。 */
function toComposer(text: string): null {
  askInChat(text)
  setSquareOpen(false)
  pushSquareNotice({ tone: 'accent', title: '已将提示词填入输入框' })
  return null
}

function makeInstall(
  label: string,
  opts?: {
    done?: string
    tone?: 'accent' | 'warning'
    noticeTitle?: (title: string) => string
    nextAction?: (res: {
      message: string
      canvas?: string
    }) => { label: string; run: () => void } | undefined
  },
): SquareAction {
  return {
    label,
    busy: `${label}中…`,
    ...(opts?.done ? { done: opts.done } : {}),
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
      const tone = opts?.tone ?? 'accent'
      return {
        ok: true,
        text: res.message,
        tone,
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
  plugin: makeInstall('安装', {
    done: '已安装',
    tone: 'warning',
  }),
  skill: makeInstall('安装', {
    done: '已安装',
  }),
  mcp: makeInstall('添加', {
    done: '已添加',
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
  stage: SquareInstallStage | null
  done: number
  total: number
  bytes: number
  totalBytes: number
  result: ActionOutcome | null
  seen: boolean
}

/**
 * 各条目的操作，按条目 id。放在组件之外：切换类型、打开详情与关闭弹窗期间持续保留，
 * 后台完成后通过全局通知送达结果。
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
 * 关窗期间刚结束尚未查看的结果（并标记为已查看，下次打开时按本机服务最新状态刷新）。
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

/**
 * 一个条目上的操作：进行状态、进度、结果与按钮文字。同一条目的列表行、画廊卡与详情页共享同一份状态。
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
  const done = () => action.done !== undefined && (installed() || result()?.ok === true)
  const run = async (detail: () => Promise<SquareDetail>) => {
    putOperation(id, {
      id,
      kind,
      title,
      busy: true,
      stage: 'fetch',
      done: 0,
      total: 0,
      bytes: 0,
      totalBytes: 0,
      result: null,
      seen: false,
    })
    let outcome: ActionOutcome | null = null
    try {
      outcome = await action.run(id, detail, (stage, count, total, bytes, totalBytes) => {
        const cur = operations()[id]
        if (!cur?.busy) return
        putOperation(id, { ...cur, stage, done: count, total, bytes, totalBytes })
      })
    } catch (e) {
      outcome = {
        ok: false,
        tone: 'danger',
        text: explainApiError(e, `${action.label}失败`),
      }
    }
    const visible = isSquareDialogOpen()
    putOperation(id, {
      id,
      kind,
      title,
      busy: false,
      stage: null,
      done: 0,
      total: 0,
      bytes: 0,
      totalBytes: 0,
      result: outcome,
      seen: visible,
    })
    if (outcome) {
      if (outcome.ok) {
        pushSquareNotice({
          tone: outcome.tone,
          title: kind === 'plugin' ? `插件「${title}」已安装，重启后生效` : outcome.text,
          ...(kind === 'plugin' ? { detail: outcome.text } : {}),
          ...(outcome.actionLabel && outcome.onAction
            ? { actionLabel: outcome.actionLabel, onAction: outcome.onAction }
            : {}),
        })
      } else if (!visible) {
        pushSquareNotice({
          tone: 'danger',
          title: `${action.label}「${title}」失败`,
          detail: outcome.text,
        })
      }
    }
  }
  return {
    op,
    busy,
    result,
    run,
    progressLabel: () => (op() ? operationProgressLabel(op()!) : ''),
    percent: () => (op() ? operationPercent(op()!) : 0),
    label: () => (done() ? action.done : busy() ? action.busy : action.label),
    disabled: () => busy() || done(),
  }
}
