import type { Store } from '@qywork/store'
import { redactSecrets } from '@qywork/tools'
import { collectSecrets, type QyConfig } from './config.ts'
import { requestLedger } from './request-ledger.ts'

export { saveUsage } from './request-ledger.ts'

export function requestPersistence(store: Store, config: QyConfig) {
  const clean = (value: string) => redactSecrets(value, collectSecrets(config))
  return requestLedger(store, clean)
}
