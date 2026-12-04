import { EventEmitter } from 'events';
import { config } from './config.js';
import { addLog } from './logger.js';
import { getMotionEngine } from './motion.js';
import { getLiveSnapshotBuffer } from './system.js';
import { getDayNightState } from './daynight.js';
import { getEventById, MotionEvent, updateEventAiMetadata } from './events.js';

export interface AiDetection {
  camera_id: string;
  class_name: string;
  category: 'persona' | 'animal' | 'vehiculo';
  confidence: number;
  bbox: number[];
  bbox_norm?: number[];
  area_ratio?: number;
  timestamp: string;
}

export interface AiAnalyzeResponse {
  status: 'ok' | 'dropped_stale';
  camera_id: string;
  event_id: number | null;
  day_night: string;
  inference_ms: number;
  detections: AiDetection[];
  best: AiDetection | null;
  annotated_jpeg_b64?: string | null;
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

      const form = new FormData();
      form.append('image', new Blob([new Uint8Array(snap.buffer)], { type: 'image/jpeg' }), 'frame.jpg');
      form.append('event_id', String(eventId));
      form.append('camera_id', config.AI_CAMERA_ID);
      form.append('day_night', dayNight);

      const res = await fetch(`${config.AI_ENGINE_URL.replace(/\/$/, '')}/v1/analyze`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.AI_ENGINE_TOKEN}`,
        },
        body: form,
        signal: AbortSignal.timeout(2500),
      });

      this.lastCheckAt = new Date().toISOString();
      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        this.lastOnline = false;
        this.lastError = `HTTP ${res.status}: ${text.slice(0, 120)}`;
        this.warnRateLimited(`ai-engine respondió error (${this.lastError})`);
        return;
      }

      const data = (await res.json()) as AiAnalyzeResponse;
      this.lastOnline = true;
      this.lastError = null;

      if (data.status !== 'ok' || !Array.isArray(data.detections) || data.detections.length === 0) {
        return;
      }

      const best = pickBestDetection(data.detections);
      if (!best) return;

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

  async getStatus(): Promise<{
    enabled: boolean;
    online: boolean;
    sampleFps: number;
    postrollSeconds: number;
    classCooldownSeconds: number;
    activeEventId: number | null;
    lastCheckAt: string | null;
    lastError: string | null;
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
      engine: engineHealth,
    };
  }
}

const aiBridge = new AiEngineBridge();

export function initAiBridge(): void {
  aiBridge.init();
}

export async function getAiStatus() {
  return aiBridge.getStatus();
}
