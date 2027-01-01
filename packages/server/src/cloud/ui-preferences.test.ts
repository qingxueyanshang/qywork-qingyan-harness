/** 覆盖 cloud/account.ts 的设备身份、api/cloud.ts 的偏好转发、api/config.ts 的账号写入与 api/index.ts 的远程权限。 */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { CLOUD_PROVIDER, DEFAULT_UI_PREFERENCES } from '@qywork/core'
import { configDir, loadConfig, type QyConfig } from '@qywork/runtime'
import { Store, upsertWorkspace } from '@qywork/store'
import { handleCloudApi } from '../api/cloud.ts'
import { redactConfig, writeConfig } from '../api/config.ts'
import { type ApiDeps, handleApi } from '../api/index.ts'
import type { ApiRequestDeps } from '../api/types.ts'
import { CloudAccount } from './account.ts'
import { type ControlSession, DeviceControl } from './control.ts'

const url = new URL('http://localhost/api/cloud/ui-preferences?ws=away')
const entry = {
  preferences: { ...DEFAULT_UI_PREFERENCES, theme: 'dark' },
  settings: { petVisible: false, activeModel: null },
  desktopImported: false,
  updatedAt: 123,
} as const
let key: string
let token: string
const requests: { method: string; headers: Headers; query: string; body: string }[] = []
let source: string
let reply: () => Response | Promise<Response>
let revoke: Promise<Response> | undefined
let redirected: boolean
let live: QyConfig
let account: CloudAccount

// 模拟控制会话仅保存在测试进程内，不访问系统凭据服务。
let session: Promise<ControlSession | null>
const getControl = spyOn(DeviceControl.prototype, 'get').mockImplementation(() => session)
const setControl = spyOn(DeviceControl.prototype, 'set').mockImplementation(async (_key, value) => {
  session = Promise.resolve(value)
})
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const auth = req.headers.get('authorization')
    if (path === '/v1/login') {
      key = crypto.randomUUID()
      token = crypto.randomUUID()
      return Response.json({ key, deviceId: source, controlToken: token })
    }
    if (path === '/redirected') redirected = true
    if (path === '/api/me/ui-preferences') {
      requests.push({
        method: req.method,
        headers: req.headers,
        query: new URL(req.url).search,
        body: await req.text(),
      })
      if (auth !== `Bearer ${key}` || req.headers.get('x-qywork-device-id') !== source)
        return new Response(null, { status: 401 })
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
    if (path === '/v1/device/revoke') return revoke ?? new Response(null, { status: 204 })
    return new Response(null, { status: 404 })
  },
})

beforeEach(async () => {
  requests.length = 0
  source = 'source'
  session = Promise.resolve(null)
  reply = () => Response.json(entry)
  revoke = undefined
  redirected = false
  live = await loadConfig()
  delete live.providers[CLOUD_PROVIDER]
  account = new CloudAccount(live, server.url.origin)
})
afterEach(() => account.logout())
afterAll(() => {
  getControl.mockRestore()
  setControl.mockRestore()
  server.stop(true)
})

const login = () => account.login(`${source}@example.com`, 'example-password')
const device = (id = source) => ({ 'X-QyWork-Device-Id': id })
const denied = { reply: { status: 401 } }

async function call(
  init: RequestInit = { headers: device() },
  remoteClient = false,
  cloud: CloudAccount | null = account,
) {
  const res = await handleApi(url, new Request(url.href, init), { cloud, remoteClient } as ApiDeps)
  if (!res) throw new Error('未处理界面偏好请求')
  return res
}

const put = (patch: unknown, headers: Record<string, string> = device()) => ({
  method: 'PUT',
  body: JSON.stringify(patch),
  headers,
})

