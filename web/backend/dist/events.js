import path from 'path';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { addLog } from './logger.js';
import { findRecordingForEvent } from './recordings.js';
import { applyMigrations } from './migrations.js';
export const ALLOWED_AI_CATEGORIES = ['persona', 'animal', 'vehiculo'];
export const ALLOWED_AI_CLASSES = ['persona', 'perro', 'gato', 'auto', 'moto', 'bicicleta'];
let dbInstance = null;
function getDb() {
    if (dbInstance)
        return dbInstance;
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
    }
    catch { }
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
export function recordMotionStart(source = 'software', score = 0, snapshotBuffer) {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const insertStmt = db.prepare(`
    INSERT INTO motion_events (start_time, end_time, duration_s, score, snapshot_path, source, created_at)
    VALUES (?, NULL, 0, ?, NULL, ?, ?)
  `);
    const result = insertStmt.run(nowIso, score, source, nowIso);
    const id = Number(result.lastInsertRowid);
    let snapshotPath = null;
    if (snapshotBuffer && snapshotBuffer.length > 0) {
        try {
            const fileName = `snap_${id}_${Date.now()}.jpg`;
            const fullPath = path.join(config.DATA_DIR, 'events', fileName);
            fs.writeFileSync(fullPath, snapshotBuffer);
            snapshotPath = fileName;
            const updateSnapStmt = db.prepare(`UPDATE motion_events SET snapshot_path = ? WHERE id = ?`);
            updateSnapStmt.run(snapshotPath, id);
        }
        catch (err) {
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
    };
}
export function recordMotionEnd(id, maxScore) {
    const db = getDb();
    const selectStmt = db.prepare(`SELECT * FROM motion_events WHERE id = ?`);
    const row = selectStmt.get(id);
    if (!row)
        return null;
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
    return {
        ...row,
        end_time: endIso,
        duration_s: durationS,
        score: finalScore,
    };
}
function buildEventFilterSql(filters) {
    const whereConditions = [];
    const params = [];
    if (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
        whereConditions.push('start_time LIKE ?');
        params.push(`${filters.date}%`);
    }
    if (filters.category && ALLOWED_AI_CATEGORIES.includes(filters.category)) {
        whereConditions.push('ai_category = ?');
        params.push(filters.category);
    }
    if (filters.aiClass && ALLOWED_AI_CLASSES.includes(filters.aiClass)) {
        whereConditions.push('ai_class = ?');
        params.push(filters.aiClass);
    }
    if (typeof filters.minConfidence === 'number' &&
        !isNaN(filters.minConfidence) &&
        filters.minConfidence > 0 &&
        filters.minConfidence <= 1) {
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
export function getEvents(dateOrFilters, legacyLimit = 100) {
    const db = getDb();
    const filters = typeof dateOrFilters === 'string'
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
    return stmt.all(...params, limit);
}
export function updateEventAiMetadata(id, data) {
    const db = getDb();
    const existing = getEventById(id);
    if (!existing)
        return null;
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
                    if (fs.existsSync(oldPath))
                        fs.unlinkSync(oldPath);
                }
                catch { }
            }
            rawSnapPath = nextRaw;
        }
        catch (err) {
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
                    if (fs.existsSync(oldAi))
                        fs.unlinkSync(oldAi);
                }
                catch { }
            }
            aiSnapPath = nextAi;
        }
        catch (err) {
            addLog('warn', `No se pudo guardar snapshot con box para evento ${id}: ${err.message}`);
        }
    }
    const bboxJson = JSON.stringify(data.aiBbox);
    const detsJson = JSON.stringify(data.aiDetections);
    db.prepare(`
    UPDATE motion_events
    SET ai_class = ?,
        ai_category = ?,
        ai_confidence = ?,
        ai_bbox = ?,
        ai_detections = ?,
        snapshot_path = ?,
        ai_snapshot_path = ?
    WHERE id = ?
  `).run(data.aiClass, data.aiCategory, data.aiConfidence, bboxJson, detsJson, rawSnapPath, aiSnapPath, id);
    return getEventById(id);
}
export function getEventById(id) {
    const db = getDb();
    const stmt = db.prepare(`SELECT * FROM motion_events WHERE id = ?`);
    const row = stmt.get(id);
    return row || null;
}
export function closeOrphanedEvents() {
    try {
        const db = getDb();
        const stmt = db.prepare(`
      UPDATE motion_events
      SET end_time = start_time,
          duration_s = 0
      WHERE end_time IS NULL
    `);
        const res = stmt.run();
        const closed = Number(res.changes);
        if (closed > 0) {
            addLog('info', `Se cerraron ${closed} evento(s) huérfano(s) abiertos antes del reinicio del servidor.`);
        }
        return closed;
    }
    catch (err) {
        addLog('warn', `No se pudieron cerrar eventos huérfanos: ${err.message}`);
        return 0;
    }
}
export function getEventSnapshot(id, variant = 'raw') {
    const event = getEventById(id);
    if (!event)
        return null;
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
    if (!event.snapshot_path)
        return null;
    const fullPath = path.join(eventsDir, event.snapshot_path);
    if (!fs.existsSync(fullPath))
        return null;
    return {
        buffer: fs.readFileSync(fullPath),
        contentType: 'image/jpeg',
    };
}
export function cleanupOldEvents(retentionDays) {
    try {
        const db = getDb();
        const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
        const oldRows = db.prepare(`SELECT id, snapshot_path, ai_snapshot_path FROM motion_events WHERE start_time < ?`).all(cutoffDate);
        for (const row of oldRows) {
            for (const fileName of [row.snapshot_path, row.ai_snapshot_path]) {
                if (fileName) {
                    try {
                        const snapFile = path.join(config.DATA_DIR, 'events', fileName);
                        if (fs.existsSync(snapFile))
                            fs.unlinkSync(snapFile);
                    }
                    catch { }
                }
            }
        }
        const deleteStmt = db.prepare(`DELETE FROM motion_events WHERE start_time < ?`);
        const res = deleteStmt.run(cutoffDate);
        return Number(res.changes);
    }
    catch (err) {
        addLog('error', `Error al limpiar eventos antiguos: ${err.message}`);
        return 0;
    }
}
export function getEventRecording(id) {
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
export function getTimelineEvents(query = {}) {
    const db = getDb();
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const sortDirection = query.sort === 'desc' ? 'DESC' : 'ASC'; // Default ASC per requirement!
    const offset = (page - 1) * limit;
    const { whereClause, params } = buildEventFilterSql({
        date: query.date,
        search: query.search,
        category: query.category,
        aiClass: query.aiClass,
        minConfidence: query.minConfidence,
    });
    // Get total count
    const countStmt = db.prepare(`SELECT COUNT(*) as count FROM motion_events ${whereClause}`);
    const countRow = countStmt.get(...params);
    const totalItems = countRow ? Number(countRow.count) : 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    // Query paginated items
    const queryStmt = db.prepare(`
    SELECT * FROM motion_events
    ${whereClause}
    ORDER BY start_time ${sortDirection}
    LIMIT ? OFFSET ?
  `);
    const rows = queryStmt.all(...params, limit, offset);
    const items = rows.map((ev) => {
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
