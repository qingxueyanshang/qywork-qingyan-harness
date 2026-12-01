import { definePort } from '@qywork/agent'
import type { FileChange } from '@qywork/core'

/**
 * 后台任务端口：`run_command` 结束等待而命令仍在运行时，或可转入后台的工具（`shell/detach.ts`）在执行期间
 * 收到用户的「调整方向」消息时，这次执行交给装配方的进程级任务表持有。
 *
 * 任务表跨越多轮存在，回执经由会话的投递入口送达，二者都在 server，因此实现由 server 注入。
 * 端口按会话绑定，方法不带会话参数：其他会话的后台命令在此不可见。顶层会话、成员会话与命令行执行（`qy exec`）
 * 都注入：顶层会话的回执发起该会话的一轮，成员会话与命令行执行的回执在本次执行内作为下一轮的消息执行（`settleAfterRound`）。
 *
 * 任务的启动、等待与收尾只在发起它的工具中执行，任务表只持有转入后台之后的句柄：
 * 任务结束时先把转入后台之后的文件改动追加到 `stepId` 的 `outcome.fileChanges`，再投递回执；
 * 被停止的任务同样追加改动，不投递回执。
 *
 * 未注入时 `run_command` 没有 `background` 与 `wait_seconds` 参数，前台等待只在命令退出时结束，`background_command` 不注册。
 */
export interface CommandPort {
  /**
   * 本会话的投递队列中出现用户发来的「调整方向」消息（`FollowUp.steer` 为真且没有 `origin`）后兑现；
   * 已存在时立即兑现。「排队」的消息不使它兑现。`signal` 中止时以中止原因拒绝。信号来源与 `DelegatePort.awaitReceipt` 相同。
   */
  steered(signal: AbortSignal): Promise<void>
  /** 登记一条转入后台的任务，返回任务编号。登记之后本轮停止不再影响该任务。 */
  adopt(task: {
    /** 任务说明：命令原文，或工具写明的说明（如「运行生成卡「封面」」）。显示在任务列表、回执与工具行中。 */
    command: string
    /** 发起该任务的工具调用的 step。转入后台之后的文件改动归属它。 */
    stepId: string
    /** 发起该任务的轮次。该轮的 Office 目录在任务结束之前保留（`heldRuns`）。 */
    runId: string
    output(): CommandOutput
    /**
     * 标准输入。只有以 `background: true` 启动的命令才有；由前台转入后台的命令启动时没有输入管道，为 null。
     * `write` 在输入已关闭时返回 false，`end` 关闭输入。
     */
    input: { write(text: string): boolean; end(): void } | null
    /** 结束命令的进程树。之后 `settled` 兑现，`receipt` 为 null。 */
    stop(): void
    /**
     * 命令结束时兑现。`receipt` 是回执正文，被停止时为 null；`fileChanges` 是转入后台之后观察到的文件改动，
     * 两种结束方式都有。
     */
    settled: Promise<{ receipt: string | null; fileChanges: FileChange[] }>
  }): string
  /**
   * 为一条仍在运行的后台命令向本会话投递一条消息，与回执经同一投递入口，同样发起一轮。
   * 用于命令长时间没有输出时交给模型判断（`run_command`）。不在本会话的任务表中时不投递。
   */
  notify(id: string, text: string): void
  /** 本会话正在后台运行的命令。 */
  list(): { id: string; command: string }[]
  /** 本会话仍有后台任务在运行的轮次（`adopt` 的 `runId`），不重复。 */
  heldRuns(): string[]
  /** 某条后台命令至今的输出。不在本会话的任务表中（已结束、已停止或编号有误）时为 null。 */
  output(id: string): ({ command: string } & CommandOutput) | null
  /** 停止某条后台命令，返回其命令文本；不在任务表中时为 null。被停止的命令不发送回执。 */
  stop(id: string): string | null
  /**
   * 向某条后台命令的标准输入写入 `text`，`end` 为真时随后关闭输入。命令没有输入管道时为 `no_input`，
   * 输入已关闭时为 `closed`；不在任务表中时为 null。
   */
  write(id: string, text: string, end: boolean): 'written' | 'no_input' | 'closed' | null
  /**
   * 某条后台命令结束并移出任务表后兑现：回执已进入投递队列时为 true，被停止而没有回执时为 false。
   * 已结束的命令返回已兑现的信号；本会话从未登记该编号时为 null。只报告结束，不返回回执内容：回执只经由队列送达。
   */
  ended(id: string): Promise<boolean> | null
}

export const CommandPort = definePort<CommandPort>('commands')

/** 后台命令至今保留的输出，已脱敏。每条流只保留最近的一段，`dropped` 是各流从头部丢弃的字符数。 */
export interface CommandOutput {
  stdout: string
  stderr: string
  dropped: { stdout: number; stderr: number }
}

/**
 * 本机的 Python 解释器：Office 工具使用的同一个（runtime 的 `findPython`），未找到时为 null。
 * 完全访问模式下命令中的 `python`、`pip` 指向它（`commandEnv`）；auto 模式下指向基于它的工作区环境。
 * 未注入时命令环境不调整 PATH。
 */
export interface PythonPort {
  interpreter(): string | null
  /**
   * 重建 Office 文档库所在虚拟环境并重新安装文档库的完整命令（含进入安装脚本目录）；
   * 文档库不在虚拟环境中（Windows）或无法确定时为 null。
   */
  officeRebuild(): string | null
}

export const PythonPort = definePort<PythonPort>('python')
