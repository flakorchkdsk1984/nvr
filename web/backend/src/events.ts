import path from 'path';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { addLog } from './logger.js';
import { findRecordingForEvent, EventRecordingMatch } from './recordings.js';
import { applyMigrations } from './migrations.js';
import {
  ALLOWED_AI_CATEGORIES,
  ALLOWED_AI_CLASSES,
  AiCategory,
  AiClass,
} from './taxonomy.js';

export { ALLOWED_AI_CATEGORIES, ALLOWED_AI_CLASSES };
export type { AiCategory, AiClass };

export interface MotionEvent {
  id: number;
  start_time: string;
  end_time: string | null;
  duration_s: number;
  score: number;
  snapshot_path: string | null;
  source: string;
  created_at: string;
  ai_class?: string | null;
  ai_category?: string | null;
  ai_confidence?: number | null;
  ai_bbox?: string | null;
  ai_detections?: string | null;
  ai_snapshot_path?: string | null;
  camera_id?: string | null;
  day_night?: string | null;
  suppressed_static_count?: number | null;
}

type EventStatsHook = (db: DatabaseSync, eventId: number) => void;
let eventStatsHook: EventStatsHook | null = null;
let knownDayNightState: string | null = null;

export function setEventStatsSyncHook(hook: EventStatsHook | null): void {
  eventStatsHook = hook;
}

export function setKnownDayNightState(state: string): void {
  if (state === 'day' || state === 'night' || state === 'unknown') {
    knownDayNightState = state;
  }
}

export function getKnownDayNightState(): string | null {
  if (knownDayNightState) return knownDayNightState;
  try {
    const file = path.join(config.DATA_DIR, 'daynight_state.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.state === 'day' || parsed?.state === 'night' || parsed?.state === 'unknown') {
        knownDayNightState = parsed.state;
        return knownDayNightState;
      }
    }
  } catch {}
  return null;
}

let dbInstance: DatabaseSync | null = null;

export function getEventsDb(): DatabaseSync {
  return getDb();
}

