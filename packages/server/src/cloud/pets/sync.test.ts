/** 覆盖 cloud/pets、CloudAccount.uiPreferences 和移动端的本机宠物接口。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  accountPreferencesEntry,
  CLOUD_PROVIDER,
  encodePetBundle,
  type PetEntry,
  parsePetBundle,
} from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { loadConfig, type QyConfig, savePet, selectPet } from '@qywork/runtime'
import { writeConfig } from '../../api/config.ts'
import { type ApiDeps, handleApi } from '../../api/index.ts'
import { EventBus } from '../../bus.ts'
import { CloudAccount } from '../account.ts'
import { MobilePets } from './library.ts'

const prior = process.env.QYWORK_HOME
const platform = process.platform
const base = '/api/personalization/pet'
const pose = { frames: ['idle.png', 'idle.png'], fps: 2 }
const pack = {
  name: '测试',
  size: 100,
  states: {
    idle: pose,
    desktop: pose,
    failed: pose,
    done: pose,
    working: pose,
    perch: { frames: ['perch.webp'], fps: 1 },
  },
}
const frames = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]
let live: QyConfig
let choice: PetEntry
let version: number | null = null
let id: string | null
let data: Uint8Array<ArrayBuffer>
let puts = 0
let gets = 0
let count = 0
let wait: Promise<void> | undefined
const called: string[] = []
const srv = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const device = req.headers.get('authorization')?.slice(7)
    if (path === '/v1/me')
      return Response.json({
        deviceId: device,
        credits: 0,
        email: `${device}@example.org`,
        deviceControl: false,
      })
    if (path === '/v1/catalog') return Response.json({ models: [], skills: [] })
    if (!device || req.headers.get('x-qywork-device-id') !== device)
      return new Response(null, { status: 401 })
    if (path === '/api/me/ui-preferences')
      return Response.json({
        ...accountPreferencesEntry({ petId: id, fontScale: 1.1 }, ++count, true),
        ...(id ? { petVersion: version } : {}),
      })
    if (path !== '/api/me/ui-preferences/pet' || req.headers.get('x-qywork-pet-id') !== id)
      return new Response(null, { status: 409 })
    if (req.method === 'PUT') {
      data = new Uint8Array(await req.arrayBuffer())
      version = parsePetBundle(data)?.entry.updatedAt ?? null
      puts++
      return new Response(null, { status: 204 })
    }
    gets++
    await wait
    return new Response(data, { headers: { 'content-type': 'application/octet-stream' } })
  },
})
async function account(device: string) {
  await writeConfig(live, (config) => ({
    ...config,
    providers: {
      ...config.providers,
      [CLOUD_PROVIDER]: {
        kind: 'anthropic_messages',
        baseUrl: srv.url.origin,
        apiKey: device,
        models: {},
      },
    },
  }))
  return new CloudAccount(live, srv.url.origin, { onPetChanged: (id) => called.push(id) })
}
async function refresh(a: CloudAccount, device: string) {
  await a.state()
  const req = new Request('http://localhost/api/cloud/ui-preferences', {
    headers: { 'x-qywork-device-id': device },
  })
  expect((await a.uiPreferences(req)).preferences.fontScale).toBe(1.1)
}
async function call(a: CloudAccount, suffix = '', body?: object) {
  const url = new URL(base + suffix, 'http://localhost')
  const r = await handleApi(
    url,
    new Request(url.href, body ? { method: 'PUT', body: JSON.stringify(body) } : {}),
    { cloud: a, bus: new EventBus() } as ApiDeps,
  )
  if (!r) throw new Error('宠物接口未处理')
  return r
}
beforeAll(async () => {
  process.env.QYWORK_HOME = await mkdtemp(join(tmpdir(), 'account-pet-'))
  live = await loadConfig()
  const saved = await savePet(null, pack, [
    { name: 'idle.png', bytes: frames[0]! },
    { name: 'perch.webp', bytes: frames[1]! },
  ])
  if (!saved.ok) throw new Error(saved.error)
  choice = saved.entry
  id = choice.id
  await selectPet(id)
})
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: platform })
  if (prior === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = prior
  srv.stop(true)
})

test('电脑传输当前宠物，安卓不依赖控制会话，完整下载后可离线重启、切换和按账号隔离', async () => {
  const desktop = await account('desktop')
  await refresh(desktop, 'desktop')
  await until(() => puts === 1, '桌面端补传已有账号的宠物')
  expect(version).toBe(choice.updatedAt)
  expect(parsePetBundle(data)).toEqual({ entry: choice, frames })
  await refresh(desktop, 'desktop')
  Object.defineProperty(process, 'platform', { value: 'android' })
  const phone = await account('phone')
  expect(await (await call(phone)).json()).toBeNull()
  const gate = Promise.withResolvers<void>()
  wait = gate.promise
  await refresh(phone, 'phone')
  await until(() => gets === 1, '安卓读取完整包')
  await refresh(phone, 'phone')
  expect(await (await call(phone)).json()).toBeNull()
  gate.resolve()
  wait = undefined
  await until(() => called.length === 1, '完整下载后通知手机')
  const cold = await account('phone')
  expect(await (await call(cold)).json()).toEqual(choice)
  const frame = `/${id}/files/perch.webp`
  const img = await call(cold, frame)
  expect(img.headers.get('content-type')).toStartWith('image/webp')
  expect(await img.bytes()).toEqual(frames[1]!)
  expect((await call(cold, `/${id}/files/other.webp`)).status).toBe(404)
  expect(await (await call(cold, '/options')).json()).toEqual({ pets: [{ id, name: pack.name }] })
  await refresh(cold, 'phone')
  await call(cold, '', { id: null })
  expect((await call(cold, frame)).status).toBe(404)
  expect(await (await call(cold, '', { id })).json()).toEqual(choice)
  const other = await account('other')
  expect(await (await call(other)).json()).toBeNull()
  expect(await (await call(other, '/options')).json()).toEqual({ pets: [] })
  expect((await call(other, frame)).status).toBe(404)
  expect([puts, gets]).toEqual([1, 1])
})

test('安卓仅可选择当前资料中的完整包，换包后只可读当前帧，切换资料时丢弃旧读取', async () => {
  Object.defineProperty(process, 'platform', { value: 'android' })
  const first = new MobilePets(srv.url.origin, 'library-one')
  const second = new MobilePets(srv.url.origin, 'library-two')
  const other = { ...choice, id: 'whale', pack: { ...choice.pack, name: '蓝鲸' } }
  const signal = new AbortController().signal
  await first.install(choice.id, encodePetBundle(choice, frames), signal)
  await first.install(other.id, encodePetBundle(other, frames), signal)
  let library = first
  const mobile = { pets: { mobile: () => library, cancel: () => {} } } as unknown as CloudAccount
  expect(await (await call(mobile, '/options')).json()).toMatchObject({
    pets: expect.arrayContaining([
      { id: choice.id, name: choice.pack.name },
      { id: other.id, name: other.pack.name },
    ]),
  })
  expect(await (await call(mobile, '', { id: choice.id })).json()).toEqual(choice)
  expect(await (await call(mobile, '', { id: other.id })).json()).toEqual(other)
  expect((await call(mobile, `/${choice.id}/files/idle.png`)).status).toBe(404)
  expect(await (await call(mobile, `/${other.id}/files/idle.png`)).bytes()).toEqual(frames[0]!)
  expect((await call(mobile, '', { id: 'missing' })).status).toBe(404)
  expect(await first.selected()).toEqual(other)
  const options = first.options.bind(first)
  first.options = async () => {
    const result = await options()
    library = second
    return result
  }
  const staleOptions = await call(mobile, '/options')
  expect(staleOptions.status).toBe(401)
  expect(await staleOptions.text()).not.toContain(other.pack.name)
  library = first
  const selected = first.selected.bind(first)
  first.selected = async () => {
    const result = await selected()
    library = second
    return result
  }
  const staleEntry = await call(mobile)
  expect(staleEntry.status).toBe(401)
  expect(await staleEntry.text()).not.toContain(other.pack.name)
  expect(await (await call(mobile, '/options')).json()).toEqual({ pets: [] })
  expect(await (await call(mobile)).json()).toBeNull()
  expect((await call(mobile, '', { id: other.id })).status).toBe(404)
  expect((await call(mobile, `/${other.id}/files/idle.png`)).status).toBe(404)
})

test('同编号换帧时保留旧包至完整接收，切回默认后丢弃迟到的下载', async () => {
  Object.defineProperty(process, 'platform', { value: 'android' })
  const phone = await account('switch')
  const initial = called.length
  id = choice.id
  version = choice.updatedAt
  data = encodePetBundle(choice, frames)
  await refresh(phone, 'switch')
  await until(() => called.length > initial, '加载原包')
  const gate = Promise.withResolvers<void>()
  wait = gate.promise
  const start = gets
  version++
  data = encodePetBundle({ ...choice, updatedAt: version }, frames)
  await refresh(phone, 'switch')
  await until(() => gets > start, '更新图片')
  expect(await (await call(phone)).json()).toEqual(choice)
  id = null
  version = null
  await refresh(phone, 'switch')
  gate.resolve()
  wait = undefined
  await until(() => called.length === initial + 2, '切回内置宠物')
  expect(await (await call(phone)).json()).toBeNull()
  expect((await phone.pets.mobile()?.read(choice.id))?.updatedAt).toBe(choice.updatedAt)
})