test('本机读写只发送设备身份和改动字段，保留桌面初始化条件，不读写本机偏好', async () => {
  await login()
  const headers = { ...device(), authorization: 'Bearer local', cookie: 'private=1' }
  reply = () =>
    Response.json({ ...entry, controlToken: token, key }, { headers: { 'x-token': token } })
  const get = await call({ headers: { ...headers, 'If-None-Match': '*' } })
  expect(get.status).toBe(200)
  expect(get.headers.get('cache-control')).toBe('no-store')
  expect(get.headers.has('x-token')).toBe(false)
  expect(await get.json()).toEqual(entry)
  const init = await call(put({ theme: 'light' }, { ...headers, 'If-None-Match': '*' }))
  expect(await init.json()).toEqual(entry)
  const edit = await call(put({ hideChatCredits: true, petVisible: false }))
  expect(await edit.json()).toEqual(entry)
  expect(requests.map((r) => [r.method, r.headers.get('if-none-match'), r.body])).toEqual([
    ['GET', null, ''],
    ['PUT', '*', '{"theme":"light"}'],
    ['PUT', null, '{"hideChatCredits":true,"petVisible":false}'],
  ])
  for (const req of requests) {
    expect(req.query).toBe('')
    expect(req.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(req.headers.has('cookie')).toBe(false)
    expect(req.headers.get('x-qywork-device-id')).toBe(source)
    if (req.method === 'PUT') expect(req.headers.get('content-type')).toBe('application/json')
  }
  expect(await Bun.file(join(configDir(), 'preferences.json')).exists()).toBe(false)
})

test('恢复登录后只需云端确认本机登记，无控制会话也可同步，仍不能控制其他设备', async () => {
  await login()
  session = Promise.resolve(null)
  account = new CloudAccount(live, server.url.origin)
  expect((await call()).status).toBe(401)
  expect(requests).toHaveLength(0)
  expect(await account.state()).toMatchObject({ state: 'signed_in', deviceId: source })
  expect(await (await call()).json()).toEqual(entry)
  expect(await (await call(put({ petVisible: true }))).json()).toEqual(entry)
  expect(requests[1]?.body).toBe('{"petVisible":true}')
  expect(await account.devices()).toEqual({ deviceId: null, devices: [] })
  await expect(account.devices('target')).rejects.toMatchObject(denied)
})

test('远程请求以及缺少设备标识或标识不符的本机请求均不转发', async () => {
  await login()
  for (const init of [{ headers: device() }, put({ fontScale: 1.1 })]) {
    expect((await call(init, true)).status).toBe(403)
    const direct = await handleCloudApi(url, new Request(url.href, init), {
      cloud: account,
      remoteClient: true,
    } as ApiRequestDeps)
    expect(direct?.status).toBe(403)
    for (const headers of [{}, device(''), device('other')]) {
      expect((await call({ ...init, headers })).status).toBe(401)
    }
  }
  expect(requests).toHaveLength(0)
  expect((await call()).status).toBe(200)
})

test('拒绝未知字段、无效值、空修改、无效 JSON 和不支持的写入条件', async () => {
  await login()
  for (const patch of [
    { theme: 'light', apiKey: key },
    { fontScale: 9 },
    { petVisible: 1 },
    { settings: { petVisible: true } },
    { desktopImported: true },
    { activeModel: { provider: 'p', model: 'm', apiKey: key } },
    {},
    null,
    [],
    'dark',
  ]) {
    const res = await call(put(patch))
    expect(res.status).toBe(422)
    expect(await res.text()).not.toContain(key)
  }
  expect((await call({ method: 'PUT', headers: device(), body: '{' })).status).toBe(422)
  const headers = { ...device(), 'if-none-match': 'other' }
  expect((await call(put({ theme: 'light' }, headers))).status).toBe(400)
  expect(requests).toHaveLength(0)
})

test('移动端不能提交桌面初始化，普通修改仍按字段发送', async () => {
  await login()
  const platform = process.platform
  try {
    for (const value of ['android', 'ios']) {
      Object.defineProperty(process, 'platform', { value })
      const headers = { ...device(), 'If-None-Match': '*' }
      expect((await call(put({ theme: 'dark' }, headers))).status).toBe(403)
      expect((await call(put({ theme: 'light' }))).status).toBe(200)
    }
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
  }
  expect(requests.map((r) => r.body)).toEqual(['{"theme":"light"}', '{"theme":"light"}'])
})

test('未登录和退出后返回 401，不访问云端', async () => {
  for (const init of [{ headers: device() }, put({ theme: 'dark' })]) {
    expect((await call(init, false, null)).status).toBe(401)
    expect((await call(init)).status).toBe(401)
  }
  await login()
  await account.logout()
  expect((await call()).status).toBe(401)
  expect(requests).toHaveLength(0)
})

test('云端偏好错误保留状态码，不暴露凭据，也不清除设备身份和控制会话', async () => {
  await login()
  for (const status of [401, 403, 503]) {
    reply = () => Response.json({ error: { message: `${key}:${token}` } }, { status })
    const failed = await call()
    expect(failed.status).toBe(status)
    const message = await failed.text()
    expect(message).not.toContain(token)
    expect(message).not.toContain(key)
    expect(await account.devices()).toEqual({ deviceId: source, devices: [] })
    expect(account.hasKey()).toBe(true)
  }
  reply = () => Response.json(entry)
  expect(await (await call()).json()).toEqual(entry)
})

test('云端答复逐字段校验，不传递异常内容，也不回传缓存', async () => {
  await login()
  expect(await (await call()).json()).toEqual(entry)
  for (const bad of [
    { preferences: { ...entry.preferences, token } },
    { settings: { petVisible: true, key } },
    { settings: { petVisible: 'false' } },
    { desktopImported: 1 },
    { updatedAt: -1 },
  ]) {
    reply = () => Response.json({ ...entry, ...bad })
    const invalid = await call()
    expect(invalid.ok).toBe(false)
    const message = await invalid.text()
    expect(message).not.toContain(token)
    expect(message).not.toContain(key)
  }
  reply = () => Response.json({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
  expect(await (await call()).json()).toEqual({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0 })
})

test('偏好读取和写入均不跟随重定向', async () => {
  await login()
  reply = () => Response.redirect(new URL('/redirected', server.url).href, 307)
  for (const init of [{ headers: device() }, put({ petVisible: false })]) {
    expect((await call(init)).ok).toBe(false)
  }
  expect(requests).toHaveLength(2)
  expect(redirected).toBe(false)
})

test('换账号后丢弃先前的在途答复，拒绝原设备的迟到修改', async () => {
  await login()
  const sent = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  reply = () => {
    sent.resolve()
    return pending.promise
  }
  const headers = device()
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
  reply = () => Response.json(entry)
  expect(await (await call()).json()).toEqual(entry)
  expect(requests[1]?.headers.get('authorization')).toBe(`Bearer ${key}`)
})

test('读取修改内容期间退出，设备尚未完成吊销也不得提交', async () => {
  await login()
  const reading = Promise.withResolvers<void>()
  const body = Promise.withResolvers<unknown>()
  const req = Object.assign(new Request(url.href, { method: 'PUT', headers: device() }), {
    json: () => {
      reading.resolve()
      return body.promise
    },
  })
  const save = account.uiPreferences(req)
  await reading.promise
  const pending = Promise.withResolvers<Response>()
  revoke = pending.promise
  const logout = account.logout()
  try {
    body.resolve({ theme: 'light' })
    await expect(save).rejects.toMatchObject(denied)
    expect(account.hasKey()).toBe(true)
    expect(requests).toHaveLength(0)
  } finally {
    pending.resolve(new Response(null, { status: 204 }))
    await logout
  }
})

test('退出等待吊销期间刷新账号，不能恢复偏好读写或接受在途答复', async () => {
  await login()
  const sent = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  reply = () => {
    sent.resolve()
    return pending.promise
  }
  const read = call()
  await sent.promise
  const revoking = Promise.withResolvers<Response>()
  revoke = revoking.promise
  const logout = account.logout()
  try {
    await account.state()
    pending.resolve(Response.json(entry))
    expect((await read).status).toBe(401)
    expect((await call(put({ theme: 'light' }))).status).toBe(401)
    expect((await saveSettings(device())).status).toBe(401)
    expect(requests).toHaveLength(1)
  } finally {
    revoking.resolve(new Response(null, { status: 204 }))
    await logout
  }
})

test('同一密钥下云端变更设备登记，原设备的在途答复与后续请求均失效', async () => {
  await login()
  const sent = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  reply = () => {
    sent.resolve()
    return pending.promise
  }
  const headers = device()
  const read = call({ headers })
  await sent.promise
  source = 'other'
  expect(await account.state()).toMatchObject({ state: 'signed_in', deviceId: source })
  expect(await session).toBeNull()
  pending.resolve(Response.json(entry))
  expect((await read).status).toBe(401)
  expect((await call(put({ theme: 'dark' }, headers))).status).toBe(401)
  expect(requests).toHaveLength(1)
  reply = () => Response.json(entry)
  expect((await call()).status).toBe(200)
})

async function saveSettings(headers: Record<string, string>, remoteClient = false) {
  const store = new Store({ path: ':memory:' })
  try {
    const ws = upsertWorkspace(store, configDir(), '测试项目')
    const target = new URL(`/api/config?ws=${ws.id}`, url)
    const config = { ...redactConfig(live), mediaEnabled: false }
    const req = new Request(target.href, put({ config }, headers))
    const res = await handleApi(target, req, {
      store,
      remoteClient,
      config: live,
      cloud: account,
    } as ApiDeps)
    if (!res) throw new Error('未处理配置写入请求')
    return res
  } finally {
    store.close()
  }
}

test('账号配置仅接受本机已确认的设备标识，远程仅可按原权限手工修改', async () => {
  await login()
  await writeConfig(live, (current) => ({ ...current, mediaEnabled: true }))
  session = Promise.resolve(null)
  account = new CloudAccount(live, server.url.origin)
  expect((await saveSettings(device())).status).toBe(401)
  expect(await account.state()).toMatchObject({ state: 'signed_in', deviceId: source })
  expect((await saveSettings(device(), true)).status).toBe(403)
  expect((await saveSettings(device(''))).status).toBe(401)
  expect((await saveSettings(device('other'))).status).toBe(401)
  expect((await loadConfig()).mediaEnabled).toBe(true)
  expect((await saveSettings(device())).status).toBe(200)
  expect((await loadConfig()).mediaEnabled).toBe(false)
  await writeConfig(live, (current) => ({ ...current, mediaEnabled: true }))
  expect((await saveSettings({}, true)).status).toBe(200)
  expect((await loadConfig()).mediaEnabled).toBe(false)
})

test('等待配置写入锁期间换账号，按锁内重新读取的设备密钥拒绝原账号修改', async () => {
  await login()
  const other = await loadConfig()
  const replacing = writeConfig(other, (current) => ({
    ...current,
    mediaEnabled: true,
    providers: {
      ...current.providers,
      [CLOUD_PROVIDER]: { ...current.providers[CLOUD_PROVIDER]!, apiKey: crypto.randomUUID() },
    },
  }))
  const save = saveSettings(device())
  await replacing
  expect((await save).status).toBe(401)
  expect((await loadConfig()).mediaEnabled).toBe(true)
  expect(live.providers[CLOUD_PROVIDER]?.apiKey).not.toBe(key)
})
