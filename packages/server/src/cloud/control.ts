/** 本人控制会话只交给主站设备接口。系统凭据服务不可用时仅保存在本机进程内。 */
import { createHash } from 'node:crypto'

export interface ControlSession {
  deviceId: string
  controlToken: string
}

const service = 'dev.qywork.control'

/** 安卓凭据由宿主按连接进程身份校验并通过系统密钥库保存。 */
async function androidSecret(name: string, method: 'GET' | 'PUT' | 'DELETE', value?: string) {
  const socket = process.env.QYWORK_HOST_SOCKET
  if (!socket) return null
  const response = await fetch(`http://host/secrets/${name}`, {
    unix: socket,
    method,
    ...(value ? { body: value } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  })
  return response.status === 200 ? response.text() : null
}

export class DeviceControl {
  private entry: { name: string; session: Promise<ControlSession | null> } | null = null
  private writing = Promise.resolve()

  constructor(private readonly origin: string) {}

  /** 不在系统凭据名称中暴露设备密钥。重新登记的同名设备不得沿用原会话。 */
  private name(key: string): string {
    return createHash('sha256').update(`${this.origin}\n${key}`).digest('hex')
  }

  get(key: string): Promise<ControlSession | null> {
    const name = this.name(key)
    if (this.entry?.name !== name) this.entry = { name, session: this.read(name) }
    return this.entry.session
  }

  private async read(name: string): Promise<ControlSession | null> {
    try {
      const stored =
        process.platform === 'android'
          ? await androidSecret(name, 'GET')
          : await Bun.secrets.get({ service, name })
      if (!stored) return null
      const value = JSON.parse(stored) as Partial<ControlSession>
      return typeof value.deviceId === 'string' && typeof value.controlToken === 'string'
        ? { deviceId: value.deviceId, controlToken: value.controlToken }
        : null
    } catch {
      return null
    }
  }

  /** 补验证与退出按发生顺序保存；迟到的过期答复不得使新会话失效。 */
  set(key: string, session: ControlSession | null): Promise<void> {
    const name = this.name(key)
    this.entry = { name, session: Promise.resolve(session) }
    this.writing = this.writing.then(async () => {
      try {
        if (process.platform === 'android') {
          if (session) await androidSecret(name, 'PUT', JSON.stringify(session))
          else await androidSecret(name, 'DELETE')
        } else if (session) await Bun.secrets.set({ service, name, value: JSON.stringify(session) })
        else await Bun.secrets.delete({ service, name })
      } catch {
        // 不将控制凭据写入配置、日志或工作区。
      }
    })
    return this.writing
  }
}
