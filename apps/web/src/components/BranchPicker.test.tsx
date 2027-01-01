/** 覆盖 BranchPicker 的只读与可切换两种分支入口。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  HOME,
  installPage,
  uninstallPage,
} from '../lib/devices/page.test-helper.ts'

beforeAll(() => installPage(`${HOME}/`))
afterAll(uninstallPage)

test('只读分支列表不发送切换，恢复电脑能力后可切换', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { BranchPicker } = await import('./BranchPicker.tsx')
  const original = store.client.api
  const previous = store.state.capabilities
  const calls: string[] = []
  store.client.api = async <T,>(path: string) => {
    calls.push(path)
    if (path === '/api/git/branches')
      return {
        branches: [
          { name: 'main', current: true },
          { name: 'dev', current: false },
        ],
      } as T
    if (path === '/api/git/switch') return { branch: 'dev' } as T
    throw new Error(path)
  }
  store.setState({ capabilities: capabilitiesFor('android') })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <BranchPicker />, host)
  try {
    host.querySelector<HTMLButtonElement>('.mode-chip')!.click()
    await until(() => host.querySelectorAll('.branch-item').length === 2, '显示分支')
    const dev = host.querySelectorAll<HTMLButtonElement>('.branch-item')[1]!
    expect(dev.disabled).toBe(true)
    dev.click()
    expect(calls).toEqual(['/api/git/branches'])
    store.setState({ capabilities: capabilitiesFor('win32') })
    expect(dev.disabled).toBe(false)
    dev.click()
    expect(calls).toEqual(['/api/git/branches', '/api/git/switch'])
  } finally {
    dispose()
    host.remove()
    store.setState({ capabilities: previous })
    store.client.api = original
  }
})
