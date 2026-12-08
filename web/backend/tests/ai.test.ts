import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { migrateUp001, migrateDown001, MIGRATION_001_ID } from '../src/migrations.js';
import {
  pickBestDetection,
  shouldUpdateWithCooldown,
  AiDetection,
  LiveViewerRegistry,
  sanitizeLiveAiFrameMessage,
  computeAdaptiveFps,
} from '../src/ai-bridge.js';
import { recordMotionStart, updateEventAiMetadata, getEvents, getTimelineEvents } from '../src/events.js';
import { fastify } from '../src/server.js';
import { createToken } from '../src/auth.js';
import { config } from '../src/config.js';

describe('AI Integration, Migrations, Cooldown & Filters', () => {
  test('SQLite migration 001 is reversible (up/down) and preserves existing event rows', () => {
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
      VALUES ('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:10.000Z', 10, 12.5, 'snap_1.jpg', 'software', '2026-12-01T10:00:00.000Z');
    `);

    migrateUp001(db);
    const colsUp = (db.prepare(`PRAGMA table_info(motion_events)`).all() as Array<{ name: string }>).map(c => c.name);
    assert.ok(colsUp.includes('ai_class'));
    assert.ok(colsUp.includes('ai_category'));
    assert.ok(colsUp.includes('ai_confidence'));
    assert.ok(colsUp.includes('ai_bbox'));
    assert.ok(colsUp.includes('ai_snapshot_path'));

    const marker = db.prepare(`SELECT id FROM schema_migrations WHERE id = ?`).get(MIGRATION_001_ID);
    assert.ok(marker);

    // Update row with AI metadata and ensure down cleanly reverts schema without losing original event
    db.prepare(`UPDATE motion_events SET ai_class = 'persona', ai_category = 'persona', ai_confidence = 0.88 WHERE id = 1`).run();
    migrateDown001(db);

    const colsDown = (db.prepare(`PRAGMA table_info(motion_events)`).all() as Array<{ name: string }>).map(c => c.name);
    assert.strictEqual(colsDown.includes('ai_class'), false);
    assert.strictEqual(colsDown.includes('ai_category'), false);

    const preserved = db.prepare(`SELECT * FROM motion_events WHERE id = 1`).get() as any;
    assert.strictEqual(preserved.score, 12.5);
    assert.strictEqual(preserved.snapshot_path, 'snap_1.jpg');

    const markerAfterDown = db.prepare(`SELECT id FROM schema_migrations WHERE id = ?`).get(MIGRATION_001_ID);
    assert.strictEqual(markerAfterDown, undefined);
  });

  test('Cooldown consolidation prioritizes persona > animal > vehiculo and prevents duplicate spam', () => {
    const detCar: AiDetection = {
      camera_id: 'c2l-y-a',
      class_name: 'auto',
      category: 'vehiculo',
      confidence: 0.91,
      bbox: [10, 20, 100, 120],
      timestamp: '2026-12-04T20:00:00Z',
    };
    const detDog: AiDetection = {
      camera_id: 'c2l-y-a',
      class_name: 'perro',
      category: 'animal',
      confidence: 0.72,
      bbox: [150, 200, 210, 260],
      timestamp: '2026-12-04T20:00:01Z',
    };
    const detPerson: AiDetection = {
      camera_id: 'c2l-y-a',
      class_name: 'persona',
      category: 'persona',
      confidence: 0.68,
      bbox: [200, 100, 260, 290],
      timestamp: '2026-12-04T20:00:02Z',
    };

    const best = pickBestDetection([detCar, detDog, detPerson]);
    assert.strictEqual(best?.class_name, 'persona');

    const cooldownMap = new Map<string, number>();
    const cooldownMs = 8000;

    // 1) First car detection updates event
    assert.strictEqual(shouldUpdateWithCooldown(detCar, null, cooldownMap, 1000, cooldownMs), true);

    // 2) Duplicate car within 8s cooldown without +5% jump is suppressed
    assert.strictEqual(
      shouldUpdateWithCooldown({ ...detCar, confidence: 0.93 }, { category: 'vehiculo', class_name: 'auto', confidence: 0.91 }, cooldownMap, 3000, cooldownMs),
      false
    );

    // 3) Higher priority persona immediately overrides parked car even inside cooldown
    assert.strictEqual(
      shouldUpdateWithCooldown(detPerson, { category: 'vehiculo', class_name: 'auto', confidence: 0.91 }, cooldownMap, 3500, cooldownMs),
      true
    );

    // 4) Parked car must NOT downgrade persona
    assert.strictEqual(
      shouldUpdateWithCooldown(detCar, { category: 'persona', class_name: 'persona', confidence: 0.68 }, cooldownMap, 4000, cooldownMs),
      false
    );

    // 5) Same class after cooldown expires is allowed again
    assert.strictEqual(
      shouldUpdateWithCooldown({ ...detPerson, confidence: 0.70 }, { category: 'persona', class_name: 'persona', confidence: 0.68 }, cooldownMap, 12000, cooldownMs),
      true
    );
  });

  test('API /api/events, /api/timeline filters, validation, snapshot variants, and /api/ai/status work securely', async () => {
    const validToken = createToken(config.AUTH_USER);

    const unauthAi = await fastify.inject({ method: 'GET', url: '/api/ai/status' });
    assert.strictEqual(unauthAi.statusCode, 401);

    const statusRes = await fastify.inject({
      method: 'GET',
      url: '/api/ai/status',
      headers: { authorization: `Bearer ${validToken}` },
    });
    assert.strictEqual(statusRes.statusCode, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.strictEqual('enabled' in statusJson, true);
    assert.strictEqual('token' in statusJson, false);

    // Reject invalid non-whitelisted category filter
    const badFilter = await fastify.inject({
      method: 'GET',
      url: '/api/events?category=evil_sql',
      headers: { authorization: `Bearer ${validToken}` },
    });
    assert.strictEqual(badFilter.statusCode, 400);

    const badClassTimeline = await fastify.inject({
      method: 'GET',
      url: '/api/timeline?class=spaceship',
      headers: { authorization: `Bearer ${validToken}` },
    });
    assert.strictEqual(badClassTimeline.statusCode, 400);

    // Create synthetic event with raw + AI boxed snapshots
    const ev = recordMotionStart('test_ai', 9.9, Buffer.from('RAW_JPEG_BYTES'));
    const updated = updateEventAiMetadata(ev.id, {
      aiClass: 'gato',
      aiCategory: 'animal',
      aiConfidence: 0.77,
      aiBbox: [10, 10, 80, 90],
      aiDetections: [{ class_name: 'gato', category: 'animal', confidence: 0.77, bbox: [10, 10, 80, 90] }],
      rawSnapshotBuf: Buffer.from('RAW_V2_BYTES'),
      annotatedSnapshotBuf: Buffer.from('BOX_V2_BYTES'),
    });
    assert.ok(updated?.ai_snapshot_path);

    try {
      const catRes = await fastify.inject({
        method: 'GET',
        url: '/api/events?category=animal&minConfidence=0.7',
        headers: { authorization: `Bearer ${validToken}` },
      });
      assert.strictEqual(catRes.statusCode, 200);
      const list = JSON.parse(catRes.body);
      assert.ok(list.some((item: any) => item.id === ev.id && item.ai_class === 'gato'));

      const tlRes = await fastify.inject({
        method: 'GET',
        url: '/api/timeline?category=animal&class=gato&sort=desc',
        headers: { authorization: `Bearer ${validToken}` },
      });
      assert.strictEqual(tlRes.statusCode, 200);
      const tlJson = JSON.parse(tlRes.body);
      assert.ok(tlJson.items.some((item: any) => item.id === ev.id));

      const rawSnap = await fastify.inject({
        method: 'GET',
        url: `/api/events/${ev.id}/snapshot?variant=raw`,
        headers: { authorization: `Bearer ${validToken}` },
      });
      assert.strictEqual(rawSnap.statusCode, 200);
      assert.strictEqual(rawSnap.body, 'RAW_V2_BYTES');

      const boxSnap = await fastify.inject({
        method: 'GET',
        url: `/api/events/${ev.id}/snapshot?variant=box`,
        headers: { authorization: `Bearer ${validToken}` },
      });
      assert.strictEqual(boxSnap.statusCode, 200);
      assert.strictEqual(boxSnap.body, 'BOX_V2_BYTES');

      // Direct helper sanity check
      const filteredDirect = getEvents({ category: 'animal', aiClass: 'gato', minConfidence: 0.7 });
      assert.ok(filteredDirect.some((e) => e.id === ev.id));
      const tlDirect = getTimelineEvents({ category: 'animal', sort: 'desc' });
      assert.ok(tlDirect.items.some((e) => e.id === ev.id));
    } finally {
      // Clean up test event row and temp files from local DB
      for (const f of [updated?.snapshot_path, updated?.ai_snapshot_path]) {
        if (f) {
          const p = path.join(config.DATA_DIR, 'events', f);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      }
      const db = new DatabaseSync(path.join(config.DATA_DIR, 'events.sqlite'));
      db.prepare('DELETE FROM motion_events WHERE id = ?').run(ev.id);
    }
  });

  test('LiveViewerRegistry activates on first viewer, tracks heartbeat, and auto-stops on idle expiry', () => {
    let activations = 0;
    let deactivations = 0;
    const registry = new LiveViewerRegistry(
      () => { activations++; },
      () => { deactivations++; }
    );

    assert.strictEqual(registry.count(), 0);
    assert.strictEqual(registry.register('viewer_one_1', 1000), 1);
    assert.strictEqual(activations, 1);
    assert.strictEqual(registry.register('viewer_two_2', 2000), 2);
    assert.strictEqual(activations, 1);

    // Heartbeat keeps viewer_one_1 alive past timeout of viewer_two_2
    registry.heartbeat('viewer_one_1', 18_000);
    const evicted1 = registry.sweepExpired(20_000, 23_000); // viewer_two_2 age = 21s -> evicted
    assert.strictEqual(evicted1, 1);
    assert.strictEqual(registry.count(), 1);
    assert.strictEqual(deactivations, 0);

    // All viewers expire -> auto-deactivates
    const evicted2 = registry.sweepExpired(20_000, 40_000);
    assert.strictEqual(evicted2, 1);
    assert.strictEqual(registry.count(), 0);
    assert.strictEqual(deactivations, 1);
  });

  test('sanitizeLiveAiFrameMessage rejects invalid frames and computeAdaptiveFps degrades/recovers cleanly', () => {
    assert.strictEqual(sanitizeLiveAiFrameMessage({ type: 'other' }), null);
    assert.strictEqual(sanitizeLiveAiFrameMessage({ type: 'live_ai_frame', camera_id: 'cam', frame_ts: 100, inference_ms: 10, image_w: -1, image_h: 360, detections: [] }), null);

    const valid = sanitizeLiveAiFrameMessage({
      type: 'live_ai_frame',
      status: 'live_active',
      camera_id: 'c2l-live',
      frame_ts: 1700000000000,
      inference_ms: 95,
      pipeline_age_ms: 142.6,
      image_w: 640,
      image_h: 360,
      detections: [
        { class: 'persona', category: 'persona', confidence: 0.89, bbox_norm: [0.1, 0.2, 0.4, 0.8], static: false },
        { class: 'auto', category: 'vehiculo', confidence: 2.0, bbox_norm: [0.1, 0.2, 0.4, 0.8], static: false }, // invalid conf
      ],
    });
    assert.ok(valid);
    assert.strictEqual(valid!.detections.length, 1);
    assert.strictEqual(valid!.pipeline_age_ms, 143);

    const degraded = computeAdaptiveFps(4, 4, 4, 0);
    assert.strictEqual(degraded.changed, true);
    assert.strictEqual(degraded.nextFps, 2);

    const recovered = computeAdaptiveFps(2, 4, 0, 8);
    assert.strictEqual(recovered.changed, true);
    assert.strictEqual(recovered.nextFps, 4);
  });

  test('Live AI SSE & heartbeat endpoints enforce authentication, validate viewerId, and cleanly deactivate on stop', async () => {
    const validToken = createToken(config.AUTH_USER);

    const unauthStream = await fastify.inject({ method: 'GET', url: '/api/ai/live/stream' });
    assert.strictEqual(unauthStream.statusCode, 401);

    const unauthHb = await fastify.inject({ method: 'POST', url: '/api/ai/live/heartbeat', payload: { viewerId: 'viewer_abc_123' } });
    assert.strictEqual(unauthHb.statusCode, 401);

    const badHb = await fastify.inject({
      method: 'POST',
      url: '/api/ai/live/heartbeat',
      headers: { authorization: `Bearer ${validToken}` },
      payload: { viewerId: '../bad!' },
    });
    assert.strictEqual(badHb.statusCode, 400);

    const okHb = await fastify.inject({
      method: 'POST',
      url: '/api/ai/live/heartbeat',
      headers: { authorization: `Bearer ${validToken}` },
      payload: { viewerId: 'viewer_test_001' },
    });
    assert.strictEqual(okHb.statusCode, 200);
    const hbBody = JSON.parse(okHb.body);
    assert.strictEqual(hbBody.viewerCount, 1);

    const stopRes = await fastify.inject({
      method: 'POST',
      url: '/api/ai/live/stop',
      headers: { authorization: `Bearer ${validToken}` },
      payload: { viewerId: 'viewer_test_001' },
    });
    assert.strictEqual(stopRes.statusCode, 200);
    const stopBody = JSON.parse(stopRes.body);
    assert.strictEqual(stopBody.viewerCount, 0);
    assert.strictEqual(stopBody.status, 'idle');
  });
});
