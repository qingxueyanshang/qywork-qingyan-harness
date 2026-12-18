import type { Migration } from './shared.ts'

/** 异步生成的发起方与账目编号。只登记归属，未取得费用时不产生账目。 */
export const migration094: Migration = {
  id: 94,
  name: 'media_task_usage',
  sql: `CREATE TABLE media_task_usage (
    workspace_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    task_id TEXT NOT NULL,
    conversation_id TEXT,
    run_id TEXT,
    usage_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, provider, model, task_id)
  ) WITHOUT ROWID;`,
}
