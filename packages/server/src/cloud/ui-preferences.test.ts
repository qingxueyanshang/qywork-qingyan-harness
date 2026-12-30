/** 覆盖 cloud/account.ts 的原生控制会话、api/cloud.ts 的偏好转发与 api/index.ts 的远程权限。 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { CLOUD_PROVIDER, DEFAULT_UI_PREFERENCES } from '@qywork/core'
import { configDir, loadConfig } from '@qywork/runtime'
import { handleCloudApi } from '../api/cloud.ts'
import { type ApiDeps, handleApi } from '../api/index.ts'
import type { ApiRequestDeps } from '../api/types.ts'
import { CloudAccount } from './account.ts'

const url = new URL('http://localhost/api/cloud/ui-preferences?ws=away')
const entry = { preferences: { ...DEFAULT_UI_PREFERENCES, theme: 'dark' }, updatedAt: 123 } as const
let key: string
let token: string
const requests: { method: string; headers: Headers; query: string; body: string }[] = []
let source: string
let reply: () => Response | Promise<Response>
let account: CloudAccount
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const auth = req.headers.get('authorization')
    if (path === '/v1/login') {
      const { control } = (await req.json()) as { control?: boolean }
      if (!auth) key = crypto.randomUUID()
      token = crypto.randomUUID()
      return Response.json({ key, ...(control ? { deviceId: source, controlToken: token } : {}) })
    }
    if (path === '/api/me/ui-preferences') {
      requests.push({
        method: req.method,
        headers: req.headers,
        query: new URL(req.url).search,
        body: await req.text(),
      })
      if (auth !== `Bearer ${token}`) return new Response(null, { status: 401 })
      return reply()
    }
    if (path === '/api/devices' && auth === `Bearer ${token}`) return Response.json([])
    if (auth !== `Bearer ${key}`) return new Response(null, { status: 401 })
    if (path === '/v1/catalog') return Response.json({ models: [], skills: [] })
    if (path === '/v1/me')
      return Response.json({
        email: `${source}@example.com`,
        credits: 0,
        deviceControl: true,
        deviceId: source,
      })
    if (path === '/v1/device/revoke') return new Response(null, { status: 204 })
    return new Response(null, { status: 404 })
  },
})

beforeEach(async () => {
  requests.length = 0
  source = 'source'
  reply = () => Response.json(entry)
  const live = await loadConfig()
  delete live.providers[CLOUD_PROVIDER]
  account = new CloudAccount(live, server.url.origin)
})
afterEach(() => account.logout())
afterAll(() => server.stop(true))

const login = () => account.login(`${source}@example.com`, 'example-password')
const denied = { reply: { status: 401 } }

async function call(
  init: RequestInit = {},
  remoteClient = false,
  cloud: CloudAccount | null = account,
) {
  const res = await handleApi(url, new Request(url.href, init), { cloud, remoteClient } as ApiDeps)
  if (!res) throw new Error('未处理界面偏好请求')
  return res
}

const put = (patch: unknown, headers: Record<string, string> = {}) => ({
  method: 'PUT',
  body: JSON.stringify(patch),
  headers,
})

test('本机读写只发送控制凭据和改动字段，保留初始化条件，不读写本机偏好', async () => {
  await login()
  const headers = {
    'X-QyWork-Device-Id': source,
    authorization: 'Bearer local',
    cookie: 'private=1',
  }
  reply = () =>
    Response.json({ ...entry, controlToken: token, key }, { headers: { 'x-token': token } })
  const get = await call({ headers })
  expect(get.status).toBe(200)
  expect(get.headers.get('cache-control')).toBe('no-store')
  expect(get.headers.has('x-token')).toBe(false)
  expect(await get.json()).toEqual(entry)
  const init = await call(put({ theme: 'light' }, { ...headers, 'If-None-Match': '*' }))
  expect(await init.json()).toEqual(entry)
  const edit = await call(put({ hideChatCredits: true }))
  expect(await edit.json()).toEqual(entry)
  expect(requests.map((r) => [r.method, r.headers.get('if-none-match'), r.body])).toEqual([
    ['GET', null, ''],
    ['PUT', '*', '{"theme":"light"}'],
    ['PUT', null, '{"hideChatCredits":true}'],
  ])
  for (const req of requests) {
    expect(req.query).toBe('')
    expect(req.headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(req.headers.has('cookie')).toBe(false)
    expect(req.headers.has('x-qywork-device-id')).toBe(false)
    if (req.method === 'PUT') expect(req.headers.get('content-type')).toBe('application/json')
  }
  expect(await Bun.file(join(configDir(), 'preferences.json')).exists()).toBe(false)
})

test('远程请求和设备标识不符的本机请求均不转发，也不使当前会话失效', async () => {
  await login()
  for (const init of [{}, put({ fontScale: 1.1 })]) {
    expect((await call(init, true)).status).toBe(403)
    const direct = await handleCloudApi(url, new Request(url.href, init), {
      cloud: account,
      remoteClient: true,
    } as ApiRequestDeps)
    expect(direct?.status).toBe(403)
    for (const device of ['', 'other']) {
      const res = await call({ ...init, headers: { 'X-QyWork-Device-Id': device } })
      expect(res.status).toBe(401)
    }
  }
  expect(requests).toHaveLength(0)
  expect((await call()).status).toBe(200)
})

test('拒绝未知字段、无效值、空修改、无效 JSON 和不支持的写入条件', async () => {
  await login()
  for (const patch of [{ theme: 'light', apiKey: key }, { fontScale: 9 }, {}, null, [], 'dark']) {
    const res = await call(put(patch))
    expect(res.status).toBe(422)
    expect(await res.text()).not.toContain(key)
  }
  expect((await call({ method: 'PUT', body: '{' })).status).toBe(422)
  expect((await call(put({ theme: 'light' }, { 'if-none-match': 'other' }))).status).toBe(400)
  expect(requests).toHaveLength(0)
})

test('未登录、会话过期、需要验证和退出均返回 401；补验证后恢复，设备目录使用同一控制会话', async () => {
  for (const init of [{}, put({ theme: 'dark' })]) {
    expect((await call(init, false, null)).status).toBe(401)
    expect((await call(init)).status).toBe(401)
  }
  await login()
  reply = () => Response.json({ token, key }, { status: 401 })
  const expired = await call()
  expect(expired.status).toBe(401)
  expect(await expired.text()).not.toContain(token)
  expect(await account.state()).toMatchObject({ state: 'signed_in', verifyDevice: true })
  expect(await account.devices()).toEqual({ deviceId: null, devices: [] })
  expect((await call(put({ theme: 'light' }))).status).toBe(401)
  expect(requests).toHaveLength(1)
  await account.verifyDevice('example-password')
  reply = () => Response.json(entry)
  expect(await account.devices()).toEqual({ deviceId: source, devices: [] })
  expect((await call()).status).toBe(200)
  await account.logout()
  expect((await call()).status).toBe(401)
  expect(requests).toHaveLength(2)
})

test('云端错误与格式异常不泄露凭据，不回传缓存，不使控制会话失效', async () => {
  await login()
  expect(await (await call()).json()).toEqual(entry)
  reply = () => Response.json({ error: { message: `${key}:${token}` } }, { status: 503 })
  const failed = await call()
  expect(failed.status).toBe(503)
  const message = await failed.text()
  expect(message).not.toContain(token)
  expect(message).not.toContain(key)
  reply = () => Response.json({ preferences: { ...entry.preferences, token }, updatedAt: 123 })
  const invalid = await call()
  expect(invalid.ok).toBe(false)
  expect(await invalid.text()).not.toContain(token)
  reply = () => Response.json({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
  expect(await (await call()).json()).toEqual({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
})

test('换账号后丢弃先前的在途答复，拒绝原设备的迟到修改', async () => {
  await login()
  const sent = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  reply = () => {
    sent.resolve()
    return pending.promise
  }
  const headers = { 'X-QyWork-Device-Id': source }
  const read = call({ headers })
  await sent.promise
  await account.logout()
  source = 'other'
  await login()
  pending.resolve(Response.json(entry))
  const stale = await read
  expect(stale.status).toBe(401)
  expect(await stale.text()).not.toContain('dark')
  expect((await call(put({ theme: 'light' }, headers))).status).toBe(401)
  expect(requests).toHaveLength(1)
  reply = () => Response.json({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
  expect(await (await call()).json()).toEqual({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
  expect(requests[1]?.headers.get('authorization')).toBe(`Bearer ${token}`)
})

test('读取修改内容期间退出，即使未指定设备也不向另一账号提交', async () => {
  await login()
  const reading = Promise.withResolvers<void>()
  const body = Promise.withResolvers<unknown>()
  const req = Object.assign(new Request(url.href, { method: 'PUT' }), {
    json: () => {
      reading.resolve()
      return body.promise
    },
  })
  const save = account.uiPreferences(req)
  await reading.promise
  await account.logout()
  source = 'other'
  await login()
  body.resolve({ theme: 'light' })
  await expect(save).rejects.toMatchObject(denied)
  expect(requests).toHaveLength(0)
})

test('补验证后丢弃原控制会话的过期答复，不清除新会话', async () => {
  await login()
  const pending = Promise.withResolvers<Response>()
  const sent = Promise.withResolvers<void>()
  reply = () => {
    sent.resolve()
    return pending.promise
  }
  const read = account.uiPreferences(new Request(url.href))
  await sent.promise
  await account.verifyDevice('example-password')
  pending.resolve(new Response(null, { status: 401 }))
  await expect(read).rejects.toMatchObject(denied)
  reply = () => Response.json(entry)
  expect(await account.uiPreferences(new Request(url.href))).toEqual(entry)
})

test('账号资料要求验证当前设备后，不再沿用不匹配的控制会话', async () => {
  await login()
  source = 'other'
  expect(await account.state()).toMatchObject({ verifyDevice: true })
  await expect(account.uiPreferences(new Request(url.href))).rejects.toMatchObject(denied)
  expect(requests).toHaveLength(0)
})
