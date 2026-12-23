import { EventEmitter } from 'events';
import { spawn, ChildProcess } from 'child_process';
import { config } from './config.js';
import { addLog } from './logger.js';
import { getMotionEngine } from './motion.js';
import { getLiveSnapshotBuffer } from './system.js';
import { getDayNightState } from './daynight.js';
import {
  getEventById,
  MotionEvent,
  recordEventSuppressedStatic,
  updateEventAiMetadata,
} from './events.js';

export interface AiDetection {
  camera_id: string;
  class_name: string;
  category: 'persona' | 'animal' | 'vehiculo';
  confidence: number;
  bbox: number[];
  bbox_norm?: number[];
  area_ratio?: number;
  static?: boolean;
  timestamp: string;
}

export interface AiAnalyzeResponse {
  status: 'ok' | 'dropped_stale';
  camera_id: string;
  event_id: number | null;
  day_night: string;
  inference_ms: number;
  image_w?: number;
  image_h?: number;
  detections: AiDetection[];
  best: AiDetection | null;
  annotated_jpeg_b64?: string | null;
  suppressed_static_count?: number;
}

export interface LiveAiDetection {
  class: string;
  category: 'persona' | 'animal' | 'vehiculo';
  confidence: number;
  bbox_norm: [number, number, number, number];
  static: boolean;
}

export type LiveOverlayState = 'idle' | 'live_loading' | 'live_active' | 'ai_unavailable';

export interface LiveAiFrameMessage {
  type: 'live_ai_frame';
  status: LiveOverlayState;
  camera_id: string;
  frame_ts: number;
  inference_ms: number;
  image_w: number;
  image_h: number;
  target_fps: number;
  effective_fps: number;
  real_fps: number;
  pipeline_age_ms?: number;
  suppressed_static_count: number;
  detections: LiveAiDetection[];
}

export interface LiveAiStatusMessage {
  type: 'live_ai_status';
  status: LiveOverlayState;
  viewerId?: string;
  viewerCount: number;
  target_fps: number;
  effective_fps: number;
  real_fps: number;
  lastError: string | null;
  config: {
    defaultDelayMs: number;
    boxTtlMs: number;
    idleTimeoutS: number;
    targetFps: number;
  };
}

const VALID_CATEGORIES = new Set(['persona', 'animal', 'vehiculo']);
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

/**
 * Validate and normalize a live detection payload before publishing to browsers.
 * Rejects malformed dimensions or out-of-range bounding boxes cleanly.
 */
export function sanitizeLiveAiFrameMessage(raw: any): LiveAiFrameMessage | null {
  if (!raw || raw.type !== 'live_ai_frame') return null;
  if (typeof raw.camera_id !== 'string' || !raw.camera_id) return null;
  if (!Number.isFinite(raw.frame_ts) || raw.frame_ts <= 0) return null;
  if (!Number.isFinite(raw.inference_ms) || raw.inference_ms < 0) return null;
  if (!Number.isFinite(raw.image_w) || raw.image_w <= 0 || !Number.isFinite(raw.image_h) || raw.image_h <= 0) {
    return null;
  }
  if (!Array.isArray(raw.detections)) return null;

  const detections: LiveAiDetection[] = [];
  for (const det of raw.detections) {
    if (!det || typeof det !== 'object') continue;
    const cls = typeof det.class === 'string' ? det.class : typeof det.class_name === 'string' ? det.class_name : '';
    if (!cls || !VALID_CATEGORIES.has(det.category)) continue;
    const conf = Number(det.confidence);
    if (!Number.isFinite(conf) || conf < 0 || conf > 1) continue;
    if (!Array.isArray(det.bbox_norm) || det.bbox_norm.length !== 4) continue;
    const [rawX1, rawY1, rawX2, rawY2] = det.bbox_norm.map(Number);
    if (![rawX1, rawY1, rawX2, rawY2].every(Number.isFinite)) continue;
    const x1 = Math.max(0, Math.min(1, rawX1));
    const y1 = Math.max(0, Math.min(1, rawY1));
    const x2 = Math.max(0, Math.min(1, rawX2));
    const y2 = Math.max(0, Math.min(1, rawY2));
    if (x2 <= x1 || y2 <= y1) continue;
    detections.push({
      class: cls,
      category: det.category,
      confidence: Number(conf.toFixed(4)),
      bbox_norm: [Number(x1.toFixed(4)), Number(y1.toFixed(4)), Number(x2.toFixed(4)), Number(y2.toFixed(4))],
      static: Boolean(det.static),
    });
  }

  return {
    type: 'live_ai_frame',
    status: raw.status === 'live_active' ? 'live_active' : 'ai_unavailable',
    camera_id: raw.camera_id,
    frame_ts: raw.frame_ts,
    inference_ms: Number(raw.inference_ms),
    image_w: Math.round(raw.image_w),
    image_h: Math.round(raw.image_h),
    target_fps: Number(raw.target_fps) || config.AI_LIVE_FPS,
    effective_fps: Number(raw.effective_fps) || config.AI_LIVE_FPS,
    real_fps: Number(raw.real_fps) || 0,
    ...(Number.isFinite(raw.pipeline_age_ms) && raw.pipeline_age_ms >= 0
      ? { pipeline_age_ms: Math.round(Number(raw.pipeline_age_ms)) }
      : {}),
    suppressed_static_count: Math.max(0, Number(raw.suppressed_static_count) || 0),
    detections,
  };
}

