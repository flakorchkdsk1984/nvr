import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import fastifyHttpProxy from '@fastify/http-proxy';
import { z } from 'zod';

import { config } from './config.js';
import { addLog, getLogs } from './logger.js';
import {
  requireAuth,
  verifyUserCredentials,
  createToken,
  AUTH_COOKIE_OPTS,
  createRateLimiter,
} from './auth.js';
import {
  PtzMoveSchema,
  PtzPresetSchema,
  PtzConfigSchema,
  executePtzMove,
  executePtzPreset,
  getPresetsList,
  getPtzConfig,
  savePtzConfig,
  getPtzMetrics,
  replacePresetsList,
} from './ptz.js';
import {
  applyPersistedSettingsOnBoot,
  getEffectiveSettingsSnapshot,
  savePersistedSettings,
  validateRecordingsTarget,
  isValidCameraHost,
  UiPreferencesSchema,
} from './settings.js';

applyPersistedSettingsOnBoot();
import {
  getAvailableDays,
  scanDateFolder,
  validateRecordingPath,
  generateThumbnail,
  exportClip,
  deleteSegment,
  deleteDay,
  ProtectedDayError,
  initRecordingsWatcher,
  DATE_REGEX,
} from './recordings.js';
import {
  getStorageStats,
  runRetentionCycle,
  initRetentionScheduler,
} from './storage.js';
import {
  checkSystemHealth,
  getLiveSnapshotBuffer,
  startRecorder,
  stopRecorder,
  updateCameraConfig,
} from './system.js';
import { getLightState } from './light.js';
import {
  getDayNightState,
  startDayNightPoller,
  dayNightEvents,
} from './daynight.js';
import {
  getEvents,
  getEventById,
  getEventSnapshot,
  getEventRecording,
  getTimelineEvents,
  closeOrphanedEvents,
  setKnownDayNightState,
  ALLOWED_AI_CATEGORIES,
  ALLOWED_AI_CLASSES,
} from './events.js';
import {
  ALLOWED_DAY_NIGHT,
} from './taxonomy.js';
import {
  initStatsEngine,
  stopStatsEngine,
  queryStatsSummary,
  queryStatsTimeseries,
  queryStatsHeatmap,
  queryStatsBreakdown,
  queryStatsQuality,
  queryStatsCsvRows,
  getStatsMeta,
  deleteAllStats,
  resolveRangeDefaults,
  StatsBucket,
  StatsFilter,
} from './stats.js';
import { getMotionEngine, startMotionEngine, stopMotionEngine } from './motion.js';
import { getRecorderManager, initRecorderManager, RecordingMode } from './recorder-manager.js';
import {
  initAiBridge,
  stopAiBridge,
  getAiStatus,
  aiBridgeEvents,
  registerLiveAiViewer,
  heartbeatLiveAiViewer,
  unregisterLiveAiViewer,
} from './ai-bridge.js';
import crypto from 'crypto';

const aiEventsRateLimiter = createRateLimiter(120, 60_000);
const aiLiveControlRateLimiter = createRateLimiter(240, 60_000);
const statsReadRateLimiter = createRateLimiter(180, 60_000);
const statsWriteRateLimiter = createRateLimiter(15, 60_000);
const VIEWER_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

export const fastify = Fastify({
  logger: false,
});

// Register Plugins
await fastify.register(fastifyHelmet, {
  contentSecurityPolicy: false, // Allow embedding video streams and local canvas/webrtc
});

await fastify.register(fastifyCors, {
  origin: true,
  credentials: true,
});

await fastify.register(fastifyCookie);

// Proxy go2rtc Web, API, and WebSockets through the main backend port (8000)
await fastify.register(fastifyHttpProxy, {
  upstream: config.GO2RTC_URL,
  prefix: '/go2rtc',
  websocket: true,
  rewritePrefix: '',
});

// ==========================================
// 1. PUBLIC ROUTES
// ==========================================

fastify.get('/api/health', async () => {
  return await checkSystemHealth();
});

fastify.post('/api/auth/login', async (req, reply) => {
  const schema = z.object({
    username: z.string(),
    password: z.string(),
  });
  const parse = schema.safeParse(req.body);
  if (!parse.success) {
    return reply.status(400).send({ error: 'Invalid username or password format' });
  }

  const valid = await verifyUserCredentials(parse.data.username, parse.data.password);
  if (!valid) {
    addLog('warn', `Failed login attempt for user: ${parse.data.username}`);
    return reply.status(401).send({ error: 'Invalid username or password' });
  }

  const token = createToken(parse.data.username);
  reply.setCookie('nvr_token', token, AUTH_COOKIE_OPTS);
  addLog('info', `User logged in: ${parse.data.username}`);
  return { success: true, user: parse.data.username };
});

