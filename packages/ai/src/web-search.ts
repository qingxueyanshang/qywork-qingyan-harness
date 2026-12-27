/** 图片查询校验与搜索结果解析，供官方接口和云端网关共用。 */

import { type CloudSearchHit, type ImageSearchQuery, imageSizeOf } from '@qywork/core'
import { checkUrl, shareablePageUrl } from './web-page.ts'

export const SEARCH_IMAGE_BYTES = 32 * 1024 * 1024
export const SEARCH_IMAGE_QUERY_MAX = 10_000

function coordinate(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : Number.NaN
}

function searchRegion(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as Record<string, unknown>
  if (Object.keys(r).some((k) => !['x_min', 'x_max', 'y_min', 'y_max'].includes(k))) return null
  const x_min = coordinate(r.x_min, 0)
  const y_min = coordinate(r.y_min, 0)
  const x_max = coordinate(r.x_max, 1)
  const y_max = coordinate(r.y_max, 1)
  return x_min < x_max && y_min < y_max ? { x_min, y_min, x_max, y_max } : null
}

/** 仅转发检索所需字段，失败时返回参数说明。 */
export async function imageSearchQuery(
  type: unknown,
  text: unknown,
  image: unknown,
): Promise<ImageSearchQuery | string> {
  if (type !== 'text_to_image' && type !== 'image_to_image') return '搜索类型无效'
  const query = typeof text === 'string' ? text.trim() : ''
  if (
    (type === 'text_to_image' || text !== undefined) &&
    (!query ||
      query.length > 2 * SEARCH_IMAGE_QUERY_MAX ||
      [...query].length > SEARCH_IMAGE_QUERY_MAX)
  )
    return `图片搜索词须为 1–${SEARCH_IMAGE_QUERY_MAX} 个字符`
  if (type === 'text_to_image') return image === undefined ? { type, query } : '以文搜图不接受图片'
  if (!image || typeof image !== 'object') return '以图搜图须提供图片'
  const { url, base64, region } = image as Record<string, unknown>
  const area = region === undefined ? undefined : searchRegion(region)
  if (area === null) return '区域坐标须在 0 到 1 之间，且 x_min < x_max、y_min < y_max'
  const crop = area ? { region: area } : {}
  const hint = query ? { query } : {}
  if (typeof url === 'string' && base64 === undefined) {
    if (url.length > 2 * 8192) return '图片地址不能超过 8192 个字符'
    const address = shareablePageUrl(url.trim())
    if (!address || !(await checkUrl(address)).allowed) return '请提供有效的公开图片地址'
    return { type, ...hint, image: { url: address, ...crop } }
  }
  if (typeof base64 !== 'string' || url !== undefined) return '图片地址与图片内容须提供且仅提供一项'
  if (base64.length > Math.ceil(SEARCH_IMAGE_BYTES / 3) * 4) return '图片不能超过 32 MiB'
  if (!base64 || base64.length % 4 || /[^A-Za-z0-9+/]/.test(base64.replace(/={1,2}$/, '')))
    return '图片内容须为标准 Base64'
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length > SEARCH_IMAGE_BYTES) return '图片不能超过 32 MiB'
  const size = imageSizeOf(bytes)
  if (!size) return '图片须为 JPEG、PNG、GIF 或 WebP'
  if ([size.width, size.height].some((n) => n < 10 || n > 8192)) return '图片宽高须为 10–8192 像素'
  return { type, ...hint, image: { base64, ...crop } }
}

function link(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value)
}

/** 网页结果不能代替图片结果。临时链接须原样保留。 */
export function searchHits(
  body: unknown,
  type?: ImageSearchQuery['type'],
): CloudSearchHit[] | null {
  const data = body as { type?: unknown; results?: unknown } | null
  if (!Array.isArray(data?.results) || (type && data.type !== type)) return null
  const hits: CloudSearchHit[] = []
  for (const r of data.results as Record<string, unknown>[]) {
    if (typeof r?.title !== 'string' || typeof r.url !== 'string') continue
    const hit: CloudSearchHit = {
      title: r.title,
      url: r.url,
      snippet: typeof r.snippet === 'string' ? r.snippet : '',
      date: typeof r.date === 'string' ? r.date : null,
      site: typeof r.site_name === 'string' ? r.site_name : null,
    }
    if (type) {
      const img = r.image as Record<string, unknown> | undefined
      if (!img) continue
      hit.image = {
        ...(link(img.originurl) ? { original: img.originurl } : {}),
        ...(link(img.url) ? { url: img.url } : {}),
        ...(link(img.thumbnail_url) ? { thumbnail: img.thumbnail_url } : {}),
        ...(typeof img.image_alt === 'string' && img.image_alt ? { alt: img.image_alt } : {}),
      }
    }
    hits.push(hit)
  }
  return type && data.results.length && !hits.length ? null : hits
}
