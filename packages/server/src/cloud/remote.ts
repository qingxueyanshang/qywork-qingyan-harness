/**
 * 云端隧道与远程访问：已登录云端账号时连接隧道（云端的推送通道）；配置 `remote` 为 true 时另运行远程监听器，
 * 隧道转发设备页面的请求。开关只决定是否应答设备页面，不决定隧道是否连接。
 *
 * 不变量：
 * - 开关只保存在配置中（经 `writeConfig` 写入）；隧道与监听器的启停只由 `sync` 按配置与登录状态决定。
 *   登录、退出与开关变化后都调用 `sync`；开关变化时隧道重新连接，`hello.remote` 随之更新。
 * - 停止时关闭远程监听器的全部连接，手机上已打开的页面立即断开。
 * - 隧道以「设备已被移除」关闭时，经 `onRevoked` 删除本地的云端接口，与网关返回 `device_revoked` 的处理相同。
 * - `tunnel` 为 false 时从不连接云端，理由见 `ServeOptions.remote`。
 * - 隧道被同一设备的另一条连接替换后不自动重连（见 `tunnel.ts`），由用户经 `reconnect` 重新连接。
 * - 连上与断开、停止经 `onPushChannel` 告知账号，云端的推送帧经 `onPush` 转交。
 * - 一轮结束的通知（`notify`）只在开启远程访问时上送：手机上的通知打开设备页面。
 */

import { log, type TunnelPush } from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import { writeConfig } from '../api/config.ts'
import { cloudProviderOf } from './account.ts'
import { TunnelClient, type TunnelClientOptions, type TunnelStatus } from './tunnel.ts'

/** 远程监听器：只绑定 127.0.0.1 的随机端口，`start` 返回端口，重复调用返回同一个。 */
export interface RemoteListener {
  start(): number
  stop(): void
}

export interface RemoteSnapshot {
  /** 已登录云端账号。为 false 时界面不显示远程访问。 */
  available: boolean
  enabled: boolean
  /** 隧道状态；未开启远程访问或未登录时为 null。 */
  tunnel: TunnelStatus | null
}

export interface RemoteAccessDeps {
  config: QyConfig
  origin: string | null
  /** 为 false 时不连接云端隧道，开关仍可读写。 */
  tunnel: boolean
  listener: RemoteListener
  pairing: TunnelClientOptions['pairing']
  onRevoked: () => Promise<void>
  /** 推送通道连上（true）或断开、停止（false）。 */
  onPushChannel?: (online: boolean) => void
  onPush?: (type: TunnelPush) => void
  onProgress?: TunnelClientOptions['onProgress']
  backoffMs?: TunnelClientOptions['backoffMs']
}

export class RemoteAccess {
  private tunnel: TunnelClient | null = null
  private key: string | null = null
  /** 当前隧道连接时的开关取值。 */
  private remote = false
  private status: TunnelStatus | null = null

  constructor(private readonly deps: RemoteAccessDeps) {}

  snapshot(): RemoteSnapshot {
    const enabled = this.deps.config.remote === true
    return {
      available: this.deviceKey() !== null,
      enabled,
      tunnel: enabled ? this.status : null,
    }
  }

  /** 写入开关并按新值启停。配置校验失败时返回问题列表，不改变运行状态。 */
  async setEnabled(on: boolean): Promise<string[] | null> {
    const result = await writeConfig(this.deps.config, (current) => {
      const { remote: _remote, ...rest } = current
      return on ? { ...rest, remote: true } : rest
    })
    if (result instanceof Response) return [`配置写入失败（${result.status}）`]
    if ('problems' in result) return result.problems
    this.sync()
    return null
  }

  sync(): void {
    const key = this.deviceKey()
    const remote = this.deps.config.remote === true
    const want = this.deps.tunnel && key !== null
    if (want && this.tunnel && this.key === key && this.remote === remote) return
    this.halt()
    if (!want || !this.deps.origin) return
    this.key = key
    this.remote = remote
    this.status = { state: 'connecting' }
    const tunnel = new TunnelClient({
      apiOrigin: this.deps.origin,
      key,
      localPort: remote ? this.deps.listener.start() : null,
      pairing: this.deps.pairing,
      onStatus: (status) => {
        if (this.tunnel !== tunnel) return
        this.status = status
        this.deps.onPushChannel?.(status.state === 'online')
        // 删除本地云端接口要写入配置文件，写入失败时记录日志：不处理时成为未处理的拒绝，服务进程随之退出。
        if (status.state === 'revoked') {
          void this.deps.onRevoked().then(
            () => this.sync(),
            (err: unknown) =>
              log.error(
                'cloud',
                `设备已被移除，删除本地云端接口失败：${err instanceof Error ? err.message : String(err)}`,
              ),
          )
        }
      },
      ...(this.deps.onPush ? { onPush: this.deps.onPush } : {}),
      ...(this.deps.onProgress ? { onProgress: this.deps.onProgress } : {}),
      ...(this.deps.backoffMs ? { backoffMs: this.deps.backoffMs } : {}),
    })
    this.tunnel = tunnel
    tunnel.start()
  }

  /** 丢弃当前隧道并按配置重新连接；用于被另一个进程替换之后。 */
  reconnect(): void {
    if (this.status?.state === 'online' || this.status?.state === 'connecting') return
    this.halt()
    this.sync()
  }

  /** 上送一轮结束的通知；未开启远程访问或隧道未连接时不发送。 */
  notify(...args: Parameters<TunnelClient['notify']>): void {
    if (this.remote) this.tunnel?.notify(...args)
  }

  stop(): void {
    this.halt()
  }

  private halt(): void {
    if (this.tunnel) this.deps.onPushChannel?.(false)
    this.tunnel?.stop()
    this.tunnel = null
    this.key = null
    this.remote = false
    this.status = null
    this.deps.pairing.revokeAll()
    this.deps.listener.stop()
  }

  private deviceKey(): string | null {
    if (!this.deps.origin) return null
    return cloudProviderOf(this.deps.config, this.deps.origin)?.apiKey ?? null
  }
}
