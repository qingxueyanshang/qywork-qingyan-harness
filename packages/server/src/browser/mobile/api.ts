/** 本机用户打开或接管原生浏览页。该入口不接收脚本、文件、执行者或握手身份。 */
import type { ConversationId } from '@qywork/core'
import { workspaceOf } from '@qywork/store'
import { type ApiRequestDeps, json } from '../../api/types.ts'
import type { MobileBrowser } from './port.ts'
import { identifier, MobileError, object } from './wire.ts'

export async function handleMobileBrowserApi(
  url: URL,
  req: Request,
  d: ApiRequestDeps,
  mobile: MobileBrowser | null,
): Promise<Response | null> {
  if (url.pathname !== '/api/browser/show') return null
  if (d.remoteClient || req.method !== 'POST')
    return json({ error: 'forbidden', message: '仅可在执行设备打开浏览器' }, 403)
  if (!mobile) return json({ error: 'unavailable', message: '本机浏览器未连接' }, 409)
  const body: unknown = await req.json().catch(() => null)
  if (
    !object(body) ||
    Object.keys(body).some((key) => !['tabId', 'conversationId', 'url'].includes(key)) ||
    !identifier(body.conversationId) ||
    (body.tabId !== undefined && !identifier(body.tabId)) ||
    (body.url !== undefined && typeof body.url !== 'string') ||
    workspaceOf(d.store, body.conversationId as ConversationId)?.id !== d.workspaceId
  )
    return json({ error: 'invalid', message: '页面或会话无效' }, 400)
  try {
    if (!(await mobile.refresh())) throw new MobileError('browser_unavailable')
    await mobile.show(body.conversationId, d.workspaceId, {
      ...(body.tabId !== undefined ? { tabId: body.tabId } : {}),
      ...(body.url !== undefined ? { url: body.url } : {}),
    })
    return json({ ok: true })
  } catch (error) {
    return json(
      {
        error: 'browser',
        message: error instanceof MobileError ? error.message : '无法打开本机浏览器',
      },
      409,
    )
  }
}
