/** 生成单价表的键与覆盖范围。分辨率单独计价时使用规格原值，其余档位使用规范的 JSON 三元组。 */
import type { MediaMeterParams } from './media.ts'
import type { MediaParamSpec } from './media-params.ts'

interface PriceSpec {
  params: readonly MediaParamSpec[]
  resolutionBySize?: Readonly<Record<string, string>>
}

/** 可选时长只含确定的正整数秒，不包含由接口决定的自动时长。 */
function secondsOf(param: MediaParamSpec | undefined): number[] {
  if (!param) return []
  if (param.values) {
    const values = param.values.map(Number).filter((s) => Number.isSafeInteger(s) && s > 0)
    return [...new Set(values)].sort((a, b) => a - b)
  }
  const { min, max } = param
  if (
    param.type !== 'integer' ||
    min === undefined ||
    max === undefined ||
    !Number.isSafeInteger(min) ||
    !Number.isSafeInteger(max)
  )
    return []
  const first = Math.max(1, min)
  return Array.from({ length: max - first + 1 }, (_, i) => first + i)
}

export function mediaPriceDimensions(spec: PriceSpec, names: MediaMeterParams) {
  const param = (name: string | undefined) => spec.params.find((p) => p.name === name)
  const resolution = param(names.resolution)
  const bySize = spec.resolutionBySize
  const resolutions = resolution
    ? (resolution.values ?? []).map(String)
    : bySize && param('size')
      ? Object.values(bySize)
      : []
  return {
    resolutions: [...new Set(resolutions)],
    qualities: [...new Set((param(names.quality ?? 'quality')?.values ?? []).map(String))],
    seconds: secondsOf(param(names.seconds)),
  }
}

type Tier = [string | null, string | null, number | null]

/** 同一档位只有一种键，避免 JSON 空白、转义或数字写法不同导致重复计价项。 */
function parseTier(key: string): Tier | null {
  if (!key.trim()) return null
  if (!key.trimStart().startsWith('[')) return [key, null, null]
  let row: unknown
  try {
    row = JSON.parse(key)
  } catch {
    return null
  }
  if (!Array.isArray(row) || row.length !== 3 || JSON.stringify(row) !== key) return null
  const [r, q, s] = row
  if (r !== null && (typeof r !== 'string' || !r.trim())) return null
  if (q !== null && (typeof q !== 'string' || !q.trim())) return null
  if (s !== null && (!Number.isSafeInteger(s) || s <= 0)) return null
  if (q === null && s === null) return null
  return [r, q, s]
}

/** 日志保留实际价格键，展示时只列出参与计价的条件。 */
export function mediaTierLabel(key: string): string {
  const tier = parseTier(key)
  if (!tier) return key
  const [r, q, s] = tier
  return [r, q, s === null ? null : `≤${s}秒`].filter(Boolean).join(' · ')
}

/** 所有档位使用相同的维度与时长区间。每个键均在规格内且唯一时，项数等于笛卡尔积即为完整覆盖。 */
export function mediaPriceTiers(
  price: Readonly<Record<string, number>>,
  dimensions: ReturnType<typeof mediaPriceDimensions>,
) {
  const { resolutions, qualities, seconds } = dimensions
  const bounds = new Set<number>()
  const keys = Object.keys(price)
  let first: Tier | undefined
  for (const key of keys) {
    if (!Number.isFinite(price[key]) || price[key]! <= 0) return '档位单价须为正数'
    const tier = parseTier(key)
    if (!tier) return '单价档位的格式不合法或重复'
    first ??= tier
    const axes = first
    if (tier.some((v, i) => (v === null) !== (axes[i] === null))) return '单价表的计价维度不一致'
    const [r, q, s] = tier
    if (r !== null) {
      if (!resolutions.length) return '该型号没有分辨率参数，不能按档位定价'
      if (!resolutions.includes(r)) return `不支持的分辨率档位：${r}`
    }
    if (q !== null && !qualities.includes(q)) return `不支持的画质档位：${q}`
    if (s !== null) {
      if (!seconds.includes(s)) return `不支持的时长上界：${s} 秒`
      bounds.add(s)
    }
  }
  if (!first) return '单价表不能为空'
  const resolution = first[0] !== null
  const quality = first[1] !== null
  const upper = [...bounds].sort((a, b) => a - b)
  if (upper.length && upper.at(-1) !== seconds.at(-1))
    return `时长区间须覆盖至 ${seconds.at(-1)} 秒`
  const expected =
    (resolution ? resolutions.length : 1) * (quality ? qualities.length : 1) * (upper.length || 1)
  if (keys.length !== expected) {
    if (!quality && !upper.length) {
      const missing = resolutions.filter((v) => !Object.hasOwn(price, v))
      return `缺少分辨率档位的单价：${missing.join('、')}`
    }
    return '单价表未覆盖全部档位组合'
  }
  return { resolution, quality, upper }
}
