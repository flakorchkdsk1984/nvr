import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { addLog } from './logger.js';
import {
  getEventsDb,
  MotionEvent,
  setEventStatsSyncHook,
  setKnownDayNightState,
} from './events.js';
import { getStorageStats } from './storage.js';
import { getDayNightState } from './daynight.js';
import {
  ALLOWED_AI_CATEGORIES,
  ALLOWED_AI_CLASSES,
  ALLOWED_DAY_NIGHT,
  CATEGORY_META,
  CLASS_META,
  PIPELINE_MILESTONES,
  STATS_SCHEMA_VERSION,
  UNCLASSIFIED_BUCKET,
} from './taxonomy.js';
import {
  enumerateUtcHourBuckets,
  getIsoWeekKey,
  getLocalParts,
  localDateBoundaryToUtcMs,
  shiftDateYmd,
  todayLocalYmd,
} from './tz.js';

export type StatsBucket = 'hour' | 'day' | 'week' | 'month';

export interface StatsFilter {
  fromUtc: string;
  toUtc: string;
  camera?: string;
  category?: string;
  className?: string;
  minConfidence: number;
  dayNight?: string;
}

interface EventContribution {
  event_id: number;
  bucket_utc: string;
  camera_id: string;
  local_date: string;
  local_hour: number;
  local_dow: number;
  tz_offset_min: number;
  category: string;
  class_name: string;
  day_night: string;
  conf_bucket: number;
  duration_s: number;
  confidence: number;
  is_ai: number;
  suppressed_static_count: number;
}

const cache = new Map<string, { expiresAt: number; value: unknown }>();
let reconcilerTimer: NodeJS.Timeout | null = null;
let coverageTimer: NodeJS.Timeout | null = null;
let hooksRegistered = false;

export function invalidateStatsCache(): void {
  cache.clear();
}

function getCached<T>(key: string): T | null {
  const ttlMs = config.STATS_CACHE_TTL_S * 1000;
  if (ttlMs <= 0) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value as T;
}

function setCached<T>(key: string, value: T): T {
  const ttlMs = config.STATS_CACHE_TTL_S * 1000;
  if (ttlMs > 0) {
    cache.set(key, { expiresAt: Date.now() + ttlMs, value });
  }
  return value;
}

function confToBucket(confidence: number | null | undefined, isAi: boolean): number {
  if (!isAi || typeof confidence !== 'number' || !Number.isFinite(confidence)) return -1;
  const clamped = Math.max(0, Math.min(1, confidence));
  return Math.min(20, Math.max(0, Math.floor(clamped * 20 + 1e-9)));
}

function durationToBinIndex(durationS: number): 0 | 1 | 2 | 3 | 4 {
  if (durationS < 10) return 0;
  if (durationS < 30) return 1;
  if (durationS < 60) return 2;
  if (durationS < 180) return 3;
  return 4;
}

function estimateMedianFromBins(counts: [number, number, number, number, number]): number {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  if (total <= 0) return 0;
  const bounds: Array<[number, number]> = [
    [0, 10],
    [10, 30],
    [30, 60],
    [60, 180],
    [180, 300],
  ];
  const half = total / 2;
  let cum = 0;
  for (let i = 0; i < 5; i++) {
    const c = counts[i];
    if (cum + c >= half && c > 0) {
      const frac = (half - cum) / c;
      const [lo, hi] = bounds[i];
      return Math.round((lo + frac * (hi - lo)) * 10) / 10;
    }
    cum += c;
  }
  return 0;
}

function minConfidenceToBucket(minConfidence: number): number {
  if (minConfidence <= 0) return 0;
  return Math.min(20, Math.max(0, Math.floor(minConfidence * 20 + 1e-9)));
}

function buildContribution(ev: MotionEvent, timeZone: string): EventContribution {
  const parts = getLocalParts(ev.start_time, timeZone);
  const cameraId = ev.camera_id || config.AI_CAMERA_ID || 'c2l-y-a';
  const isAi =
    Boolean(ev.ai_class) &&
    Boolean(ev.ai_category) &&
    (ALLOWED_AI_CLASSES as readonly string[]).includes(ev.ai_class!) &&
    (ALLOWED_AI_CATEGORIES as readonly string[]).includes(ev.ai_category!);
  const category = isAi ? ev.ai_category! : UNCLASSIFIED_BUCKET;
  const className = isAi ? ev.ai_class! : UNCLASSIFIED_BUCKET;
  const dayNight = ev.day_night === 'day' || ev.day_night === 'night' ? ev.day_night : 'unknown';
  const confidence =
    isAi && typeof ev.ai_confidence === 'number' && Number.isFinite(ev.ai_confidence)
      ? Math.max(0, Math.min(1, ev.ai_confidence))
      : 0;
  const confBucket = confToBucket(confidence, isAi);
  const durationS = Math.max(0, Number(ev.duration_s) || 0);
  const suppressed = Math.max(0, Math.round(Number(ev.suppressed_static_count) || 0));

  return {
    event_id: ev.id,
    bucket_utc: parts.bucketUtc,
    camera_id: cameraId,
    local_date: parts.localDate,
    local_hour: parts.localHour,
    local_dow: parts.localDow,
    tz_offset_min: parts.tzOffsetMin,
    category,
    class_name: className,
    day_night: dayNight,
    conf_bucket: confBucket,
    duration_s: durationS,
    confidence,
    is_ai: isAi ? 1 : 0,
    suppressed_static_count: suppressed,
  };
}

function adjustRollupRow(
  db: DatabaseSync,
  c: EventContribution,
  sign: 1 | -1,
  visitStartedDelta: number
): void {
  if (sign === 1) {
    db.prepare(`
      INSERT INTO stats_hourly_rollup (
        bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
        category, class_name, day_night, conf_bucket,
        motion_events_count, ai_events_count, unclassified_events_count,
        visits_started_count, total_duration_s, sum_confidence, suppressed_static_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (bucket_utc, camera_id, category, class_name, day_night, conf_bucket)
      DO UPDATE SET
        motion_events_count = motion_events_count + excluded.motion_events_count,
        ai_events_count = ai_events_count + excluded.ai_events_count,
        unclassified_events_count = unclassified_events_count + excluded.unclassified_events_count,
        visits_started_count = MAX(0, visits_started_count + excluded.visits_started_count),
        total_duration_s = MAX(0, total_duration_s + excluded.total_duration_s),
        sum_confidence = MAX(0, sum_confidence + excluded.sum_confidence),
        suppressed_static_count = MAX(0, suppressed_static_count + excluded.suppressed_static_count)
    `).run(
      c.bucket_utc,
      c.camera_id,
      c.local_date,
      c.local_hour,
      c.local_dow,
      c.tz_offset_min,
      c.category,
      c.class_name,
      c.day_night,
      c.conf_bucket,
      1,
      c.is_ai,
      c.is_ai ? 0 : 1,
      visitStartedDelta,
      c.duration_s,
      c.confidence,
      c.suppressed_static_count
    );
  } else {
    db.prepare(`
      UPDATE stats_hourly_rollup
      SET motion_events_count = MAX(0, motion_events_count - 1),
          ai_events_count = MAX(0, ai_events_count - ?),
          unclassified_events_count = MAX(0, unclassified_events_count - ?),
          visits_started_count = MAX(0, visits_started_count - ?),
          total_duration_s = MAX(0, total_duration_s - ?),
          sum_confidence = MAX(0, sum_confidence - ?),
          suppressed_static_count = MAX(0, suppressed_static_count - ?)
      WHERE bucket_utc = ?
        AND camera_id = ?
        AND category = ?
        AND class_name = ?
        AND day_night = ?
        AND conf_bucket = ?
    `).run(
      c.is_ai,
      c.is_ai ? 0 : 1,
      visitStartedDelta,
      c.duration_s,
      c.confidence,
      c.suppressed_static_count,
      c.bucket_utc,
      c.camera_id,
      c.category,
      c.class_name,
      c.day_night,
      c.conf_bucket
    );
    db.prepare(`
      DELETE FROM stats_hourly_rollup
      WHERE bucket_utc = ?
        AND camera_id = ?
        AND category = ?
        AND class_name = ?
        AND day_night = ?
        AND conf_bucket = ?
        AND motion_events_count <= 0
        AND visits_started_count <= 0
        AND suppressed_static_count <= 0
    `).run(c.bucket_utc, c.camera_id, c.category, c.class_name, c.day_night, c.conf_bucket);
  }
}

/**
 * Rebuild visits (and visit_events + rollup visits_started_count) for a single (cameraId, className)
 * slice starting strictly at or after `fromStartUtc`, preserving integrity if an event was updated
 * during AI post-roll.
 */
