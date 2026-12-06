import type { Migration } from './shared.ts'

export const migration090: Migration = {
  id: 90,
  name: 'provider_request_summary_text_tokens',
  /**
   * 摘要请求正常结束后的完整摘要正文估算 token（不含思考与裁剪）。
   * 非摘要请求、截断、中断、失败或迁移前的存量行均为 NULL，不回填。
   */
  sql: `ALTER TABLE provider_requests ADD COLUMN summary_text_tokens INTEGER;`,
}
