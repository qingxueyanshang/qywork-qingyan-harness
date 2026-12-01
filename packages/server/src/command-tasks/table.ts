/**
 * 转入后台的命令，按会话记录。
 *
 * 服务进程级，与 `SubagentRegistry`、`CanvasService` 同级：`run_command` 在每轮新建的 Session 中执行，
 * 命令转入后台之后不再归属任何一轮，本表持有它的句柄直到命令结束、被停止或服务退出。
 *
 * 本表只回答两个问题：某会话有哪些后台命令、停止时结束哪个进程树。它不参与忙态判定
 * （`RunManager.isBusy`）：停止会话不结束后台命令，界面上的停止按钮因此不能因后台命令而出现。
 * 命令结束时的回执经由会话的投递入口（`submitMessage`）进入同一条跟进队列，不另建队列。
 * 命令结束（含被停止）时，转入后台之后的文件改动追加到发起它的 step（`appendStepFileChanges`），
 * 先于回执投递：回执发起的一轮读取变更清单时改动已在账本中。
 *
 * 句柄只在进程内，不写入磁盘：服务退出时 `stopAll` 结束全部命令，此时改动的追加不保证完成。服务进程被
 * 直接终止时（崩溃，或桌面外壳请求停止后超时）`stopAll` 不会执行，由 runner 在父进程退出后终止尚未退出的命令
 * （`runner.ts` 的 `leave`）。Linux（WSL2）与 Windows 实测；macOS 未实测。
 */

import {
  type AgentEvent,
  type BackgroundCommand,
  type ConversationId,
  type FileChange,
  type FollowUp,
  log,
  type StepId,
} from '@qywork/core'
import { appendStepFileChanges, type Store } from '@qywork/store'
import type { CommandPort } from '@qywork/tools'
import type { RunManager } from '../runs.ts'

/** 任务表中的一条：端口提供的句柄，以及收尾（移除、投递回执）完成时兑现的 `ended`，值为是否投递了回执。 */
type Task = Parameters<CommandPort['adopt']>[0] & { ended: Promise<boolean> }

/** 单次等待队列变化的上限。队列每次变化都会唤醒等待，到期只是重新检查一次。 */
const RECHECK_MS = 60_000

export class CommandTaskTable {
  /** 外层键是会话 id，内层键是任务编号。 */
  private readonly byConversation = new Map<ConversationId, Map<string, Task>>()
  /**
   * 已结束的任务的结束信号，键同上。模型可能在回执送达之前查询刚结束的任务，此时须答复「已结束」，
   * 不能答复「没有该任务」。只保留信号，不保留句柄与输出。
   */
  private readonly endedByConversation = new Map<ConversationId, Map<string, Promise<boolean>>>()
  /** 等待 `notify` 投递的唤醒函数，键是会话 id（`noticed`）。 */
  private readonly noticeWaiters = new Map<ConversationId, Set<() => void>>()

  constructor(
    /** 发布某会话的后台命令快照（`commands.changed`）与追加的文件改动（`file.changed`），按会话过滤下发。 */
    private readonly publish: (event: AgentEvent, conversationId: ConversationId) => void,
    /** 账本：命令结束时把转入后台之后的文件改动追加到发起它的 step。 */
    private readonly store: Store,
  ) {}

  /**
   * 登记一条转入后台的命令，返回任务编号。命令结束时先追加文件改动，再移除并投递回执；回执为 null
   * （被停止）时只移除。`settled` 拒绝时投递一条写明原因的回执：不投递时模型无从得知该命令已结束。
   */
  adopt(
    conversationId: ConversationId,
    task: Parameters<CommandPort['adopt']>[0],
    deliver: (followUp: FollowUp) => void,
  ): string {
    const id = `cmd_${crypto.randomUUID().slice(0, 8)}`
    const table = this.byConversation.get(conversationId) ?? new Map<string, Task>()
    const ended = task.settled
      .then(
        (end) => {
          this.record(conversationId, task.stepId, end.fileChanges)
          return end.receipt === null ? null : `[后台任务回执] 任务 ${id} 已结束：${end.receipt}`
        },
        (err: unknown) =>
          `[后台任务回执] 任务 ${id} 已结束，结果无法读取：${err instanceof Error ? err.message : String(err)}\n任务：${task.command}`,
      )
      .then((content) => {
        const finished =
          this.endedByConversation.get(conversationId) ?? new Map<string, Promise<boolean>>()
        finished.set(id, Promise.resolve(content !== null))
        this.endedByConversation.set(conversationId, finished)
        this.remove(conversationId, id)
        if (content !== null) {
          deliver({ id: `rc_${crypto.randomUUID()}`, content, steer: true, origin: 'command' })
        }
        return content !== null
      })
    // 收尾的回调在 `settled` 兑现之后异步执行，晚于以下登记。
    table.set(id, { ...task, ended })
    this.byConversation.set(conversationId, table)
    this.announce(conversationId)
    return id
  }