function rebuildVisitsForSlice(
  db: DatabaseSync,
  cameraId: string,
  className: string,
  anchorStartUtc: string,
  timeZone: string
): void {
  const visitGapMs = config.STATS_VISIT_GAP_S * 1000;

  // Locate any visit that overlaps or starts near anchorStartUtc
  const pivotVisit = db
    .prepare(`
      SELECT id, start_time_utc FROM visits
      WHERE camera_id = ? AND class_name = ? AND end_time_utc >= ?
      ORDER BY start_time_utc ASC
      LIMIT 1
    `)
    .get(cameraId, className, new Date(Date.parse(anchorStartUtc) - visitGapMs).toISOString()) as
    | { id: number; start_time_utc: string }
    | undefined;

  const rebuildFromIso = pivotVisit
    ? pivotVisit.start_time_utc < anchorStartUtc
      ? pivotVisit.start_time_utc
      : anchorStartUtc
    : anchorStartUtc;

  // Decrement visits_started_count for affected visits we are about to replace
  const oldVisits = db
    .prepare(`
      SELECT id, start_time_utc, category, class_name, day_night, max_confidence
      FROM visits
      WHERE camera_id = ? AND class_name = ? AND start_time_utc >= ?
    `)
    .all(cameraId, className, rebuildFromIso) as Array<{
    id: number;
    start_time_utc: string;
    category: string;
    class_name: string;
    day_night: string | null;
    max_confidence: number;
  }>;

  for (const v of oldVisits) {
    const vp = getLocalParts(v.start_time_utc, timeZone);
    const dn = v.day_night === 'day' || v.day_night === 'night' ? v.day_night : 'unknown';
    const cb = confToBucket(v.max_confidence, true);
    const prevRow = db
      .prepare(`
        SELECT duration_s, start_time_utc FROM visits
        WHERE id = ?
      `)
      .get(v.id) as { duration_s: number; start_time_utc: string } | undefined;
    const prevDur = Number(prevRow?.duration_s) || 0;
    const binIdx = durationToBinIndex(prevDur);
    db.prepare(`
      UPDATE stats_hourly_rollup
      SET visits_started_count = MAX(0, visits_started_count - 1),
          visit_dur_b${binIdx} = MAX(0, visit_dur_b${binIdx} - 1),
          visit_dur_sum_s = MAX(0, visit_dur_sum_s - ?)
      WHERE bucket_utc = ? AND camera_id = ? AND category = ? AND class_name = ? AND day_night = ? AND conf_bucket = ?
    `).run(prevDur, vp.bucketUtc, cameraId, v.category, v.class_name, dn, cb);

    db.prepare(`DELETE FROM visit_events WHERE visit_id = ?`).run(v.id);
    db.prepare(`DELETE FROM visits WHERE id = ?`).run(v.id);
  }

  // Previous intact visit before rebuildFromIso (so merging at edge stays accurate)
  const prevVisit = db
    .prepare(`
      SELECT * FROM visits
      WHERE camera_id = ? AND class_name = ? AND start_time_utc < ?
      ORDER BY end_time_utc DESC
      LIMIT 1
    `)
    .get(cameraId, className, rebuildFromIso) as any;

  // Re-fetch closed events >= rebuildFromIso for this camera & class
  const events = db
    .prepare(`
      SELECT * FROM motion_events
      WHERE end_time IS NOT NULL
        AND COALESCE(camera_id, ?) = ?
        AND ai_class = ?
        AND ai_category IS NOT NULL
        AND start_time >= ?
      ORDER BY start_time ASC, id ASC
    `)
    .all(config.AI_CAMERA_ID || 'c2l-y-a', cameraId, className, rebuildFromIso) as unknown as MotionEvent[];

  let activeVisit: {
      id: number;
      category: string;
      endMs: number;
      startMs: number;
      durS: number;
      activeDurS: number;
      eventCount: number;
      maxConf: number;
      minConf: number;
      sumConf: number;
      suppressedSum: number;
      dayNight: string | null;
      startBucket: string;
      confBucket: number;
    } | null = prevVisit
      ? {
          id: prevVisit.id,
          category: prevVisit.category,
          endMs: Date.parse(prevVisit.end_time_utc),
          startMs: Date.parse(prevVisit.start_time_utc),
          durS: Number(prevVisit.duration_s) || 0,
          activeDurS: Number(prevVisit.active_duration_s) || 0,
          eventCount: Number(prevVisit.event_count) || 1,
          maxConf: Number(prevVisit.max_confidence) || 0,
          minConf: Number(prevVisit.min_confidence) || 0,
          sumConf: (Number(prevVisit.avg_confidence) || 0) * (Number(prevVisit.event_count) || 1),
          suppressedSum: Number(prevVisit.suppressed_static_sum) || 0,
          dayNight: prevVisit.day_night,
          startBucket: getLocalParts(prevVisit.start_time_utc, timeZone).bucketUtc,
          confBucket: confToBucket(prevVisit.max_confidence, true),
        }
      : null;

  for (const ev of events) {
    const startMs = Date.parse(ev.start_time);
    const endMs = Date.parse(ev.end_time || ev.start_time);
    const durS = Math.max(0, Number(ev.duration_s) || (endMs - startMs) / 1000);
    const conf = Math.max(0, Math.min(1, Number(ev.ai_confidence) || 0));
    const dn = ev.day_night === 'day' || ev.day_night === 'night' ? ev.day_night : 'unknown';
    const suppressed = Math.max(0, Math.round(Number(ev.suppressed_static_count) || 0));
    const cat = ev.ai_category!;

    if (activeVisit && startMs - activeVisit.endMs <= visitGapMs && startMs >= activeVisit.startMs) {
      const nextEndMs = Math.max(activeVisit.endMs, endMs);
      const nextCount = activeVisit.eventCount + 1;
      const nextSumConf = activeVisit.sumConf + conf;
      const nextMaxConf = Math.max(activeVisit.maxConf, conf);
      const nextMinConf = Math.min(activeVisit.minConf, conf);
      const nextDur = Math.max(0, Math.round(((nextEndMs - activeVisit.startMs) / 1000) * 10) / 10);
      const nextActiveDur = Math.round((activeVisit.activeDurS + durS) * 10) / 10;
      const nextSuppressed = activeVisit.suppressedSum + suppressed;

      db.prepare(`
        UPDATE visits
        SET end_time_utc = ?,
            duration_s = ?,
            active_duration_s = ?,
            event_count = ?,
            max_confidence = ?,
            avg_confidence = ?,
            min_confidence = ?,
            suppressed_static_sum = ?
        WHERE id = ?
      `).run(
        new Date(nextEndMs).toISOString(),
        nextDur,
        nextActiveDur,
        nextCount,
        nextMaxConf,
        nextSumConf / nextCount,
        nextMinConf,
        nextSuppressed,
        activeVisit.id
      );

      db.prepare(`
        INSERT OR REPLACE INTO visit_events (event_id, visit_id, camera_id, class_name)
        VALUES (?, ?, ?, ?)
      `).run(ev.id, activeVisit.id, cameraId, className);

      // Update duration bins / peak confidence bucket on stats_hourly_rollup cleanly
      const nextConfBucket = confToBucket(nextMaxConf, true);
      const oldBin = durationToBinIndex(activeVisit.durS);
      const newBin = durationToBinIndex(nextDur);
      const prevDn = activeVisit.dayNight === 'day' || activeVisit.dayNight === 'night' ? activeVisit.dayNight : 'unknown';

      if (nextConfBucket !== activeVisit.confBucket) {
        db.prepare(`
          UPDATE stats_hourly_rollup
          SET visits_started_count = MAX(0, visits_started_count - 1),
              visit_dur_b${oldBin} = MAX(0, visit_dur_b${oldBin} - 1),
              visit_dur_sum_s = MAX(0, visit_dur_sum_s - ?)
          WHERE bucket_utc = ? AND camera_id = ? AND category = ? AND class_name = ? AND day_night = ? AND conf_bucket = ?
        `).run(activeVisit.durS, activeVisit.startBucket, cameraId, activeVisit.category, className, prevDn, activeVisit.confBucket);

        const sp = getLocalParts(activeVisit.startMs, timeZone);
        db.prepare(`
          INSERT INTO stats_hourly_rollup (
            bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
            category, class_name, day_night, conf_bucket,
            motion_events_count, ai_events_count, unclassified_events_count,
            visits_started_count, total_duration_s, sum_confidence, suppressed_static_count,
            visit_dur_b${newBin}, visit_dur_sum_s, visit_max_dur_s
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 0, 0, 0, 1, ?, ?)
          ON CONFLICT (bucket_utc, camera_id, category, class_name, day_night, conf_bucket)
          DO UPDATE SET
            visits_started_count = visits_started_count + 1,
            visit_dur_b${newBin} = visit_dur_b${newBin} + 1,
            visit_dur_sum_s = visit_dur_sum_s + excluded.visit_dur_sum_s,
            visit_max_dur_s = MAX(visit_max_dur_s, excluded.visit_max_dur_s)
        `).run(sp.bucketUtc, cameraId, sp.localDate, sp.localHour, sp.localDow, sp.tzOffsetMin, activeVisit.category, className, prevDn, nextConfBucket, nextDur, nextDur);

        activeVisit.confBucket = nextConfBucket;
      } else {
        const durDelta = nextDur - activeVisit.durS;
        db.prepare(`
          UPDATE stats_hourly_rollup
          SET visit_dur_b${oldBin} = MAX(0, visit_dur_b${oldBin} - 1),
              visit_dur_b${newBin} = visit_dur_b${newBin} + 1,
              visit_dur_sum_s = MAX(0, visit_dur_sum_s + ?),
              visit_max_dur_s = MAX(visit_max_dur_s, ?)
          WHERE bucket_utc = ? AND camera_id = ? AND category = ? AND class_name = ? AND day_night = ? AND conf_bucket = ?
        `).run(durDelta, nextDur, activeVisit.startBucket, cameraId, activeVisit.category, className, prevDn, activeVisit.confBucket);
      }

      activeVisit.endMs = nextEndMs;
      activeVisit.durS = nextDur;
      activeVisit.activeDurS = nextActiveDur;
      activeVisit.eventCount = nextCount;
      activeVisit.maxConf = nextMaxConf;
      activeVisit.minConf = nextMinConf;
      activeVisit.sumConf = nextSumConf;
      activeVisit.suppressedSum = nextSuppressed;
    } else {
      const lp = getLocalParts(startMs, timeZone);
      const vDur = Math.max(0, Math.round(((endMs - startMs) / 1000) * 10) / 10);
      const cb = confToBucket(conf, true);
      const vBin = durationToBinIndex(vDur);
      const interGapS = activeVisit && startMs >= activeVisit.startMs ? Math.round((startMs - activeVisit.startMs) / 1000) : 0;
      const gapCountAdd = activeVisit && startMs >= activeVisit.startMs ? 1 : 0;
      const res = db
        .prepare(`
          INSERT INTO visits (
            camera_id, category, class_name, start_time_utc, end_time_utc,
            duration_s, active_duration_s, event_count, max_confidence,
            avg_confidence, min_confidence, day_night, suppressed_static_sum,
            external_track_id, local_date, local_hour, local_dow, tz_offset_min
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
        `)
        .run(
          cameraId,
          cat,
          className,
          ev.start_time,
          ev.end_time || ev.start_time,
          vDur,
          durS,
          conf,
          conf,
          conf,
          dn,
          suppressed,
          lp.localDate,
          lp.localHour,
          lp.localDow,
          lp.tzOffsetMin
        );
      const visitId = Number(res.lastInsertRowid);

      db.prepare(`
        INSERT OR REPLACE INTO visit_events (event_id, visit_id, camera_id, class_name)
        VALUES (?, ?, ?, ?)
      `).run(ev.id, visitId, cameraId, className);

      db.prepare(`
        INSERT INTO stats_hourly_rollup (
          bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
          category, class_name, day_night, conf_bucket,
          motion_events_count, ai_events_count, unclassified_events_count,
          visits_started_count, total_duration_s, sum_confidence, suppressed_static_count,
          visit_dur_b${vBin}, visit_dur_sum_s, visit_max_dur_s, visit_gap_sum_s, visit_gap_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 0, 0, 0, 1, ?, ?, ?, ?)
        ON CONFLICT (bucket_utc, camera_id, category, class_name, day_night, conf_bucket)
        DO UPDATE SET
          visits_started_count = visits_started_count + 1,
          visit_dur_b${vBin} = visit_dur_b${vBin} + 1,
          visit_dur_sum_s = visit_dur_sum_s + excluded.visit_dur_sum_s,
          visit_max_dur_s = MAX(visit_max_dur_s, excluded.visit_max_dur_s),
          visit_gap_sum_s = visit_gap_sum_s + excluded.visit_gap_sum_s,
          visit_gap_count = visit_gap_count + excluded.visit_gap_count
      `).run(lp.bucketUtc, cameraId, lp.localDate, lp.localHour, lp.localDow, lp.tzOffsetMin, cat, className, dn, cb, vDur, vDur, interGapS, gapCountAdd);

      activeVisit = {
        id: visitId,
        category: cat,
        endMs,
        startMs,
        durS: vDur,
        activeDurS: durS,
        eventCount: 1,
        maxConf: conf,
        minConf: conf,
        sumConf: conf,
        suppressedSum: suppressed,
        dayNight: dn,
        startBucket: lp.bucketUtc,
        confBucket: cb,
      };
    }
  }
}

/**
 * Incrementally synchronize a single closed event into rollups and visits transactionally.
 */
