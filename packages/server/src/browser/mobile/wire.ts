/** 手机浏览器的本机调用。网页脚本没有宿主通道，不能提供归属、请求身份或磁盘路径。 */
import type { BrowserRefusal } from '@qywork/tools'

export interface TransferFile {
  id: string
  name: string
  bytes: number
}
export interface MobileFiles {
  stage(
    paths: string[],
    signal: AbortSignal,
  ): Promise<{ files: TransferFile[]; dispose(): Promise<void> }>
  check(path: string, signal: AbortSignal): Promise<void>
  save(id: string, path: string, bytes: number, signal: AbortSignal): Promise<number>
  discard(id: string): Promise<void>
}

export interface Owner {
  epoch: string
  workspaceId: string
  conversationId: string
  owner: string
}

export type Operation =
  | { op: 'tabs' | 'release' }
  | { op: 'cancel'; targetId: string }
  | { op: 'bind' | 'close'; tabId: string }
  | { op: 'open'; url: string }
  | { op: 'show'; tabId?: string; url?: string }
  | { op: 'navigate'; tabId: string; action: 'goto' | 'back' | 'forward' | 'reload'; url?: string }
  | { op: 'page'; tabId: string; script: string; documentId?: string }
  | { op: 'tap'; tabId: string; documentId: string; x: number; y: number }
  | ({ op: 'upload'; tabId: string; documentId: string; files: TransferFile[] } & (
      | { chooserId: string }
      | { x: number; y: number }
    ))
  | {
      op: 'download'
      tabId: string
      documentId: string
      x: number
      y: number
      downloadId: string
      idleMs: number
    }

type Payload =
  | { op: 'ready' }
  | { op: 'close.conversation'; epoch: string; conversationId: string }
  | (Owner & Operation)
export type MobileCommand = Payload & { requestId: string }
export type MobileRequest = (input: MobileCommand, signal: AbortSignal) => Promise<unknown>
export type Data = Record<string, unknown>

const reasons = {
  browser_unavailable: '本机浏览器不可用或控制已结束',
  browser_busy: '标签页正在由其他任务操作',
  browser_disconnected: '浏览器连接已断开，请重新观察',
  stale_ref: '页面、元素或文件选择请求已更换，请重新观察',
  credential_path: '文件读取未获授权',
  browser_login_required: '请由本人在原页完成验证',
  invalid_argument: '页面、控件或操作参数无效',
  target_blocked: '目标当前无法接收操作，请重新观察',
  unsupported: '本机浏览器无法等效执行此操作，请由本人在原页完成',
  download_blocked: '下载未获授权或文件已存在',
  aborted: '浏览器操作已停止',
} satisfies Record<BrowserRefusal['errorKind'] | 'download_blocked' | 'aborted', string>

export class MobileError extends Error {
  constructor(
    readonly errorKind: keyof typeof reasons,
    readonly executed = false,
  ) {
    super(reasons[errorKind] + (executed ? '。操作可能已经生效，请勿重复执行' : ''))
  }
}

export function failure(code: unknown, sent: boolean) {
  const kind =
    typeof code === 'string' && Object.hasOwn(reasons, code)
      ? (code as keyof typeof reasons)
      : 'browser_disconnected'
  return new MobileError(kind, sent)
}

export function object(value: unknown): value is Data {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value)
}

/** 引擎仍需核对重定向、解析后的地址和应用入口；应用自身的本机服务从不交给任务页。 */
export function external(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new MobileError('invalid_argument')
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !host ||
    /(^|\.)localhost$|^127\.|^0\.|^\[(?:::1|::|::ffff:[^\]]+)\]$/.test(host)
  )
    throw new MobileError('unsupported')
  return url.href
}

/** 原生选取文件和下载可晚于页面回调。按请求号取消，连接中断或迟到结果不自动重发。 */
export async function exchange(
  request: MobileRequest,
  payload: Payload,
  signal?: AbortSignal,
  effect = false,
): Promise<Data> {
  if (signal?.aborted) throw new MobileError('aborted')
  const requestId = crypto.randomUUID()
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timeout =
    payload.op === 'download'
      ? null
      : setTimeout(abort, ['ready', 'release', 'cancel'].includes(payload.op) ? 3000 : 30000)
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(new MobileError(signal?.aborted ? 'aborted' : 'browser_disconnected', effect))
        if ('owner' in payload && payload.op !== 'cancel' && payload.op !== 'release') {
          const { epoch, owner, workspaceId, conversationId } = payload
          void exchange(request, {
            epoch,
            owner,
            workspaceId,
            conversationId,
            op: 'cancel',
            targetId: requestId,
          }).catch(() => {})
        }
      },
      { once: true },
    )
  })
  try {
    const reply = await Promise.race([
      request({ ...payload, requestId }, controller.signal),
      cancelled,
    ])
    if (!object(reply) || reply.requestId !== requestId)
      throw new MobileError('browser_disconnected', effect)
    if (reply.ok === false)
      throw failure(
        reply.errorKind,
        reply.executed === true || (effect && reply.executed !== false),
      )
    if (reply.ok !== true || !object(reply.data))
      throw new MobileError('browser_disconnected', effect)
    return reply.data
  } catch (err) {
    if (err instanceof MobileError) throw err
    throw new MobileError('browser_disconnected', effect)
  } finally {
    signal?.removeEventListener('abort', abort)
    if (timeout !== null) clearTimeout(timeout)
  }
}
