/** 终端桥只操作桌面外壳所属的本机项目。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { HOME, installPage, uninstallPage } from './devices/page.test-helper.ts'

const calls: string[] = []
beforeAll(() =>
  installPage(`${HOME}/`, {
    globals: {
      __QYWORK__: { token: 'home', base: HOME },
      __TAURI_INTERNALS__: {
        metadata: { currentWebview: { label: 'main' } },
        transformCallback: () => 0,
        invoke: async (command: string) => {
          calls.push(command)
          return { createdSeq: 1, backlog: '', end: 0 }
        },
      },
    },
    session: { 'qywork.target': { deviceId: 'phone', name: '手机', platform: 'android' } },
  }),
)
afterAll(uninstallPage)

test('桌面外壳中的远程项目不向本机 PTY 发送打开、输入、调整或关闭', async () => {
  const terminal = await import('./terminal.ts')
  const id = 'terminal-1'
  const quiet = () => {}
  const reason = '终端仅在本机桌面项目中可用'
  await expect(
    terminal.openTerminal(id, 'ws_same', 'C:/same', 80, 24, { output: quiet, exit: quiet }),
  ).rejects.toThrow(reason)
  await expect(terminal.writeTerminal(id, 'text')).rejects.toThrow(reason)
  await expect(terminal.resizeTerminal(id, 81, 25)).rejects.toThrow(reason)
  await expect(terminal.closeTerminal(id)).rejects.toThrow(reason)
  expect(calls.filter((c) => c.startsWith('terminal_'))).toEqual([])
})