/**
 * Tracks active overlay viewers by ID + heartbeat timestamp and triggers
 * onActivate (0 -> 1 viewer) / onDeactivate (>=1 -> 0 viewers) transitions.
 */
export class LiveViewerRegistry {
  private viewers = new Map<string, number>();

  constructor(
    private readonly onActivate: () => void,
    private readonly onDeactivate: () => void
  ) {}

  register(viewerId: string, nowMs: number = Date.now()): number {
    const wasEmpty = this.viewers.size === 0;
    this.viewers.set(viewerId, nowMs);
    if (wasEmpty && this.viewers.size > 0) {
      this.onActivate();
    }
    return this.viewers.size;
  }

  heartbeat(viewerId: string, nowMs: number = Date.now()): number {
    return this.register(viewerId, nowMs);
  }

  unregister(viewerId: string): number {
    if (!this.viewers.has(viewerId)) return this.viewers.size;
    this.viewers.delete(viewerId);
    if (this.viewers.size === 0) {
      this.onDeactivate();
    }
    return this.viewers.size;
  }

  sweepExpired(timeoutMs: number, nowMs: number = Date.now()): number {
    if (this.viewers.size === 0) return 0;
    let evicted = 0;
    for (const [id, lastSeen] of this.viewers.entries()) {
      if (nowMs - lastSeen > timeoutMs) {
        this.viewers.delete(id);
        evicted++;
      }
    }
    if (evicted > 0 && this.viewers.size === 0) {
      this.onDeactivate();
    }
    return evicted;
  }

  count(): number {
    return this.viewers.size;
  }

  clear(): void {
    const hadViewers = this.viewers.size > 0;
    this.viewers.clear();
    if (hadViewers) {
      this.onDeactivate();
    }
  }
}

/**
 * Step down target FPS cleanly when inference exceeds frame budget, or recover smoothly when fast.
 */
export function computeAdaptiveFps(
  currentFps: number,
  maxTargetFps: number,
  consecutiveSlow: number,
  consecutiveFast: number
): { nextFps: number; changed: boolean } {
  const ladder = [1, 2, Math.max(2, Math.min(4, maxTargetFps)), maxTargetFps]
    .filter((v, i, a) => v >= 1 && a.indexOf(v) === i)
    .sort((a, b) => a - b);

  const idx = ladder.findIndex((v) => v >= currentFps);
  const currIdx = idx === -1 ? ladder.length - 1 : idx;

  if (consecutiveSlow >= 4 && currIdx > 0) {
    return { nextFps: ladder[currIdx - 1], changed: true };
  }
  if (consecutiveFast >= 8 && currIdx < ladder.length - 1) {
    return { nextFps: ladder[currIdx + 1], changed: true };
  }
  return { nextFps: ladder[currIdx], changed: false };
}

export const AI_CATEGORY_PRIORITY: Record<string, number> = {
  persona: 3,
  animal: 2,
  vehiculo: 1,
};

export const aiBridgeEvents = new EventEmitter();

/**
 * Select the most operationally relevant detection for an event:
 * priority (persona > animal > vehiculo), then highest confidence.
 */
export function pickBestDetection(detections: AiDetection[]): AiDetection | null {
  if (!Array.isArray(detections) || detections.length === 0) return null;
  return [...detections].sort((a, b) => {
    const prioDiff = (AI_CATEGORY_PRIORITY[b.category] || 0) - (AI_CATEGORY_PRIORITY[a.category] || 0);
    if (prioDiff !== 0) return prioDiff;
    return (b.confidence || 0) - (a.confidence || 0);
  })[0];
}

/**
 * Simple class-level cooldown consolidation to avoid repeated DB/SSE churn for the same object class,
 * while always allowing immediate upgrades to a higher-priority category (e.g. vehiculo -> persona).
 */
