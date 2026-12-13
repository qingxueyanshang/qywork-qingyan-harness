/** 云端生成按请求参数计量。上架校验、预扣与电脑端报价共用规格、单价表和计量结果。 */
import {
  type MediaKind,
  type MediaMeterParams,
  type MediaOutput,
  type MediaParamSpec,
  type MediaUnit,
  mediaParamProblem,
  mediaParamValues,
  mediaPriceDimensions,
  mediaPriceTiers,
  resolveMediaParam,
  type StoredMediaSpec,
  type UnitPrice,
} from '@qywork/core'
import {
  cloudModelSpec as catalogCloudSpec,
  lookupMediaModel as catalogModel,
  findMediaModel,
  type MediaModelSpec,
  meterFromParams,
  meterParamsFor,
  meterParamsOf,
} from './catalog.ts'

export { MEDIA_UNITS, type MediaUnit, type UnitPrice } from '@qywork/core'

/** 各类别可选的计费单位，第一项为默认值。 */
export const UNITS_BY_OUTPUT: Readonly<Record<MediaOutput, readonly MediaUnit[]>> = {
  image: ['image', 'request'],
  video: ['second', 'request'],
  audio: ['10k_chars', 'request'],
}

/** 一次生成的计量。resolution 保存单价表的完整键，结算时只调整数量，不重新选档。 */
export interface UnitMeter {
  units: number
  resolution?: string
}

interface MeteredModel {
  id: string
  kind: MediaKind
  spec?: StoredMediaSpec
}

/** 协议映射沿用目录参数表时，其计量参数名也取自目录协议。渠道规格由对应的上游协议定义。 */
function meterNames(id: string, kind: MediaKind, spec?: StoredMediaSpec) {
  if (spec && 'cloud' in spec) return spec.cloud.spec.meter
  if (spec && 'channel' in spec) return meterParamsFor(kind)
  const base = findMediaModel(spec?.base ?? id)
  const mapping = base?.mappings?.[kind]
  return meterParamsFor(base && mapping && !mapping.params ? base.kind : kind)
}

/** 下发参数表与云端实际计量共用参数名。 */
export function cloudModelSpec(id: string, kind: MediaKind, spec?: StoredMediaSpec) {
  return { ...catalogCloudSpec(id, kind, spec), meter: { ...meterNames(id, kind, spec) } }
}

function combinedPrice(price: UnitPrice): price is Readonly<Record<string, number>> {
  return (
    typeof price !== 'number' && Object.keys(price).some((key) => key.trimStart().startsWith('['))
  )
}

function measure(
  spec: MediaModelSpec,
  names: MediaMeterParams,
  unit: MediaUnit,
  price: UnitPrice,
  params: Record<string, unknown>,
  prompt: string | null,
  images: number,
): UnitMeter | null {
  if (!combinedPrice(price)) return meterFromParams(spec, names, unit, price, params, prompt)
  const dimensions = mediaPriceDimensions(spec, names)
  const tiers = mediaPriceTiers(price, dimensions)
  if (typeof tiers === 'string') return null
  const values = mediaParamValues(spec.params, params)
  const resolved = { ...params }
  const value = (param: MediaParamSpec | undefined) => {
    if (!param) return undefined
    const p = resolveMediaParam(param, '', values, images)
    const v = params[p.name] === undefined ? p.default : params[p.name]
    if (mediaParamProblem(p, v) !== null) return undefined
    resolved[p.name] = v
    return v
  }
  const p = meterParamsOf(spec, names)
  let resolution: string | null = null
  let quality: string | null = null
  let upper: number | null = null
  if (tiers.resolution) {
    const param =
      spec.params.find((x) => x.name === names.resolution) ??
      spec.params.find((x) => x.name === 'size')
    const v = value(param)
    if (!param || v === undefined) return null
    resolution = p.resolution?.of({ [param.name]: v }) ?? null
    if (!resolution) return null
  }
  if (tiers.quality) {
    const v = value(spec.params.find((x) => x.name === (names.quality ?? 'quality')))
    if (v === undefined) return null
    quality = String(v)
  }
  if (tiers.upper.length || unit === 'second') {
    const seconds = Number(value(p.seconds))
    if (!(seconds > 0)) return null
    if (tiers.upper.length) {
      if (!dimensions.seconds.includes(seconds)) return null
      upper = tiers.upper.find((s) => s >= seconds) ?? null
      if (upper === null) return null
    }
  }
  const key = JSON.stringify([resolution, quality, upper])
  if (!Object.hasOwn(price, key)) return null
  const meter = meterFromParams(spec, names, unit, price[key]!, resolved, prompt)
  return meter && { units: meter.units, resolution: key }
}

/** 按参数推算计量。缺少计价参数或无法匹配唯一档位时返回 null。 */
export function meterMedia(
  model: MeteredModel,
  unit: MediaUnit,
  price: UnitPrice,
  request: { params: Record<string, unknown>; prompt: string; images?: number },
): UnitMeter | null {
  const spec = catalogModel(model.id, model.kind, model.spec)
  return measure(
    spec,
    meterNames(model.id, model.kind, model.spec),
    unit,
    price,
    request.params,
    request.prompt,
    request.images ?? 0,
  )
}

/** 云端单价表的本地报价沿用目录的金额计算，计量传入完整的价格键。 */
export function lookupMediaModel(
  id: string,
  kind: MediaKind,
  saved?: StoredMediaSpec,
): MediaModelSpec {
  const model = catalogModel(id, kind, saved)
  if (!saved || !('cloud' in saved) || !model.price) return model
  const { spec, unit, unitPrice } = saved.cloud
  if (unit === null || !combinedPrice(unitPrice)) return model
  return {
    ...model,
    price: {
      ...model.price,
      usageOf(params, inputs) {
        const meter = measure(model, spec.meter, unit, unitPrice, params, null, inputs.images)
        if (!meter?.resolution) return null
        const tier = { resolution: meter.resolution }
        if (unit === 'image') return { ...tier, images: meter.units }
        if (unit === 'second') return { ...tier, seconds: meter.units }
        return tier
      },
    },
  }
}

/** 计量对应的金额，单位与单价相同。缺失单价不能记为零。 */
export function unitAmount(price: UnitPrice, meter: UnitMeter): number {
  if (typeof price === 'number') return price * meter.units
  if (!meter.resolution || !Object.hasOwn(price, meter.resolution))
    throw new Error('计量未命中单价表')
  return price[meter.resolution]! * meter.units
}

/** 校验计费单位、计价维度及档位覆盖范围。 */
export function unitProblem(
  model: MeteredModel,
  output: MediaOutput,
  unit: MediaUnit,
  price: UnitPrice,
): string | null {
  if (!UNITS_BY_OUTPUT[output].includes(unit)) return '计费单位与类别不符'
  const spec = catalogModel(model.id, model.kind, model.spec)
  const names = meterNames(model.id, model.kind, model.spec)
  if (unit === 'second' && !meterParamsOf(spec, names).seconds)
    return '该型号没有时长参数，不能按秒计费'
  if (typeof price === 'number') return null
  const tiers = mediaPriceTiers(price, mediaPriceDimensions(spec, names))
  return typeof tiers === 'string' ? tiers : null
}
