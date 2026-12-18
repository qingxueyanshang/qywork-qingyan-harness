import type { Migration } from './shared.ts'

/** 工作区的页签和最近查看记录没有会话归属，不作为任何会话的初始选择。文件内容不在这两列中。 */
export const migration093: Migration = {
  id: 93,
  name: 'conversation_panel',
  sql: `ALTER TABLE conversations ADD COLUMN panel_tabs TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE conversations ADD COLUMN viewing TEXT;
        CREATE INDEX conversations_with_tabs ON conversations(workspace_id) WHERE panel_tabs <> '[]';
        ALTER TABLE workspaces DROP COLUMN panel_tabs;
        ALTER TABLE workspaces DROP COLUMN viewing;`,
}