export function shouldUpdateWithCooldown(
  incoming: AiDetection,
  currentBest: { category?: string | null; class_name?: string | null; confidence?: number | null } | null,
  cooldownMap: Map<string, number>,
  nowMs: number,
  cooldownMs: number
): boolean {
  const incomingPrio = AI_CATEGORY_PRIORITY[incoming.category] || 0;
  const currentPrio = currentBest?.category ? (AI_CATEGORY_PRIORITY[currentBest.category] || 0) : 0;

  if (!currentBest || !currentBest.category) {
    cooldownMap.set(incoming.class_name, nowMs);
    return true;
  }

  // Always upgrade immediately if a higher-priority category appears (e.g. persona enters frame with parked car)
  if (incomingPrio > currentPrio) {
    cooldownMap.set(incoming.class_name, nowMs);
    return true;
  }

  // Never downgrade a higher-priority event (e.g. persona) back to a lower-priority object (e.g. parked car)
  if (incomingPrio < currentPrio) {
    return false;
  }

  const lastAt = cooldownMap.get(incoming.class_name);
  const currentConf = currentBest.confidence ?? 0;

  if (lastAt !== undefined && nowMs - lastAt < cooldownMs) {
    // Allow update during cooldown only if confidence improved meaningfully (> +5%)
    if (incoming.confidence <= currentConf + 0.05) {
      return false;
    }
  }

  cooldownMap.set(incoming.class_name, nowMs);
  return true;
}

class AiEngineBridge {
  private initialized = false;
  private samplingTimer: NodeJS.Timeout | null = null;
  private postrollStopTimer: NodeJS.Timeout | null = null;
  private activeEventId: number | null = null;
  private inFlight = false;
  private lastWarnAt = 0;
  private classCooldowns = new Map<string, number>();
  private lastError: string | null = null;
  private lastOnline = false;
  private lastCheckAt: string | null = null;

  // On-demand live overlay state (0 extra CPU when viewerCount === 0)
  private viewerRegistry = new LiveViewerRegistry(
    () => this.startLiveMode(),
    () => this.stopLiveMode()
  );
  private liveState: LiveOverlayState = 'idle';
  private liveFfmpeg: ChildProcess | null = null;
  private liveRestartTimer: NodeJS.Timeout | null = null;
  private liveSampleTimer: NodeJS.Timeout | null = null;
  private liveWatchdogTimer: NodeJS.Timeout | null = null;
  private liveWarmupTimer: NodeJS.Timeout | null = null;
  private liveFirstRtspFrame = false;
  private liveReconnectAttempts = 0;
  private liveStreamActive = false;
  private liveJpegBuffer: Buffer = Buffer.alloc(0);
  private latestLiveFrame: { buffer: Buffer; frameTs: number } | null = null;
  private lastSentLiveFrameTs = 0;
  private liveInFlight = false;
  private liveEffectiveFps = config.AI_LIVE_FPS;
  private liveConsecutiveSlow = 0;
  private liveConsecutiveFast = 0;
  private liveConsecutiveErrors = 0;
  private liveRecentCompletedAt: number[] = [];
  private liveLastErrorAt = 0;

  init(): void {
    if (this.initialized) return;
    this.initialized = true;

    if (!config.AI_ENABLED) {
      addLog('info', 'Analítica IA desactivada (AI_ENABLED=false)');
      return;
    }

    const motion = getMotionEngine();
    motion.on('motion-start', (event: MotionEvent) => {
      if (event && typeof event.id === 'number') {
        this.onMotionStart(event.id);
      }
    });

    motion.on('motion-end', (event: MotionEvent | null) => {
      this.onMotionEnd(event?.id ?? null);
    });

    addLog('info', `Puente AI conectado a eventos de movimiento (FPS: ${config.AI_SAMPLE_FPS}, Post-roll: ${config.AI_POSTROLL_S}s)`);
  }

