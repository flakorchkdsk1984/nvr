import { DatabaseSync } from 'node:sqlite';

export const MIGRATION_001_ID = '001_add_ai_columns';

const AI_COLUMNS: Array<{ name: string; sqlType: string }> = [
  { name: 'ai_class', sqlType: 'TEXT' },
  { name: 'ai_category', sqlType: 'TEXT' },
  { name: 'ai_confidence', sqlType: 'REAL' },
  { name: 'ai_bbox', sqlType: 'TEXT' },
  { name: 'ai_detections', sqlType: 'TEXT' },
  { name: 'ai_snapshot_path', sqlType: 'TEXT' },
];

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
}

function getExistingColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export function migrateUp001(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  const cols = getExistingColumns(db, 'motion_events');

  for (const col of AI_COLUMNS) {
    if (!cols.has(col.name)) {
      db.exec(`ALTER TABLE motion_events ADD COLUMN ${col.name} ${col.sqlType}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_ai_category ON motion_events(ai_category);
    CREATE INDEX IF NOT EXISTS idx_events_ai_class ON motion_events(ai_class);
  `);

  db.prepare(`
    INSERT OR IGNORE INTO schema_migrations (id, applied_at)
    VALUES (?, ?)
  `).run(MIGRATION_001_ID, new Date().toISOString());
}

export function migrateDown001(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  db.exec(`
    DROP INDEX IF EXISTS idx_events_ai_category;
    DROP INDEX IF EXISTS idx_events_ai_class;
  `);

  const cols = getExistingColumns(db, 'motion_events');
  for (const col of AI_COLUMNS) {
    if (cols.has(col.name)) {
      db.exec(`ALTER TABLE motion_events DROP COLUMN ${col.name}`);
    }
  }

  db.prepare(`DELETE FROM schema_migrations WHERE id = ?`).run(MIGRATION_001_ID);
}

export function applyMigrations(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  const applied = db
    .prepare(`SELECT id FROM schema_migrations WHERE id = ?`)
    .get(MIGRATION_001_ID) as { id: string } | undefined;

  if (!applied) {
    migrateUp001(db);
    return;
  }

  // Self-heal if schema_migrations marker exists but columns were missing
  const cols = getExistingColumns(db, 'motion_events');
  if (AI_COLUMNS.some((c) => !cols.has(c.name))) {
    migrateUp001(db);
  }
}
