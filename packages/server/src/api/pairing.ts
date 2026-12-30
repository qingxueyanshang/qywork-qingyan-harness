/**
 * 本机远程访问开关与隧道状态。由派发器限定在本机监听器，不依赖当前项目。
 */

import { type ApiHandler, json } from './types.ts'

export const handlePairingApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === '/api/pairing/remote' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null
    if (typeof body?.enabled !== 'boolean') {
      return json({ error: 'invalid_payload', message: 'enabled 必须是 true 或 false' }, 400)
    }
    const problems = await d.remote.setEnabled(body.enabled)
    if (problems) return json({ error: 'invalid_config', message: problems.join('；') }, 422)
    return json(d.remote.snapshot())
  }

  if (p === '/api/pairing/reconnect' && req.method === 'POST') {
    d.remote.reconnect()
    return json(d.remote.snapshot())
  }

  if (p === '/api/pairing' && req.method === 'GET') return json(d.remote.snapshot())

  return null
}
