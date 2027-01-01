/** 一台手机一个浏览器。账号代次、页面与控制归属由原生宿主裁决，执行端只保存本次观察和在途操作。 */
import type { BrowserCapability } from '@qywork/core'
import type { BrowserPort } from '@qywork/tools'
import { execution } from './execution.ts'
import {
  exchange,
  external,
  identifier,
  MobileError,
  type MobileFiles,
  type MobileRequest,
  type Owner,
} from './wire.ts'

export type { MobileCommand, MobileFiles, MobileRequest } from './wire.ts'

export interface MobileBrowser {
  refresh(): Promise<boolean>
  disconnect(): Promise<void>
  capability(): BrowserCapability
  onChange(listener: (capability: BrowserCapability) => void): () => void
  available(): boolean
  portFor(conversationId: string, workspaceId: string): BrowserPort
  show(
    conversationId: string,
    workspaceId: string,
    input: { tabId?: string; url?: string },
  ): Promise<void>
  closeConversation(conversationId: string): Promise<void>
  stop(): Promise<void>
}

export function createMobileBrowser(
  request: MobileRequest,
  files: MobileFiles,
  enabled: () => boolean,
): MobileBrowser {
  let epoch: string | null = null
  let stopped = false
  let checking: Promise<boolean> | undefined
  const controls = new Map<Owner, ReturnType<typeof execution>>()
  const listeners = new Set<(capability: BrowserCapability) => void>()
  const capability = (): BrowserCapability => ({
    connected: epoch !== null,
    runtimeSupported: epoch !== null,
  })
  const available = () => epoch !== null && enabled() && !stopped
  const scope = (conversationId: string, workspaceId: string) => {
    if (!epoch || stopped) throw new MobileError('browser_unavailable')
    if (!identifier(conversationId) || !identifier(workspaceId))
      throw new MobileError('invalid_argument')
    return { epoch, workspaceId, conversationId, owner: crypto.randomUUID() }
  }
  const release = async (conversationId?: string) => {
    const pending = []
    for (const [identity, control] of controls) {
      if (conversationId === undefined || identity.conversationId === conversationId)
        pending.push(control.port.release())
    }
    await Promise.allSettled(pending)
  }
  function change(next: string | null) {
    const changed = (epoch === null) !== (next === null)
    epoch = next
    const pending = release()
    if (changed) for (const listener of listeners) listener(capability())
    return pending
  }
  // 切换资料时立即撤销已发布的能力，旧握手不能恢复旧资料或清除下一次探测。
  function disconnect() {
    checking = undefined
    return change(null)
  }
  return {
    disconnect,
    refresh() {
      if (stopped) return Promise.resolve(false)
      if (checking) return checking
      const current: Promise<boolean> = exchange(request, { op: 'ready' })
        .catch(() => null)
        .then(async (data) => {
          if (checking !== current) return false
          const next =
            data?.ready === true && data.isolated === true && identifier(data.epoch)
              ? data.epoch
              : null
          if (epoch !== next) await change(next)
          return checking === current && epoch !== null
        })
        .finally(() => {
          if (checking === current) checking = undefined
        })
      checking = current
      return current
    },
    capability,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    available,
    portFor(conversationId, workspaceId) {
      if (!available()) throw new MobileError('browser_unavailable')
      const identity = scope(conversationId, workspaceId)
      const control = execution(
        identity,
        request,
        files,
        () => available() && epoch === identity.epoch,
        () => controls.delete(identity),
      )
      controls.set(identity, control)
      return control.port
    },
    async show(conversationId, workspaceId, input) {
      const identity = scope(conversationId, workspaceId)
      const { tabId, url } = input
      if (tabId !== undefined && (!identifier(tabId) || url !== undefined))
        throw new MobileError('invalid_argument')
      if (tabId) {
        for (const [key, control] of controls) {
          if (key.conversationId === conversationId && key.workspaceId === workspaceId)
            control.takeOver(tabId)
        }
      }
      await exchange(
        request,
        {
          ...identity,
          op: 'show',
          ...(tabId ? { tabId } : {}),
          ...(url !== undefined ? { url: external(url) } : {}),
        },
        undefined,
        true,
      )
      if (epoch !== identity.epoch) throw new MobileError('browser_disconnected', true)
    },
    async closeConversation(conversationId) {
      const previous = epoch
      await release(conversationId)
      if (previous && previous === epoch)
        await exchange(
          request,
          { op: 'close.conversation', epoch: previous, conversationId },
          undefined,
          true,
        )
    },
    async stop() {
      stopped = true
      await disconnect()
      listeners.clear()
    },
  }
}
