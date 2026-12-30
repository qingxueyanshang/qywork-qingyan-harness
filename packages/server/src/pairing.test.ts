/** 覆盖 pairing.ts 的本机与远程凭据、隧道控制帧校验及配对地址。 */
import { describe, expect, setSystemTime, test } from 'bun:test'
import { decodePairingUrl, encodePairingUrl, parseControl } from '@qywork/core'
import { Pairing, REMOTE_TOKEN_TTL_MS } from './pairing.ts'

describe('配对令牌', () => {
  test('令牌可自行校验，错误令牌被拒绝', () => {
    const p = new Pairing()
    expect(p.verify(p.token)).toBe(true)
    expect(p.verify('0'.repeat(p.token.length))).toBe(false)
    expect(p.verify('')).toBe(false)
    expect(p.verify(null)).toBe(false)
  })

  test('外部注入的令牌被原样采用：鉴权只接受这一个持有者', () => {
    const p = new Pairing({ token: 'injected-by-desktop' })
    expect(p.token).toBe('injected-by-desktop')
    expect(p.verify('injected-by-desktop')).toBe(true)
    expect(p.verify('injected-by-deskto')).toBe(false)
  })

  test('仅显式声明能力的设备支持独立配对，撤销须携带字符串令牌', () => {
    const hello = { type: 'hello', protocol: 2, key: 'test' } as const
    expect(parseControl(JSON.stringify(hello))).toEqual(hello)
    expect(parseControl(JSON.stringify({ ...hello, scopedPairing: 1 }))).toBeNull()
    expect(parseControl(JSON.stringify({ ...hello, scopedPairing: true }))).toEqual({
      ...hello,
      scopedPairing: true,
    })
    expect(parseControl('{"type":"pair.revoke"}')).toBeNull()
    expect(parseControl('{"type":"pair.revoke","token":false}')).toBeNull()
  })

  test('有效期从签发时起算，过期时关闭所有剩余连接且不能恢复', () => {
    const p = new Pairing()
    const now = Date.now()
    const closed: string[] = []
    try {
      setSystemTime(now)
      const { token } = p.issueRemote()
      expect(p.verify(p.token, true)).toBe(false)
      expect(p.verify(token)).toBe(false)
      expect(new Pairing().verify(token, true)).toBe(false)
      const off = p.onRevoke(token, () => closed.push('ended'))
      off()
      p.onRevoke(token, () => closed.push('ws'))
      p.onRevoke(token, () => closed.push('browser'))
      setSystemTime(now + REMOTE_TOKEN_TTL_MS - 1)
      expect(p.verify(token, true)).toBe(true)
      setSystemTime(now + REMOTE_TOKEN_TTL_MS)
      expect(p.verify(token, true)).toBe(false)
      expect(closed).toEqual(['ws', 'browser'])
      setSystemTime(now)
      expect(p.verify(token, true)).toBe(false)
      expect(p.verify(p.token)).toBe(true)
    } finally {
      setSystemTime()
      p.revokeAll()
    }
  })

  test('设备页面地址的入口为 `/`，令牌放在 fragment 中，不放入 query（不会被日志与 Referer 捕获）', () => {
    const p = new Pairing({ deviceName: 'testbox' })
    const url = encodePairingUrl({
      url: 'https://abc.example.com',
      token: p.token,
      deviceName: p.deviceName,
    })
    const [beforeHash] = url.split('#')
    expect(beforeHash).toBe('https://abc.example.com/')
    expect(url).toContain('#')

    const decoded = decodePairingUrl(url)
    expect(decoded?.token).toBe(p.token)
    expect(decoded?.deviceName).toBe('testbox')
  })
})
