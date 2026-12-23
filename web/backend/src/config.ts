import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Search for .env in candidate directories
const possibleEnvPaths = [
  process.env.ENV_FILE,
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../../../../.env'),
  path.resolve(__dirname, '../../../.env'),
  '/app/.env',
];

const envPath = possibleEnvPaths.find((p) => p && fs.existsSync(p));
if (envPath) {
  dotenv.config({ path: envPath });
}

const defaultFfmpeg = fs.existsSync('/usr/bin/ffmpeg')
  ? '/usr/bin/ffmpeg'
  : fs.existsSync('/home/chkdsk/bin/ffmpeg')
  ? '/home/chkdsk/bin/ffmpeg'
  : 'ffmpeg';

const defaultFfprobe = fs.existsSync('/usr/bin/ffprobe')
  ? '/usr/bin/ffprobe'
  : fs.existsSync('/home/chkdsk/bin/ffprobe')
  ? '/home/chkdsk/bin/ffprobe'
  : 'ffprobe';

const ConfigSchema = z.object({
  CAMERA_HOST: z.string().min(1).default('192.168.1.100'),
  CAMERA_PORT: z.coerce.number().default(80),
  CAMERA_USER: z.string().default('admin'),
  CAMERA_PASS: z.string().default(''),

  GO2RTC_URL: z.string().default('http://127.0.0.1:1984'),
  GO2RTC_RTSP: z.string().default('rtsp://127.0.0.1:8554'),

  RECORDINGS_DIR: z.string().default(process.env.RECORDINGS_DIR || '/home/chkdsk/c2l_nvr/recordings'),
  THUMBS_DIR: z.string().default(process.env.THUMBS_DIR || '/home/chkdsk/c2l_nvr/cache/thumbs'),
  DATA_DIR: z.string().default(process.env.DATA_DIR || '/home/chkdsk/c2l_nvr/data'),

  SEGMENT_SECONDS: z.coerce.number().default(900),
  RETENTION_DAYS: z.coerce.number().default(7),
  MAX_DISK_USAGE_PERCENT: z.coerce.number().default(90),

  MOTION_SOURCE: z.enum(['software', 'camera']).default('software'),
  MOTION_SENSITIVITY: z.coerce.number().default(3.0),
  MOTION_COOLDOWN_S: z.coerce.number().default(5),
  PREROLL_S: z.coerce.number().default(10),
  POSTROLL_S: z.coerce.number().default(15),
  RECORDING_MODE: z.enum(['continuous', 'motion', 'paused']).default('continuous'),

  // Day/Night Inference configuration
  DAYNIGHT_SAT_DAY_THRESHOLD: z.coerce.number().default(5.0),
  DAYNIGHT_SAT_NIGHT_THRESHOLD: z.coerce.number().default(1.0),
  DAYNIGHT_SWITCH_GRACE_S: z.coerce.number().default(8),
  DAYNIGHT_POLL_INTERVAL_S: z.coerce.number().default(10),

  PORT: z.coerce.number().default(8000),
  AUTH_USER: z.string().default('admin'),
  AUTH_PASS_HASH: z.string().default('$2a$10$r2JgGUv9lK7rxZ24sP2cKeQJi1s18b8oLB/UD8D08SNSihPFADscu'),
  JWT_SECRET: z.string().default('super_secret_jwt_c2l_nvr_key_2026_xyz987'),

  FFMPEG_PATH: z.string().default(process.env.FFMPEG_PATH || defaultFfmpeg),
  FFPROBE_PATH: z.string().default(process.env.FFPROBE_PATH || defaultFfprobe),

  // AI Analytics Engine
  AI_ENABLED: z.string().default('true').transform((v) => v.toLowerCase() === 'true'),
  AI_ENGINE_URL: z.string().default('http://ai-engine:8090'),
  AI_ENGINE_TOKEN: z.string().default(''),
  AI_CAMERA_ID: z.string().default('c2l-y-a'),
  AI_SAMPLE_FPS: z.coerce.number().min(0.25).max(5).default(1),
  AI_POSTROLL_S: z.coerce.number().min(0).max(30).default(4),
  AI_CLASS_COOLDOWN_S: z.coerce.number().min(0).max(120).default(8),

  // AI Live Video Overlay (on-demand)
  AI_LIVE_FPS: z.coerce.number().min(0.5).max(8).default(4),
  AI_LIVE_IDLE_TIMEOUT_S: z.coerce.number().min(5).max(120).default(20),
  AI_LIVE_OVERLAY_DELAY_MS: z.coerce.number().min(0).max(5000).default(350),
  AI_LIVE_BOX_TTL_MS: z.coerce.number().min(200).max(5000).default(750),

  // Statistics & Analytics (v1.4.0)
  STATS_TZ: z
    .string()
    .default('America/Santiago')
    .refine((tz) => {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Zona horaria IANA inválida para STATS_TZ'),
  STATS_VISIT_GAP_S: z.coerce.number().int().min(10).max(3600).default(120),
  STATS_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  STATS_MIN_CONF_DEFAULT: z.coerce.number().min(0).max(1).default(0.4),
  STATS_SMALL_SAMPLE_MIN: z.coerce.number().int().min(1).max(100).default(5),
  STATS_CACHE_TTL_S: z.coerce.number().int().min(0).max(300).default(15),
  STATS_MAX_RANGE_DAYS: z.coerce.number().int().min(1).max(1095).default(366),
  STATS_LEGACY_GAP_HOURS: z.coerce.number().min(0.25).max(24).default(1),
  STATS_MAX_EXPORT_ROWS: z.coerce.number().int().min(100).max(50000).default(10000),

  // AI Recording Mode (v1.6.0)
  AI_REC_CLASSES: z.string().default('persona,perro,gato,auto,moto,bicicleta'),
  AI_REC_MIN_CONFIDENCE: z.coerce.number().min(0.1).max(0.99).default(0.45),
  AI_REC_CONFIRM_FRAMES: z.coerce.number().int().min(1).max(5).default(1),
  AI_REC_CONFIRM_WINDOW_S: z.coerce.number().int().min(1).max(30).default(5),
  AI_REC_PREROLL_S: z.coerce.number().int().min(5).max(30).default(15),
  AI_REC_POSTROLL_S: z.coerce.number().int().min(5).max(120).default(25),
  AI_REC_MAX_CLIP_S: z.coerce.number().int().min(30).max(3600).default(900),
  AI_MODE_FALLBACK: z.enum(['motion', 'continuous']).default('motion'),
  AI_MODE_HEALTH_MAX_AGE_S: z.coerce.number().int().min(5).max(300).default(45),
  AI_MODE_RECOVERY_HYSTERESIS_S: z.coerce.number().int().min(10).max(300).default(60),
  AI_MODE_DETECTOR_MAX_SILENCE_S: z.coerce.number().int().min(15).max(600).default(60),

  APP_BUILD: z.string().default('v1.6.0'),
});

const parsed = ConfigSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.format());
  process.exit(1);
}

export let config = parsed.data;
