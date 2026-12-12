import { type Migration, renameToolHeadBatch } from './shared.ts'

/** 只更新工具行中的显示文字，不改写原请求、正文或费用。 */
export const migration091: Migration = {
  id: 91,
  name: 'web_query_head',
  background: (db, _content, after) =>
    renameToolHeadBatch(db, after, '联网搜索', '联网查询', ['获取', '读取']),
}
