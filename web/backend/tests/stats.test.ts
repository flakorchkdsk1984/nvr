import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  migrateUp001,
  migrateUp002,
  migrateDown002,
  MIGRATION_002_ID,
} from '../src/migrations.js';
import {
  getLocalParts,
  localDateBoundaryToUtcMs,
  enumerateUtcHourBuckets,
} from '../src/tz.js';
import {
  rebuildStatsFromEvents,
  syncEventIntoStats,
  reconcileStatsWithEvents,
  queryStatsSummary,
  queryStatsTimeseries,
  queryStatsHeatmap,
  queryStatsBreakdown,
  queryStatsQuality,
  queryStatsCsvRows,
  computeComparisonDelta,
  recordCoverageTick,
  deleteAllStats,
  invalidateStatsCache,
  StatsFilter,
} from '../src/stats.js';
import { fastify } from '../src/server.js';
import { createToken } from '../src/auth.js';

function createSeededMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE motion_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_time TEXT NOT NULL,
      end_time TEXT,
      duration_s REAL DEFAULT 0,
      score REAL DEFAULT 0,
      snapshot_path TEXT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_events_start ON motion_events(start_time);
  `);
  migrateUp001(db);
  migrateUp002(db);
  return db;
}

describe('Statistics Engine, Migrations, DST, Rollups & API', () => {
  test('SQLite migration 002 is reversible (up/down) and preserves motion_events rows', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE motion_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        start_time TEXT NOT NULL,
        end_time TEXT,
        duration_s REAL DEFAULT 0,
        score REAL DEFAULT 0,
        snapshot_path TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO motion_events (start_time, end_time, duration_s, score, snapshot_path, source, created_at)
      VALUES ('2026-11-24T12:00:00.000Z', '2026-11-24T12:00:12.000Z', 12, 8.2, 'snap_old.jpg', 'software', '2026-11-24T12:00:00.000Z');
    `);
    migrateUp001(db);
    migrateUp002(db);

    const tablesUp = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
    ).map((t) => t.name);
    assert.ok(tablesUp.includes('visits'));
    assert.ok(tablesUp.includes('visit_events'));
    assert.ok(tablesUp.includes('stats_hourly_rollup'));
    assert.ok(tablesUp.includes('coverage_intervals'));

    const colsUp = (db.prepare(`PRAGMA table_info(motion_events)`).all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    assert.ok(colsUp.includes('camera_id'));
    assert.ok(colsUp.includes('day_night'));
    assert.ok(colsUp.includes('suppressed_static_count'));

    migrateDown002(db);

    const tablesDown = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
    ).map((t) => t.name);
    assert.strictEqual(tablesDown.includes('visits'), false);
    assert.strictEqual(tablesDown.includes('stats_hourly_rollup'), false);

    const colsDown = (db.prepare(`PRAGMA table_info(motion_events)`).all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    assert.strictEqual(colsDown.includes('day_night'), false);

    const preserved = db.prepare(`SELECT * FROM motion_events WHERE id = 1`).get() as any;
    assert.strictEqual(preserved.score, 8.2);
    assert.strictEqual(preserved.snapshot_path, 'snap_old.jpg');

    const marker = db.prepare(`SELECT id FROM schema_migrations WHERE id = ?`).get(MIGRATION_002_ID);
    assert.strictEqual(marker, undefined);
  });

  test('America/Santiago DST transitions never duplicate or lose UTC hour buckets', () => {
    // Chile fall-back day 2026-04-04 -> 2026-04-05 (25-hour local day; clocks set back 00:00 -> 23:00 or 23:59 -> 23:00 UTC-3->UTC-4)
    const fallStart = localDateBoundaryToUtcMs('2026-04-04', 'start', 'America/Santiago');
    const fallEnd = localDateBoundaryToUtcMs('2026-04-04', 'endExclusive', 'America/Santiago');
    const fallBuckets = enumerateUtcHourBuckets(fallStart, fallEnd, 'America/Santiago');
    const fallUniqueUtc = new Set(fallBuckets.map((b) => b.bucketUtc));
    assert.strictEqual(fallBuckets.length, fallUniqueUtc.size);
    assert.strictEqual(fallBuckets.length, 25);

    // Chile spring-forward day 2026-09-06 (23-hour local day; UTC-4 -> UTC-3 at 00:00 -> 01:00)
    const springStart = localDateBoundaryToUtcMs('2026-09-06', 'start', 'America/Santiago');
    const springEnd = localDateBoundaryToUtcMs('2026-09-06', 'endExclusive', 'America/Santiago');
    const springBuckets = enumerateUtcHourBuckets(springStart, springEnd, 'America/Santiago');
    const springUniqueUtc = new Set(springBuckets.map((b) => b.bucketUtc));
    assert.strictEqual(springBuckets.length, springUniqueUtc.size);
    assert.strictEqual(springBuckets.length, 23);

    // Verify local offset flips cleanly around midnight
    const pSummer = getLocalParts('2026-12-04T23:15:00.000Z', 'America/Santiago');
    assert.strictEqual(pSummer.tzOffsetMin, -180);
    assert.strictEqual(pSummer.localDate, '2026-12-04');
    assert.strictEqual(pSummer.localHour, 20);
  });

  test('Visit sessionization groups events within STATS_VISIT_GAP_S and splits across larger gaps', () => {
    const db = createSeededMemoryDb();
    // 2 cat events 45s apart -> 1 visit, plus 1 cat event 5 min later -> 2nd visit, plus 1 person -> 1 visit
    const insert = db.prepare(`
      INSERT INTO motion_events (
        start_time, end_time, duration_s, score, source, created_at,
        ai_class, ai_category, ai_confidence, camera_id, day_night, suppressed_static_count
      ) VALUES (?, ?, ?, 5.0, 'software', ?, ?, ?, ?, 'c2l-y-a', ?, ?)
    `);
    insert.run('2026-12-04T15:00:00.000Z', '2026-12-04T15:00:10.000Z', 10, '2026-12-04T15:00:00.000Z', 'gato', 'animal', 0.48, 'day', 0);
    insert.run('2026-12-04T15:00:55.000Z', '2026-12-04T15:01:05.000Z', 10, '2026-12-04T15:00:55.000Z', 'gato', 'animal', 0.72, 'day', 1);
    insert.run('2026-12-04T15:06:30.000Z', '2026-12-04T15:06:40.000Z', 10, '2026-12-04T15:06:30.000Z', 'gato', 'animal', 0.81, 'day', 0);
    insert.run('2026-12-04T15:01:00.000Z', '2026-12-04T15:01:15.000Z', 15, '2026-12-04T15:01:00.000Z', 'persona', 'persona', 0.86, 'day', 0);
    // 1 legacy unclassified event
    insert.run('2026-12-04T14:00:00.000Z', '2026-12-04T14:00:08.000Z', 8, '2026-12-04T14:00:00.000Z', null, null, null, null, 0);

    const report = rebuildStatsFromEvents(db);
    assert.strictEqual(report.totalEvents, 5);
    assert.strictEqual(report.classifiedEvents, 4);
    assert.strictEqual(report.legacyEvents, 1);
    assert.strictEqual(report.visitsCreated, 3); // 2 cat visits + 1 persona visit

    const filter: StatsFilter = {
      fromUtc: '2026-12-04T00:00:00.000Z',
      toUtc: '2026-12-05T00:00:00.000Z',
      minConfidence: 0,
    };
    const summary = queryStatsSummary(filter, db);
    assert.strictEqual(summary.kpis.gatos.visits, 2);
    assert.strictEqual(summary.kpis.gatos.events, 3);
    assert.strictEqual(summary.kpis.personas.visits, 1);
    assert.strictEqual(summary.totals.legacyEvents, 1);
    assert.strictEqual(summary.totals.suppressedStaticCount, 1);

    // Filter with minConfidence = 0.70 still keeps merged cat visit 1 (max_confidence 0.72) and visit 2 (0.81)
    // but drops event #1 from rollup event count while retaining both visits!
    const highConfSummary = queryStatsSummary({ ...filter, minConfidence: 0.7 }, db);
    assert.strictEqual(highConfSummary.kpis.gatos.visits, 2);
    assert.strictEqual(highConfSummary.kpis.gatos.events, 2);

    // Incremental update + reconciliation check
    const r5 = db
      .prepare(`
        INSERT INTO motion_events (
          start_time, end_time, duration_s, score, source, created_at,
          ai_class, ai_category, ai_confidence, camera_id, day_night, suppressed_static_count
        ) VALUES ('2026-12-04T15:07:10.000Z', '2026-12-04T15:07:20.000Z', 10, 4.0, 'software', '2026-12-04T15:07:10.000Z', 'gato', 'animal', 0.90, 'c2l-y-a', 'day', 2)
      `)
      .run();
    syncEventIntoStats(db, Number(r5.lastInsertRowid));
    invalidateStatsCache();

    const afterInc = queryStatsSummary(filter, db);
    assert.strictEqual(afterInc.kpis.gatos.visits, 2); // Merged into visit #2 (30s gap < 120s)
    assert.strictEqual(afterInc.kpis.gatos.events, 4);
    assert.strictEqual(afterInc.totals.suppressedStaticCount, 3);

    const recon = reconcileStatsWithEvents(db);
    assert.strictEqual(recon.drifted, false);
    assert.strictEqual(recon.eventsCount, 6);
  });

  test('Small-sample delta protection avoids misleading percentages on base < threshold', () => {
    const low = computeComparisonDelta(10, 1, 5);
    assert.strictEqual(low.lowSample, true);
    assert.ok(low.label.includes('Pocos datos'));

    const zeroBase = computeComparisonDelta(3, 0, 5);
    assert.strictEqual(zeroBase.lowSample, true);
    assert.strictEqual(zeroBase.deltaPct, null);

    const normal = computeComparisonDelta(24, 20, 5);
    assert.strictEqual(normal.lowSample, false);
    assert.strictEqual(normal.deltaPct, 20);
  });

  test('Performance benchmark: rollups + queries stay well under 200ms on 10k and 100k synthetic events', () => {
    const db = createSeededMemoryDb();
    const classes = [
      ['persona', 'persona'],
      ['gato', 'animal'],
      ['perro', 'animal'],
      ['auto', 'vehiculo'],
    ] as const;

    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const insertStmt = db.prepare(`
      INSERT INTO motion_events (
        start_time, end_time, duration_s, score, source, created_at,
        ai_class, ai_category, ai_confidence, camera_id, day_night, suppressed_static_count
      ) VALUES (?, ?, ?, 5.0, 'software', ?, ?, ?, ?, 'c2l-y-a', ?, ?)
    `);

    const insertBatch = (startIdx: number, count: number) => {
      db.exec('BEGIN IMMEDIATE');
      for (let i = startIdx; i < startIdx + count; i++) {
        const sMs = baseMs + i * 45_000; // ~52 days total at 100k
        const eMs = sMs + 8_000;
        const isLegacy = i % 10 === 0;
        const cls = classes[i % classes.length];
        const conf = 0.4 + ((i % 50) / 100);
        const dn = (Math.floor(sMs / 3600_000) % 24) >= 12 ? 'day' : 'night';
        insertStmt.run(
          new Date(sMs).toISOString(),
          new Date(eMs).toISOString(),
          8,
          new Date(sMs).toISOString(),
          isLegacy ? null : cls[0],
          isLegacy ? null : cls[1],
          isLegacy ? null : conf,
          dn,
          i % 4 === 0 ? 1 : 0
        );
      }
      db.exec('COMMIT');
    };

    const runQuerySuite = (label: string, fromUtc: string, toUtc: string) => {
      const f: StatsFilter = { fromUtc, toUtc, minConfidence: 0.4 };
      invalidateStatsCache();
      const tSummary0 = performance.now();
      queryStatsSummary(f, db);
      const tSummary = performance.now() - tSummary0;

      const tTs0 = performance.now();
      queryStatsTimeseries(f, 'day', true, 7, db);
      const tTs = performance.now() - tTs0;

      const tHm0 = performance.now();
      queryStatsHeatmap(f, db);
      const tHm = performance.now() - tHm0;

      const tBd0 = performance.now();
      queryStatsBreakdown(f, db);
      const tBd = performance.now() - tBd0;

      const tQ0 = performance.now();
      queryStatsQuality(f, { online: true, enabled: true, sampleFps: 1 }, db);
      const tQ = performance.now() - tQ0;

      console.log(
        `[PERF ${label}] summary=${tSummary.toFixed(1)}ms timeseries=${tTs.toFixed(1)}ms heatmap=${tHm.toFixed(1)}ms breakdown=${tBd.toFixed(1)}ms quality=${tQ.toFixed(1)}ms`
      );
      assert.ok(tSummary < 200, `${label} summary took ${tSummary.toFixed(1)}ms`);
      assert.ok(tTs < 200, `${label} timeseries took ${tTs.toFixed(1)}ms`);
      assert.ok(tHm < 200, `${label} heatmap took ${tHm.toFixed(1)}ms`);
      assert.ok(tBd < 200, `${label} breakdown took ${tBd.toFixed(1)}ms`);
      assert.ok(tQ < 200, `${label} quality took ${tQ.toFixed(1)}ms`);
    };

    // 10k stage
    insertBatch(0, 10_000);
    rebuildStatsFromEvents(db);
    runQuerySuite('10k', '2026-10-01T00:00:00.000Z', '2026-10-10T00:00:00.000Z');

    // 100k stage
    insertBatch(10_000, 90_000);
    const bf100k = rebuildStatsFromEvents(db);
    assert.strictEqual(bf100k.totalEvents, 100_000);
    recordCoverageTick({ cameraOnline: true, recorderActive: true, aiEnabled: true, aiOnline: true, aiFps: 1.0 }, db);
    runQuerySuite('100k', '2026-10-01T00:00:00.000Z', '2026-11-25T00:00:00.000Z');

    const rowsCsv = queryStatsCsvRows({ fromUtc: '2026-10-01T00:00:00.000Z', toUtc: '2026-10-15T00:00:00.000Z', minConfidence: 0.4 }, 500, db);
    assert.strictEqual(rowsCsv.length, 500);
    assert.strictEqual('snapshot_path' in rowsCsv[0], false);

    const cleared = deleteAllStats(db);
    assert.strictEqual(cleared.cleared, true);
  });

  test('HTTP /api/stats/* enforces auth, validates bounds, serves CSV, and requires DELETE confirmation', async () => {
    const token = createToken('admin');

    const unauth = await fastify.inject({ method: 'GET', url: '/api/stats/summary' });
    assert.strictEqual(unauth.statusCode, 401);

    const badDate = await fastify.inject({
      method: 'GET',
      url: '/api/stats/summary?from=not-a-date&to=2026-12-05T00:00:00Z',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(badDate.statusCode, 400);

    const metaRes = await fastify.inject({
      method: 'GET',
      url: '/api/stats/meta',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(metaRes.statusCode, 200);
    const meta = metaRes.json();
    assert.strictEqual(meta.timeZone, 'America/Santiago');
    assert.ok(Array.isArray(meta.classes));

    const delNoConfirm = await fastify.inject({
      method: 'DELETE',
      url: '/api/stats',
      headers: { Authorization: `Bearer ${token}` },
      payload: { confirm: 'WRONG' },
    });
    assert.strictEqual(delNoConfirm.statusCode, 400);

    const csvRes = await fastify.inject({
      method: 'GET',
      url: '/api/stats/export.csv?from=2026-12-01T00:00:00Z&to=2026-12-06T00:00:00Z',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(csvRes.statusCode, 200);
    assert.ok(String(csvRes.headers['content-type']).includes('text/csv'));
    assert.ok(csvRes.payload.includes('visit_id,camera_id,category,class_name'));
  });
});
