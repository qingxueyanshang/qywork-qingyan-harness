import type { Migration } from './shared.ts'

export const migration088: Migration = {
  id: 88,
  name: 'drop_provider_request_hedge',
  /**
   * 删除 `provider_requests.hedge_sent_at` 与 `hedge_won`。传输层不再在响应头之前补发第二份请求，
   * 两列此后没有写入方。保留空列只会留下被误读的可能。
   * 本机账本 65,941 行的副本上删除两列耗时约 0.7 秒。
   */
  sql: `
ALTER TABLE provider_requests DROP COLUMN hedge_sent_at;
ALTER TABLE provider_requests DROP COLUMN hedge_won;
`,
}
