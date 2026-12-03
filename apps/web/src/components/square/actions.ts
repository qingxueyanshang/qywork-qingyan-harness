/**
 * 条目的操作，按类型一个处理器（新增类型时编译器要求在此补一项）。列表行与详情页调用同一张表。
 */

import type { SquareDetail, SquareKind, SquareMetaByKind } from '@qywork/core'
import { createSignal } from 'solid-js'
import { openFileInPanel } from '../../lib/store/files.ts'
import { askInChat, explainApiError } from '../../lib/store/index.ts'
import { installSquareItem, setSquareOpen } from '../../lib/store/square.ts'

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
   * 执行操作，返回结果的一句话；关闭弹窗的操作返回 null。
   * `detail` 取得条目详情：详情页传入已读取的详情，列表行在需要时读取。
   */
  run: (id: string, detail: () => Promise<SquareDetail>) => Promise<string | null>
}

/** 文字放入输入框后关闭弹窗：输入框在弹窗之下。 */
function toComposer(text: string): null {
  askInChat(text)
  setSquareOpen(false)
  return null
}

const install = (label: string, done?: string): SquareAction => ({
  label,
  busy: `${label}中…`,
  ...(done ? { done } : {}),
  run: async (id) => (await installSquareItem(id)).message,
})

export const ACTIONS: Record<SquareKind, SquareAction> = {
  work: {
    label: '使用提示词',
    busy: '使用提示词',
    when: (d) => Boolean((d.meta as SquareMetaByKind['work']).prompt),
    run: async (_id, detail) =>
      toComposer(((await detail()).meta as SquareMetaByKind['work']).prompt ?? ''),
  },
  canvas: {
    label: '导入',
    busy: '导入中…',
    run: async (id) => {
      const done = await installSquareItem(id)
      if (!done.canvas) return done.message
      openFileInPanel(done.canvas)
      setSquareOpen(false)
      return null
    },
  },
  plugin: install('安装', '已安装'),
  skill: install('安装', '已安装'),
  mcp: install('添加', '已添加'),
  pet: install('添加'),
  skin: install('应用'),
}

/** 一个条目上的操作：是否进行中，与最近一次的结果。 */
interface Operation {
  busy: boolean
  result: { ok: boolean; text: string } | null
}

/**
 * 各条目的操作，按条目 id。放在组件之外：切换类型、打开详情与返回列表都会重新挂载列表行与详情页，关闭弹窗则全部卸载，
 * 进行中的操作须在重新挂载的行与页上继续显示。
 */
const [operations, setOperations] = createSignal<Readonly<Record<string, Operation>>>({})

const putOperation = (id: string, op: Operation) => setOperations((all) => ({ ...all, [id]: op }))

/**
 * 弹窗打开时调用：清除已结束的操作，只保留进行中的。之后按本机服务重新标注的 `installed` 显示：
 * 保留上次打开期间的成功结果时，其间在设置页卸载的条目仍会显示为已安装。
 */
export function forgetFinishedActions(): void {
  setOperations((all) => Object.fromEntries(Object.entries(all).filter(([, op]) => op.busy)))
}

/**
 * 一个条目上的操作：进行状态、结果与按钮的文字。同一条目的列表行与详情页显示同一份状态。
 * `installed` 为本机服务标注的已安装状态；本次打开弹窗后操作成功的条目同样按已安装显示，不重新读取条目。
 */
export function createActionRunner(id: string, action: SquareAction, installed: () => boolean) {
  const op = () => operations()[id]
  const busy = () => op()?.busy === true
  const result = () => op()?.result ?? null
  const done = () => action.done !== undefined && (installed() || result()?.ok === true)
  const run = async (detail: () => Promise<SquareDetail>) => {
    putOperation(id, { busy: true, result: null })
    let outcome: Operation['result'] = null
    try {
      const text = await action.run(id, detail)
      if (text) outcome = { ok: true, text }
    } catch (e) {
      outcome = { ok: false, text: explainApiError(e, `${action.label}失败`) }
    }
    putOperation(id, { busy: false, result: outcome })
  }
  return {
    result,
    run,
    label: () => (done() ? action.done : busy() ? action.busy : action.label),
    disabled: () => busy() || done(),
  }
}
