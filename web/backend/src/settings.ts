import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { config } from './config.js';
import { addLog } from './logger.js';

export const SETTINGS_SCHEMA_VERSION = 1;

export type ThemeSkin = 'default' | 'light' | 'wasteland' | 'cyberpunk' | 'coquette';

export const UiPreferencesSchema = z.object({
  themeSkin: z.enum(['default', 'light', 'wasteland', 'cyberpunk', 'coquette']).default('default'),
  compactControls: z.boolean().default(true),
  imageRatio: z.number().int().min(65).max(100).default(100),
  showOverlayIndicators: z.boolean().default(false),
  liveAiEnabled: z.boolean().default(false),
  liveAiShowStatic: z.boolean().default(false),
  liveAiDelayMs: z.number().int().min(0).max(1500).default(350),
});

export type UiPreferences = z.infer<typeof UiPreferencesSchema>;

export const PersistedSettingsSchema = z.object({
  schemaVersion: z.literal(SETTINGS_SCHEMA_VERSION).default(SETTINGS_SCHEMA_VERSION),
  updatedAt: z.string().optional(),
  cameraHost: z.string().min(1).max(253).optional(),
  cameraPort: z.number().int().min(1).max(65535).optional(),
  cameraUser: z.string().min(1).max(64).optional(),
  cameraPass: z.string().max(128).optional(),
  recordingsDir: z.string().min(1).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  recordingMode: z.enum(['continuous', 'motion', 'paused']).optional(),
  ui: UiPreferencesSchema.optional(),
});

export type PersistedSettings = z.infer<typeof PersistedSettingsSchema>;
export type SettingSource = 'default' | 'env' | 'settings.json';

export interface StorageValidationResult {
  path: string;
  exists: boolean;
  writable: boolean;
  persistentMount: boolean;
  freeBytes: number;
  totalBytes: number;
  error?: string;
}

const IPV4_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME_REGEX = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export function isValidCameraHost(host: string): boolean {
  const trimmed = host.trim();
  if (!trimmed) return false;
  if (IPV4_REGEX.test(trimmed)) return true;
  if (/^[0-9.]+$/.test(trimmed)) return false;
  return HOSTNAME_REGEX.test(trimmed);
}

export function getSettingsFilePath(): string {
  return path.join(config.DATA_DIR, 'settings.json');
}

export function getSettingsBackupPath(): string {
  return `${getSettingsFilePath()}.bak`;
}

export function getWhitelistedRecordingsDirs(): string[] {
  const candidates = ['/app/recordings', config.RECORDINGS_DIR];
  const unique = new Set<string>();
  for (const c of candidates) {
    if (c && path.isAbsolute(c)) {
      unique.add(path.resolve(c));
    }
  }
  return Array.from(unique);
}

export function isPersistentMount(targetPath: string): boolean {
  try {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) return false;

    const targetDev = fs.statSync(resolved).dev;
    // If /app exists (Docker container), compare st_dev against /app (ephemeral overlay root)
    if (fs.existsSync('/app')) {
      const appDev = fs.statSync('/app').dev;
      if (targetDev !== appDev) return true;
    }

    // Fallback: inspect /proc/self/mountinfo for an exact mountpoint match
    if (fs.existsSync('/proc/self/mountinfo')) {
      const lines = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
      for (const line of lines) {
        const parts = line.split(' ');
        if (parts.length >= 5 && parts[4] === resolved) {
          return true;
        }
      }
    }

    // Outside Docker (e.g. local dev/tests), treat host directory as persistent if /app doesn't exist
    return !fs.existsSync('/app');
  } catch {
    return false;
  }
}

export function validateRecordingsTarget(targetPath: string): StorageValidationResult {
  const resolved = path.resolve(targetPath);
  const whitelist = getWhitelistedRecordingsDirs();

  if (!whitelist.includes(resolved)) {
    return {
      path: resolved,
      exists: fs.existsSync(resolved),
      writable: false,
      persistentMount: false,
      freeBytes: 0,
      totalBytes: 0,
      error: `Ruta no permitida fuera de los volúmenes montados (${whitelist.join(', ')})`,
    };
  }

  if (!fs.existsSync(resolved)) {
    return {
      path: resolved,
      exists: false,
      writable: false,
      persistentMount: false,
      freeBytes: 0,
      totalBytes: 0,
      error: `El directorio no existe dentro del contenedor: ${resolved}`,
    };
  }

  const persistentMount = isPersistentMount(resolved);
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    const st = fs.statfsSync(resolved);
    freeBytes = Number(st.bavail) * Number(st.bsize);
    totalBytes = Number(st.blocks) * Number(st.bsize);
  } catch {}

  const probeFile = path.join(resolved, `.c2l_write_test_${process.pid}_${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
  } catch (err: any) {
    return {
      path: resolved,
      exists: true,
      writable: false,
      persistentMount,
      freeBytes,
      totalBytes,
      error: `Sin permiso de escritura en ${resolved}: ${err?.message || err}`,
    };
  }

  return {
    path: resolved,
    exists: true,
    writable: true,
    persistentMount,
    freeBytes,
    totalBytes,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const json = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, json, 'utf8');
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.bak`);
    } catch {}
  }
  fs.renameSync(tmpPath, filePath);
}

let lastRecoveryWarning: string | null = null;

