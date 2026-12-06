import type { Migration } from './shared.ts'

export const migration089: Migration = {
  id: 89,
  name: 'inherited_runs',
  sql: 'ALTER TABLE runs ADD COLUMN inherited INTEGER NOT NULL DEFAULT 0 CHECK (inherited IN (0,1));',
}