  private async postAnalyzeFrame(params: {
    jpegBuffer: Buffer;
    cameraId: string;
    dayNight: string;
    eventId?: number;
    annotate?: boolean;
    includeStatic?: boolean;
    timeoutMs?: number;
  }): Promise<AiAnalyzeResponse> {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(params.jpegBuffer)], { type: 'image/jpeg' }), 'frame.jpg');
    if (params.eventId !== undefined) {
      form.append('event_id', String(params.eventId));
    }
    form.append('camera_id', params.cameraId);
    form.append('day_night', params.dayNight);
    form.append('annotate', params.annotate === false ? 'false' : 'true');
    form.append('include_static', params.includeStatic ? 'true' : 'false');

    const res = await fetch(`${config.AI_ENGINE_URL.replace(/\/$/, '')}/v1/analyze`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.AI_ENGINE_TOKEN}`,
      },
      body: form,
      signal: AbortSignal.timeout(params.timeoutMs ?? 2500),
    });

    this.lastCheckAt = new Date().toISOString();
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      const errMsg = `HTTP ${res.status}: ${text.slice(0, 120)}`;
      this.lastOnline = false;
      this.lastError = errMsg;
      throw new Error(errMsg);
    }

    const data = (await res.json()) as AiAnalyzeResponse;
    this.lastOnline = true;
    this.lastError = null;
    return data;
  }

  private onMotionStart(eventId: number): void {
    if (!config.AI_ENABLED) return;

    if (this.postrollStopTimer) {
      clearTimeout(this.postrollStopTimer);
      this.postrollStopTimer = null;
    }

    this.activeEventId = eventId;
    this.startSamplingLoop();
    void this.sampleOnce(eventId);
  }

  private onMotionEnd(_eventId: number | null): void {
    if (!config.AI_ENABLED) return;
    if (this.activeEventId === null) return;

    const postrollMs = Math.max(0, Math.round(config.AI_POSTROLL_S * 1000));
    if (this.postrollStopTimer) {
      clearTimeout(this.postrollStopTimer);
    }

    if (postrollMs === 0) {
      this.stopSamplingLoop();
      return;
    }

    this.postrollStopTimer = setTimeout(() => {
      this.postrollStopTimer = null;
      this.stopSamplingLoop();
    }, postrollMs);
  }

  private startSamplingLoop(): void {
    if (this.samplingTimer) return;
    const intervalMs = Math.max(250, Math.round(1000 / Math.max(0.25, config.AI_SAMPLE_FPS)));
    this.samplingTimer = setInterval(() => {
      if (this.activeEventId !== null) {
        void this.sampleOnce(this.activeEventId);
      }
    }, intervalMs);
  }

  private stopSamplingLoop(): void {
    if (this.samplingTimer) {
      clearInterval(this.samplingTimer);
      this.samplingTimer = null;
    }
    this.activeEventId = null;
  }

  private warnRateLimited(msg: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt > 60_000) {
      this.lastWarnAt = now;
      addLog('warn', msg);
    }
  }

  private async sampleOnce(eventId: number): Promise<void> {
    if (!config.AI_ENABLED || this.inFlight) return;
    if (!config.AI_ENGINE_TOKEN) {
      this.lastError = 'AI_ENGINE_TOKEN no configurado';
      return;
    }

    this.inFlight = true;
    try {
      const snap = await getLiveSnapshotBuffer();
      const dayNight = getDayNightState().state;
      const data = await this.postAnalyzeFrame({
        jpegBuffer: snap.buffer,
        cameraId: config.AI_CAMERA_ID,
        dayNight,
        eventId,
        annotate: true,
        includeStatic: false,
        timeoutMs: 2500,
      });

      const suppressedCount = Math.max(0, Math.round(Number(data.suppressed_static_count) || 0));
      if (data.status !== 'ok') {
        return;
      }

      if (!Array.isArray(data.detections) || data.detections.length === 0) {
        if (suppressedCount > 0) {
          recordEventSuppressedStatic(eventId, suppressedCount, dayNight, config.AI_CAMERA_ID);
        }
        return;
      }

      const best = pickBestDetection(data.detections);
      if (!best) {
        if (suppressedCount > 0) {
          recordEventSuppressedStatic(eventId, suppressedCount, dayNight, config.AI_CAMERA_ID);
        }
        return;
      }

      const existing = getEventById(eventId);
      if (!existing) return;

      const currentBest = existing.ai_category
        ? {
            category: existing.ai_category,
            class_name: existing.ai_class,
            confidence: existing.ai_confidence,
          }
        : null;

      const cooldownMs = Math.max(0, config.AI_CLASS_COOLDOWN_S * 1000);
      const nowMs = Date.now();
      if (!shouldUpdateWithCooldown(best, currentBest, this.classCooldowns, nowMs, cooldownMs)) {
        if (suppressedCount > 0) {
          recordEventSuppressedStatic(eventId, suppressedCount, dayNight, config.AI_CAMERA_ID);
        }
        return;
      }

      const annotatedBuf = data.annotated_jpeg_b64
        ? Buffer.from(data.annotated_jpeg_b64, 'base64')
        : undefined;

      const updated = updateEventAiMetadata(eventId, {
        aiClass: best.class_name,
        aiCategory: best.category,
        aiConfidence: best.confidence,
        aiBbox: best.bbox,
        aiDetections: data.detections.slice(0, 10),
        rawSnapshotBuf: snap.buffer,
        annotatedSnapshotBuf: annotatedBuf,
        cameraId: config.AI_CAMERA_ID,
        dayNight,
        suppressedStaticDelta: suppressedCount,
      });

      if (updated) {
        aiBridgeEvents.emit('detection', updated);
      }
    } catch (err: any) {
      this.lastCheckAt = new Date().toISOString();
      this.lastOnline = false;
      this.lastError = err?.message || 'Error conectando con ai-engine';
      this.warnRateLimited(`ai-engine no disponible (NVR sigue operativo): ${this.lastError}`);
    } finally {
      this.inFlight = false;
    }
  }

  // =========================================================================
  // On-demand Live Video AI Overlay
  // =========================================================================

  registerLiveViewer(viewerId: string): LiveAiStatusMessage {
    this.viewerRegistry.register(viewerId);
    return this.getLiveStatusMessage(viewerId);
  }

  heartbeatLiveViewer(viewerId: string): LiveAiStatusMessage {
    this.viewerRegistry.heartbeat(viewerId);
    return this.getLiveStatusMessage(viewerId);
  }

  unregisterLiveViewer(viewerId: string): LiveAiStatusMessage {
    this.viewerRegistry.unregister(viewerId);
    return this.getLiveStatusMessage();
  }

  stopAllLiveViewers(): void {
    this.viewerRegistry.clear();
  }

  private getRealLiveFps(nowMs: number = Date.now()): number {
    this.liveRecentCompletedAt = this.liveRecentCompletedAt.filter((ts) => nowMs - ts <= 3000);
    if (this.liveRecentCompletedAt.length === 0) return 0;
    return Number((this.liveRecentCompletedAt.length / 3).toFixed(1));
  }

  getLiveStatusMessage(viewerId?: string): LiveAiStatusMessage {
    return {
      type: 'live_ai_status',
      status: !config.AI_ENABLED ? 'ai_unavailable' : this.liveState,
      ...(viewerId ? { viewerId } : {}),
      viewerCount: this.viewerRegistry.count(),
      target_fps: config.AI_LIVE_FPS,
      effective_fps: this.liveEffectiveFps,
      real_fps: this.getRealLiveFps(),
      lastError: this.lastError,
      config: {
        defaultDelayMs: config.AI_LIVE_OVERLAY_DELAY_MS,
        boxTtlMs: config.AI_LIVE_BOX_TTL_MS,
        idleTimeoutS: config.AI_LIVE_IDLE_TIMEOUT_S,
        targetFps: config.AI_LIVE_FPS,
      },
    };
  }

  private emitLiveStatus(): void {
    aiBridgeEvents.emit('live-status', this.getLiveStatusMessage());
  }

  private startLiveMode(): void {
    if (!config.AI_ENABLED) {
      this.liveState = 'ai_unavailable';
      this.emitLiveStatus();
      return;
    }
    if (this.liveStreamActive) return;

    this.liveStreamActive = true;
    this.liveReconnectAttempts = 0;
    this.liveEffectiveFps = config.AI_LIVE_FPS;
    this.liveConsecutiveSlow = 0;
    this.liveConsecutiveFast = 0;
    this.liveConsecutiveErrors = 0;
    this.liveRecentCompletedAt = [];
    this.latestLiveFrame = null;
    this.lastSentLiveFrameTs = 0;
    this.liveFirstRtspFrame = false;
    this.liveLastErrorAt = 0;
    this.liveState = 'live_loading';

    addLog('info', `Modo IA en vivo activado (${config.AI_LIVE_FPS} fps bajo demanda, fuente RTSP SD)`);
    this.emitLiveStatus();

    this.spawnLiveFfmpeg();
    this.scheduleLiveSampler();

    if (!this.liveWatchdogTimer) {
      const timeoutMs = config.AI_LIVE_IDLE_TIMEOUT_S * 1000;
      this.liveWatchdogTimer = setInterval(() => {
        this.viewerRegistry.sweepExpired(timeoutMs);
      }, 3000);
    }

    // Bridge initial ~12-15s RTSP IDR wait with ~2 fps /snapshot.jpg polling ONLY until first RTSP frame arrives
    void this.pollWarmupSnapshot();
    this.liveWarmupTimer = setInterval(() => {
      if (this.liveFirstRtspFrame || !this.liveStreamActive) {
        if (this.liveWarmupTimer) {
          clearInterval(this.liveWarmupTimer);
          this.liveWarmupTimer = null;
        }
        return;
      }
      void this.pollWarmupSnapshot();
    }, 500);
  }

  private stopLiveMode(): void {
    if (!this.liveStreamActive && !this.liveFfmpeg) return;
    this.liveStreamActive = false;
    this.liveFirstRtspFrame = false;

    if (this.liveWarmupTimer) {
      clearInterval(this.liveWarmupTimer);
      this.liveWarmupTimer = null;
    }
    if (this.liveRestartTimer) {
      clearTimeout(this.liveRestartTimer);
      this.liveRestartTimer = null;
    }
    if (this.liveSampleTimer) {
      clearInterval(this.liveSampleTimer);
      this.liveSampleTimer = null;
    }
    if (this.liveWatchdogTimer) {
      clearInterval(this.liveWatchdogTimer);
      this.liveWatchdogTimer = null;
    }
    if (this.liveFfmpeg) {
      try {
        this.liveFfmpeg.kill('SIGKILL');
      } catch {}
      this.liveFfmpeg = null;
    }

    this.liveJpegBuffer = Buffer.alloc(0);
    this.latestLiveFrame = null;
    this.liveRecentCompletedAt = [];
    this.liveState = 'idle';
    addLog('info', 'Modo IA en vivo detenido (0 espectadores)');
    this.emitLiveStatus();
  }

  private spawnLiveFfmpeg(): void {
    if (!this.liveStreamActive || this.liveFfmpeg) return;

    const rtspUrl = `${config.GO2RTC_RTSP}/c2l_sd`;
    const args = [
      '-loglevel', 'error',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-an', '-sn', '-dn',
      '-rtsp_transport', 'tcp',
      '-analyzeduration', '200000',
      '-probesize', '131072',
      '-i', rtspUrl,
      '-fps_mode', 'passthrough',
      '-q:v', '6',
      '-flush_packets', '1',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-',
    ];

    try {
      const proc = spawn(config.FFMPEG_PATH, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.liveFfmpeg = proc;
      this.liveJpegBuffer = Buffer.alloc(0);

      proc.stdout?.on('data', (chunk: Buffer) => {
        this.liveReconnectAttempts = 0;
        this.consumeLiveMjpegChunk(chunk);
      });

      proc.stderr?.on('data', () => {
        // Keep RTSP decoder logs non-noisy during normal operation
      });

      proc.on('exit', () => {
        if (this.liveFfmpeg === proc) {
          this.liveFfmpeg = null;
        }
        if (this.liveStreamActive) {
          const delay = Math.min(8000, 1500 * Math.pow(1.5, Math.min(this.liveReconnectAttempts++, 4)));
          this.liveRestartTimer = setTimeout(() => {
            this.liveRestartTimer = null;
            this.spawnLiveFfmpeg();
          }, delay);
        }
      });
    } catch (err: any) {
      this.liveFfmpeg = null;
      this.warnRateLimited(`Error iniciando FFmpeg live AI: ${err?.message || err}`);
    }
  }

  private consumeLiveMjpegChunk(chunk: Buffer): void {
    this.liveJpegBuffer = Buffer.concat([this.liveJpegBuffer, chunk]);
    if (this.liveJpegBuffer.length > 2 * 1024 * 1024) {
      // Prevent unbounded growth on corrupt stream data
      this.liveJpegBuffer = this.liveJpegBuffer.subarray(this.liveJpegBuffer.length - 512 * 1024);
    }

    while (true) {
      const start = this.liveJpegBuffer.indexOf(JPEG_SOI);
      const end = start !== -1 ? this.liveJpegBuffer.indexOf(JPEG_EOI, start + 2) : -1;
      if (start === -1 || end === -1) {
        break;
      }
      const frame = Buffer.from(this.liveJpegBuffer.subarray(start, end + 2));
      this.liveJpegBuffer = this.liveJpegBuffer.subarray(end + 2);
      if (!this.liveFirstRtspFrame) {
        this.liveFirstRtspFrame = true;
        if (this.liveWarmupTimer) {
          clearInterval(this.liveWarmupTimer);
          this.liveWarmupTimer = null;
        }
      }
      this.latestLiveFrame = { buffer: frame, frameTs: Date.now() };
    }
  }

  private scheduleLiveSampler(): void {
    if (this.liveSampleTimer) {
      clearInterval(this.liveSampleTimer);
      this.liveSampleTimer = null;
    }
    if (!this.liveStreamActive) return;

    const intervalMs = Math.max(125, Math.round(1000 / Math.max(0.5, this.liveEffectiveFps)));
    this.liveSampleTimer = setInterval(() => {
      void this.tickLiveSampler();
    }, intervalMs);
  }

  private async pollWarmupSnapshot(): Promise<void> {
    if (!this.liveStreamActive || this.liveFirstRtspFrame || this.latestLiveFrame || this.liveInFlight || this.inFlight) return;
    try {
      const snap = await getLiveSnapshotBuffer();
      if (!this.liveStreamActive || this.liveFirstRtspFrame || this.latestLiveFrame) return;
      await this.analyzeLiveJpeg(snap.buffer, Date.now());
    } catch {
      // Non-fatal: wait calmly for RTSP keyframe lock
    }
  }

  private async tickLiveSampler(): Promise<void> {
    if (!this.liveStreamActive || this.liveInFlight) return;

    // If AI engine previously failed, back off recovery probes to every 2.5s
    if (this.liveState === 'ai_unavailable' && Date.now() - this.liveLastErrorAt < 2500) {
      return;
    }

    const latest = this.latestLiveFrame;
    if (!latest || latest.frameTs === this.lastSentLiveFrameTs) {
      return;
    }
    this.lastSentLiveFrameTs = latest.frameTs;
    await this.analyzeLiveJpeg(latest.buffer, latest.frameTs);
  }

  private async analyzeLiveJpeg(jpegBuffer: Buffer, frameTs: number): Promise<void> {
    if (!this.liveStreamActive || this.liveInFlight || !config.AI_ENGINE_TOKEN) return;

    this.liveInFlight = true;
    const t0 = Date.now();
    try {
      const dayNight = getDayNightState().state;
      const data = await this.postAnalyzeFrame({
        jpegBuffer,
        cameraId: `${config.AI_CAMERA_ID}-live`,
        dayNight,
        annotate: false,
        includeStatic: true,
        timeoutMs: 3000,
      });

      if (!this.liveStreamActive) return;

      this.liveConsecutiveErrors = 0;

      const rttMs = Date.now() - t0;
      const budgetMs = Math.max(320, (1000 / Math.max(1, this.liveEffectiveFps)) * 1.15);
      if (rttMs > budgetMs || data.status === 'dropped_stale') {
        this.liveConsecutiveSlow++;
        this.liveConsecutiveFast = 0;
      } else if (rttMs <= 230) {
        this.liveConsecutiveFast++;
        this.liveConsecutiveSlow = 0;
      } else {
        this.liveConsecutiveSlow = 0;
        this.liveConsecutiveFast = 0;
      }

      const adapted = computeAdaptiveFps(
        this.liveEffectiveFps,
        config.AI_LIVE_FPS,
        this.liveConsecutiveSlow,
        this.liveConsecutiveFast
      );
      if (adapted.changed) {
        this.liveEffectiveFps = adapted.nextFps;
        this.liveConsecutiveSlow = 0;
        this.liveConsecutiveFast = 0;
        addLog('info', `IA en vivo ajustada automáticamente a ${this.liveEffectiveFps} fps (RTT ${rttMs}ms)`);
        this.scheduleLiveSampler();
        this.emitLiveStatus();
      }

      if (data.status === 'dropped_stale') return;

      const nowMs = Date.now();
      this.liveRecentCompletedAt.push(nowMs);
      const prevState = this.liveState;
      this.liveState = 'live_active';
      if (prevState !== 'live_active') {
        this.emitLiveStatus();
      }

      const payload = sanitizeLiveAiFrameMessage({
        type: 'live_ai_frame',
        status: 'live_active',
        camera_id: data.camera_id || config.AI_CAMERA_ID,
        frame_ts: frameTs,
        inference_ms: data.inference_ms,
        image_w: data.image_w || 640,
        image_h: data.image_h || 360,
        target_fps: config.AI_LIVE_FPS,
        effective_fps: this.liveEffectiveFps,
        real_fps: this.getRealLiveFps(nowMs),
        pipeline_age_ms: Math.max(0, nowMs - frameTs),
        suppressed_static_count: data.suppressed_static_count || 0,
        detections: Array.isArray(data.detections)
          ? data.detections.map((d) => ({
              class: d.class_name,
              category: d.category,
              confidence: d.confidence,
              bbox_norm: d.bbox_norm,
              static: Boolean(d.static),
            }))
          : [],
      });

      if (payload) {
        aiBridgeEvents.emit('live-frame', payload);
      }
    } catch (err: any) {
      this.liveConsecutiveErrors++;
      this.lastError = err?.message || 'Error conectando con ai-engine';
      // Tolerate up to 2 transient frame timeouts (e.g. during motion snapshot burst) before flagging unavailable
      if (this.liveConsecutiveErrors < 3) {
        this.liveConsecutiveSlow++;
        return;
      }
      this.liveLastErrorAt = Date.now();
      const prevState = this.liveState;
      this.liveState = 'ai_unavailable';
      this.warnRateLimited(`IA en vivo no disponible (video/grabación siguen activos): ${this.lastError}`);
      if (prevState !== 'ai_unavailable') {
        this.emitLiveStatus();
      }
    } finally {
      this.liveInFlight = false;
    }
  }

  async getStatus(): Promise<{
    enabled: boolean;
    online: boolean;
    sampleFps: number;
    postrollSeconds: number;
    classCooldownSeconds: number;
    activeEventId: number | null;
    lastCheckAt: string | null;
    lastError: string | null;
    live: {
      active: boolean;
      status: LiveOverlayState;
      viewerCount: number;
      targetFps: number;
      effectiveFps: number;
      realFps: number;
      overlayDelayMs: number;
      boxTtlMs: number;
      idleTimeoutSeconds: number;
    };
    engine: Record<string, any> | null;
  }> {
    let engineHealth: Record<string, any> | null = null;
    if (config.AI_ENABLED) {
      try {
        const res = await fetch(`${config.AI_ENGINE_URL.replace(/\/$/, '')}/health`, {
          method: 'GET',
          signal: AbortSignal.timeout(1500),
        });
        this.lastCheckAt = new Date().toISOString();
        if (res.ok) {
          engineHealth = (await res.json()) as Record<string, any>;
          this.lastOnline = true;
          this.lastError = null;
        } else {
          this.lastOnline = false;
          this.lastError = `Health HTTP ${res.status}`;
        }
      } catch (err: any) {
        this.lastCheckAt = new Date().toISOString();
        this.lastOnline = false;
        this.lastError = err?.message || 'Unreachable';
      }
    }

    return {
      enabled: config.AI_ENABLED,
      online: config.AI_ENABLED ? this.lastOnline : false,
      sampleFps: config.AI_SAMPLE_FPS,
      postrollSeconds: config.AI_POSTROLL_S,
      classCooldownSeconds: config.AI_CLASS_COOLDOWN_S,
      activeEventId: this.activeEventId,
      lastCheckAt: this.lastCheckAt,
      lastError: this.lastError,
      live: {
        active: this.liveStreamActive,
        status: this.liveState,
        viewerCount: this.viewerRegistry.count(),
        targetFps: config.AI_LIVE_FPS,
        effectiveFps: this.liveEffectiveFps,
        realFps: this.getRealLiveFps(),
        overlayDelayMs: config.AI_LIVE_OVERLAY_DELAY_MS,
        boxTtlMs: config.AI_LIVE_BOX_TTL_MS,
        idleTimeoutSeconds: config.AI_LIVE_IDLE_TIMEOUT_S,
      },
      engine: engineHealth,
    };
  }
}

const aiBridge = new AiEngineBridge();

export function initAiBridge(): void {
  aiBridge.init();
}

export function stopAiBridge(): void {
  aiBridge.stopAllLiveViewers();
}

export async function getAiStatus() {
  return aiBridge.getStatus();
}

export function registerLiveAiViewer(viewerId: string): LiveAiStatusMessage {
  return aiBridge.registerLiveViewer(viewerId);
}

export function heartbeatLiveAiViewer(viewerId: string): LiveAiStatusMessage {
  return aiBridge.heartbeatLiveViewer(viewerId);
}

export function unregisterLiveAiViewer(viewerId: string): LiveAiStatusMessage {
  return aiBridge.unregisterLiveViewer(viewerId);
}

export function getLiveAiStatusSnapshot(viewerId?: string): LiveAiStatusMessage {
  return aiBridge.getLiveStatusMessage(viewerId);
}

export interface AiActiveCheckResult {
  active: boolean;
  reason: string;
  lastCheckAt: string | null;
}

export function isAiActive(): AiActiveCheckResult {
  if (!config.AI_ENABLED) {
    return { active: false, reason: 'inactiva porque AI_ENABLED=false', lastCheckAt: null };
  }
  const st = aiBridge.getLiveStatusMessage();
  if (st.status === 'ai_unavailable') {
    return {
      active: false,
      reason: 'inactiva porque ai-engine no responde (/health)',
      lastCheckAt: null,
    };
  }
  return { active: true, reason: 'activa', lastCheckAt: new Date().toISOString() };
}

export function filterRelevantAiDetections(
  detections: AiDetection[],
  allowedClasses: Set<string>,
  minConfidence: number
): AiDetection[] {
  return detections.filter((d) => {
    if (d.static) return false;
    if (!allowedClasses.has(d.class_name)) return false;
    if (d.confidence < minConfidence) return false;
    return true;
  });
}