export function loadPersistedSettings(): {
  settings: PersistedSettings;
  recoveryWarning: string | null;
} {
  const filePath = getSettingsFilePath();
  const bakPath = getSettingsBackupPath();

  if (!fs.existsSync(filePath)) {
    return { settings: { schemaVersion: SETTINGS_SCHEMA_VERSION }, recoveryWarning: null };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const parsed = PersistedSettingsSchema.safeParse(raw);
    if (parsed.success) {
      lastRecoveryWarning = null;
      return { settings: parsed.data, recoveryWarning: null };
    }
    throw new Error('Esquema inválido en settings.json');
  } catch (err: any) {
    if (fs.existsSync(bakPath)) {
      try {
        const rawBak = JSON.parse(fs.readFileSync(bakPath, 'utf8'));
        const parsedBak = PersistedSettingsSchema.safeParse(rawBak);
        if (parsedBak.success) {
          const warn = `settings.json corrupto (${err?.message || 'error de lectura'}); recuperado desde settings.json.bak`;
          lastRecoveryWarning = warn;
          addLog('warn', warn);
          return { settings: parsedBak.data, recoveryWarning: warn };
        }
      } catch {}
    }
    const warn = `settings.json corrupto y sin respaldo válido (${err?.message || 'error de lectura'})`;
    lastRecoveryWarning = warn;
    addLog('error', warn);
    return { settings: { schemaVersion: SETTINGS_SCHEMA_VERSION }, recoveryWarning: warn };
  }
}

export function savePersistedSettings(patch: Partial<PersistedSettings>): {
  settings: PersistedSettings;
  savedAt: string;
} {
  const { settings: current } = loadPersistedSettings();
  const nowIso = new Date().toISOString();
  const next: PersistedSettings = {
    ...current,
    ...patch,
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    updatedAt: nowIso,
    ui: patch.ui ? { ...(current.ui || UiPreferencesSchema.parse({})), ...patch.ui } : current.ui,
  };
  const validated = PersistedSettingsSchema.parse(next);
  atomicWriteJson(getSettingsFilePath(), validated);
  lastRecoveryWarning = null;
  return { settings: loadPersistedSettings().settings, savedAt: nowIso };
}

export function applyPersistedSettingsOnBoot(): void {
  const { settings } = loadPersistedSettings();
  if (settings.cameraHost && isValidCameraHost(settings.cameraHost)) {
    config.CAMERA_HOST = settings.cameraHost;
  }
  if (settings.cameraPort) config.CAMERA_PORT = settings.cameraPort;
  if (settings.cameraUser) config.CAMERA_USER = settings.cameraUser;
  if (settings.cameraPass !== undefined) config.CAMERA_PASS = settings.cameraPass;
  if (settings.retentionDays) config.RETENTION_DAYS = settings.retentionDays;
  if (settings.recordingMode) config.RECORDING_MODE = settings.recordingMode;
  if (settings.recordingsDir) {
    const check = validateRecordingsTarget(settings.recordingsDir);
    if (check.writable && check.persistentMount) {
      config.RECORDINGS_DIR = check.path;
    } else {
      addLog('warn', `Ruta persistida en settings.json rechazada al arrancar (${settings.recordingsDir}): ${check.error || 'no es volumen persistente'}. Usando ${config.RECORDINGS_DIR}`);
    }
  }
}

export function getEffectiveSettingsSnapshot() {
  const { settings, recoveryWarning } = loadPersistedSettings();
  const storage = validateRecordingsTarget(config.RECORDINGS_DIR);
  const ui = UiPreferencesSchema.parse(settings.ui || {});

  const envHostSet = Boolean(process.env.CAMERA_HOST);
  const sources: Record<string, SettingSource> = {
    cameraHost: settings.cameraHost ? 'settings.json' : envHostSet ? 'env' : 'default',
    cameraPort: settings.cameraPort ? 'settings.json' : process.env.CAMERA_PORT ? 'env' : 'default',
    cameraUser: settings.cameraUser ? 'settings.json' : process.env.CAMERA_USER ? 'env' : 'default',
    recordingsDir: settings.recordingsDir ? 'settings.json' : process.env.RECORDINGS_DIR ? 'env' : 'default',
    retentionDays: settings.retentionDays ? 'settings.json' : process.env.RETENTION_DAYS ? 'env' : 'default',
    recordingMode: settings.recordingMode ? 'settings.json' : process.env.RECORDING_MODE ? 'env' : 'default',
    ui: settings.ui ? 'settings.json' : 'default',
  };

  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    updatedAt: settings.updatedAt || null,
    recoveryWarning: recoveryWarning || lastRecoveryWarning,
    cameraHost: config.CAMERA_HOST,
    cameraPort: config.CAMERA_PORT,
    cameraUser: config.CAMERA_USER,
    hasCameraPass: Boolean(config.CAMERA_PASS),
    recordingsDir: config.RECORDINGS_DIR,
    recordingsHostPath: process.env.RECORDINGS_HOST_PATH || '/home/chkdsk/c2l_nvr/recordings',
    whitelistedRecordingsDirs: getWhitelistedRecordingsDirs(),
    retentionDays: config.RETENTION_DAYS,
    recordingMode: config.RECORDING_MODE,
    ui,
    sources,
    storage,
  };
}