function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  const dbDir = config.DATA_DIR;
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const eventsDir = path.join(config.DATA_DIR, 'events');
  if (!fs.existsSync(eventsDir)) {
    fs.mkdirSync(eventsDir, { recursive: true });
  }

  const dbPath = path.join(dbDir, 'events.sqlite');
  dbInstance = new DatabaseSync(dbPath);
  dbInstance.exec(`PRAGMA busy_timeout = 5000;`);
  try {
    dbInstance.exec(`PRAGMA journal_mode = WAL;`);
  } catch {}

  // Initialize schema
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS motion_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_time TEXT NOT NULL,
      end_time TEXT,
      duration_s REAL DEFAULT 0,
      score REAL DEFAULT 0,
      snapshot_path TEXT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_start ON motion_events(start_time);
  `);

  applyMigrations(dbInstance);

  return dbInstance;
}

export function recordMotionStart(
  source: string = 'software',
  score: number = 0,
  snapshotBuffer?: Buffer
): MotionEvent {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const cameraId = config.AI_CAMERA_ID || 'c2l-y-a';
  const dayNight = getKnownDayNightState();

  const insertStmt = db.prepare(`
    INSERT INTO motion_events (start_time, end_time, duration_s, score, snapshot_path, source, created_at, camera_id, day_night, suppressed_static_count)
    VALUES (?, NULL, 0, ?, NULL, ?, ?, ?, ?, 0)
  `);

  const result = insertStmt.run(nowIso, score, source, nowIso, cameraId, dayNight);
  const id = Number(result.lastInsertRowid);

  let snapshotPath: string | null = null;
  if (snapshotBuffer && snapshotBuffer.length > 0) {
    try {
      const fileName = `snap_${id}_${Date.now()}.jpg`;
      const fullPath = path.join(config.DATA_DIR, 'events', fileName);
      fs.writeFileSync(fullPath, snapshotBuffer);
      snapshotPath = fileName;

      const updateSnapStmt = db.prepare(`UPDATE motion_events SET snapshot_path = ? WHERE id = ?`);
      updateSnapStmt.run(snapshotPath, id);
    } catch (err: any) {
      addLog('warn', `No se pudo guardar la captura del evento ${id}: ${err.message}`);
    }
  }

  return {
    id,
    start_time: nowIso,
    end_time: null,
    duration_s: 0,
    score,
    snapshot_path: snapshotPath,
    source,
    created_at: nowIso,
    camera_id: cameraId,
    day_night: dayNight,
    suppressed_static_count: 0,
  };
}

export function recordMotionEnd(id: number, maxScore?: number): MotionEvent | null {
  const db = getDb();
  const selectStmt = db.prepare(`SELECT * FROM motion_events WHERE id = ?`);
  const row = selectStmt.get(id) as MotionEvent | undefined;

  if (!row) return null;

  const endIso = new Date().toISOString();
  const startMs = Date.parse(row.start_time);
  const endMs = Date.parse(endIso);
  const durationS = Math.max(0, Math.round(((endMs - startMs) / 1000) * 10) / 10);
  const finalScore = maxScore !== undefined ? Math.max(row.score, maxScore) : row.score;

  const updateStmt = db.prepare(`
    UPDATE motion_events
    SET end_time = ?, duration_s = ?, score = ?
    WHERE id = ?
  `);
  updateStmt.run(endIso, durationS, finalScore, id);

  if (eventStatsHook) {
    try {
      eventStatsHook(db, id);
    } catch (err: any) {
      addLog('warn', `No se pudo sincronizar estadísticas del evento ${id}: ${err.message}`);
    }
  }

  return {
    ...row,
    end_time: endIso,
    duration_s: durationS,
    score: finalScore,
  };
}

export interface EventsFilterQuery {
  date?: string;
  from?: string;
  to?: string;
  dayNight?: string;
  limit?: number;
  category?: string;
  aiClass?: string;
  minConfidence?: number;
}

function buildEventFilterSql(filters: {
  date?: string;
  from?: string;
  to?: string;
  dayNight?: string;
  category?: string;
  aiClass?: string;
  minConfidence?: number;
  search?: string;
}): { whereClause: string; params: (string | number)[] } {
  const whereConditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
    whereConditions.push('start_time LIKE ?');
    params.push(`${filters.date}%`);
  }

  if (filters.from) {
    whereConditions.push('start_time >= ?');
    params.push(filters.from);
  }

  if (filters.to) {
    whereConditions.push('start_time < ?');
    params.push(filters.to);
  }

  if (filters.dayNight && (filters.dayNight === 'day' || filters.dayNight === 'night')) {
    whereConditions.push('day_night = ?');
    params.push(filters.dayNight);
  }

  if (filters.category && (ALLOWED_AI_CATEGORIES as readonly string[]).includes(filters.category)) {
    whereConditions.push('ai_category = ?');
    params.push(filters.category);
  }

  if (filters.aiClass && (ALLOWED_AI_CLASSES as readonly string[]).includes(filters.aiClass)) {
    whereConditions.push('ai_class = ?');
    params.push(filters.aiClass);
  }

  if (
    typeof filters.minConfidence === 'number' &&
    !isNaN(filters.minConfidence) &&
    filters.minConfidence > 0 &&
    filters.minConfidence <= 1
  ) {
    whereConditions.push('ai_confidence >= ?');
    params.push(filters.minConfidence);
  }

  if (filters.search && filters.search.trim()) {
    const s = `%${filters.search.trim()}%`;
    whereConditions.push('(CAST(id AS TEXT) LIKE ? OR source LIKE ? OR COALESCE(ai_class, \'\') LIKE ? OR COALESCE(ai_category, \'\') LIKE ?)');
    params.push(s, s, s, s);
  }

  return {
    whereClause: whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '',
    params,
  };
}

export function getEvents(dateOrFilters?: string | EventsFilterQuery, legacyLimit: number = 100): MotionEvent[] {
  const db = getDb();
  const filters: EventsFilterQuery =
    typeof dateOrFilters === 'string'
      ? { date: dateOrFilters, limit: legacyLimit }
      : dateOrFilters || {};
  const limit = Math.min(200, Math.max(1, Number(filters.limit ?? legacyLimit) || 100));
  const { whereClause, params } = buildEventFilterSql(filters);

  const stmt = db.prepare(`
    SELECT * FROM motion_events
    ${whereClause}
    ORDER BY id DESC
    LIMIT ?
  `);
  return stmt.all(...params, limit) as unknown as MotionEvent[];
}

export function updateEventAiMetadata(
  id: number,
  data: {
    aiClass: string;
    aiCategory: string;
    aiConfidence: number;
    aiBbox: number[];
    aiDetections: any[];
    rawSnapshotBuf?: Buffer;
    annotatedSnapshotBuf?: Buffer;
    cameraId?: string;
    dayNight?: string;
    suppressedStaticDelta?: number;
  }
): MotionEvent | null {
  const db = getDb();
  const existing = getEventById(id);
  if (!existing) return null;

  const eventsDir = path.join(config.DATA_DIR, 'events');
  if (!fs.existsSync(eventsDir)) {
    fs.mkdirSync(eventsDir, { recursive: true });
  }

  let rawSnapPath = existing.snapshot_path;
  if (data.rawSnapshotBuf && data.rawSnapshotBuf.length > 0) {
    try {
      const nextRaw = `snap_${id}_${Date.now()}_raw.jpg`;
      fs.writeFileSync(path.join(eventsDir, nextRaw), data.rawSnapshotBuf);
      if (rawSnapPath && rawSnapPath !== nextRaw) {
        try {
          const oldPath = path.join(eventsDir, rawSnapPath);
          if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        } catch {}
      }
      rawSnapPath = nextRaw;
    } catch (err: any) {
      addLog('warn', `No se pudo guardar snapshot sin box para evento ${id}: ${err.message}`);
    }
  }

  let aiSnapPath = existing.ai_snapshot_path || null;
  if (data.annotatedSnapshotBuf && data.annotatedSnapshotBuf.length > 0) {
    try {
      const nextAi = `snap_${id}_${Date.now()}_ai.jpg`;
      fs.writeFileSync(path.join(eventsDir, nextAi), data.annotatedSnapshotBuf);
      if (aiSnapPath && aiSnapPath !== nextAi) {
        try {
          const oldAi = path.join(eventsDir, aiSnapPath);
          if (fs.existsSync(oldAi)) fs.unlinkSync(oldAi);
        } catch {}
      }
      aiSnapPath = nextAi;
    } catch (err: any) {
      addLog('warn', `No se pudo guardar snapshot con box para evento ${id}: ${err.message}`);
    }
  }

  const bboxJson = JSON.stringify(data.aiBbox);
  const detsJson = JSON.stringify(data.aiDetections);
  const cameraId = data.cameraId || existing.camera_id || config.AI_CAMERA_ID || 'c2l-y-a';
  const dayNight = data.dayNight || existing.day_night || getKnownDayNightState();
  const suppressedDelta = Math.max(0, Math.round(Number(data.suppressedStaticDelta) || 0));
  const nextSuppressed = Math.max(0, Number(existing.suppressed_static_count) || 0) + suppressedDelta;

  db.prepare(`
    UPDATE motion_events
    SET ai_class = ?,
        ai_category = ?,
        ai_confidence = ?,
        ai_bbox = ?,
        ai_detections = ?,
        snapshot_path = ?,
        ai_snapshot_path = ?,
        camera_id = ?,
        day_night = ?,
        suppressed_static_count = ?
    WHERE id = ?
  `).run(
    data.aiClass,
    data.aiCategory,
    data.aiConfidence,
    bboxJson,
    detsJson,
    rawSnapPath,
    aiSnapPath,
    cameraId,
    dayNight,
    nextSuppressed,
    id
  );

  if (existing.end_time && eventStatsHook) {
    try {
      eventStatsHook(db, id);
    } catch (err: any) {
      addLog('warn', `No se pudo resincronizar estadísticas del evento ${id}: ${err.message}`);
    }
  }

  return getEventById(id);
}

export function recordEventSuppressedStatic(
  id: number,
  suppressedCount: number,
  dayNight?: string,
  cameraId?: string
): void {
  const delta = Math.max(0, Math.round(Number(suppressedCount) || 0));
  if (delta <= 0) return;
  const db = getDb();
  const existing = getEventById(id);
  if (!existing) return;

  const resolvedCam = cameraId || existing.camera_id || config.AI_CAMERA_ID || 'c2l-y-a';
  const resolvedDn = dayNight || existing.day_night || getKnownDayNightState();
  const nextSuppressed = Math.max(0, Number(existing.suppressed_static_count) || 0) + delta;

  db.prepare(`
    UPDATE motion_events
    SET suppressed_static_count = ?,
        day_night = COALESCE(day_night, ?),
        camera_id = COALESCE(camera_id, ?)
    WHERE id = ?
  `).run(nextSuppressed, resolvedDn, resolvedCam, id);

  if (existing.end_time && eventStatsHook) {
    try {
      eventStatsHook(db, id);
    } catch {}
  }
}

export function getEventById(id: number): MotionEvent | null {
  const db = getDb();
  const stmt = db.prepare(`SELECT * FROM motion_events WHERE id = ?`);
  const row = stmt.get(id) as unknown as MotionEvent | undefined;
  return row || null;
}

export function closeOrphanedEvents(): number {
  try {
    const db = getDb();
    const orphaned = db
      .prepare(`SELECT id FROM motion_events WHERE end_time IS NULL`)
      .all() as Array<{ id: number }>;
    const stmt = db.prepare(`
      UPDATE motion_events
      SET end_time = start_time,
          duration_s = 0
      WHERE end_time IS NULL
    `);
    const res = stmt.run();
    const closed = Number(res.changes);
    if (closed > 0) {
      if (eventStatsHook) {
        for (const row of orphaned) {
          try {
            eventStatsHook(db, row.id);
          } catch {}
        }
      }
      addLog('info', `Se cerraron ${closed} evento(s) huérfano(s) abiertos antes del reinicio del servidor.`);
    }
    return closed;
  } catch (err: any) {
    addLog('warn', `No se pudieron cerrar eventos huérfanos: ${err.message}`);
    return 0;
  }
}

export function getEventSnapshot(id: number, variant: 'box' | 'raw' = 'raw'): { buffer: Buffer; contentType: string } | null {
  const event = getEventById(id);
  if (!event) return null;

  const eventsDir = path.join(config.DATA_DIR, 'events');
  if (variant === 'box' && event.ai_snapshot_path) {
    const aiPath = path.join(eventsDir, event.ai_snapshot_path);
    if (fs.existsSync(aiPath)) {
      return {
        buffer: fs.readFileSync(aiPath),
        contentType: 'image/jpeg',
      };
    }
  }

  if (!event.snapshot_path) return null;
  const fullPath = path.join(eventsDir, event.snapshot_path);
  if (!fs.existsSync(fullPath)) return null;

  return {
    buffer: fs.readFileSync(fullPath),
    contentType: 'image/jpeg',
  };
}

export function cleanupOldEvents(retentionDays: number): number {
  try {
    const db = getDb();
    const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

    const oldRows = db.prepare(`SELECT id, snapshot_path, ai_snapshot_path FROM motion_events WHERE start_time < ?`).all(cutoffDate) as unknown as { id: number; snapshot_path: string | null; ai_snapshot_path: string | null }[];

    for (const row of oldRows) {
      for (const fileName of [row.snapshot_path, row.ai_snapshot_path]) {
        if (fileName) {
          try {
            const snapFile = path.join(config.DATA_DIR, 'events', fileName);
            if (fs.existsSync(snapFile)) fs.unlinkSync(snapFile);
          } catch {}
        }
      }
    }

    const deleteStmt = db.prepare(`DELETE FROM motion_events WHERE start_time < ?`);
    const res = deleteStmt.run(cutoffDate);
    return Number(res.changes);
  } catch (err: any) {
    addLog('error', `Error al limpiar eventos antiguos: ${err.message}`);
    return 0;
  }
}

export interface TimelineQuery {
  page?: number;
  limit?: number;
  sort?: 'asc' | 'desc';
  date?: string;
  from?: string;
  to?: string;
  dayNight?: string;
  search?: string;
  category?: string;
  aiClass?: string;
  minConfidence?: number;
}

export interface TimelineItem extends MotionEvent {
  camera: string;
  recording: EventRecordingMatch;
}

export interface TimelineResult {
  items: TimelineItem[];
  pagination: {
    page: number;
    limit: number;
    totalItems: number;
    totalPages: number;
    sort: 'asc' | 'desc';
  };
}

export function getEventRecording(id: number): EventRecordingMatch {
  const event = getEventById(id);
  if (!event) {
    return {
      hasRecording: false,
      camera: 'C2L-Y-A (HD)',
      message: 'Evento no encontrado',
    };
  }
  return findRecordingForEvent(event.start_time, event.duration_s);
}

export function getTimelineEvents(query: TimelineQuery = {}): TimelineResult {
  const db = getDb();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const sortDirection = query.sort === 'desc' ? 'DESC' : 'ASC'; // Default ASC per requirement!
  const offset = (page - 1) * limit;

  const { whereClause, params } = buildEventFilterSql({
    date: query.date,
    from: query.from,
    to: query.to,
    dayNight: query.dayNight,
    search: query.search,
    category: query.category,
    aiClass: query.aiClass,
    minConfidence: query.minConfidence,
  });

  // Get total count
  const countStmt = db.prepare(`SELECT COUNT(*) as count FROM motion_events ${whereClause}`);
  const countRow = countStmt.get(...params) as { count: number } | undefined;
  const totalItems = countRow ? Number(countRow.count) : 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));

  // Query paginated items
  const queryStmt = db.prepare(`
    SELECT * FROM motion_events
    ${whereClause}
    ORDER BY start_time ${sortDirection}
    LIMIT ? OFFSET ?
  `);

  const rows = queryStmt.all(...params, limit, offset) as unknown as MotionEvent[];

  const items: TimelineItem[] = rows.map((ev) => {
    const rec = findRecordingForEvent(ev.start_time, ev.duration_s);
    return {
      ...ev,
      camera: 'C2L-Y-A (HD)',
      recording: rec,
    };
  });

  return {
    items,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages,
      sort: query.sort === 'desc' ? 'desc' : 'asc',
    },
  };
}
