/** 独占宿主连接。工作区只登记逻辑根，容器的物理路径不进入账本。 */
import { log } from '@qywork/core'
import { recoverStaleRuns } from '../repos/runs.ts'
import { ContentStore } from './content.ts'
import type { Database, Hasher } from './driver.ts'
import { Store } from './store.ts'

export type { Database, Hasher } from './driver.ts'
export type { Store, ContentStore }
export { saveRequestEnvelope } from '../monitor/envelopes.ts'
export { type SavedCharge, savedCharges, saveRequestCharges } from '../repos/charges.ts'
export {
  createConversation,
  getConversation,
  listChildConversations,
  listConversations,
  setCompactionManifest,
  setConversationTitle,
} from '../repos/conversations.ts'
export { fileReadHash, recordFileRead } from '../repos/file-reads.ts'
export { appendMessage, listConversationHistoryPage, listMessages } from '../repos/messages.ts'
export {
  getWorkspace,
  getWorkspaceByPath,
  listWorkspaces,
  upsertWorkspace,
  workspaceOf,
} from '../repos/projects.ts'
export {
  latestAnchoredProviderRequest,
  latestSentProviderRequest,
  listProviderRequests,
  markProviderRequestContent,
  markProviderRequestFirstEvent,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  recordProviderRequestDiagnostic,
  settleProviderRequest,
} from '../repos/provider-requests.ts'
export {
  createRun,
  findRunByClientRequest,
  finishRun,
  getRun,
  listRunContextSnapshots,
  listRuns,
  markRunRunning,
  touchRun,
  updateRunUsage,
} from '../repos/runs.ts'
export {
  appendStep,
  appendTextToStep,
  compactionForRevision,
  failThinkingSteps,
  listSteps,
  markImagesUndelivered,
  markStepExecuting,
  recordCompactionStep,
  setStepNodeState,
  settledToolEvents,
  settleRunningSteps,
  settleToolStep,
  stepInExecution,
} from '../repos/steps.ts'
export { getResource, referencedContentHashes, registerResource } from '../resources.ts'
export { claimDueSchedules, createSchedule, deleteSchedule, listSchedules } from '../schedules.ts'
export { latestTodos } from '../todos.ts'
export { loadToolImages } from '../tool-images.ts'
export {
  recordMediaUsage,
  recordUsage,
  rememberMediaTask,
  summaryOutputPercentile,
} from '../usage.ts'

export interface MobileStorage {
  db: Database
  content: Database
  createSHA256(): Hasher
}

function enableWal(db: Database): void {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
}

function normalizeWorkspaceRoot(path: string): string {
  if (!/^\/projects\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(path)) {
    throw new Error('无效的本机项目根目录')
  }
  return path
}

/** 仅在取得账号私有库的独占权后调用一次，恢复期间不接受新请求。 */
export function openMobileStore(host: MobileStorage) {
  const close = () => {
    try {
      host.content.close()
    } finally {
      host.db.close()
    }
  }
  try {
    const store = new Store(host.db, { enableWal, normalizeWorkspaceRoot, process: null })
    const content = new ContentStore(host.content, () => host.createSHA256(), enableWal)
    while (store.migrateInBackground(content)) {
      // 宿主在专用串行队列上初始化，每一批单独提交。
    }
    const { corruptSteps } = recoverStaleRuns(store)
    if (corruptSteps.length) log.warn('store', '步骤记录损坏', { corruptSteps })
    return { store, content, close }
  } catch (error) {
    close()
    throw error
  }
}
