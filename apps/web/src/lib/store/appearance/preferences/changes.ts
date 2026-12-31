/** 设备写入开始时捕获当前账号的提交函数，换账号后不得重用。 */
import type { AccountSettings } from '@qywork/core'

type Save = (patch: AccountSettings) => void
export let saveAccountSettings: Save | undefined
export let flushAccountSettings: (() => Promise<void>) | undefined

export function bindAccountSettings(save: Save | undefined, flush?: () => Promise<void>) {
  saveAccountSettings = save
  flushAccountSettings = flush
}