export function syncEventIntoStats(db: DatabaseSync, eventId: number): void {
  const row = db
    .prepare(`SELECT * FROM motion_events WHERE id = ?`)
    .get(eventId) as unknown as MotionEvent | undefined;
  if (!row || !row.end_time) return;

  const tz = config.STATS_TZ;
  const next = buildContribution(row, tz);
  const prev = db
    .prepare(`SELECT * FROM event_stats_state WHERE event_id = ?`)
    .get(eventId) as unknown as EventContribution | undefined;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (prev) {
      adjustRollupRow(db, prev, -1, 0);
    }
    adjustRollupRow(db, next, 1, 0);

    db.prepare(`
      INSERT OR REPLACE INTO event_stats_state (
        event_id, bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
        category, class_name, day_night, conf_bucket, duration_s, confidence, is_ai, suppressed_static_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      next.event_id,
      next.bucket_utc,
      next.camera_id,
      next.local_date,
      next.local_hour,
      next.local_dow,
      next.tz_offset_min,
      next.category,
      next.class_name,
      next.day_night,
      next.conf_bucket,
      next.duration_s,
      next.confidence,
      next.is_ai,
      next.suppressed_static_count
    );

    const slices = new Map<string, { cam: string; cls: string }>();
    if (prev && prev.is_ai) {
      slices.set(`${prev.camera_id}|${prev.class_name}`, { cam: prev.camera_id, cls: prev.class_name });
    }
    if (next.is_ai) {
      slices.set(`${next.camera_id}|${next.class_name}`, { cam: next.camera_id, cls: next.class_name });
    }
    for (const s of slices.values()) {
      rebuildVisitsForSlice(db, s.cam, s.cls, row.start_time, tz);
    }

    db.exec('COMMIT');
    invalidateStatsCache();
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

export interface BackfillReport {
  totalEvents: number;
  classifiedEvents: number;
  legacyEvents: number;
  visitsCreated: number;
  rollupBuckets: number;
  inferredCoverageIntervals: number;
  durationMs: number;
}

/**
 * Full idempotent rebuild of derived statistics (rollups, visits, inferred historical coverage)
 * from immutable `motion_events` rows inside a single transaction.
 */
export function rebuildStatsFromEvents(db: DatabaseSync = getEventsDb()): BackfillReport {
  const t0 = Date.now();
  const tz = config.STATS_TZ;
  const visitGapMs = config.STATS_VISIT_GAP_S * 1000;
  const legacyGapMs = config.STATS_LEGACY_GAP_HOURS * 3600_000;
  const padMs = 15 * 60_000;

  const events = db
    .prepare(`SELECT * FROM motion_events WHERE end_time IS NOT NULL ORDER BY start_time ASC, id ASC`)
    .all() as unknown as MotionEvent[];

  type RollupAcc = {
    bucket_utc: string;
    camera_id: string;
    local_date: string;
    local_hour: number;
    local_dow: number;
    tz_offset_min: number;
    category: string;
    class_name: string;
    day_night: string;
    conf_bucket: number;
    motion_events_count: number;
    ai_events_count: number;
    unclassified_events_count: number;
    visits_started_count: number;
    total_duration_s: number;
    sum_confidence: number;
    suppressed_static_count: number;
    visit_dur_b0: number;
    visit_dur_b1: number;
    visit_dur_b2: number;
    visit_dur_b3: number;
    visit_dur_b4: number;
    visit_dur_sum_s: number;
    visit_max_dur_s: number;
    visit_gap_sum_s: number;
    visit_gap_count: number;
  };

  type VisitAcc = {
    camera_id: string;
    category: string;
    class_name: string;
    start_time_utc: string;
    end_time_utc: string;
    startMs: number;
    endMs: number;
    duration_s: number;
    active_duration_s: number;
    event_count: number;
    max_confidence: number;
    min_confidence: number;
    sum_confidence: number;
    day_night: string;
    suppressed_static_sum: number;
    local_date: string;
    local_hour: number;
    local_dow: number;
    tz_offset_min: number;
    eventIds: number[];
    rollupKey: string;
  };

  const rollups = new Map<string, RollupAcc>();
  const lastVisitBySlice = new Map<string, VisitAcc>();
  const visits: VisitAcc[] = [];
  const stateRows: EventContribution[] = [];

  // Precompute coverage inference bounds so historical gaps don't overwrite real telemetry rows
  const firstRealCoverage = db
    .prepare(`SELECT MIN(start_time_utc) as first_ts FROM coverage_intervals WHERE inferred = 0`)
    .get() as { first_ts: string | null } | undefined;
  const realCoverageCutoffMs = firstRealCoverage?.first_ts ? Date.parse(firstRealCoverage.first_ts) : Infinity;

  const inferredBlocks: Array<{ camera_id: string; startMs: number; endMs: number }> = [];
  const activeBlockByCam = new Map<string, { startMs: number; endMs: number }>();

  const getOrCreateRollup = (
    bucket_utc: string,
    camera_id: string,
    local_date: string,
    local_hour: number,
    local_dow: number,
    tz_offset_min: number,
    category: string,
    class_name: string,
    day_night: string,
    conf_bucket: number
  ): RollupAcc => {
    const key = `${bucket_utc}|${camera_id}|${category}|${class_name}|${day_night}|${conf_bucket}`;
    let acc = rollups.get(key);
    if (!acc) {
      acc = {
        bucket_utc,
        camera_id,
        local_date,
        local_hour,
        local_dow,
        tz_offset_min,
        category,
        class_name,
        day_night,
        conf_bucket,
        motion_events_count: 0,
        ai_events_count: 0,
        unclassified_events_count: 0,
        visits_started_count: 0,
        total_duration_s: 0,
        sum_confidence: 0,
        suppressed_static_count: 0,
        visit_dur_b0: 0,
        visit_dur_b1: 0,
        visit_dur_b2: 0,
        visit_dur_b3: 0,
        visit_dur_b4: 0,
        visit_dur_sum_s: 0,
        visit_max_dur_s: 0,
        visit_gap_sum_s: 0,
        visit_gap_count: 0,
      };
      rollups.set(key, acc);
    }
    return acc;
  };

  let classifiedEvents = 0;
  let legacyEvents = 0;

  for (const ev of events) {
    const c = buildContribution(ev, tz);
    stateRows.push(c);

    if (c.is_ai) classifiedEvents++;
    else legacyEvents++;

    const r = getOrCreateRollup(
      c.bucket_utc,
      c.camera_id,
      c.local_date,
      c.local_hour,
      c.local_dow,
      c.tz_offset_min,
      c.category,
      c.class_name,
      c.day_night,
      c.conf_bucket
    );
    r.motion_events_count += 1;
    r.ai_events_count += c.is_ai;
    r.unclassified_events_count += c.is_ai ? 0 : 1;
    r.total_duration_s += c.duration_s;
    r.sum_confidence += c.confidence;
    r.suppressed_static_count += c.suppressed_static_count;

    const startMs = Date.parse(ev.start_time);
    const endMs = Date.parse(ev.end_time || ev.start_time);

    if (startMs < realCoverageCutoffMs) {
      const blk = activeBlockByCam.get(c.camera_id);
      if (!blk) {
        activeBlockByCam.set(c.camera_id, { startMs: startMs - padMs, endMs: endMs + padMs });
      } else if (startMs - (blk.endMs - padMs) <= legacyGapMs) {
        blk.endMs = Math.max(blk.endMs, endMs + padMs);
      } else {
        inferredBlocks.push({ camera_id: c.camera_id, ...blk });
        activeBlockByCam.set(c.camera_id, { startMs: startMs - padMs, endMs: endMs + padMs });
      }
    }

    if (c.is_ai) {
      const sliceKey = `${c.camera_id}|${c.class_name}`;
      const prevV = lastVisitBySlice.get(sliceKey);
      if (prevV && startMs - prevV.endMs <= visitGapMs) {
        prevV.endMs = Math.max(prevV.endMs, endMs);
        prevV.end_time_utc = new Date(prevV.endMs).toISOString();
        prevV.duration_s = Math.max(0, Math.round(((prevV.endMs - prevV.startMs) / 1000) * 10) / 10);
        prevV.active_duration_s = Math.round((prevV.active_duration_s + c.duration_s) * 10) / 10;
        prevV.event_count += 1;
        prevV.max_confidence = Math.max(prevV.max_confidence, c.confidence);
        prevV.min_confidence = Math.min(prevV.min_confidence, c.confidence);
        prevV.sum_confidence += c.confidence;
        prevV.suppressed_static_sum += c.suppressed_static_count;
        prevV.eventIds.push(ev.id);
      } else {
        const rollupKey = `${c.bucket_utc}|${c.camera_id}|${c.category}|${c.class_name}|${c.day_night}`;
        const v: VisitAcc = {
          camera_id: c.camera_id,
          category: c.category,
          class_name: c.class_name,
          start_time_utc: ev.start_time,
          end_time_utc: ev.end_time || ev.start_time,
          startMs,
          endMs,
          duration_s: Math.max(0, Math.round(((endMs - startMs) / 1000) * 10) / 10),
          active_duration_s: c.duration_s,
          event_count: 1,
          max_confidence: c.confidence,
          min_confidence: c.confidence,
          sum_confidence: c.confidence,
          day_night: c.day_night,
          suppressed_static_sum: c.suppressed_static_count,
          local_date: c.local_date,
          local_hour: c.local_hour,
          local_dow: c.local_dow,
          tz_offset_min: c.tz_offset_min,
          eventIds: [ev.id],
          rollupKey,
        };
        visits.push(v);
        lastVisitBySlice.set(sliceKey, v);
      }
    }
  }

  for (const [cam, blk] of activeBlockByCam.entries()) {
    const cappedEnd = Math.min(blk.endMs, realCoverageCutoffMs);
    if (cappedEnd > blk.startMs) {
      inferredBlocks.push({ camera_id: cam, startMs: blk.startMs, endMs: cappedEnd });
    }
  }

  // Assign visits_started_count, duration histogram, and inter-visit gap stats into rollup
  const prevStartBySlice = new Map<string, number>();
  for (const v of visits) {
    const sp = getLocalParts(v.startMs, tz);
    const cb = confToBucket(v.max_confidence, true);
    const r = getOrCreateRollup(
      sp.bucketUtc,
      v.camera_id,
      sp.localDate,
      sp.localHour,
      sp.localDow,
      sp.tzOffsetMin,
      v.category,
      v.class_name,
      v.day_night,
      cb
    );
    r.visits_started_count += 1;
    const bIdx = durationToBinIndex(v.duration_s);
    if (bIdx === 0) r.visit_dur_b0 += 1;
    else if (bIdx === 1) r.visit_dur_b1 += 1;
    else if (bIdx === 2) r.visit_dur_b2 += 1;
    else if (bIdx === 3) r.visit_dur_b3 += 1;
    else r.visit_dur_b4 += 1;
    r.visit_dur_sum_s += v.duration_s;
    if (v.duration_s > r.visit_max_dur_s) r.visit_max_dur_s = v.duration_s;

    const sliceKey = `${v.camera_id}|${v.class_name}`;
    const prevStart = prevStartBySlice.get(sliceKey);
    if (prevStart !== undefined && v.startMs >= prevStart) {
      r.visit_gap_sum_s += (v.startMs - prevStart) / 1000;
      r.visit_gap_count += 1;
    }
    prevStartBySlice.set(sliceKey, v.startMs);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      DELETE FROM visit_events;
      DELETE FROM visits;
      DELETE FROM stats_hourly_rollup;
      DELETE FROM event_stats_state;
      DELETE FROM coverage_intervals WHERE inferred = 1;
    `);

    const insertState = db.prepare(`
      INSERT INTO event_stats_state (
        event_id, bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
        category, class_name, day_night, conf_bucket, duration_s, confidence, is_ai, suppressed_static_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of stateRows) {
      insertState.run(
        s.event_id,
        s.bucket_utc,
        s.camera_id,
        s.local_date,
        s.local_hour,
        s.local_dow,
        s.tz_offset_min,
        s.category,
        s.class_name,
        s.day_night,
        s.conf_bucket,
        s.duration_s,
        s.confidence,
        s.is_ai,
        s.suppressed_static_count
      );
    }

    const insertRollup = db.prepare(`
      INSERT INTO stats_hourly_rollup (
        bucket_utc, camera_id, local_date, local_hour, local_dow, tz_offset_min,
        category, class_name, day_night, conf_bucket,
        motion_events_count, ai_events_count, unclassified_events_count,
        visits_started_count, total_duration_s, sum_confidence, suppressed_static_count,
        visit_dur_b0, visit_dur_b1, visit_dur_b2, visit_dur_b3, visit_dur_b4,
        visit_dur_sum_s, visit_max_dur_s, visit_gap_sum_s, visit_gap_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rollups.values()) {
      insertRollup.run(
        r.bucket_utc,
        r.camera_id,
        r.local_date,
        r.local_hour,
        r.local_dow,
        r.tz_offset_min,
        r.category,
        r.class_name,
        r.day_night,
        r.conf_bucket,
        r.motion_events_count,
        r.ai_events_count,
        r.unclassified_events_count,
        r.visits_started_count,
        r.total_duration_s,
        r.sum_confidence,
        r.suppressed_static_count,
        r.visit_dur_b0,
        r.visit_dur_b1,
        r.visit_dur_b2,
        r.visit_dur_b3,
        r.visit_dur_b4,
        r.visit_dur_sum_s,
        r.visit_max_dur_s,
        r.visit_gap_sum_s,
        r.visit_gap_count
      );
    }

    const insertVisit = db.prepare(`
      INSERT INTO visits (
        camera_id, category, class_name, start_time_utc, end_time_utc,
        duration_s, active_duration_s, event_count, max_confidence,
        avg_confidence, min_confidence, day_night, suppressed_static_sum,
        external_track_id, local_date, local_hour, local_dow, tz_offset_min
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
    `);
    const insertVisitEv = db.prepare(`
      INSERT INTO visit_events (event_id, visit_id, camera_id, class_name) VALUES (?, ?, ?, ?)
    `);
    for (const v of visits) {
      const res = insertVisit.run(
        v.camera_id,
        v.category,
        v.class_name,
        v.start_time_utc,
        v.end_time_utc,
        v.duration_s,
        v.active_duration_s,
        v.event_count,
        v.max_confidence,
        v.sum_confidence / v.event_count,
        v.min_confidence,
        v.day_night,
        v.suppressed_static_sum,
        v.local_date,
        v.local_hour,
        v.local_dow,
        v.tz_offset_min
      );
      const vid = Number(res.lastInsertRowid);
      for (const eid of v.eventIds) {
        insertVisitEv.run(eid, vid, v.camera_id, v.class_name);
      }
    }

    const insertCov = db.prepare(`
      INSERT INTO coverage_intervals (
        camera_id, start_time_utc, end_time_utc, duration_s,
        camera_online, recorder_active, ai_enabled, ai_online,
        ai_fps_sum, ai_fps_samples, app_version, inferred
      ) VALUES (?, ?, ?, ?, 1, 1, ?, ?, 0, 0, ?, 1)
    `);
    const aiStartMs = Date.parse(PIPELINE_MILESTONES[1]?.timestampUtc || '2026-12-04T23:19:40Z');
    for (const blk of inferredBlocks) {
      const hasAi = blk.endMs >= aiStartMs ? 1 : 0;
      const durS = Math.max(0, Math.round(((blk.endMs - blk.startMs) / 1000) * 10) / 10);
      insertCov.run(
        blk.camera_id,
        new Date(blk.startMs).toISOString(),
        new Date(blk.endMs).toISOString(),
        durS,
        hasAi,
        hasAi,
        hasAi ? 'v1.1.0-v1.3.0-inferred' : 'v1.0.0-inferred'
      );
    }

    const nowIso = new Date().toISOString();
    db.prepare(`INSERT OR REPLACE INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
      'backfill_completed',
      JSON.stringify({ totalEvents: events.length, classifiedEvents, legacyEvents, visitsCreated: visits.length }),
      nowIso
    );
    db.prepare(`INSERT OR REPLACE INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
      'stats_version',
      STATS_SCHEMA_VERSION,
      nowIso
    );

    db.exec('COMMIT');
    invalidateStatsCache();
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  return {
    totalEvents: events.length,
    classifiedEvents,
    legacyEvents,
    visitsCreated: visits.length,
    rollupBuckets: rollups.size,
    inferredCoverageIntervals: inferredBlocks.length,
    durationMs: Date.now() - t0,
  };
}

export function reconcileStatsWithEvents(db: DatabaseSync = getEventsDb()): {
  drifted: boolean;
  eventsCount: number;
  rollupCount: number;
  rebuilt: boolean;
} {
  const evRow = db
    .prepare(`SELECT COUNT(*) as n FROM motion_events WHERE end_time IS NOT NULL`)
    .get() as { n: number };
  const ruRow = db
    .prepare(`SELECT COALESCE(SUM(motion_events_count), 0) as n FROM stats_hourly_rollup`)
    .get() as { n: number };

  const eventsCount = Number(evRow?.n || 0);
  const rollupCount = Number(ruRow?.n || 0);
  const drifted = eventsCount !== rollupCount;

  if (drifted) {
    addLog('warn', `Reconciliación stats detectó deriva (${rollupCount} rollup vs ${eventsCount} eventos); recalculando...`);
    rebuildStatsFromEvents(db);
  }

  db.prepare(`INSERT OR REPLACE INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
    'last_reconciliation',
    JSON.stringify({ drifted, eventsCount, rollupCount }),
    new Date().toISOString()
  );

  return { drifted, eventsCount, rollupCount, rebuilt: drifted };
}

export function cleanupOldStats(retentionDays: number = config.STATS_RETENTION_DAYS, db: DatabaseSync = getEventsDb()): number {
  const cutoffIso = new Date(Date.now() - Math.max(1, retentionDays) * 86400_000).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const r1 = db.prepare(`DELETE FROM visits WHERE start_time_utc < ?`).run(cutoffIso);
    db.prepare(`DELETE FROM visit_events WHERE visit_id NOT IN (SELECT id FROM visits)`).run();
    const r2 = db.prepare(`DELETE FROM stats_hourly_rollup WHERE bucket_utc < ?`).run(cutoffIso);
    const r3 = db.prepare(`DELETE FROM coverage_intervals WHERE end_time_utc < ?`).run(cutoffIso);
    db.exec('COMMIT');
    const deleted = Number(r1.changes) + Number(r2.changes) + Number(r3.changes);
    if (deleted > 0) invalidateStatsCache();
    return deleted;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

export function deleteAllStats(db: DatabaseSync = getEventsDb()): { cleared: boolean; clearedAt: string } {
  const clearedAt = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      DELETE FROM visit_events;
      DELETE FROM visits;
      DELETE FROM stats_hourly_rollup;
      DELETE FROM event_stats_state;
      DELETE FROM coverage_intervals;
    `);
    db.prepare(`INSERT OR REPLACE INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?)`).run(
      'backfill_completed',
      JSON.stringify({ clearedManually: true, clearedAt }),
      clearedAt
    );
    db.exec('COMMIT');
    invalidateStatsCache();
    return { cleared: true, clearedAt };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

/**
 * Record a live system coverage heartbeat (merges cleanly into current open interval
 * when operational flags remain unchanged and gap < 180s).
 */
export function recordCoverageTick(
  sample: {
    cameraOnline: boolean;
    recorderActive: boolean;
    aiEnabled: boolean;
    aiOnline: boolean;
    aiFps?: number;
    nowIso?: string;
    cameraId?: string;
  },
  db: DatabaseSync = getEventsDb()
): void {
  const cameraId = sample.cameraId || config.AI_CAMERA_ID || 'c2l-y-a';
  const nowIso = sample.nowIso || new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const camOn = sample.cameraOnline ? 1 : 0;
  const recOn = sample.recorderActive ? 1 : 0;
  const aiEn = sample.aiEnabled ? 1 : 0;
  const aiOn = sample.aiOnline ? 1 : 0;
  const fpsVal = typeof sample.aiFps === 'number' && Number.isFinite(sample.aiFps) && sample.aiFps > 0 ? sample.aiFps : null;

  const last = db
    .prepare(`
      SELECT * FROM coverage_intervals
      WHERE camera_id = ? AND inferred = 0
      ORDER BY end_time_utc DESC, id DESC
      LIMIT 1
    `)
    .get(cameraId) as any;

  if (
    last &&
    last.camera_online === camOn &&
    last.recorder_active === recOn &&
    last.ai_enabled === aiEn &&
    last.ai_online === aiOn &&
    last.app_version === config.APP_BUILD &&
    nowMs - Date.parse(last.end_time_utc) <= 180_000 &&
    nowMs >= Date.parse(last.end_time_utc)
  ) {
    const startMs = Date.parse(last.start_time_utc);
    const durS = Math.max(0, Math.round(((nowMs - startMs) / 1000) * 10) / 10);
    db.prepare(`
      UPDATE coverage_intervals
      SET end_time_utc = ?,
          duration_s = ?,
          ai_fps_sum = ai_fps_sum + ?,
          ai_fps_samples = ai_fps_samples + ?
      WHERE id = ?
    `).run(nowIso, durS, fpsVal ?? 0, fpsVal !== null ? 1 : 0, last.id);
    return;
  }

  db.prepare(`
    INSERT INTO coverage_intervals (
      camera_id, start_time_utc, end_time_utc, duration_s,
      camera_online, recorder_active, ai_enabled, ai_online,
      ai_fps_sum, ai_fps_samples, app_version, inferred
    ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(
    cameraId,
    nowIso,
    nowIso,
    camOn,
    recOn,
    aiEn,
    aiOn,
    fpsVal ?? 0,
    fpsVal !== null ? 1 : 0,
    config.APP_BUILD
  );
}

/**
 * Initialize stats engine: register event hooks, run initial idempotent backfill if needed,
 * and schedule coverage heartbeats + daily reconciliation & retention.
 */
export function initStatsEngine(options?: {
  probeCoverage?: () => Promise<{ cameraOnline: boolean; recorderActive: boolean; aiEnabled: boolean; aiOnline: boolean; aiFps?: number }>;
}): void {
  const db = getEventsDb();
  if (!hooksRegistered) {
    setKnownDayNightState(getDayNightState().state);
    setEventStatsSyncHook((syncDb, evId) => {
      syncEventIntoStats(syncDb, evId);
    });
    hooksRegistered = true;
  }

  const meta = db
    .prepare(`SELECT value FROM stats_meta WHERE key = 'backfill_completed'`)
    .get() as { value: string } | undefined;

  if (!meta) {
    const report = rebuildStatsFromEvents(db);
    addLog(
      'info',
      `Estadísticas inicializadas: ${report.totalEvents} eventos (${report.classifiedEvents} con IA, ` +
        `${report.legacyEvents} legados), ${report.visitsCreated} visitas en ${report.durationMs}ms.`
    );
  }

  if (options?.probeCoverage && !coverageTimer) {
    const tick = async () => {
      try {
        const s = await options.probeCoverage!();
        recordCoverageTick(s, db);
      } catch {}
    };
    setTimeout(() => void tick(), 5000);
    coverageTimer = setInterval(() => void tick(), 60_000);
  }

  if (!reconcilerTimer) {
    reconcilerTimer = setInterval(() => {
      try {
        reconcileStatsWithEvents(db);
        cleanupOldStats(config.STATS_RETENTION_DAYS, db);
      } catch (err: any) {
        addLog('warn', `Error en reconciliación diaria de estadísticas: ${err.message}`);
      }
    }, 24 * 3600_000);
  }
}

export function stopStatsEngine(): void {
  if (coverageTimer) {
    clearInterval(coverageTimer);
    coverageTimer = null;
  }
  if (reconcilerTimer) {
    clearInterval(reconcilerTimer);
    reconcilerTimer = null;
  }
}

// =========================================================================
// Query Builders & Analytics Endpoints
// =========================================================================

export function resolveRangeDefaults(rawFrom?: string, rawTo?: string): { fromUtc: string; toUtc: string; fromMs: number; toMs: number } {
  const tz = config.STATS_TZ;
  let fromMs: number;
  let toMs: number;

  if (rawFrom && rawTo) {
    fromMs = Date.parse(rawFrom);
    toMs = Date.parse(rawTo);
  } else {
    const today = todayLocalYmd(tz);
    const startDay = shiftDateYmd(today, -6);
    fromMs = localDateBoundaryToUtcMs(startDay, 'start', tz);
    toMs = localDateBoundaryToUtcMs(today, 'endExclusive', tz);
  }

  return {
    fromUtc: new Date(fromMs).toISOString(),
    toUtc: new Date(toMs).toISOString(),
    fromMs,
    toMs,
  };
}

function buildRollupFilterClause(
  filter: StatsFilter,
  options: { classifiedOnly?: boolean; ignoreMinConf?: boolean } = {}
): { whereClause: string; params: (string | number)[] } {
  const conds: string[] = ['bucket_utc >= ?', 'bucket_utc < ?'];
  const params: (string | number)[] = [filter.fromUtc, filter.toUtc];

  if (filter.camera) {
    conds.push('camera_id = ?');
    params.push(filter.camera);
  }
  if (filter.category) {
    conds.push('category = ?');
    params.push(filter.category);
  }
  if (filter.className) {
    conds.push('class_name = ?');
    params.push(filter.className);
  }
  if (filter.dayNight && (ALLOWED_DAY_NIGHT as readonly string[]).includes(filter.dayNight)) {
    conds.push('day_night = ?');
    params.push(filter.dayNight);
  }

  if (options.classifiedOnly) {
    conds.push('conf_bucket >= ?');
    params.push(options.ignoreMinConf ? 0 : minConfidenceToBucket(filter.minConfidence));
  } else if (!options.ignoreMinConf && filter.minConfidence > 0) {
    conds.push('(conf_bucket = -1 OR conf_bucket >= ?)');
    params.push(minConfidenceToBucket(filter.minConfidence));
  }

  return { whereClause: conds.join(' AND '), params };
}

function buildVisitsFilterClause(filter: StatsFilter): { whereClause: string; params: (string | number)[] } {
  const conds: string[] = ['start_time_utc >= ?', 'start_time_utc < ?'];
  const params: (string | number)[] = [filter.fromUtc, filter.toUtc];

  if (filter.camera) {
    conds.push('camera_id = ?');
    params.push(filter.camera);
  }
  if (filter.category) {
    conds.push('category = ?');
    params.push(filter.category);
  }
  if (filter.className) {
    conds.push('class_name = ?');
    params.push(filter.className);
  }
  if (filter.dayNight && (ALLOWED_DAY_NIGHT as readonly string[]).includes(filter.dayNight)) {
    conds.push('day_night = ?');
    params.push(filter.dayNight);
  }
  if (filter.minConfidence > 0) {
    conds.push('max_confidence >= ?');
    params.push(filter.minConfidence);
  }
  return { whereClause: conds.join(' AND '), params };
}

function medianOfSorted(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeComparisonDelta(
  current: number,
  previous: number,
  smallSampleThreshold: number = config.STATS_SMALL_SAMPLE_MIN
): {
  current: number;
  previous: number;
  deltaAbs: number;
  deltaPct: number | null;
  lowSample: boolean;
  label: string;
} {
  const deltaAbs = current - previous;
  const lowSample = previous < smallSampleThreshold && (current < smallSampleThreshold || previous === 0);

  if (previous === 0 && current === 0) {
    return { current, previous, deltaAbs: 0, deltaPct: 0, lowSample: true, label: 'Sin actividad' };
  }
  if (previous === 0) {
    return { current, previous, deltaAbs, deltaPct: null, lowSample: true, label: 'Pocos datos (base 0)' };
  }
  const pct = Math.round(((current - previous) / previous) * 1000) / 10;
  if (previous < smallSampleThreshold) {
    return {
      current,
      previous,
      deltaAbs,
      deltaPct: pct,
      lowSample: true,
      label: `Pocos datos (${previous} → ${current})`,
    };
  }
  const sign = pct > 0 ? '+' : '';
  return { current, previous, deltaAbs, deltaPct: pct, lowSample: false, label: `${sign}${pct}% vs ant.` };
}

export function getPreviousPeriodFilter(filter: StatsFilter): StatsFilter {
  const fromMs = Date.parse(filter.fromUtc);
  const toMs = Date.parse(filter.toUtc);
  const span = Math.max(3600_000, toMs - fromMs);
  return {
    ...filter,
    fromUtc: new Date(fromMs - span).toISOString(),
    toUtc: filter.fromUtc,
  };
}

export function computeCoverageStats(
  fromUtc: string,
  toUtc: string,
  camera?: string,
  db: DatabaseSync = getEventsDb(),
  includeBuckets: boolean = false
): {
  totalHours: number;
  coveredHours: number;
  coveragePct: number;
  telemetryHours: number;
  inferredHours: number;
  avgAiFps: number | null;
  aiOnlinePct: number;
  gaps: Array<{ startUtc: string; endUtc: string; durationHours: number }>;
  coveredBuckets: Set<string>;
} {
  const fromMs = Date.parse(fromUtc);
  const toMs = Math.min(Date.now(), Date.parse(toUtc));
  if (toMs <= fromMs) {
    return {
      totalHours: 0,
      coveredHours: 0,
      coveragePct: 0,
      telemetryHours: 0,
      inferredHours: 0,
      avgAiFps: null,
      aiOnlinePct: 0,
      gaps: [],
      coveredBuckets: new Set(),
    };
  }

  const camCond = camera ? 'AND camera_id = ?' : '';
  const camParams = camera ? [camera] : [];
  const rows = db
    .prepare(`
      SELECT * FROM coverage_intervals
      WHERE end_time_utc >= ? AND start_time_utc <= ? ${camCond}
      ORDER BY start_time_utc ASC
    `)
    .all(fromUtc, new Date(toMs).toISOString(), ...camParams) as any[];

  // Clip & merge overlapping intervals accurately
  const clipped: Array<{ s: number; e: number; inferred: number; aiOn: number }> = [];
  let fpsSum = 0;
  let fpsSamples = 0;

  for (const r of rows) {
    const s = Math.max(fromMs, Date.parse(r.start_time_utc));
    const e = Math.min(toMs, Math.max(Date.parse(r.end_time_utc), Date.parse(r.start_time_utc) + 60_000));
    if (e <= s) continue;
    clipped.push({ s, e, inferred: r.inferred ? 1 : 0, aiOn: r.ai_online ? 1 : 0 });
    fpsSum += Number(r.ai_fps_sum) || 0;
    fpsSamples += Number(r.ai_fps_samples) || 0;
  }

  const merged: Array<{ s: number; e: number }> = [];
  let telemetryMs = 0;
  let inferredMs = 0;
  let aiOnlineMs = 0;
  const coveredBuckets = new Set<string>();

  for (const seg of clipped) {
    const dur = seg.e - seg.s;
    if (seg.inferred) inferredMs += dur;
    else telemetryMs += dur;
    if (seg.aiOn) aiOnlineMs += dur;

    if (includeBuckets) {
      const hourStart = Math.floor(seg.s / 3600_000) * 3600_000;
      const hourEnd = Math.floor((seg.e - 1) / 3600_000) * 3600_000;
      for (let hm = hourStart; hm <= hourEnd; hm += 3600_000) {
        coveredBuckets.add(new Date(hm).toISOString());
      }
    }

    const last = merged[merged.length - 1];
    if (!last || seg.s > last.e + 60_000) {
      merged.push({ s: seg.s, e: seg.e });
    } else {
      last.e = Math.max(last.e, seg.e);
    }
  }

  const gaps: Array<{ startUtc: string; endUtc: string; durationHours: number }> = [];
  let cursor = fromMs;
  const gapThresholdMs = 3600_000;
  let coveredMs = 0;

  for (const m of merged) {
    coveredMs += m.e - m.s;
    if (m.s - cursor >= gapThresholdMs) {
      gaps.push({
        startUtc: new Date(cursor).toISOString(),
        endUtc: new Date(m.s).toISOString(),
        durationHours: Math.round(((m.s - cursor) / 3600_000) * 100) / 100,
      });
    }
    cursor = Math.max(cursor, m.e);
  }
  if (toMs - cursor >= gapThresholdMs) {
    gaps.push({
      startUtc: new Date(cursor).toISOString(),
      endUtc: new Date(toMs).toISOString(),
      durationHours: Math.round(((toMs - cursor) / 3600_000) * 100) / 100,
    });
  }

  const totalMs = toMs - fromMs;
  const totalHours = Math.round((totalMs / 3600_000) * 100) / 100;
  const coveredHours = Math.min(totalHours, Math.round((coveredMs / 3600_000) * 100) / 100);
  const coveragePct = totalMs > 0 ? Math.min(100, Math.round((coveredMs / totalMs) * 1000) / 10) : 0;

  return {
    totalHours,
    coveredHours,
    coveragePct,
    telemetryHours: Math.round((telemetryMs / 3600_000) * 100) / 100,
    inferredHours: Math.round((inferredMs / 3600_000) * 100) / 100,
    avgAiFps: fpsSamples > 0 ? Math.round((fpsSum / fpsSamples) * 100) / 100 : null,
    aiOnlinePct: coveredMs > 0 ? Math.min(100, Math.round((aiOnlineMs / coveredMs) * 1000) / 10) : 0,
    gaps,
    coveredBuckets,
  };
}

export function queryStatsSummary(filter: StatsFilter, db: DatabaseSync = getEventsDb()) {
  const cacheKey = `summary:${JSON.stringify(filter)}`;
  const hit = getCached<any>(cacheKey);
  if (hit) return hit;

  const prevFilter = getPreviousPeriodFilter(filter);
  const nowMs = Date.now();

  // Single-scan rollup aggregate covering both current and previous period at once
  const spanClause = buildRollupFilterClause(
    { ...filter, fromUtc: prevFilter.fromUtc },
    { classifiedOnly: false, ignoreMinConf: true }
  );
  const minB = minConfidenceToBucket(filter.minConfidence);
  const splitRows = db
    .prepare(`
      SELECT category, class_name,
             CASE WHEN bucket_utc >= ? THEN 1 ELSE 0 END as is_curr,
             SUM(motion_events_count) as motion_total,
             SUM(ai_events_count) as ai_all,
             SUM(unclassified_events_count) as legacy_total,
             SUM(suppressed_static_count) as suppressed_total,
             SUM(CASE WHEN conf_bucket >= ? THEN ai_events_count ELSE 0 END) as ai_filtered,
             SUM(CASE WHEN conf_bucket >= ? THEN visits_started_count ELSE 0 END) as visits_filtered,
             SUM(CASE WHEN conf_bucket >= ? THEN total_duration_s ELSE 0 END) as dur_filtered,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b0 ELSE 0 END) as b0,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b1 ELSE 0 END) as b1,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b2 ELSE 0 END) as b2,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b3 ELSE 0 END) as b3,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b4 ELSE 0 END) as b4,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_gap_sum_s ELSE 0 END) as gap_sum,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_gap_count ELSE 0 END) as gap_cnt
      FROM stats_hourly_rollup
      WHERE ${spanClause.whereClause}
      GROUP BY category, class_name, is_curr
    `)
    .all(filter.fromUtc, minB, minB, minB, minB, minB, minB, minB, minB, minB, minB, ...spanClause.params) as any[];

  type GroupAcc = {
    visits: number;
    events: number;
    dur: number;
    bins: [number, number, number, number, number];
    gapSum: number;
    gapCnt: number;
  };
  const makePeriodAcc = () => ({
    motionTotal: 0,
    aiAll: 0,
    legacyTotal: 0,
    suppressedTotal: 0,
    byClass: new Map<string, GroupAcc>(),
    byCat: new Map<string, GroupAcc>(),
  });
  const currMap = makePeriodAcc();
  const prevMap = makePeriodAcc();

  for (const r of splitRows) {
    const target = Number(r.is_curr) === 1 ? currMap : prevMap;
    target.motionTotal += Number(r.motion_total) || 0;
    target.aiAll += Number(r.ai_all) || 0;
    target.legacyTotal += Number(r.legacy_total) || 0;
    target.suppressedTotal += Number(r.suppressed_total) || 0;
    if (r.class_name === UNCLASSIFIED_BUCKET) continue;

    const visits = Number(r.visits_filtered) || 0;
    const events = Number(r.ai_filtered) || 0;
    const dur = Number(r.dur_filtered) || 0;
    const bins: [number, number, number, number, number] = [
      Number(r.b0) || 0,
      Number(r.b1) || 0,
      Number(r.b2) || 0,
      Number(r.b3) || 0,
      Number(r.b4) || 0,
    ];
    const gapSum = Number(r.gap_sum) || 0;
    const gapCnt = Number(r.gap_cnt) || 0;
    target.byClass.set(r.class_name, { visits, events, dur, bins, gapSum, gapCnt });

    const prevCat = target.byCat.get(r.category) || {
      visits: 0,
      events: 0,
      dur: 0,
      bins: [0, 0, 0, 0, 0],
      gapSum: 0,
      gapCnt: 0,
    };
    target.byCat.set(r.category, {
      visits: prevCat.visits + visits,
      events: prevCat.events + events,
      dur: prevCat.dur + dur,
      bins: [
        prevCat.bins[0] + bins[0],
        prevCat.bins[1] + bins[1],
        prevCat.bins[2] + bins[2],
        prevCat.bins[3] + bins[3],
        prevCat.bins[4] + bins[4],
      ],
      gapSum: prevCat.gapSum + gapSum,
      gapCnt: prevCat.gapCnt + gapCnt,
    });
  }

  const vClause = buildVisitsFilterClause(filter);

  // Exact SQLite median duration for realistic NVR visit counts (<= 2500), instant rollup histogram median above 2500
  const queryMedianDuration = (
    kind: 'cat' | 'cls',
    id: string,
    cnt: number,
    bins: [number, number, number, number, number]
  ): number => {
    if (cnt <= 0) return 0;
    if (cnt <= 2500) {
      const col = kind === 'cat' ? 'category' : 'class_name';
      const row = db
        .prepare(`
          SELECT duration_s
          FROM visits
          WHERE ${vClause.whereClause} AND ${col} = ?
          ORDER BY duration_s ASC
          LIMIT 1 OFFSET ?
        `)
        .get(...vClause.params, id, Math.floor(cnt / 2)) as { duration_s: number } | undefined;
      return row ? Math.round((Number(row.duration_s) || 0) * 10) / 10 : 0;
    }
    return estimateMedianFromBins(bins);
  };

  // Indexed 1-row seek per class using idx_visits_end_conf (O(1))
  const lastSeenByKey = new Map<string, string>();
  const camSql = filter.camera ? 'AND camera_id = ?' : '';
  const camArg = filter.camera ? [filter.camera] : [];
  const dnSql = filter.dayNight && (ALLOWED_DAY_NIGHT as readonly string[]).includes(filter.dayNight) ? 'AND day_night = ?' : '';
  const dnArg = dnSql ? [filter.dayNight!] : [];
  for (const cls of ALLOWED_AI_CLASSES) {
    const r = db
      .prepare(`
        SELECT category, end_time_utc
        FROM visits
        WHERE class_name = ? AND max_confidence >= ? AND end_time_utc < ? ${camSql} ${dnSql}
        ORDER BY end_time_utc DESC
        LIMIT 1
      `)
      .get(cls, filter.minConfidence, filter.toUtc, ...camArg, ...dnArg) as
      | { category: string; end_time_utc: string }
      | undefined;
    if (r) {
      lastSeenByKey.set(`cls:${cls}`, r.end_time_utc);
      const curCat = lastSeenByKey.get(`cat:${r.category}`);
      if (!curCat || r.end_time_utc > curCat) lastSeenByKey.set(`cat:${r.category}`, r.end_time_utc);
    }
  }

  const buildKpi = (kind: 'cat' | 'cls', id: string, label: string, color: string, symbol: string) => {
    const cStats = (kind === 'cat' ? currMap.byCat : currMap.byClass).get(id) || {
      visits: 0,
      events: 0,
      dur: 0,
      bins: [0, 0, 0, 0, 0] as [number, number, number, number, number],
      gapSum: 0,
      gapCnt: 0,
    };
    const pStats = (kind === 'cat' ? prevMap.byCat : prevMap.byClass).get(id) || {
      visits: 0,
      events: 0,
      dur: 0,
      bins: [0, 0, 0, 0, 0] as [number, number, number, number, number],
      gapSum: 0,
      gapCnt: 0,
    };
    const avgGapS = cStats.gapCnt > 0 ? Math.max(0, Math.round(cStats.gapSum / cStats.gapCnt)) : null;
    const lastSeenUtc = lastSeenByKey.get(`${kind}:${id}`) || null;

    return {
      id,
      label,
      color,
      symbol,
      visits: cStats.visits,
      events: cStats.events,
      comparison: computeComparisonDelta(cStats.visits, pStats.visits),
      medianDurationS: queryMedianDuration(kind, id, cStats.visits, cStats.bins),
      avgInterVisitS: avgGapS,
      lastSeenUtc,
      lastSeenAgoS: lastSeenUtc ? Math.max(0, Math.round((nowMs - Date.parse(lastSeenUtc)) / 1000)) : null,
    };
  };

  const kpis = {
    personas: buildKpi('cls', 'persona', 'Personas', CLASS_META.persona.color, CLASS_META.persona.symbol),
    gatos: buildKpi('cls', 'gato', 'Gatos', CLASS_META.gato.color, CLASS_META.gato.symbol),
    perros: buildKpi('cls', 'perro', 'Perros', CLASS_META.perro.color, CLASS_META.perro.symbol),
    vehiculos: buildKpi('cat', 'vehiculo', 'Vehículos', CATEGORY_META.vehiculo.color, CATEGORY_META.vehiculo.symbol),
  };

  const totalVisits = [...currMap.byClass.values()].reduce((acc, s) => acc + s.visits, 0);
  const prevTotalVisits = [...prevMap.byClass.values()].reduce((acc, s) => acc + s.visits, 0);
  const coverage = computeCoverageStats(filter.fromUtc, filter.toUtc, filter.camera, db);

  return setCached(cacheKey, {
    range: {
      fromUtc: filter.fromUtc,
      toUtc: filter.toUtc,
      prevFromUtc: prevFilter.fromUtc,
      prevToUtc: prevFilter.toUtc,
    },
    totals: {
      visits: totalVisits,
      visitsComparison: computeComparisonDelta(totalVisits, prevTotalVisits),
      motionEvents: currMap.motionTotal,
      aiEventsAllConfidence: currMap.aiAll,
      aiEventsFiltered: [...currMap.byClass.values()].reduce((a, s) => a + s.events, 0),
      legacyEvents: currMap.legacyTotal,
      suppressedStaticCount: currMap.suppressedTotal,
    },
    kpis,
    coverage: {
      coveragePct: coverage.coveragePct,
      coveredHours: coverage.coveredHours,
      totalHours: coverage.totalHours,
      gapCount: coverage.gaps.length,
      inferredHours: coverage.inferredHours,
      telemetryHours: coverage.telemetryHours,
    },
  });
}

export function queryStatsTimeseries(
  filter: StatsFilter,
  bucket: StatsBucket,
  comparePrevious: boolean,
  movingAvgWindow: number,
  db: DatabaseSync = getEventsDb()
) {
  const cacheKey = `ts:${bucket}:${comparePrevious}:${movingAvgWindow}:${JSON.stringify(filter)}`;
  const hit = getCached<any>(cacheKey);
  if (hit) return hit;

  const tz = config.STATS_TZ;
  const fromMs = Date.parse(filter.fromUtc);
  const toMs = Date.parse(filter.toUtc);
  const coverage = computeCoverageStats(filter.fromUtc, filter.toUtc, filter.camera, db, true);

  const loadSeriesMap = (f: StatsFilter, needLegacy: boolean) => {
    const clause = buildRollupFilterClause(f, { classifiedOnly: false, ignoreMinConf: true });
    const minB = minConfidenceToBucket(f.minConfidence);
    const groupByCols = bucket === 'hour' ? 'bucket_utc, local_date, category' : 'local_date, category';
    const selectBucket = bucket === 'hour' ? 'bucket_utc,' : "'' as bucket_utc,";
    const rows = db
      .prepare(`
        SELECT ${selectBucket} local_date, category,
               SUM(CASE WHEN conf_bucket >= ? THEN visits_started_count ELSE 0 END) as visits,
               SUM(CASE WHEN conf_bucket >= ? THEN ai_events_count ELSE 0 END) as events,
               ${needLegacy ? 'SUM(unclassified_events_count)' : '0'} as legacy
        FROM stats_hourly_rollup
        WHERE ${clause.whereClause}
        GROUP BY ${groupByCols}
      `)
      .all(minB, minB, ...clause.params) as Array<{
      bucket_utc: string;
      local_date: string;
      category: string;
      visits: number;
      events: number;
      legacy: number;
    }>;

    return { rows };
  };

  const toBucketKey = (bucketUtc: string, localDate: string): string => {
    if (bucket === 'hour') return bucketUtc;
    if (bucket === 'day') return localDate;
    if (bucket === 'week') return getIsoWeekKey(localDate);
    return localDate.slice(0, 7);
  };

  // Enumerate continuous empty buckets across exact range in STATS_TZ
  const allHourBuckets = enumerateUtcHourBuckets(fromMs, toMs, tz);
  const orderedKeys: string[] = [];
  const bucketMeta = new Map<
    string,
    { key: string; label: string; startUtc: string; endUtc: string; coveredHours: number; totalHours: number }
  >();

  for (const hb of allHourBuckets) {
    const k = toBucketKey(hb.bucketUtc, hb.localDate);
    const hbMs = Date.parse(hb.bucketUtc);
    const hbEndUtc = new Date(hbMs + 3600_000).toISOString();
    const isCovered = coverage.coveredBuckets.has(hb.bucketUtc);

    let meta = bucketMeta.get(k);
    if (!meta) {
      let label = k;
      if (bucket === 'hour') {
        label = `${hb.localDate.slice(5)} ${String(hb.localHour).padStart(2, '0')}:00`;
      } else if (bucket === 'day') {
        label = hb.localDate.slice(5);
      }
      meta = {
        key: k,
        label,
        startUtc: hb.bucketUtc,
        endUtc: hbEndUtc,
        coveredHours: isCovered ? 1 : 0,
        totalHours: 1,
      };
      bucketMeta.set(k, meta);
      orderedKeys.push(k);
    } else {
      meta.endUtc = hbEndUtc;
      meta.totalHours += 1;
      if (isCovered) meta.coveredHours += 1;
    }
  }

  const currData = loadSeriesMap(filter, true);
  const accMap = new Map<string, { persona: number; animal: number; vehiculo: number; legacy: number; eventsTotal: number }>();
  for (const k of orderedKeys) {
    accMap.set(k, { persona: 0, animal: 0, vehiculo: 0, legacy: 0, eventsTotal: 0 });
  }

  for (const r of currData.rows) {
    const k = toBucketKey(r.bucket_utc, r.local_date);
    const entry = accMap.get(k);
    if (!entry) continue;
    entry.legacy += Number(r.legacy) || 0;
    if (r.category === UNCLASSIFIED_BUCKET) continue;
    const v = Number(r.visits) || 0;
    const e = Number(r.events) || 0;
    if (r.category === 'persona') entry.persona += v;
    else if (r.category === 'animal') entry.animal += v;
    else if (r.category === 'vehiculo') entry.vehiculo += v;
    entry.eventsTotal += e;
  }

  // Previous period aligned by index over orderedKeys
  let prevTotals: number[] = [];
  if (comparePrevious) {
    const prevFilter = getPreviousPeriodFilter(filter);
    const prevHours = enumerateUtcHourBuckets(Date.parse(prevFilter.fromUtc), Date.parse(prevFilter.toUtc), tz);
    const prevOrderedKeys: string[] = [];
    const seenPrev = new Set<string>();
    for (const hb of prevHours) {
      const k = toBucketKey(hb.bucketUtc, hb.localDate);
      if (!seenPrev.has(k)) {
        seenPrev.add(k);
        prevOrderedKeys.push(k);
      }
    }
    const prevData = loadSeriesMap(prevFilter, false);
    const prevSums = new Map<string, number>();
    for (const r of prevData.rows) {
      if (r.category === UNCLASSIFIED_BUCKET) continue;
      const k = toBucketKey(r.bucket_utc, r.local_date);
      prevSums.set(k, (prevSums.get(k) || 0) + (Number(r.visits) || 0));
    }
    prevTotals = orderedKeys.map((_, idx) => {
      const pk = prevOrderedKeys[idx];
      return pk ? prevSums.get(pk) || 0 : 0;
    });
  }

  const series = orderedKeys.map((k, idx) => {
    const meta = bucketMeta.get(k)!;
    const counts = accMap.get(k)!;
    const totalVisits = counts.persona + counts.animal + counts.vehiculo;
    const coveredPct = meta.totalHours > 0 ? Math.round((meta.coveredHours / meta.totalHours) * 100) : 0;
    return {
      key: k,
      label: meta.label,
      startUtc: meta.startUtc,
      endUtc: meta.endUtc,
      persona: counts.persona,
      animal: counts.animal,
      vehiculo: counts.vehiculo,
      totalVisits,
      legacyEvents: counts.legacy,
      aiEvents: counts.eventsTotal,
      coveredPct,
      inactive: meta.coveredHours === 0,
      previousVisits: comparePrevious ? prevTotals[idx] ?? 0 : null,
    };
  });

  // Optional trailing moving average
  const win = Math.max(0, Math.min(30, movingAvgWindow));
  const seriesWithMa = series.map((pt, i) => {
    if (win <= 1) return { ...pt, movingAvg: null };
    const start = Math.max(0, i - win + 1);
    const slice = series.slice(start, i + 1);
    const sum = slice.reduce((acc, s) => acc + s.totalVisits, 0);
    return { ...pt, movingAvg: Math.round((sum / slice.length) * 100) / 100 };
  });

  const milestonesInRange = PIPELINE_MILESTONES.filter(
    (m) => m.timestampUtc >= filter.fromUtc && m.timestampUtc <= filter.toUtc
  ).map((m) => {
    const lp = getLocalParts(m.timestampUtc, tz);
    const k = toBucketKey(lp.bucketUtc, lp.localDate);
    return { ...m, bucketKey: k };
  });

  return setCached(cacheKey, {
    bucket,
    timeZone: tz,
    points: seriesWithMa,
    gaps: coverage.gaps,
    milestones: milestonesInRange,
  });
}

export function queryStatsHeatmap(filter: StatsFilter, db: DatabaseSync = getEventsDb()) {
  const cacheKey = `heatmap:${JSON.stringify(filter)}`;
  const hit = getCached<any>(cacheKey);
  if (hit) return hit;

  const clause = buildRollupFilterClause(filter, { classifiedOnly: true });
  const rows = db
    .prepare(`
      SELECT local_dow, local_hour,
             SUM(visits_started_count) as visits,
             SUM(ai_events_count) as events
      FROM stats_hourly_rollup
      WHERE ${clause.whereClause}
      GROUP BY local_dow, local_hour
    `)
    .all(...clause.params) as Array<{ local_dow: number; local_hour: number; visits: number; events: number }>;

  const grid = new Map<string, { visits: number; events: number }>();
  for (const r of rows) {
    grid.set(`${r.local_dow}:${r.local_hour}`, {
      visits: Number(r.visits) || 0,
      events: Number(r.events) || 0,
    });
  }

  const cells: Array<{ dow: number; hour: number; visits: number; events: number }> = [];
  let maxVisits = 0;
  let peakCell: { dow: number; hour: number; visits: number } | null = null;

  for (let dow = 0; dow < 7; dow++) {
    for (let hour = 0; hour < 24; hour++) {
      const val = grid.get(`${dow}:${hour}`) || { visits: 0, events: 0 };
      cells.push({ dow, hour, visits: val.visits, events: val.events });
      if (val.visits > maxVisits) {
        maxVisits = val.visits;
        peakCell = { dow, hour, visits: val.visits };
      }
    }
  }

  // Peak hour across whole period and busiest day of week
  const byDow = new Array<number>(7).fill(0);
  const byHour = new Array<number>(24).fill(0);
  for (const c of cells) {
    byDow[c.dow] += c.visits;
    byHour[c.hour] += c.visits;
  }
  const peakHour = byHour.reduce((best, val, h) => (val > byHour[best] ? h : best), 0);
  const peakDow = byDow.reduce((best, val, d) => (val > byDow[best] ? d : best), 0);

  return setCached(cacheKey, {
    cells,
    maxVisits,
    peakCell,
    peakHour: byHour[peakHour] > 0 ? peakHour : null,
    peakDow: byDow[peakDow] > 0 ? peakDow : null,
    totalsByDow: byDow,
    totalsByHour: byHour,
  });
}

export function queryStatsBreakdown(filter: StatsFilter, db: DatabaseSync = getEventsDb()) {
  const cacheKey = `breakdown:${JSON.stringify(filter)}`;
  const hit = getCached<any>(cacheKey);
  if (hit) return hit;

  // Single scan over stats_hourly_rollup covering class, category, day/night, and camera
  const allClause = buildRollupFilterClause(filter, { classifiedOnly: false, ignoreMinConf: true });
  const minB = minConfidenceToBucket(filter.minConfidence);
  const rawRows = db
    .prepare(`
      SELECT class_name, category, day_night, camera_id,
             SUM(motion_events_count) as motion_events,
             SUM(CASE WHEN conf_bucket >= ? THEN ai_events_count ELSE 0 END) as ai_events,
             SUM(CASE WHEN conf_bucket >= ? THEN visits_started_count ELSE 0 END) as visits,
             SUM(CASE WHEN conf_bucket >= ? THEN sum_confidence ELSE 0 END) as sum_conf,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b0 ELSE 0 END) as b0,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b1 ELSE 0 END) as b1,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b2 ELSE 0 END) as b2,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b3 ELSE 0 END) as b3,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_b4 ELSE 0 END) as b4,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_dur_sum_s ELSE 0 END) as dur_sum,
             MAX(CASE WHEN conf_bucket >= ? THEN visit_max_dur_s ELSE 0 END) as max_dur,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_gap_sum_s ELSE 0 END) as gap_sum,
             SUM(CASE WHEN conf_bucket >= ? THEN visit_gap_count ELSE 0 END) as gap_cnt
      FROM stats_hourly_rollup
      WHERE ${allClause.whereClause}
      GROUP BY class_name, category, day_night, camera_id
    `)
    .all(minB, minB, minB, minB, minB, minB, minB, minB, minB, minB, minB, minB, ...allClause.params) as any[];

  const classMap = new Map<
    string,
    {
      visits: number;
      events: number;
      sumConf: number;
      bins: [number, number, number, number, number];
      durSum: number;
      maxDur: number;
      gapSum: number;
      gapCnt: number;
    }
  >();
  const dnMap = new Map<string, { visits: number; aiEvents: number; motionEvents: number }>();
  const camMap = new Map<string, { visits: number; aiEvents: number; motionEvents: number }>();
  const totalBins: [number, number, number, number, number] = [0, 0, 0, 0, 0];

  for (const r of rawRows) {
    const motion = Number(r.motion_events) || 0;
    const ai = Number(r.ai_events) || 0;
    const visits = Number(r.visits) || 0;
    const dn = dnMap.get(r.day_night) || { visits: 0, aiEvents: 0, motionEvents: 0 };
    dn.visits += visits;
    dn.aiEvents += ai;
    dn.motionEvents += motion;
    dnMap.set(r.day_night, dn);

    const cam = camMap.get(r.camera_id) || { visits: 0, aiEvents: 0, motionEvents: 0 };
    cam.visits += visits;
    cam.aiEvents += ai;
    cam.motionEvents += motion;
    camMap.set(r.camera_id, cam);

    if (r.class_name === UNCLASSIFIED_BUCKET) continue;
    const b0 = Number(r.b0) || 0;
    const b1 = Number(r.b1) || 0;
    const b2 = Number(r.b2) || 0;
    const b3 = Number(r.b3) || 0;
    const b4 = Number(r.b4) || 0;
    totalBins[0] += b0;
    totalBins[1] += b1;
    totalBins[2] += b2;
    totalBins[3] += b3;
    totalBins[4] += b4;

    const ex = classMap.get(r.class_name) || {
      visits: 0,
      events: 0,
      sumConf: 0,
      bins: [0, 0, 0, 0, 0],
      durSum: 0,
      maxDur: 0,
      gapSum: 0,
      gapCnt: 0,
    };
    ex.visits += visits;
    ex.events += ai;
    ex.sumConf += Number(r.sum_conf) || 0;
    ex.bins[0] += b0;
    ex.bins[1] += b1;
    ex.bins[2] += b2;
    ex.bins[3] += b3;
    ex.bins[4] += b4;
    ex.durSum += Number(r.dur_sum) || 0;
    ex.maxDur = Math.max(ex.maxDur, Number(r.max_dur) || 0);
    ex.gapSum += Number(r.gap_sum) || 0;
    ex.gapCnt += Number(r.gap_cnt) || 0;
    classMap.set(r.class_name, ex);
  }

  const durationDistribution = [
    { label: '0–10 s', count: totalBins[0] },
    { label: '10–30 s', count: totalBins[1] },
    { label: '30–60 s', count: totalBins[2] },
    { label: '1–3 min', count: totalBins[3] },
    { label: '> 3 min', count: totalBins[4] },
  ];

  const vClause = buildVisitsFilterClause(filter);
  const durationStatsByClass = ALLOWED_AI_CLASSES.map((cls) => {
    const meta = CLASS_META[cls];
    const ex = classMap.get(cls);
    const cnt = ex?.visits || 0;
    let medianDurS = 0;
    let medianGapS: number | null = null;
    const avgGapS = ex && ex.gapCnt > 0 ? Math.max(0, Math.round(ex.gapSum / ex.gapCnt)) : null;

    if (cnt > 0 && cnt <= 2500) {
      const medRow = db
        .prepare(`
          SELECT duration_s
          FROM visits
          WHERE ${vClause.whereClause} AND class_name = ?
          ORDER BY duration_s ASC
          LIMIT 1 OFFSET ?
        `)
        .get(...vClause.params, cls, Math.floor(cnt / 2)) as { duration_s: number } | undefined;
      medianDurS = medRow ? Math.round((Number(medRow.duration_s) || 0) * 10) / 10 : 0;

      if (cnt >= 2) {
        const gapMedRow = db
          .prepare(`
            WITH diffs AS (
              SELECT (julianday(start_time_utc) - julianday(LAG(start_time_utc) OVER (ORDER BY start_time_utc))) * 86400.0 AS dt
              FROM visits
              WHERE ${vClause.whereClause} AND class_name = ?
            )
            SELECT dt FROM diffs WHERE dt IS NOT NULL ORDER BY dt ASC LIMIT 1 OFFSET ?
          `)
          .get(...vClause.params, cls, Math.floor((cnt - 1) / 2)) as { dt: number } | undefined;
        medianGapS = gapMedRow ? Math.max(0, Math.round(Number(gapMedRow.dt) || 0)) : avgGapS;
      }
    } else if (cnt > 2500 && ex) {
      medianDurS = estimateMedianFromBins(ex.bins);
      medianGapS = avgGapS;
    }

    return {
      className: cls,
      label: meta.label,
      color: meta.color,
      symbol: meta.symbol,
      visitCount: cnt,
      medianDurationS: medianDurS,
      avgDurationS: cnt > 0 && ex ? Math.round((ex.durSum / cnt) * 10) / 10 : 0,
      maxDurationS: ex ? Math.round(ex.maxDur * 10) / 10 : 0,
      medianIntervalS: medianGapS,
      avgIntervalS: avgGapS,
    };
  });

  const byClass = ALLOWED_AI_CLASSES.map((cls) => {
    const r = classMap.get(cls);
    const meta = CLASS_META[cls];
    const events = r?.events || 0;
    return {
      className: cls,
      category: meta.category,
      label: meta.label,
      color: meta.color,
      symbol: meta.symbol,
      visits: r?.visits || 0,
      events,
      avgConfidence: events > 0 && r ? Math.round((r.sumConf / events) * 1000) / 1000 : null,
    };
  }).sort((a, b) => b.visits - a.visits || b.events - a.events);

  return setCached(cacheKey, {
    byClass,
    byCategory: ALLOWED_AI_CATEGORIES.map((cat) => {
      const m = CATEGORY_META[cat];
      const matching = byClass.filter((c) => c.category === cat);
      return {
        category: cat,
        label: m.label,
        color: m.color,
        symbol: m.symbol,
        visits: matching.reduce((a, c) => a + c.visits, 0),
        events: matching.reduce((a, c) => a + c.events, 0),
      };
    }),
    byDayNight: Array.from(dnMap.entries()).map(([mode, v]) => ({
      mode,
      label: mode === 'day' ? 'Día' : mode === 'night' ? 'Noche' : 'Sin dato histórico',
      visits: v.visits,
      aiEvents: v.aiEvents,
      motionEvents: v.motionEvents,
    })),
    byCamera: Array.from(camMap.entries()).map(([cameraId, v]) => ({
      cameraId,
      visits: v.visits,
      motionEvents: v.motionEvents,
      aiEvents: v.aiEvents,
    })),
    durationDistribution,
    durationStatsByClass,
  });
}

export function queryStatsQuality(
  filter: StatsFilter,
  aiStatusSnapshot?: { online: boolean; enabled: boolean; sampleFps: number } | null,
  db: DatabaseSync = getEventsDb()
) {
  const cacheKey = `quality:${JSON.stringify(filter)}`;
  const hit = getCached<any>(cacheKey);
  if (hit) return hit;

  // Single scan on stats_hourly_rollup for both totals & confidence curve
  const motionClause = buildRollupFilterClause(filter, { classifiedOnly: false, ignoreMinConf: true });
  const rows = db
    .prepare(`
      SELECT conf_bucket, class_name,
             SUM(motion_events_count) as motion_n,
             SUM(ai_events_count) as ai_n,
             SUM(unclassified_events_count) as legacy_n,
             SUM(suppressed_static_count) as suppressed_n,
             SUM(sum_confidence) as sum_conf
      FROM stats_hourly_rollup
      WHERE ${motionClause.whereClause}
      GROUP BY conf_bucket, class_name
    `)
    .all(...motionClause.params) as Array<{
    conf_bucket: number;
    class_name: string;
    motion_n: number;
    ai_n: number;
    legacy_n: number;
    suppressed_n: number;
    sum_conf: number;
  }>;

  const histogram = [
    { label: '< 0.35', minBucket: 0, maxBucket: 6, count: 0 },
    { label: '0.35–0.49', minBucket: 7, maxBucket: 9, count: 0 },
    { label: '0.50–0.69', minBucket: 10, maxBucket: 13, count: 0 },
    { label: '0.70–0.84', minBucket: 14, maxBucket: 16, count: 0 },
    { label: '>= 0.85', minBucket: 17, maxBucket: 20, count: 0 },
  ];

  let motionTotal = 0;
  let aiTotal = 0;
  let legacyTotal = 0;
  let suppressedTotal = 0;
  let belowMinConfEvents = 0;
  const minB = minConfidenceToBucket(filter.minConfidence);
  const petConfMap = new Map<string, { total: number; lowConf: number; sum: number }>();

  for (const r of rows) {
    motionTotal += Number(r.motion_n) || 0;
    aiTotal += Number(r.ai_n) || 0;
    legacyTotal += Number(r.legacy_n) || 0;
    suppressedTotal += Number(r.suppressed_n) || 0;

    if (r.conf_bucket < 0) continue;
    const n = Number(r.ai_n) || 0;
    const sum = Number(r.sum_conf) || 0;
    if (r.conf_bucket < minB) belowMinConfEvents += n;
    for (const bin of histogram) {
      if (r.conf_bucket >= bin.minBucket && r.conf_bucket <= bin.maxBucket) {
        bin.count += n;
        break;
      }
    }
    if (r.class_name === 'gato' || r.class_name === 'perro') {
      const p = petConfMap.get(r.class_name) || { total: 0, lowConf: 0, sum: 0 };
      p.total += n;
      p.sum += sum;
      if (r.conf_bucket < 11) p.lowConf += n; // < 0.55
      petConfMap.set(r.class_name, p);
    }
  }

  const coverage = computeCoverageStats(filter.fromUtc, filter.toUtc, filter.camera, db);
  const storage = getStorageStats();
  const recordingEstimatedHours = Math.round(((storage.totalSegments * config.SEGMENT_SECONDS) / 3600) * 10) / 10;

  const lowConfPetsTotal =
    (petConfMap.get('gato')?.lowConf || 0) + (petConfMap.get('perro')?.lowConf || 0);
  const petsTotal =
    (petConfMap.get('gato')?.total || 0) + (petConfMap.get('perro')?.total || 0);

  return setCached(cacheKey, {
    coverage,
    eventsBreakdown: {
      motionTotal,
      aiTotal,
      legacyTotal,
      aiRatioPct: motionTotal > 0 ? Math.round((aiTotal / motionTotal) * 1000) / 10 : 0,
      legacyRatioPct: motionTotal > 0 ? Math.round((legacyTotal / motionTotal) * 1000) / 10 : 0,
      excludedByMinConfidence: belowMinConfEvents,
      suppressedStaticCount: suppressedTotal,
    },
    confidenceHistogram: histogram.map(({ label, count }) => ({ label, count })),
    petConfusionWarning: {
      active: lowConfPetsTotal > 0,
      lowConfidencePetEvents: lowConfPetsTotal,
      totalPetEvents: petsTotal,
      message:
        lowConfPetsTotal > 0
          ? `${lowConfPetsTotal} de ${petsTotal} detecciones gato/perro tienen confianza < 0.55 (posible confusión entre clases similares).`
          : 'Sin eventos gato/perro con confianza baja (< 0.55) en este período.',
    },
    aiHealth: {
      enabled: aiStatusSnapshot?.enabled ?? config.AI_ENABLED,
      online: aiStatusSnapshot?.online ?? false,
      sampleFps: aiStatusSnapshot?.sampleFps ?? config.AI_SAMPLE_FPS,
      historicalAvgFps: coverage.avgAiFps,
      aiOnlinePct: coverage.aiOnlinePct,
    },
    storage: {
      recordingsSizeBytes: storage.recordingsSizeBytes,
      totalSegments: storage.totalSegments,
      recordingEstimatedHours,
      percentUsed: storage.percentUsed,
      retentionDays: config.RETENTION_DAYS,
      statsRetentionDays: config.STATS_RETENTION_DAYS,
    },
    milestones: PIPELINE_MILESTONES,
  });
}

export function queryStatsCsvRows(
  filter: StatsFilter,
  limit: number = config.STATS_MAX_EXPORT_ROWS,
  db: DatabaseSync = getEventsDb()
): Array<Record<string, string | number | null>> {
  const clause = buildVisitsFilterClause(filter);
  const maxRows = Math.min(config.STATS_MAX_EXPORT_ROWS, Math.max(1, limit));
  const rows = db
    .prepare(`
      SELECT id, camera_id, category, class_name, start_time_utc, end_time_utc,
             local_date, local_hour, duration_s, active_duration_s, event_count,
             max_confidence, avg_confidence, day_night, suppressed_static_sum
      FROM visits
      WHERE ${clause.whereClause}
      ORDER BY start_time_utc DESC
      LIMIT ?
    `)
    .all(...clause.params, maxRows) as any[];

  return rows.map((r) => ({
    visit_id: r.id,
    camera_id: r.camera_id,
    category: r.category,
    class_name: r.class_name,
    start_time_utc: r.start_time_utc,
    end_time_utc: r.end_time_utc,
    local_date: r.local_date,
    local_hour: r.local_hour,
    duration_s: r.duration_s,
    active_duration_s: r.active_duration_s,
    event_count: r.event_count,
    max_confidence: Math.round((Number(r.max_confidence) || 0) * 1000) / 1000,
    avg_confidence: Math.round((Number(r.avg_confidence) || 0) * 1000) / 1000,
    day_night: r.day_night || 'unknown',
    suppressed_static_sum: r.suppressed_static_sum || 0,
  }));
}

export function getStatsMeta(db: DatabaseSync = getEventsDb()) {
  const cameras = (
    db
      .prepare(`
        SELECT DISTINCT COALESCE(camera_id, ?) as camera_id FROM motion_events
        ORDER BY camera_id ASC
      `)
      .all(config.AI_CAMERA_ID || 'c2l-y-a') as Array<{ camera_id: string }>
  ).map((r) => r.camera_id);

  const metaRows = db.prepare(`SELECT key, value, updated_at FROM stats_meta`).all() as Array<{
    key: string;
    value: string;
    updated_at: string;
  }>;
  const metaMap = Object.fromEntries(metaRows.map((m) => [m.key, { value: m.value, updatedAt: m.updated_at }]));

  const bounds = db
    .prepare(`SELECT MIN(start_time) as earliestUtc, MAX(start_time) as latestUtc, COUNT(*) as totalEvents FROM motion_events`)
    .get() as { earliestUtc: string | null; latestUtc: string | null; totalEvents: number };

  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    appBuild: config.APP_BUILD,
    timeZone: config.STATS_TZ,
    visitGapSeconds: config.STATS_VISIT_GAP_S,
    retentionDays: config.STATS_RETENTION_DAYS,
    minConfidenceDefault: config.STATS_MIN_CONF_DEFAULT,
    smallSampleMin: config.STATS_SMALL_SAMPLE_MIN,
    maxRangeDays: config.STATS_MAX_RANGE_DAYS,
    maxExportRows: config.STATS_MAX_EXPORT_ROWS,
    cameras: cameras.length > 0 ? cameras : [config.AI_CAMERA_ID || 'c2l-y-a'],
    categories: Object.values(CATEGORY_META),
    classes: Object.values(CLASS_META),
    milestones: PIPELINE_MILESTONES,
    dataRange: bounds,
    definitions: {
      detection: 'Un bounding box devuelto por YOLOX-Tiny en un frame individual.',
      event: `Unidad consolidada por el detector de movimiento y cooldown por clase (${config.AI_CLASS_COOLDOWN_S}s, prioridad persona > animal > vehículo).`,
      visit: `Grupo de eventos consecutivos de la misma clase separados por menos de ${config.STATS_VISIT_GAP_S}s. Nunca identifica individuos únicos.`,
      coverage: 'Porcentaje de horas del período con cámara/NVR operativo registrado (telemetría live desde v1.4.0 o inferido por brechas históricas).',
    },
    meta: metaMap,
  };
}