  /**
   * 为该会话中一条仍在运行的后台命令投递一条消息，见 `CommandPort.notify`；不在表中时不投递。
   * 投递之后唤醒该会话的 `noticed` 等待：`settleAfterRound` 据此以该消息执行下一轮，不等待命令结束。
   */
  notify(
    conversationId: ConversationId,
    id: string,
    text: string,
    deliver: (followUp: FollowUp) => void,
  ): void {
    const task = this.byConversation.get(conversationId)?.get(id)
    if (!task) return
    deliver({
      id: `rc_${crypto.randomUUID()}`,
      content: `[后台任务] 任务 ${id} 仍在运行：${text}\n任务：${task.command}`,
      steer: true,
      origin: 'command',
    })
    const waiters = this.noticeWaiters.get(conversationId)
    this.noticeWaiters.delete(conversationId)
    for (const wake of waiters ?? []) wake()
  }

  /** 该会话下一次 `notify` 投递时兑现；`signal` 中止时移除等待，不兑现。 */
  noticed(conversationId: ConversationId, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return
      const waiters = this.noticeWaiters.get(conversationId) ?? new Set<() => void>()
      waiters.add(resolve)
      this.noticeWaiters.set(conversationId, waiters)
      signal.addEventListener(
        'abort',
        () => {
          waiters.delete(resolve)
          if (waiters.size === 0 && this.noticeWaiters.get(conversationId) === waiters) {
            this.noticeWaiters.delete(conversationId)
          }
        },
        { once: true },
      )
    })
  }

  /** 该会话中一条后台命令的结束信号，见 `CommandPort.ended`；该会话从未登记该编号时为 null。 */
  ended(conversationId: ConversationId, id: string): Promise<boolean> | null {
    return (
      this.byConversation.get(conversationId)?.get(id)?.ended ??
      this.endedByConversation.get(conversationId)?.get(id) ??
      null
    )
  }

  /** 该会话仍有后台任务在运行的轮次，见 `CommandPort.heldRuns`。 */
  heldRunsOf(conversationId: ConversationId): string[] {
    return [
      ...new Set(
        [...(this.byConversation.get(conversationId)?.values() ?? [])].map((t) => t.runId),
      ),
    ]
  }

  /** 该会话正在后台运行的命令，按登记顺序。 */
  listOf(conversationId: ConversationId): BackgroundCommand[] {
    return [...(this.byConversation.get(conversationId) ?? new Map<string, Task>())].map(
      ([id, task]) => ({ id, command: task.command }),
    )
  }

  /**
   * 其中由前台等待转入后台的命令：启动时没有输入管道（`CommandPort.adopt` 的 `input` 为 null，端口契约规定只有以
   * background 启动的命令有输入管道）。这类命令预期自行结束，以 background 启动的服务与监听进程不在其中。
   */
  handedOffOf(conversationId: ConversationId): BackgroundCommand[] {
    return [...(this.byConversation.get(conversationId) ?? new Map<string, Task>())]
      .filter(([, task]) => task.input === null)
      .map(([id, task]) => ({ id, command: task.command }))
  }

  output(conversationId: ConversationId, id: string): ReturnType<CommandPort['output']> {
    const task = this.byConversation.get(conversationId)?.get(id)
    return task ? { command: task.command, ...task.output() } : null
  }

  /**
   * 结束该会话中一条后台命令的进程树，返回其命令文本；不在表中时返回 null。
   * 条目在命令退出后由 `adopt` 的收尾移除，不在此处删除：此刻进程可能尚未退出。
   */
  stop(conversationId: ConversationId, id: string): string | null {
    const task = this.byConversation.get(conversationId)?.get(id)
    if (!task) return null
    task.stop()
    return task.command
  }

  /** 向该会话中一条后台命令的标准输入写入，见 `CommandPort.write`。 */
  write(
    conversationId: ConversationId,
    id: string,
    text: string,
    end: boolean,
  ): ReturnType<CommandPort['write']> {
    const task = this.byConversation.get(conversationId)?.get(id)
    if (!task) return null
    if (!task.input) return 'no_input'
    if (!task.input.write(text)) return 'closed'
    if (end) task.input.end()
    return 'written'
  }

  /** 结束该会话的全部后台命令。被停止的命令不投递回执。 */
  stopOf(conversationId: ConversationId): void {
    for (const task of this.byConversation.get(conversationId)?.values() ?? []) task.stop()
  }

  /** 服务退出：结束全部后台命令。被停止的命令不投递回执。 */
  stopAll(): void {
    for (const table of this.byConversation.values()) {
      for (const task of table.values()) task.stop()
    }
  }

  /**
   * 追加文件改动并发布 `file.changed`，使文件视图与已打开的变更面板重新读取。
   * 写入失败只记入日志，回执照常投递：服务退出时（`stopAll`）账本可能已关闭。
   */
  private record(conversationId: ConversationId, stepId: string, changes: FileChange[]): void {
    if (changes.length === 0) return
    let recorded: ReturnType<typeof appendStepFileChanges>
    try {
      recorded = appendStepFileChanges(this.store, stepId as StepId, changes)
    } catch (err) {
      log.error(
        'commands',
        `后台命令的文件改动未能写入账本：${err instanceof Error ? err.message : String(err)}`,
        {
          conversationId,
          stepId,
        },
      )
      return
    }
    if (recorded?.changes.length) {
      this.publish(
        { type: 'file.changed', runId: recorded.runId, changes: recorded.changes },
        conversationId,
      )
    }
  }

  private remove(conversationId: ConversationId, id: string): void {
    const table = this.byConversation.get(conversationId)
    if (!table?.delete(id)) return
    if (table.size === 0) this.byConversation.delete(conversationId)
    this.announce(conversationId)
  }

  /** 每个变更点（登记、移除）各发布一次完整快照。 */
  private announce(conversationId: ConversationId): void {
    this.publish(
      { type: 'commands.changed', conversationId, commands: this.listOf(conversationId) },
      conversationId,
    )
  }
}

