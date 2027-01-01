/** 平台实扣按本地尝试编号归属。只有金额与结算方式均已确认的请求才可免查。 */
import type { RunUsage } from '@qywork/core'
import { readJson } from '../sqlite/json.ts'
import type { Store } from '../sqlite/store.ts'

export interface SavedCharge {
  micro: number
  estimated: boolean
}

export function savedCharges(
  store: Store,
  attempts: { id: string; runId: string }[],
  usage?: RunUsage,
) {
  const saved = new Map<string, SavedCharge>()
  const collect = (turns: RunUsage['turns']) => {
    for (const t of turns) {
      if (t.cloudAttemptId && t.costUsd != null && typeof t.chargeEstimated === 'boolean') {
        saved.set(t.cloudAttemptId, {
          micro: Math.round(t.costUsd * 1e6),
          estimated: t.chargeEstimated,
        })
      }
    }
  }
  if (usage) collect(usage.turns)
  else {
    const ids = [...new Set(attempts.map((p) => p.runId))]
    const runs = store.db
      .query<{ usage_turns: string }, [string]>(
        'SELECT usage_turns FROM runs WHERE id IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(ids))
    for (const r of runs) collect(readJson(r.usage_turns, [], 'runs.usage_turns'))
  }
  const missing = attempts.filter((p) => !saved.has(p.id)).map((p) => p.id)
  if (missing.length) {
    const receipts = store.db
      .query<{ id: string; micro: number; estimated: number }, [string]>(
        `SELECT id, json_extract(diagnostic, '$.charge.micro') AS micro,
                json_extract(diagnostic, '$.charge.estimated') AS estimated
           FROM provider_requests WHERE id IN (SELECT value FROM json_each(?))
            AND json_type(diagnostic, '$.charge.estimated') IN ('true', 'false')`,
      )
      .all(JSON.stringify(missing))
    for (const r of receipts) saved.set(r.id, { micro: r.micro, estimated: !!r.estimated })
  }
  return saved
}

/** 运行中的用量会被后续步骤整体写入；断流和拒绝也可能没有用量行。此时将回执保留在原请求上。 */
export function saveRequestCharges(store: Store, receipts: Map<string, SavedCharge>) {
  if (!receipts.size) return
  const write = store.db.query(
    `UPDATE provider_requests SET diagnostic = json_set(coalesce(diagnostic, '{}'), '$.charge', json(?))
      WHERE id = ? AND json_type(diagnostic, '$.charge') IS NULL`,
  )
  store.tx(() => {
    for (const [id, receipt] of receipts) write.run(JSON.stringify(receipt), id)
  })
}
