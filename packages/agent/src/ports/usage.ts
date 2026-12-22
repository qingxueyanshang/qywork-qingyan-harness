import type { ProviderUsage } from '@qywork/ai'
import { definePort } from './key.ts'

/** 仅查询本轮原请求。实扣与用量一起返回，未结算时不提交估量。 */
export const CloudUsagePort =
  definePort<
    (
      requestId: string,
      signal: AbortSignal,
    ) => Promise<{ usage: ProviderUsage | null; cost: number; estimated?: boolean } | undefined>
  >('cloud-usage')
