/** `desktop_windows`：列出顶层窗口、占用状态与前台操作开关。 */

import type { ToolSpec } from '@qywork/agent'
import { windowLine } from './shared/lines.ts'
import { BASE, onDesktop } from './shared/run.ts'

export const desktopWindowsTool: ToolSpec = {
  ...BASE,
  name: 'desktop_windows',
  description:
    '列出用户桌面上当前打开的顶层窗口。操作本机应用使用桌面工具，截图与鼠标、键盘输入都经桌面工具完成，不经 run_command。' +
    'title 为系统窗口标题，可能与当前页面或会话不一致；操作目标应依据最新截图或控件确认。' +
    'windowId 在窗口重建后失效。busy 为 true 的窗口已占用，不要观察、操作或轮询。先完成其余工作，仍需该窗口时说明未核实的部分。' +
    'foregroundEnabled 是当前前台操作开关；为 false 时只能使用 background 动作，' +
    '任务需要前台操作时，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，由用户开启前台操作，不重试，也不更换目标。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  verb: '列出',
  object: () => '窗口',
  summary: '列出桌面窗口',
  targetExtractor: () => '电脑控制',

  fn: (_args, ctx) =>
    onDesktop(ctx, async (desktop, send) => {
      const windows = await send(() => desktop.windows())
      return {
        status: 'success',
        message: windows.length
          ? `${windows.length} 个窗口 · ${windows.map(windowLine).join(' · ')}`
          : '0 个窗口',
        data: { windows, foregroundEnabled: desktop.foregroundEnabled() },
      }
    }),
}
