/** 画布发送前报价。云端官方价由持有路由与价目的网关计算，不将上游型号写入电脑端。 */
import { lookupMediaModel, quoteMedia } from '@qywork/ai'
import type { MediaQuote } from '@qywork/core'
import type { ResolvedMediaModel } from '@qywork/runtime'

export async function canvasMediaQuote(
  target: ResolvedMediaModel,
  params: Record<string, unknown>,
  inputs: { images: number; videos: number; audios: number },
  signal: AbortSignal,
): Promise<MediaQuote | null> {
  const saved = target.spec
  if (!saved || !('cloud' in saved) || saved.cloud.unit !== null)
    return quoteMedia(lookupMediaModel(target.model, target.kind, saved), params, inputs)
  if (!target.baseUrl || !target.apiKey) return null
  const res = await fetch(`${target.baseUrl.replace(/\/+$/, '')}/v1/media/quote`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.apiKey}`,
      ...target.headers,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: target.model, params, inputs }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    redirect: 'error',
  })
  if (!res.ok) return null
  const body = (await res.json()) as { quote: MediaQuote | null }
  return body.quote
}
