/** 仅供安卓本机服务装配。原生宿主在私有套接字上核实服务进程，不开放网络地址。 */
import { globalScopeRoot } from '@qywork/agent'
import { androidFiles } from './files.ts'
import { createMobileBrowser } from './port.ts'
import { MobileError, type MobileRequest } from './wire.ts'

export {
  createMobileBrowser,
  type MobileBrowser,
  type MobileFiles,
  type MobileRequest,
} from './port.ts'

export function androidRequest(socket: string): MobileRequest {
  return async (input, signal) => {
    const body = JSON.stringify(input)
    if (Buffer.byteLength(body) > 65536) throw new MobileError('invalid_argument')
    const response = await fetch('http://host/browser', {
      unix: socket,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal,
      redirect: 'error',
    })
    if (!response.ok) throw new MobileError('browser_unavailable', input.op !== 'ready')
    return response.json()
  }
}

export function createAndroidBrowser(enabled: () => boolean) {
  if (process.platform !== 'android' || !process.env.QYWORK_HOST_SOCKET) return null
  const socket = process.env.QYWORK_HOST_SOCKET
  const request = androidRequest(socket)
  let expected = ''
  let confirmed = ''
  let pending = Promise.resolve()
  const bound = () => confirmed !== '' && confirmed === expected
  const controller = createMobileBrowser(
    async (input, signal) => {
      if (!bound()) throw new MobileError('browser_unavailable')
      return request(input, signal)
    },
    androidFiles(globalScopeRoot()),
    () => bound() && enabled(),
  )

  // 退出立即禁止请求。按确认顺序切换原生资料，避免上次登录的异步结果覆盖新身份。
  function identify(origin: string, account: string | null) {
    const profile = account ? Bun.CryptoHasher.hash('sha256', `${origin}\0${account}`, 'hex') : ''
    if (profile === expected && confirmed === expected) return pending
    expected = profile
    confirmed = ''
    void controller.disconnect()
    const current = pending.then(async () => {
      const response = await fetch('http://host/browser/profile', {
        unix: socket,
        method: 'POST',
        redirect: 'error',
        body: profile,
        signal: AbortSignal.timeout(5000),
      }).catch(() => null)
      if (current !== pending || response?.status !== 204 || !profile) return
      confirmed = profile
      await controller.refresh()
    })
    pending = current
    return current
  }
  return Object.assign(controller, { identify })
}