fastify.post('/api/auth/logout', async (req, reply) => {
  reply.clearCookie('nvr_token', { path: '/' });
  return { success: true };
});

// ==========================================
// 2. PROTECTED ROUTES
// ==========================================

fastify.register(async (protectedRoutes) => {
  protectedRoutes.addHook('preHandler', requireAuth);

  protectedRoutes.get('/api/auth/me', async (req) => {
    return { user: (req as any).user };
  });

  // PTZ Endpoints
  protectedRoutes.post('/api/ptz/move', async (req, reply) => {
    const parse = PtzMoveSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Invalid PTZ parameters', details: parse.error.format() });
    }
    const res = await executePtzMove(parse.data);
    if (!res.success) {
      return reply.status(502).send({ error: res.message });
    }
    return res;
  });

  protectedRoutes.post('/api/ptz/preset', async (req, reply) => {
    const parse = PtzPresetSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Invalid preset parameters', details: parse.error.format() });
    }
    const res = await executePtzPreset(parse.data);
    if (!res.success) {
      return reply.status(502).send({ error: res.message });
    }
    return res;
  });

  protectedRoutes.get('/api/ptz/presets', async () => {
    return getPresetsList();
  });

  protectedRoutes.get('/api/ptz/config', async () => {
    return getPtzConfig();
  });

  protectedRoutes.post('/api/ptz/config', async (req, reply) => {
    const parse = PtzConfigSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Invalid PTZ config', details: parse.error.format() });
    }
    const saved = savePtzConfig(parse.data);
    addLog('info', `PTZ config saved: speed=${saved.speed}, continuous=${saved.continuous}`);
    return { success: true, config: saved };
  });

  protectedRoutes.get('/api/ptz/metrics', async () => {
    return getPtzMetrics();
  });

  // Snapshot
  protectedRoutes.get('/api/snapshot', async (req, reply) => {
    try {
      const { buffer, contentType } = await getLiveSnapshotBuffer();
      reply.header('Content-Type', contentType);
      reply.header('Content-Disposition', 'inline; filename="snapshot.jpg"');
      return reply.send(buffer);
    } catch (err: any) {
      return reply.status(502).send({ error: `Snapshot error: ${err.message}` });
    }
  });

  // Recordings Listing
  protectedRoutes.get('/api/recordings', async (req, reply) => {
    const { date } = req.query as { date?: string };
    if (date) {
      if (!DATE_REGEX.test(date)) {
        return reply.status(400).send({ error: 'Invalid date format (must be YYYY-MM-DD)' });
      }
      return scanDateFolder(date);
    }
    return getAvailableDays();
  });

  // Stream Video with HTTP 206 Partial Content (Range Requests)
  protectedRoutes.get('/api/recordings/:date/:file', async (req, reply) => {
    const { date, file } = req.params as { date: string; file: string };

    let filePath: string;
    try {
      filePath = validateRecordingPath(date, file);
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    }

    if (!fs.existsSync(filePath)) {
      return reply.status(404).send({ error: 'Recording file not found' });
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    reply.header('Content-Type', 'video/mp4');
    reply.header('Accept-Ranges', 'bytes');

    if (!range) {
      reply.header('Content-Length', fileSize);
      return reply.send(fs.createReadStream(filePath));
    }

    // Parse Range: bytes=start-end
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (start >= fileSize || end >= fileSize || start > end) {
      reply.header('Content-Range', `bytes */${fileSize}`);
      return reply.status(416).send({ error: 'Requested range not satisfiable' });
    }

    const chunksize = end - start + 1;
    reply.status(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    reply.header('Content-Length', chunksize);

    const stream = fs.createReadStream(filePath, { start, end });
    return reply.send(stream);
  });

  // Thumbnail
  protectedRoutes.get('/api/recordings/:date/:file/thumb', async (req, reply) => {
    const { date, file } = req.params as { date: string; file: string };
    const { at } = req.query as { at?: string };
    const atSeconds = at !== undefined ? parseFloat(at) : undefined;
    try {
      const thumbPath = await generateThumbnail(date, file, !isNaN(Number(atSeconds)) ? atSeconds : undefined);
      reply.header('Content-Type', 'image/jpeg');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.send(fs.createReadStream(thumbPath));
    } catch {
      reply.header('Content-Type', 'image/svg+xml');
      reply.header('Cache-Control', 'no-store');
      return reply.send(
        `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#1e293b"/><text x="50%" y="50%" fill="#64748b" font-family="sans-serif" font-size="14" dominant-baseline="middle" text-anchor="middle">Sin Miniatura</text></svg>`
      );
    }
  });

  // Export Clip
  protectedRoutes.post('/api/recordings/clip', async (req, reply) => {
    const schema = z.object({
      date: z.string(),
      file: z.string(),
      startSeconds: z.number().min(0),
      durationSeconds: z.number().min(1).max(3600),
    });
    const parse = schema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Invalid clip parameters', details: parse.error.format() });
    }

    try {
      const { clipFileName } = await exportClip(
        parse.data.date,
        parse.data.file,
        parse.data.startSeconds,
        parse.data.durationSeconds
      );
      return { success: true, downloadUrl: `/api/clips/${clipFileName}` };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // Download Clip
  protectedRoutes.get('/api/clips/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    const clipPath = path.resolve(config.DATA_DIR, 'clips', file);
    if (!clipPath.startsWith(path.resolve(config.DATA_DIR, 'clips')) || !fs.existsSync(clipPath)) {
      return reply.status(404).send({ error: 'Clip not found' });
    }

    reply.header('Content-Type', 'video/mp4');
    reply.header('Content-Disposition', `attachment; filename="${file}"`);
    return reply.send(fs.createReadStream(clipPath));
  });

  // Delete Day Recordings
  protectedRoutes.delete('/api/recordings/:date', async (req, reply) => {
    const { date } = req.params as { date: string };
    try {
      const result = deleteDay(date);
      if (!result) {
        return reply.status(404).send({ error: 'Recording day folder not found' });
      }
      return { success: true, date, ...result };
    } catch (err: any) {
      if (err instanceof ProtectedDayError || err?.statusCode === 409) {
        return reply.status(409).send({ error: err.message });
      }
      return reply.status(400).send({ error: err.message });
    }
  });

  // Delete Segment
  protectedRoutes.delete('/api/recordings/:date/:file', async (req, reply) => {
    const { date, file } = req.params as { date: string; file: string };
    try {
      const deleted = deleteSegment(date, file);
      if (!deleted) {
        return reply.status(404).send({ error: 'Recording file not found' });
      }
      return { success: true };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    }
  });

  // ==========================================
  // DAY / NIGHT & LIGHT
  // ==========================================
  protectedRoutes.get('/api/daynight', async () => {
    return getDayNightState();
  });

  protectedRoutes.post('/api/daynight', async (_req, reply) => {
    return reply.status(501).send({
      error: 'El modo día/noche se infiere de la imagen; su conmutación física solo es posible desde la aplicación móvil EseeCloud.',
      state: getDayNightState(),
    });
  });

  protectedRoutes.get('/api/light', async () => {
    return getLightState();
  });

  protectedRoutes.post('/api/light', async (_req, reply) => {
    return reply.status(501).send({
      error: 'El control físico del modo día/noche (luz) solo puede realizarse desde la aplicación móvil EseeCloud; la cámara no admite conmutación por API local.',
      state: getLightState(),
    });
  });

  // ==========================================
  // MOTION DETECTION, AI STATUS & EVENTS
  // ==========================================
  protectedRoutes.get('/api/motion/status', async () => {
    return getMotionEngine().getStatus();
  });

  protectedRoutes.get('/api/ai/status', { preHandler: aiEventsRateLimiter }, async () => {
    return await getAiStatus();
  });

  // Live On-Demand AI Overlay Subscription (SSE) + Heartbeat
  protectedRoutes.get('/api/ai/live/stream', { preHandler: aiEventsRateLimiter }, async (req, reply) => {
    const { viewerId: rawViewerId } = (req.query as { viewerId?: string }) || {};
    const viewerId =
      rawViewerId && VIEWER_ID_REGEX.test(rawViewerId)
        ? rawViewerId
        : `v_${crypto.randomBytes(8).toString('hex')}`;

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    });

    const initialStatus = registerLiveAiViewer(viewerId);
    reply.raw.write(`data: ${JSON.stringify(initialStatus)}\n\n`);

    const onFrame = (frameMsg: any) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(frameMsg)}\n\n`);
      } catch {}
    };
    const onStatus = (statusMsg: any) => {
      try {
        reply.raw.write(`data: ${JSON.stringify({ ...statusMsg, viewerId })}\n\n`);
      } catch {}
    };

    aiBridgeEvents.on('live-frame', onFrame);
    aiBridgeEvents.on('live-status', onStatus);

    const keepalive = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {}
    }, 10000);

    req.raw.on('close', () => {
      clearInterval(keepalive);
      aiBridgeEvents.off('live-frame', onFrame);
      aiBridgeEvents.off('live-status', onStatus);
      unregisterLiveAiViewer(viewerId);
    });

    return reply;
  });

  protectedRoutes.post('/api/ai/live/heartbeat', { preHandler: aiLiveControlRateLimiter }, async (req, reply) => {
    const schema = z.object({
      viewerId: z.string().regex(VIEWER_ID_REGEX),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'viewerId inválido', details: parsed.error.format() });
    }
    return heartbeatLiveAiViewer(parsed.data.viewerId);
  });

  protectedRoutes.post('/api/ai/live/stop', { preHandler: aiLiveControlRateLimiter }, async (req, reply) => {
    const schema = z.object({
      viewerId: z.string().regex(VIEWER_ID_REGEX),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'viewerId inválido', details: parsed.error.format() });
    }
    return unregisterLiveAiViewer(parsed.data.viewerId);
  });

  protectedRoutes.get('/api/events', { preHandler: aiEventsRateLimiter }, async (req, reply) => {
    const querySchema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      category: z.enum(ALLOWED_AI_CATEGORIES).optional(),
      class: z.enum(ALLOWED_AI_CLASSES).optional(),
      minConfidence: z.coerce.number().min(0).max(1).optional(),
    });
    const rawQuery = req.query as Record<string, any>;
    const normalized = Object.fromEntries(
      Object.entries(rawQuery || {}).filter(([, v]) => v !== '' && v !== undefined)
    );
    const parse = querySchema.safeParse(normalized);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Parámetros de filtro inválidos', details: parse.error.format() });
    }
    return getEvents({
      date: parse.data.date,
      limit: parse.data.limit ?? 100,
      category: parse.data.category,
      aiClass: parse.data.class,
      minConfidence: parse.data.minConfidence,
    });
  });

  protectedRoutes.get('/api/events/:id/snapshot', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { variant } = req.query as { variant?: string };
    const idNum = parseInt(id, 10);
    if (isNaN(idNum)) {
      return reply.status(400).send({ error: 'ID de evento inválido' });
    }
    const snapVariant = variant === 'box' ? 'box' : 'raw';
    const snap = getEventSnapshot(idNum, snapVariant);
    if (!snap) {
      return reply.status(404).send({ error: 'Captura no encontrada para este evento' });
    }
    reply.header('Content-Type', snap.contentType);
    reply.header('Cache-Control', 'no-cache');
    return reply.send(snap.buffer);
  });

  protectedRoutes.get('/api/events/:id/recording', async (req, reply) => {
    const { id } = req.params as { id: string };
    const idNum = parseInt(id, 10);
    if (isNaN(idNum)) {
      return reply.status(400).send({ error: 'ID de evento inválido' });
    }
    const rec = getEventRecording(idNum);
    return { eventId: idNum, ...rec };
  });

  protectedRoutes.get('/api/timeline', { preHandler: aiEventsRateLimiter }, async (req, reply) => {
    const querySchema = z.object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      sort: z.enum(['asc', 'desc']).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
      dayNight: z.enum(['day', 'night']).optional(),
      search: z.string().max(64).optional(),
      category: z.enum(ALLOWED_AI_CATEGORIES).optional(),
      class: z.enum(ALLOWED_AI_CLASSES).optional(),
      minConfidence: z.coerce.number().min(0).max(1).optional(),
    });
    const rawQuery = req.query as Record<string, any>;
    const normalized = Object.fromEntries(
      Object.entries(rawQuery || {}).filter(([, v]) => v !== '' && v !== undefined)
    );
    const parse = querySchema.safeParse(normalized);
    if (!parse.success) {
      return reply.status(400).send({ error: 'Parámetros de timeline inválidos', details: parse.error.format() });
    }
    return getTimelineEvents({
      page: parse.data.page ?? 1,
      limit: parse.data.limit ?? 20,
      sort: parse.data.sort ?? 'asc',
      date: parse.data.date,
      from: parse.data.from,
      to: parse.data.to,
      dayNight: parse.data.dayNight,
      search: parse.data.search,
      category: parse.data.category,
      aiClass: parse.data.class,
      minConfidence: parse.data.minConfidence,
    });
  });

  // SSE Live Stream for Motion Events
  protectedRoutes.get('/api/events/live', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    const engine = getMotionEngine();
    const initialDayNight = getDayNightState();
    reply.raw.write(`data: ${JSON.stringify({ type: 'init', status: engine.getStatus(), daynight: initialDayNight })}\n\n`);

    const onStart = (event: any) => {
      try { reply.raw.write(`data: ${JSON.stringify({ type: 'motion_start', event })}\n\n`); } catch {}
    };
    const onActive = (data: any) => {
      try { reply.raw.write(`data: ${JSON.stringify({ type: 'motion_active', data })}\n\n`); } catch {}
    };
    const onEnd = (event: any) => {
      try { reply.raw.write(`data: ${JSON.stringify({ type: 'motion_end', event })}\n\n`); } catch {}
    };
    const onDayNightChange = (data: any) => {
      try { reply.raw.write(`data: ${JSON.stringify({ type: 'daynight_change', data })}\n\n`); } catch {}
    };
    const onAiDetection = (event: any) => {
      try { reply.raw.write(`data: ${JSON.stringify({ type: 'ai_detection', event })}\n\n`); } catch {}
    };

    engine.on('motion-start', onStart);
    engine.on('motion-active', onActive);
    engine.on('motion-end', onEnd);
    dayNightEvents.on('change', onDayNightChange);
    aiBridgeEvents.on('detection', onAiDetection);

    const keepalive = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {}
    }, 15000);

    req.raw.on('close', () => {
      clearInterval(keepalive);
      engine.off('motion-start', onStart);
      engine.off('motion-active', onActive);
      engine.off('motion-end', onEnd);
      dayNightEvents.off('change', onDayNightChange);
      aiBridgeEvents.off('detection', onAiDetection);
    });

    return reply;
  });

  // ==========================================
  // RECORDER MODES
  // ==========================================
  protectedRoutes.get('/api/recorder/mode', async () => {
    return getRecorderManager().getStatus();
  });

  protectedRoutes.post('/api/recorder/mode', async (req, reply) => {
    const schema = z.object({
      mode: z.enum(['continuous', 'motion', 'ia', 'paused']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Modo inválido. Valores permitidos: continuous, motion, ia, paused' });
    }
    if (parsed.data.mode === 'ia') {
      const { isAiActive } = await import('./ai-bridge.js');
      const check = isAiActive();
      if (!check.active) {
        return reply.status(409).send({ error: `No se puede activar modo IA: ${check.reason}` });
      }
    }
    const status = await getRecorderManager().setMode(parsed.data.mode);
    return { success: true, status };
  });

  protectedRoutes.get('/api/recorder/ai-mode/status', async () => {
    const { isAiActive } = await import('./ai-bridge.js');
    const st = getRecorderManager().getStatus();
    const ai = isAiActive();
    return {
      requestedMode: st.requestedMode ?? st.mode,
      effectiveMode: st.effectiveMode ?? st.mode,
      fallbackReason: st.fallbackReason ?? null,
      aiActive: ai.active,
      aiReason: ai.reason,
      classes: config.AI_REC_CLASSES.split(',').map((s) => s.trim()).filter(Boolean),
      minConfidence: config.AI_REC_MIN_CONFIDENCE,
      prerollSeconds: config.AI_REC_PREROLL_S,
      postrollSeconds: config.AI_REC_POSTROLL_S,
      maxClipSeconds: config.AI_REC_MAX_CLIP_S,
      fallbackMode: config.AI_MODE_FALLBACK,
    };
  });

  // Recorder Start / Stop
  protectedRoutes.post('/api/recorder/start', async () => {
    return startRecorder();
  });

  protectedRoutes.post('/api/recorder/stop', async () => {
    return stopRecorder();
  });

  // Isolated Quick Manual Recording (independent from continuous/motion)
  protectedRoutes.post('/api/recorder/manual/start', async () => {
    return await getRecorderManager().startManualRecording();
  });

  protectedRoutes.post('/api/recorder/manual/stop', async () => {
    return await getRecorderManager().stopManualRecording();
  });

  protectedRoutes.post('/api/recorder/manual/toggle', async () => {
    return await getRecorderManager().toggleManualRecording();
  });

  // Storage and Retention
  protectedRoutes.get('/api/storage', async () => {
    return getStorageStats();
  });

  protectedRoutes.post('/api/retention/run', async () => {
    return runRetentionCycle();
  });

  // System Configuration (Camera IP, Recordings Directory, Retention)
  protectedRoutes.get('/api/config', async () => {
    return {
      cameraHost: config.CAMERA_HOST,
      cameraPort: config.CAMERA_PORT,
      cameraUser: config.CAMERA_USER,
      recordingsDir: config.RECORDINGS_DIR,
      retentionDays: config.RETENTION_DAYS,
    };
  });

  protectedRoutes.post('/api/config', async (req, reply) => {
    const schema = z.object({
      cameraHost: z.string().min(1),
      cameraPort: z.coerce.number().min(1).max(65535).default(80),
      recordingsDir: z.string().optional(),
      retentionDays: z.coerce.number().min(1).max(365).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Parámetros de configuración inválidos' });
    }
    const { cameraHost, cameraPort, recordingsDir, retentionDays } = parsed.data;
    return await updateCameraConfig(cameraHost, cameraPort, recordingsDir, retentionDays);
  });

  // New Settings API (Fase 1 & 2)
  protectedRoutes.get('/api/settings', async () => {
    return getEffectiveSettingsSnapshot();
  });

  protectedRoutes.put('/api/settings', async (req, reply) => {
    const schema = z.object({
      cameraHost: z.string().min(1).optional(),
      cameraPort: z.coerce.number().int().min(1).max(65535).optional(),
      cameraUser: z.string().min(1).max(64).optional(),
      newCameraPass: z.string().max(128).optional(),
      recordingsDir: z.string().min(1).optional(),
      retentionDays: z.coerce.number().int().min(1).max(365).optional(),
      recordingMode: z.enum(['continuous', 'motion', 'paused']).optional(),
      ui: UiPreferencesSchema.partial().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Parámetros de configuración inválidos',
        details: parsed.error.flatten(),
      });
    }

    const data = parsed.data;
    if (data.cameraHost !== undefined && !isValidCameraHost(data.cameraHost)) {
      return reply.status(400).send({ error: 'IP o hostname de cámara inválido' });
    }

    let storageValidation = undefined;
    if (data.recordingsDir !== undefined) {
      storageValidation = validateRecordingsTarget(data.recordingsDir);
      if (!storageValidation.writable || storageValidation.error) {
        return reply.status(400).send({
          error: storageValidation.error || 'Ruta de grabaciones no permitida o no escribible',
          storage: storageValidation,
        });
      }
    }

    const hostOrPortChanged =
      (data.cameraHost !== undefined && data.cameraHost !== config.CAMERA_HOST) ||
      (data.cameraPort !== undefined && data.cameraPort !== config.CAMERA_PORT) ||
      (data.cameraUser !== undefined && data.cameraUser !== config.CAMERA_USER) ||
      (data.newCameraPass !== undefined && data.newCameraPass.length > 0);

    const patch: Record<string, unknown> = {};
    if (data.cameraHost !== undefined) patch.cameraHost = data.cameraHost.trim();
    if (data.cameraPort !== undefined) patch.cameraPort = data.cameraPort;
    if (data.cameraUser !== undefined) patch.cameraUser = data.cameraUser.trim();
    if (data.newCameraPass !== undefined && data.newCameraPass.length > 0) {
      patch.cameraPass = data.newCameraPass;
    }
    if (data.recordingsDir !== undefined) patch.recordingsDir = data.recordingsDir;
    if (data.retentionDays !== undefined) patch.retentionDays = data.retentionDays;
    if (data.recordingMode !== undefined) patch.recordingMode = data.recordingMode;
    if (data.ui !== undefined) patch.ui = data.ui;

    const { savedAt } = savePersistedSettings(patch as any);

    if (
      data.cameraHost !== undefined ||
      data.cameraPort !== undefined ||
      data.recordingsDir !== undefined ||
      data.retentionDays !== undefined
    ) {
      await updateCameraConfig(
        data.cameraHost ?? config.CAMERA_HOST,
        data.cameraPort ?? config.CAMERA_PORT,
        data.recordingsDir,
        data.retentionDays
      );
    }

    addLog(
      'info',
      `Configuración guardada (host=${config.CAMERA_HOST}:${config.CAMERA_PORT}, dir=${config.RECORDINGS_DIR}, retention=${config.RETENTION_DAYS}d, streamRestart=${hostOrPortChanged})`
    );

    return {
      ok: true,
      savedAt,
      streamRestarted: hostOrPortChanged,
      storage: storageValidation,
      effective: getEffectiveSettingsSnapshot(),
    };
  });

  protectedRoutes.post('/api/settings/test-camera', async (req, reply) => {
    const schema = z.object({
      cameraHost: z.string().min(1).optional(),
      cameraPort: z.coerce.number().int().min(1).max(65535).optional(),
      cameraUser: z.string().optional(),
      newCameraPass: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ ok: false, error: 'Parámetros inválidos' });
    }
    const host = (parsed.data.cameraHost || config.CAMERA_HOST).trim();
    const port = parsed.data.cameraPort || config.CAMERA_PORT;
    if (!isValidCameraHost(host)) {
      return reply.status(400).send({ ok: false, error: 'IP o hostname inválido' });
    }
    const user = parsed.data.cameraUser || config.CAMERA_USER;
    const pass =
      parsed.data.newCameraPass && parsed.data.newCameraPass.length > 0
        ? parsed.data.newCameraPass
        : config.CAMERA_PASS;

    const url = `http://${host}:${port}/snapshot.jpg`;
    const auth = Buffer.from(`${user}:${pass}`).toString('base64');
    const started = Date.now();
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(5000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
      }
      const buf = await res.arrayBuffer();
      return { ok: true, status: res.status, latencyMs, bytes: buf.byteLength };
    } catch (err: any) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err?.message || 'Error de conexión',
      };
    }
  });

  protectedRoutes.post('/api/settings/test-storage', async (req, reply) => {
    const schema = z.object({
      recordingsDir: z.string().min(1).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ valid: false, error: 'Parámetros inválidos' });
    }
    const target = parsed.data.recordingsDir || config.RECORDINGS_DIR;
    return validateRecordingsTarget(target);
  });

  protectedRoutes.get('/api/presets', async () => {
    return { presets: getPresetsList() };
  });

  protectedRoutes.put('/api/presets', async (req, reply) => {
    const schema = z.object({
      presets: z
        .array(
          z.object({
            number: z.coerce.number().int().min(1).max(255),
            name: z.string().trim().min(1).max(40),
            emoji: z.string().trim().max(8).optional(),
          })
        )
        .max(32),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Formato de presets inválido' });
    }
    const saved = replacePresetsList(parsed.data.presets);
    addLog('info', `Presets PTZ actualizados (${saved.length} elementos)`);
    return { ok: true, presets: saved };
  });

  // Logs
  protectedRoutes.get('/api/logs', async (req) => {
    const { limit } = req.query as { limit?: string };
    const max = limit ? parseInt(limit, 10) : 50;
    return getLogs(isNaN(max) ? 50 : max);
  });

  // ==========================================
  // STATISTICS & ANALYTICS (v1.4.0)
  // ==========================================
  const statsBaseQuerySchema = z.object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    camera: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    category: z.enum(ALLOWED_AI_CATEGORIES).optional(),
    class: z.enum(ALLOWED_AI_CLASSES).optional(),
    minConfidence: z.coerce.number().min(0).max(1).optional(),
    dayNight: z.enum(ALLOWED_DAY_NIGHT).optional(),
  });

  function parseStatsFilter(raw: Record<string, any>) {
    const normalized = Object.fromEntries(
      Object.entries(raw || {}).filter(([, v]) => v !== '' && v !== undefined)
    );
    const parsed = statsBaseQuerySchema.safeParse(normalized);
    if (!parsed.success) {
      return { ok: false as const, error: 'Parámetros de estadísticas inválidos', details: parsed.error.format() };
    }

    const { from, to, camera, category, class: className, minConfidence, dayNight } = parsed.data;
    if ((from && !to) || (!from && to)) {
      return { ok: false as const, error: 'Debes indicar tanto "from" como "to" en formato ISO UTC.' };
    }
    const resolved = resolveRangeDefaults(from, to);
    if (!Number.isFinite(resolved.fromMs) || !Number.isFinite(resolved.toMs) || resolved.toMs <= resolved.fromMs) {
      return { ok: false as const, error: 'El rango de fechas es inválido (to debe ser posterior a from).' };
    }
    const maxMs = config.STATS_MAX_RANGE_DAYS * 86400_000;
    if (resolved.toMs - resolved.fromMs > maxMs) {
      return {
        ok: false as const,
        error: `El rango máximo permitido es de ${config.STATS_MAX_RANGE_DAYS} días.`,
      };
    }

    const filter: StatsFilter = {
      fromUtc: resolved.fromUtc,
      toUtc: resolved.toUtc,
      camera,
      category,
      className,
      minConfidence: minConfidence ?? 0,
      dayNight,
    };
    return { ok: true as const, filter };
  }

  protectedRoutes.get('/api/stats/meta', { preHandler: statsReadRateLimiter }, async () => {
    return getStatsMeta();
  });

  protectedRoutes.get('/api/stats/summary', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const check = parseStatsFilter(req.query as Record<string, any>);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    return queryStatsSummary(check.filter);
  });

  protectedRoutes.get('/api/stats/timeseries', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const raw = req.query as Record<string, any>;
    const check = parseStatsFilter(raw);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    const extraSchema = z.object({
      bucket: z.enum(['hour', 'day', 'week', 'month']).default('day'),
      compare: z.enum(['previous', 'none']).default('previous'),
      movingAvg: z.coerce.number().int().min(0).max(30).default(0),
    });
    const extra = extraSchema.safeParse({
      bucket: raw?.bucket || 'day',
      compare: raw?.compare || 'previous',
      movingAvg: raw?.movingAvg ?? 0,
    });
    if (!extra.success) {
      return reply.status(400).send({ error: 'Parámetros de serie temporal inválidos', details: extra.error.format() });
    }
    const spanHours = (Date.parse(check.filter.toUtc) - Date.parse(check.filter.fromUtc)) / 3600_000;
    if (extra.data.bucket === 'hour' && spanHours > 24 * 45) {
      return reply.status(400).send({ error: 'La resolución por hora permite hasta 45 días por consulta.' });
    }
    return queryStatsTimeseries(
      check.filter,
      extra.data.bucket as StatsBucket,
      extra.data.compare === 'previous',
      extra.data.movingAvg
    );
  });

  protectedRoutes.get('/api/stats/heatmap', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const check = parseStatsFilter(req.query as Record<string, any>);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    return queryStatsHeatmap(check.filter);
  });

  protectedRoutes.get('/api/stats/breakdown', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const check = parseStatsFilter(req.query as Record<string, any>);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    return queryStatsBreakdown(check.filter);
  });

  protectedRoutes.get('/api/stats/quality', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const check = parseStatsFilter(req.query as Record<string, any>);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    const aiStatus = await getAiStatus().catch(() => null);
    return queryStatsQuality(
      check.filter,
      aiStatus ? { online: aiStatus.online, enabled: aiStatus.enabled, sampleFps: aiStatus.sampleFps } : null
    );
  });

  protectedRoutes.get('/api/stats/export.csv', { preHandler: statsReadRateLimiter }, async (req, reply) => {
    const raw = req.query as Record<string, any>;
    const check = parseStatsFilter(raw);
    if (!check.ok) {
      return reply.status(400).send({ error: check.error, details: check.details });
    }
    const limitSchema = z.coerce.number().int().min(1).max(config.STATS_MAX_EXPORT_ROWS).default(config.STATS_MAX_EXPORT_ROWS);
    const parsedLimit = limitSchema.safeParse(raw?.limit ?? config.STATS_MAX_EXPORT_ROWS);
    const rows = queryStatsCsvRows(check.filter, parsedLimit.success ? parsedLimit.data : config.STATS_MAX_EXPORT_ROWS);

    const headers = [
      'visit_id',
      'camera_id',
      'category',
      'class_name',
      'start_time_utc',
      'end_time_utc',
      'local_date',
      'local_hour',
      'duration_s',
      'active_duration_s',
      'event_count',
      'max_confidence',
      'avg_confidence',
      'day_night',
      'suppressed_static_sum',
    ];
    const escapeCsv = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csvLines = [headers.join(',')];
    for (const r of rows) {
      csvLines.push(headers.map((h) => escapeCsv(r[h])).join(','));
    }
    const filename = `nvr_stats_${check.filter.fromUtc.slice(0, 10)}_${check.filter.toUtc.slice(0, 10)}.csv`;
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    return reply.send('\uFEFF' + csvLines.join('\n'));
  });

  protectedRoutes.delete('/api/stats', { preHandler: statsWriteRateLimiter }, async (req, reply) => {
    const bodySchema = z.object({
      confirm: z.literal('DELETE_STATS'),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Confirmación requerida: envía { "confirm": "DELETE_STATS" }.',
      });
    }
    const result = deleteAllStats();
    addLog('warn', 'Estadísticas agregadas borradas manualmente por el administrador.');
    return result;
  });
});

