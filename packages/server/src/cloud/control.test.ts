/** 覆盖本人控制授权、原设备补验证、目录和打开路由、失效及账号切换。 */
import { afterAll, expect, test } from 'bun:test'
import { CLOUD_PROVIDER } from '@qywork/core'
import { loadConfig } from '@qywork/runtime'
import { handleCloudApi } from '../api/cloud.ts'
import type { ApiRequestDeps } from '../api/types.ts'
import { CloudAccount } from './account.ts'

const key = crypto.randomUUID()
const token = crypto.randomUUID()
let expired = false
const seen: string[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const auth = req.headers.get('authorization')
    if (url.pathname === '/v1/login') {
      const body = (await req.json()) as { control?: boolean; password?: string }
      if (!body.control || body.password !== 'example-password')
        return Response.json({ error: { code: 'INVALID_EMAIL_OR_PASSWORD' } }, { status: 401 })
      if (auth && auth !== `Bearer ${key}`) return new Response(null, { status: 403 })
      seen.push(auth ? 'renew' : 'register')
      return Response.json({ deviceId: 'source', controlToken: token, ...(!auth ? { key } : {}) })
    }
    if (url.pathname.startsWith('/api/devices')) {
      if (auth !== `Bearer ${token}` || expired) return new Response(null, { status: 401 })
      if (url.pathname === '/api/devices' && url.searchParams.get('projects') === '1')
        return Response.json([{ id: 'target', projects: [] }])
      if (url.pathname === '/api/devices/target/open' && req.method === 'POST')
        return Response.json({ url: 'http://target.localhost/#t=temporary' })
      return new Response(null, { status: 409 })
    }
    if (auth !== `Bearer ${key}`) return new Response(null, { status: 401 })
    if (url.pathname === '/v1/me')
      return Response.json({
        email: 'test@example.com',
        credits: 0,
        deviceId: 'source',
        deviceControl: true,
      })
    if (url.pathname === '/v1/catalog') return Response.json({ models: [], skills: [] })
    if (url.pathname === '/v1/device/revoke') return new Response(null, { status: 204 })
    return new Response(null, { status: 404 })
  },
})
afterAll(() => {
  server.stop(true)
})

test('控制会话与设备密钥分离；失效后原设备补验证，退出后无法再打开', async () => {
  const live = await loadConfig()
  delete live.providers[CLOUD_PROVIDER]
  const account = new CloudAccount(live, server.url.origin)
  const request = async (path: string, body?: unknown) => {
    const url = new URL(`/api/cloud/${path}`, 'http://localhost')
    const req = new Request(url.href, body ? { method: 'POST', body: JSON.stringify(body) } : {})
    return (await handleCloudApi(url, req, { cloud: account } as ApiRequestDeps))!
  }
  try {
    const signed = await request('login', {
      email: 'test@example.com',
      password: 'example-password',
    })
    expect(await signed.json()).toMatchObject({ deviceId: 'source', verifyDevice: false })
    expect(JSON.stringify(await loadConfig())).not.toContain(token)
    expect(JSON.stringify(await account.state())).not.toContain(token)
    if (process.platform === 'win32') {
      const restored = new CloudAccount(await loadConfig(), server.url.origin)
      expect(await restored.devices()).toMatchObject({ deviceId: 'source' })
    }
    expect(await (await request('devices')).json()).toEqual({
      deviceId: 'source',
      devices: [{ id: 'target', projects: [] }],
    })
    expect((await request('devices/source/open', {})).status).toBe(400)
    expect((await request('devices/offline/open', {})).status).toBe(409)
    expect(await (await request('devices/target/open', {})).json()).toEqual({
      url: 'http://target.localhost/#t=temporary',
    })
    expired = true
    expect((await request('devices')).status).toBe(401)
    expired = false
    expect(await account.state()).toMatchObject({ state: 'signed_in', verifyDevice: true })
    expect((await request('devices/target/open', {})).status).toBe(401)
    expect((await request('verify', { password: 'wrong' })).status).toBe(400)
    expect(await (await request('verify', { password: 'example-password' })).json()).toMatchObject({
      deviceId: 'source',
      verifyDevice: false,
    })
    expect(seen).toEqual(['register', 'renew'])
    expect(live.providers[CLOUD_PROVIDER]?.apiKey).toBe(key)
    expect((await request('devices/target/open', {})).status).toBe(200)
    const provider = live.providers[CLOUD_PROVIDER]!
    provider.apiKey = crypto.randomUUID()
    expect((await request('devices/target/open', {})).status).toBe(401)
    provider.apiKey = key
  } finally {
    await account.logout()
  }
  expect((await request('devices/target/open', {})).status).toBe(401)
  expect(await (await request('devices')).json()).toEqual({ deviceId: null, devices: [] })
})
