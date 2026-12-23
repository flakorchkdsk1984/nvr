import { DatabaseSync } from 'node:sqlite';

export const MIGRATION_001_ID = '001_add_ai_columns';
export const MIGRATION_002_ID = '002_add_stats_tables';

const AI_COLUMNS: Array<{ name: string; sqlType: string }> = [
  { name: 'ai_class', sqlType: 'TEXT' },
  { name: 'ai_category', sqlType: 'TEXT' },
  { name: 'ai_confidence', sqlType: 'REAL' },
  { name: 'ai_bbox', sqlType: 'TEXT' },
  { name: 'ai_detections', sqlType: 'TEXT' },
  { name: 'ai_snapshot_path', sqlType: 'TEXT' },
];

const STATS_EVENT_COLUMNS: Array<{ name: string; sqlType: string }> = [
  { name: 'camera_id', sqlType: 'TEXT' },
  { name: 'day_night', sqlType: 'TEXT' },
  { name: 'suppressed_static_count', sqlType: 'INTEGER DEFAULT 0' },
];

const STATS_TABLES = [
  'visit_events',
  'visits',
  'stats_hourly_rollup',
  'event_stats_state',
  'coverage_intervals',
  'stats_meta',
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

export function migrateUp002(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  const cols = getExistingColumns(db, 'motion_events');

  for (const col of STATS_EVENT_COLUMNS) {
    if (!cols.has(col.name)) {
      db.exec(`ALTER TABLE motion_events ADD COLUMN ${col.name} ${col.sqlType}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_end ON motion_events(end_time);
    CREATE INDEX IF NOT EXISTS idx_events_camera_start ON motion_events(camera_id, start_time);
    CREATE INDEX IF NOT EXISTS idx_events_day_night ON motion_events(day_night);

    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id TEXT NOT NULL,
      category TEXT NOT NULL,
      class_name TEXT NOT NULL,
      start_time_utc TEXT NOT NULL,
      end_time_utc TEXT NOT NULL,
      duration_s REAL NOT NULL DEFAULT 0,
      active_duration_s REAL NOT NULL DEFAULT 0,
      event_count INTEGER NOT NULL DEFAULT 1,
      max_confidence REAL NOT NULL DEFAULT 0,
      avg_confidence REAL NOT NULL DEFAULT 0,
      min_confidence REAL NOT NULL DEFAULT 0,
      day_night TEXT,
      suppressed_static_sum INTEGER NOT NULL DEFAULT 0,
      external_track_id TEXT,
      local_date TEXT NOT NULL,
      local_hour INTEGER NOT NULL,
      local_dow INTEGER NOT NULL,
      tz_offset_min INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_visits_start ON visits(start_time_utc);
    CREATE INDEX IF NOT EXISTS idx_visits_local_date ON visits(local_date, local_hour);
    CREATE INDEX IF NOT EXISTS idx_visits_class ON visits(category, class_name, start_time_utc);
    CREATE INDEX IF NOT EXISTS idx_visits_camera ON visits(camera_id, start_time_utc);
    CREATE INDEX IF NOT EXISTS idx_visits_conf ON visits(max_confidence, start_time_utc);
    CREATE INDEX IF NOT EXISTS idx_visits_end_conf ON visits(class_name, end_time_utc DESC, max_confidence);
    CREATE INDEX IF NOT EXISTS idx_visits_dur_lookup ON visits(class_name, start_time_utc, max_confidence, duration_s);

    CREATE TABLE IF NOT EXISTS visit_events (
      event_id INTEGER PRIMARY KEY,
      visit_id INTEGER NOT NULL,
      camera_id TEXT NOT NULL,
      class_name TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_visit_events_visit ON visit_events(visit_id);

    CREATE TABLE IF NOT EXISTS stats_hourly_rollup (
      bucket_utc TEXT NOT NULL,
      camera_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      local_hour INTEGER NOT NULL,
      local_dow INTEGER NOT NULL,
      tz_offset_min INTEGER NOT NULL,
      category TEXT NOT NULL,
      class_name TEXT NOT NULL,
      day_night TEXT NOT NULL,
      conf_bucket INTEGER NOT NULL,
      motion_events_count INTEGER NOT NULL DEFAULT 0,
      ai_events_count INTEGER NOT NULL DEFAULT 0,
      unclassified_events_count INTEGER NOT NULL DEFAULT 0,
      visits_started_count INTEGER NOT NULL DEFAULT 0,
      total_duration_s REAL NOT NULL DEFAULT 0,
      sum_confidence REAL NOT NULL DEFAULT 0,
      suppressed_static_count INTEGER NOT NULL DEFAULT 0,
      visit_dur_b0 INTEGER NOT NULL DEFAULT 0,
      visit_dur_b1 INTEGER NOT NULL DEFAULT 0,
      visit_dur_b2 INTEGER NOT NULL DEFAULT 0,
      visit_dur_b3 INTEGER NOT NULL DEFAULT 0,
      visit_dur_b4 INTEGER NOT NULL DEFAULT 0,
      visit_dur_sum_s REAL NOT NULL DEFAULT 0,
      visit_max_dur_s REAL NOT NULL DEFAULT 0,
      visit_gap_sum_s REAL NOT NULL DEFAULT 0,
      visit_gap_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket_utc, camera_id, category, class_name, day_night, conf_bucket)
    );

    CREATE INDEX IF NOT EXISTS idx_rollup_bucket ON stats_hourly_rollup(bucket_utc, camera_id, category, class_name);
    CREATE INDEX IF NOT EXISTS idx_rollup_local ON stats_hourly_rollup(local_date, local_hour, local_dow);

    CREATE TABLE IF NOT EXISTS event_stats_state (
      event_id INTEGER PRIMARY KEY,
      bucket_utc TEXT NOT NULL,
      camera_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      local_hour INTEGER NOT NULL,
      local_dow INTEGER NOT NULL,
      tz_offset_min INTEGER NOT NULL,
      category TEXT NOT NULL,
      class_name TEXT NOT NULL,
      day_night TEXT NOT NULL,
      conf_bucket INTEGER NOT NULL,
      duration_s REAL NOT NULL DEFAULT 0,
      confidence REAL NOT NULL DEFAULT 0,
      is_ai INTEGER NOT NULL DEFAULT 0,
      suppressed_static_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS coverage_intervals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id TEXT NOT NULL,
      start_time_utc TEXT NOT NULL,
      end_time_utc TEXT NOT NULL,
      duration_s REAL NOT NULL DEFAULT 0,
      camera_online INTEGER NOT NULL DEFAULT 1,
      recorder_active INTEGER NOT NULL DEFAULT 0,
      ai_enabled INTEGER NOT NULL DEFAULT 0,
      ai_online INTEGER NOT NULL DEFAULT 0,
      ai_fps_sum REAL NOT NULL DEFAULT 0,
      ai_fps_samples INTEGER NOT NULL DEFAULT 0,
      app_version TEXT,
      inferred INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_coverage_range ON coverage_intervals(start_time_utc, end_time_utc, camera_id);

    CREATE TABLE IF NOT EXISTS stats_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  db.prepare(`
    INSERT OR IGNORE INTO schema_migrations (id, applied_at)
    VALUES (?, ?)
  `).run(MIGRATION_002_ID, new Date().toISOString());
}

export function migrateDown002(db: DatabaseSync): void {
  ensureMigrationsTable(db);

  for (const tbl of STATS_TABLES) {
    db.exec(`DROP TABLE IF EXISTS ${tbl}`);
  }

  db.exec(`
    DROP INDEX IF EXISTS idx_events_end;
    DROP INDEX IF EXISTS idx_events_camera_start;
    DROP INDEX IF EXISTS idx_events_day_night;
  `);

  const cols = getExistingColumns(db, 'motion_events');
  for (const col of STATS_EVENT_COLUMNS) {
    if (cols.has(col.name)) {
      db.exec(`ALTER TABLE motion_events DROP COLUMN ${col.name}`);
    }
  }

  db.prepare(`DELETE FROM schema_migrations WHERE id = ?`).run(MIGRATION_002_ID);
}

export function applyMigrations(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  const applied001 = db
    .prepare(`SELECT id FROM schema_migrations WHERE id = ?`)
    .get(MIGRATION_001_ID) as { id: string } | undefined;

  if (!applied001) {
    migrateUp001(db);
  } else {
    const cols = getExistingColumns(db, 'motion_events');
    if (AI_COLUMNS.some((c) => !cols.has(c.name))) {
      migrateUp001(db);
    }
  }

  const applied002 = db
    .prepare(`SELECT id FROM schema_migrations WHERE id = ?`)
    .get(MIGRATION_002_ID) as { id: string } | undefined;

  if (!applied002) {
    migrateUp002(db);
  } else {
    const cols = getExistingColumns(db, 'motion_events');
    const existingTables = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(
        (t) => t.name
      )
    );
    if (
      STATS_EVENT_COLUMNS.some((c) => !cols.has(c.name)) ||
      STATS_TABLES.some((t) => !existingTables.has(t))
    ) {
      migrateUp002(db);
    }
  }

  const applied003 = db
    .prepare(`SELECT id FROM schema_migrations WHERE id = ?`)
    .get(MIGRATION_003_ID) as { id: string } | undefined;
  if (!applied003) {
    migrateUp003(db);
  }
}

export const MIGRATION_003_ID = '003_add_ai_recording_clips';

export function migrateUp003(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS recording_clips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL,
      mode TEXT NOT NULL,
      trigger_classes TEXT,
      max_confidence REAL,
      event_id INTEGER,
      start_reason TEXT,
      end_reason TEXT,
      offset_s REAL DEFAULT 0,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_clips_event_id ON recording_clips(event_id);
    CREATE INDEX IF NOT EXISTS idx_clips_mode ON recording_clips(mode);
    CREATE INDEX IF NOT EXISTS idx_clips_started_at ON recording_clips(started_at);
  `);
  db.prepare(`
    INSERT OR IGNORE INTO schema_migrations (id, applied_at)
    VALUES (?, ?)
  `).run(MIGRATION_003_ID, new Date().toISOString());
}

export function migrateDown003(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  db.exec(`
    DROP INDEX IF EXISTS idx_clips_started_at;
    DROP INDEX IF EXISTS idx_clips_mode;
    DROP INDEX IF EXISTS idx_clips_event_id;
    DROP TABLE IF EXISTS recording_clips;
  `);
  db.prepare(`DELETE FROM schema_migrations WHERE id = ?`).run(MIGRATION_003_ID);
}