/**
 * 无人接收回执的会话（`qy exec` 与子 agent）一轮结束之后的后台命令处理。两者的回执只在本次执行内作为下一轮的消息执行，
 * 不发起顶层会话的一轮；执行结束之后没有人读取后台命令的输出与回执。
 *
 * 由前台等待转入后台的命令预期自行结束：等到其中一条结束（回执随之投递，`hasReceipts` 变为真），或其中一条长时间
 * 没有输出而投递了消息（`CommandTaskTable.notify`）之后返回空数组，调用方以回执或该消息执行下一轮，由模型决定继续等待或停止。
 * 不要省去后一个条件：命令不再因没有输出而被终止，阻塞于等待的命令永不结束，只等待结束时本次执行不再返回。
 * 不要改为直接停止：转入后台只交回控制权，不改变命令的结局，直接停止时超过等待上限的构建在本轮结束时被终止。
 * 没有这类命令时停止其余命令（以 background 启动的服务与监听进程），等它们结束后返回被停止的命令；停止之前自行结束的命令已投递回执，
 * 调用方照常以回执执行一轮，被停止的命令没有回执。`signal` 中止时立即返回空数组。
 */
export async function settleAfterRound(
  table: CommandTaskTable,
  conversationId: ConversationId,
  hasReceipts: () => boolean,
  signal: AbortSignal,
): Promise<BackgroundCommand[]> {
  const aborted = new Promise((resolve) =>
    signal.addEventListener('abort', resolve, { once: true }),
  )
  while (!hasReceipts() && !signal.aborted) {
    const finishing = table.handedOffOf(conversationId)
    if (finishing.length === 0) break
    const waiting = new AbortController()
    try {
      await Promise.race([
        ...finishing.map((c) => table.ended(conversationId, c.id)),
        table.noticed(conversationId, waiting.signal),
        aborted,
      ])
    } finally {
      waiting.abort()
    }
  }
  if (signal.aborted || hasReceipts()) return []
  const left = table.listOf(conversationId)
  if (left.length === 0) return []
  table.stopOf(conversationId)
  await Promise.all(left.map((c) => table.ended(conversationId, c.id)))
  return left
}

/**
 * 某会话的后台命令端口，交给该会话每一轮的 Session。端口按会话绑定，方法不带会话参数，
 * 其他会话的后台命令因此不可见。
 *
 * `steered` 与 `DelegatePort.awaitReceipt` 读取同一个信号来源：`RunManager` 的跟进队列与其变化通知。
 * 判据是用户发来的「调整方向」消息（`steer` 为真且没有 `origin`）：回执同样以 `steer` 入队，
 * 回执到达不结束等待。「排队」的消息不结束等待：它在本轮结束后才送达，不改变当前这一步。
 */
export function commandPortOf(
  table: CommandTaskTable,
  runs: Pick<RunManager, 'queueOf' | 'changed'>,
  conversationId: ConversationId,
  deliver: (followUp: FollowUp) => void,
): CommandPort {
  return {
    async steered(signal) {
      for (;;) {
        if (runs.queueOf(conversationId).some((f) => f.steer && !f.origin)) return
        await runs.changed(conversationId, RECHECK_MS, signal)
      }
    },
    adopt: (task) => table.adopt(conversationId, task, deliver),
    notify: (id, text) => table.notify(conversationId, id, text, deliver),
    list: () => table.listOf(conversationId),
    heldRuns: () => table.heldRunsOf(conversationId),
    output: (id) => table.output(conversationId, id),
    stop: (id) => table.stop(conversationId, id),
    write: (id, text, end) => table.write(conversationId, id, text, end),
    ended: (id) => table.ended(conversationId, id),
  }
}
