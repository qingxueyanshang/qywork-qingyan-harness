/** 安卓本机宠物选择、资料切换及选项与当前宠物的一致性。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from '../../lib/devices/page.test-helper.ts'

beforeAll(() => installPage(`${HOME}/?android=1#t=home`))
afterAll(uninstallPage)

test('安卓本机选择实际返回的宠物，切换资料时不保留原选项或使用迟到的选择响应', async () => {
  const { render } = await import('solid-js/web')
  const { refreshCloudState } = await import('../../lib/store/cloud.ts')
  const { setState } = await import('../../lib/store/state.ts')
  const { observePet, petPack, petPrefs } = await import('../../lib/store/appearance/pet.ts')
  const { PetPicker } = await import('./PetPicker.tsx')
  const path = '/api/personalization/pet'
  const entry = (id: string, name: string) => ({ id, pack: { name }, updatedAt: 1 })
  const cat = entry('cat', '小猫')
  const whale = entry('whale', '蓝鲸')
  const current = entry('whale', '白鲸')
  let deviceId = 'one'
  let selected = whale
  const saving = Promise.withResolvers<Response>()
  const listing = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  respond((r) => {
    if (r.path === '/api/cloud/state')
      return json({ state: 'signed_in', deviceId, email: `${deviceId}@example.org` })
    if (r.path === `${path}/options`)
      return deviceId === 'one'
        ? json({ pets: [whale, cat].map((p) => ({ id: p.id, name: p.pack.name })) })
        : listing.promise
    if (r.path !== path) return
    if (r.method === 'PUT') {
      if ((r.body as { id: string }).id === 'whale') return saving.promise
      selected = cat
    }
    return deviceId === 'one' ? json(selected) : next.promise
  })
  await refreshCloudState()
  setState('connection', 'ready')
  const stop = observePet()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <PetPicker onError={() => {}} />, host)
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="宠物皮肤"]')!
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('[data-pet-option]')]
  const names = () => options().map((o) => o.textContent)
  try {
    await until(() => trigger.textContent === '蓝鲸', '加载当前移动宠物')
    trigger.click()
    await until(() => options().length === 3, '加载两个本地包')
    expect(document.querySelector('.pet-option-remove')).toBeNull()
    options()[2]!.click()
    await until(() => petPack()?.id === 'cat', '选择第二个包')
    expect(trigger.textContent).toBe('小猫')
    trigger.click()
    options()[1]!.click()
    await until(() => requests.filter((r) => r.method === 'PUT').length === 2, '等待切换回执')
    deviceId = 'two'
    await refreshCloudState()
    trigger.click()
    expect(names()).toEqual(['团子'])
    saving.resolve(json(whale))
    await until(
      () => requests.filter((r) => r.path === path && r.method === 'GET').length === 2,
      '重新读取当前选择',
    )
    expect(petPack()).toBeUndefined()
    expect(petPrefs().pack).toBeNull()
    listing.resolve(json({ pets: [{ id: current.id, name: current.pack.name }] }))
    next.resolve(json(current))
    await until(
      () => trigger.textContent === '白鲸' && options().length === 2,
      '切换到新资料的同编号宠物',
    )
    expect(names()).toEqual(['团子', '白鲸'])
    expect(petPack()?.pack.name).toBe('白鲸')
    expect(options()[1]?.getAttribute('aria-checked')).toBe('true')
    expect(requests.filter((r) => r.path.startsWith(path)).every((r) => r.origin === HOME)).toBe(
      true,
    )
  } finally {
    saving.resolve(json(whale))
    listing.resolve(json({ pets: [] }))
    next.resolve(json(current))
    dispose()
    host.remove()
    stop()
  }
})
