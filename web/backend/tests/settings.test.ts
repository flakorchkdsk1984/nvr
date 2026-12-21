import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  isValidCameraHost,
  validateRecordingsTarget,
  loadPersistedSettings,
  savePersistedSettings,
  getEffectiveSettingsSnapshot,
} from '../src/settings.js';
import { config } from '../src/config.js';

describe('settings persistence and validation', () => {
  const origDataDir = config.DATA_DIR;
  const origRecordingsDir = config.RECORDINGS_DIR;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvr-settings-test-'));
    config.DATA_DIR = tmpDir;
  });

  afterEach(() => {
    config.DATA_DIR = origDataDir;
    config.RECORDINGS_DIR = origRecordingsDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates camera hosts properly', () => {
    assert.equal(isValidCameraHost('192.168.1.45'), true);
    assert.equal(isValidCameraHost('cam-01.local'), true);
    assert.equal(isValidCameraHost(''), false);
    assert.equal(isValidCameraHost('999.999.999.999'), false);
    assert.equal(isValidCameraHost('http://192.168.1.45'), false);
    assert.equal(isValidCameraHost('192.168.1.45; rm -rf /'), false);
  });

  it('rejects arbitrary host paths not in whitelist', () => {
    const res = validateRecordingsTarget('/tmp/not-whitelisted-nvr-dir');
    assert.equal(res.writable, false);
    assert.ok(res.error);
  });

  it('validates whitelisted writable directory', () => {
    config.RECORDINGS_DIR = tmpDir;
    const res = validateRecordingsTarget(tmpDir);
    assert.equal(res.writable, true);
    assert.equal(typeof res.persistentMount, 'boolean');
  });

  it('writes atomically, creates .bak, and recovers from corrupted settings.json', () => {
    savePersistedSettings({ cameraHost: '192.168.1.45', retentionDays: 5 });
    savePersistedSettings({ retentionDays: 7 });

    const settingsFile = path.join(tmpDir, 'settings.json');
    const bakFile = `${settingsFile}.bak`;
    assert.equal(fs.existsSync(settingsFile), true);
    assert.equal(fs.existsSync(bakFile), true);

    fs.writeFileSync(settingsFile, '{corrupted json', 'utf8');

    const loaded = loadPersistedSettings();
    assert.ok(loaded.recoveryWarning);
    assert.equal(loaded.settings?.cameraHost, '192.168.1.45');
  });

  it('never leaks cameraPass in effective snapshot', () => {
    const origPass = config.CAMERA_PASS;
    config.CAMERA_PASS = 'super-secret-pass';
    savePersistedSettings({ cameraPass: 'super-secret-pass' });
    const snap = getEffectiveSettingsSnapshot() as unknown as Record<string, unknown>;
    assert.equal(snap['cameraPass'], undefined);
    assert.equal(snap['hasCameraPass'], true);
    config.CAMERA_PASS = origPass;
  });
});