// ==========================================
// 3. FRONTEND STATIC SERVING (PRODUCTION)
// ==========================================

let frontendDist = path.resolve(__dirname, '../../frontend/dist/frontend/browser');
if (!fs.existsSync(frontendDist)) {
  frontendDist = path.resolve(__dirname, '../../frontend/dist/frontend');
}

if (fs.existsSync(frontendDist)) {
  await fastify.register(fastifyStatic, {
    root: frontendDist,
    prefix: '/',
    cacheControl: false,
    setHeaders: (res, pathName) => {
      if (pathName.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });

  fastify.setNotFoundHandler((req, reply) => {
    if (req.raw.url && req.raw.url.startsWith('/api')) {
      reply.status(404).send({ error: 'API route not found' });
    } else {
      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      reply.header('Pragma', 'no-cache');
      reply.header('Expires', '0');
      reply.sendFile('index.html');
    }
  });
} else {
  fastify.get('/', async () => {
    return {
      message: 'C2L-Y-A NVR API is running',
      frontend: 'Frontend build not found in dist. Run npm run build in web/frontend.',
      docs: '/api/health',
    };
  });
}

// ==========================================
// 4. START SERVER
// ==========================================

export async function startServer() {
  setKnownDayNightState(getDayNightState().state);
  dayNightEvents.on('change', (data: any) => {
    if (data?.state) setKnownDayNightState(data.state);
  });
  closeOrphanedEvents();
  initStatsEngine({
    probeCoverage: async () => {
      const [health, ai] = await Promise.all([
        checkSystemHealth(),
        getAiStatus().catch(() => null),
      ]);
      return {
        cameraOnline: health.camera.online,
        recorderActive: health.recorder.active,
        aiEnabled: config.AI_ENABLED,
        aiOnline: Boolean(ai?.online),
        aiFps: ai?.live?.realFps && ai.live.realFps > 0 ? ai.live.realFps : undefined,
      };
    },
  });
  initRecordingsWatcher();
  initRetentionScheduler();
  startMotionEngine();
  initAiBridge();
  startDayNightPoller();
  initRecorderManager();

  try {
    await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
    addLog('info', `NVR Backend listening on http://0.0.0.0:${config.PORT}`);
    console.log(`\n======================================================`);
    console.log(`🚀 C2L NVR Backend Server started on http://0.0.0.0:${config.PORT}`);
    console.log(`📡 go2rtc WebRTC/MSE available on ${config.GO2RTC_URL}`);
    console.log(`======================================================\n`);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

// If invoked directly
if (process.argv[1] && process.argv[1].endsWith('server.ts') || process.argv[1]?.endsWith('server.js')) {
  startServer();
}
