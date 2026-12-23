import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { filterRelevantAiDetections, isAiActive } from '../src/ai-bridge.js';
import { migrateUp003, migrateDown003 } from '../src/migrations.js';
import { config } from '../src/config.js';

describe('AI recording mode gating, filtering and migration 003', () => {
  it('isAiActive returns false when AI_ENABLED is false', () => {
    const orig = config.AI_ENABLED;
    config.AI_ENABLED = false;
    const res = isAiActive();
    assert.equal(res.active, false);
    assert.ok(res.reason.includes('AI_ENABLED=false'));
    config.AI_ENABLED = orig;
  });

  it('filters out static vehicles, low confidence, and disabled classes', () => {
    const allowed = new Set(['persona', 'perro', 'gato', 'auto', 'moto', 'bicicleta']);
    const detections = [
      { camera_id: 'c1', class_name: 'persona', category: 'persona' as const, confidence: 0.82, bbox: [0, 0, 10, 10], static: false, timestamp: '' },
      { camera_id: 'c1', class_name: 'auto', category: 'vehiculo' as const, confidence: 0.91, bbox: [0, 0, 10, 10], static: true, timestamp: '' },
      { camera_id: 'c1', class_name: 'perro', category: 'animal' as const, confidence: 0.30, bbox: [0, 0, 10, 10], static: false, timestamp: '' },
      { camera_id: 'c1', class_name: 'auto', category: 'vehiculo' as const, confidence: 0.70, bbox: [0, 0, 10, 10], static: false, timestamp: '' },
    ];
    const relevant = filterRelevantAiDetections(detections, allowed, 0.45);
    assert.equal(relevant.length, 2);
    assert.equal(relevant[0].class_name, 'persona');
    assert.equal(relevant[1].class_name, 'auto');
  });

  it('migration 003 is reversible (up and down)', () => {
    const db = new DatabaseSync(':memory:');
    migrateUp003(db);
    const tbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='recording_clips'`).get();
    assert.ok(tbl);
    migrateDown003(db);
    const tblAfter = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='recording_clips'`).get();
    assert.equal(tblAfter, undefined);
  });
});
