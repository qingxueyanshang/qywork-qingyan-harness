import type { Migration } from './shared.ts'

/** 只累计已观察到的时长，不从旧请求的首末时刻推算中间的停顿和工具参数。 */
export const migration092: Migration = {
  id: 92,
  name: 'provider_request_timing',
  sql: `ALTER TABLE provider_requests ADD COLUMN waiting_since INTEGER;
        ALTER TABLE provider_requests ADD COLUMN content_wait_ms INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE provider_requests ADD COLUMN tool_argument_ms INTEGER NOT NULL DEFAULT 0;`,
}
