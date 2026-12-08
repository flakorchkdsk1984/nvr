import type {
  LiveAiDetection,
  LiveAiFrameMessage,
  LiveAiStatusMessage,
} from '../models/nvr.models';

export interface MediaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TrackedOverlayBox {
  id: number;
  class: string;
  category: 'persona' | 'animal' | 'vehiculo';
  confidence: number;
  static: boolean;
  prevBbox: [number, number, number, number];
  targetBbox: [number, number, number, number];
  updatedAtMs: number;
  transitionStartMs: number;
}

/**
 * Palette kept identical to `ai-engine/app/detector.py` (CATEGORY_COLORS_BGR)
 * so event thumbnails and live overlay boxes share visual identity.
 */
export const AI_CATEGORY_COLORS: Record<
  'persona' | 'animal' | 'vehiculo',
  { stroke: string; fill: string; text: string }
> = {
  persona: { stroke: '#10b981', fill: '#10b981', text: '#0f172a' },
  animal: { stroke: '#f59e0b', fill: '#f59e0b', text: '#0f172a' },
  vehiculo: { stroke: '#3b82f6', fill: '#3b82f6', text: '#0f172a' },
};

export const AI_STATIC_BOX_STYLE = {
  stroke: '#94a3b8',
  fill: 'rgba(51, 65, 85, 0.88)',
  text: '#e2e8f0',
};

const VALID_CATEGORIES = new Set(['persona', 'animal', 'vehiculo']);

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function validateLiveAiFramePayload(raw: any): LiveAiFrameMessage | null {
  if (!raw || typeof raw !== 'object' || raw.type !== 'live_ai_frame') return null;
  if (typeof raw.camera_id !== 'string' || !raw.camera_id) return null;
  if (!Number.isFinite(raw.frame_ts) || raw.frame_ts <= 0) return null;
  if (!Number.isFinite(raw.image_w) || raw.image_w <= 0 || !Number.isFinite(raw.image_h) || raw.image_h <= 0) {
    return null;
  }
  if (!Array.isArray(raw.detections)) return null;

  const cleanDets: LiveAiDetection[] = [];
  for (const d of raw.detections) {
    if (!d || typeof d !== 'object') continue;
    if (typeof d.class !== 'string' || !d.class || !VALID_CATEGORIES.has(d.category)) continue;
    const conf = Number(d.confidence);
    if (!Number.isFinite(conf) || conf < 0 || conf > 1) continue;
    if (!Array.isArray(d.bbox_norm) || d.bbox_norm.length !== 4) continue;
    const coords = d.bbox_norm.map(Number);
    if (!coords.every(Number.isFinite)) continue;
    const x1 = clamp01(coords[0]);
    const y1 = clamp01(coords[1]);
    const x2 = clamp01(coords[2]);
    const y2 = clamp01(coords[3]);
    if (x2 <= x1 || y2 <= y1) continue;
    cleanDets.push({
      class: d.class,
      category: d.category,
      confidence: conf,
      bbox_norm: [x1, y1, x2, y2],
      static: Boolean(d.static),
    });
  }

  return {
    type: 'live_ai_frame',
    status: raw.status === 'live_active' ? 'live_active' : 'ai_unavailable',
    camera_id: raw.camera_id,
    frame_ts: raw.frame_ts,
    inference_ms: Number(raw.inference_ms) || 0,
    image_w: Math.round(raw.image_w),
    image_h: Math.round(raw.image_h),
    target_fps: Number(raw.target_fps) || 4,
    effective_fps: Number(raw.effective_fps) || 4,
    real_fps: Number(raw.real_fps) || 0,
    ...(Number.isFinite(raw.pipeline_age_ms) && raw.pipeline_age_ms >= 0
      ? { pipeline_age_ms: Math.round(Number(raw.pipeline_age_ms)) }
      : {}),
    suppressed_static_count: Math.max(0, Number(raw.suppressed_static_count) || 0),
    detections: cleanDets,
  };
}

export function validateLiveAiStatusPayload(raw: any): LiveAiStatusMessage | null {
  if (!raw || typeof raw !== 'object' || raw.type !== 'live_ai_status') return null;
  if (!['idle', 'live_loading', 'live_active', 'ai_unavailable'].includes(raw.status)) return null;
  return raw as LiveAiStatusMessage;
}

/**
 * Computes the rendered image/video rectangle inside its wrapper element,
 * respecting natural aspect ratio and object-fit (`contain` letterbox/pillarbox or `cover`).
 */
export function computeRenderedMediaRect(
  containerW: number,
  containerH: number,
  mediaW: number,
  mediaH: number,
  fitMode: 'contain' | 'cover' = 'contain'
): MediaRect {
  if (containerW <= 0 || containerH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (mediaW <= 0 || mediaH <= 0) {
    return { x: 0, y: 0, width: containerW, height: containerH };
  }
  const scale =
    fitMode === 'cover'
      ? Math.max(containerW / mediaW, containerH / mediaH)
      : Math.min(containerW / mediaW, containerH / mediaH);
  const width = mediaW * scale;
  const height = mediaH * scale;
  return {
    x: (containerW - width) / 2,
    y: (containerH - height) / 2,
    width,
    height,
  };
}

/**
 * Converts a normalized [x1, y1, x2, y2] bbox in 0..1 into pixel coordinates inside mediaRect.
 */
export function normBboxToCanvasRect(
  bboxNorm: [number, number, number, number],
  mediaRect: MediaRect
): PixelRect {
  const x1 = mediaRect.x + clamp01(bboxNorm[0]) * mediaRect.width;
  const y1 = mediaRect.y + clamp01(bboxNorm[1]) * mediaRect.height;
  const x2 = mediaRect.x + clamp01(bboxNorm[2]) * mediaRect.width;
  const y2 = mediaRect.y + clamp01(bboxNorm[3]) * mediaRect.height;
  return {
    x: x1,
    y: y1,
    w: Math.max(0, x2 - x1),
    h: Math.max(0, y2 - y1),
  };
}

/**
 * Computes a label pill rectangle guaranteed never to overlap the camera's native
 * top OSD band (`0..osdSafeNormY`, ~11% of video height).
 */
export function computeSafeLabelPosition(
  box: PixelRect,
  mediaRect: MediaRect,
  labelW: number,
  labelH: number,
  osdSafeNormY: number = 0.11
): { x: number; y: number; w: number; h: number } {
  const osdBottomY = mediaRect.y + mediaRect.height * osdSafeNormY;
  const maxX = Math.max(mediaRect.x, mediaRect.x + mediaRect.width - labelW - 2);
  const x = Math.max(mediaRect.x, Math.min(maxX, box.x));

  const preferredAboveY = box.y - labelH - 2;
  if (preferredAboveY >= osdBottomY) {
    return { x, y: preferredAboveY, w: labelW, h: labelH };
  }

  // Box overlaps top OSD strip: place label inside box just below OSD if tall enough
  const insideY = Math.max(box.y + 4, osdBottomY + 2);
  if (insideY + labelH <= box.y + box.h - 2) {
    return { x: Math.min(maxX, box.x + 2), y: insideY, w: labelW, h: labelH };
  }

  // Otherwise place safely below the box (and below OSD)
  const belowY = Math.max(box.y + box.h + 2, osdBottomY + 2);
  const maxY = Math.max(osdBottomY + 2, mediaRect.y + mediaRect.height - labelH - 2);
  return { x, y: Math.min(maxY, belowY), w: labelW, h: labelH };
}

export function computeIoU(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

export function computeEffectiveBoxTtlMs(
  baseTtlMs: number,
  realFps: number,
  effectiveFps: number
): number {
  const fps = realFps > 0 ? realFps : (effectiveFps > 0 ? effectiveFps : 2);
  return Math.max(baseTtlMs, Math.min(1100, Math.round(2200 / Math.max(0.8, fps))));
}

/**
 * Aligns browser overlay presentation delay with the actual MSE video buffer latency
 * minus server-side capture-to-SSE pipeline age, while preserving manual user fine-trim.
 */
export function computeSyncedOverlayDelayMs(
  streamMode: 'mse' | 'hls' | 'snapshot',
  userDelayMs: number,
  mseLatencyMs: number,
  pipelineAgeMs: number = 0
): number {
  if (streamMode === 'snapshot') return 0;
  if (streamMode === 'hls') return Math.max(userDelayMs, 1500);
  const safeAge = Number.isFinite(pipelineAgeMs) && pipelineAgeMs > 0 ? pipelineAgeMs : 0;
  const trimOffsetMs = userDelayMs - 350;
  if (Number.isFinite(mseLatencyMs) && mseLatencyMs > 0) {
    return Math.round(Math.max(0, Math.min(1500, mseLatencyMs - safeAge + trimOffsetMs)));
  }
  return Math.round(Math.max(0, Math.min(1500, userDelayMs - safeAge)));
}

function normalizedCenterDistance(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const ax = (a[0] + a[2]) / 2;
  const ay = (a[1] + a[3]) / 2;
  const bx = (b[0] + b[2]) / 2;
  const by = (b[1] + b[3]) / 2;
  return Math.hypot(ax - bx, ay - by);
}

/**
 * Lightweight IoU + center-distance tracker with smooth interpolation + strict TTL expiration
 * so moving people track smoothly at 2-4 fps and never freeze indefinitely when frames stop.
 */
export class LiveDetectionTracker {
  private nextId = 1;
  private tracks: TrackedOverlayBox[] = [];
  private pendingQueue: Array<{ activateAtMs: number; frame: LiveAiFrameMessage }> = [];

  enqueueFrame(frame: LiveAiFrameMessage, receivedAtMs: number, delayMs: number): void {
    this.pendingQueue.push({
      activateAtMs: receivedAtMs + Math.max(0, delayMs),
      frame,
    });
    if (this.pendingQueue.length > 16) {
      this.pendingQueue.shift();
    }
  }

  flushDueFrames(nowMs: number, ttlMs: number): LiveAiFrameMessage | null {
    let lastApplied: LiveAiFrameMessage | null = null;
    while (this.pendingQueue.length > 0 && this.pendingQueue[0].activateAtMs <= nowMs) {
      const due = this.pendingQueue.shift()!;
      this.applyDetections(due.frame.detections, nowMs);
      lastApplied = due.frame;
    }
    this.pruneExpired(nowMs, ttlMs);
    return lastApplied;
  }

  applyDetections(detections: LiveAiDetection[], nowMs: number): void {
    const usedTrackIds = new Set<number>();

    for (const det of detections) {
      let bestTrack: TrackedOverlayBox | null = null;
      let bestScore = 0;

      for (const track of this.tracks) {
        if (usedTrackIds.has(track.id)) continue;
        if (track.class !== det.class || track.static !== det.static) continue;
        const iou = computeIoU(track.targetBbox, det.bbox_norm);
        const dist = normalizedCenterDistance(track.targetBbox, det.bbox_norm);
        if (iou >= 0.15 || dist <= 0.18) {
          const score = iou > 0 ? iou + (1 - dist) * 0.25 : (1 - dist) * 0.25;
          if (score > bestScore) {
            bestScore = score;
            bestTrack = track;
          }
        }
      }

      if (bestTrack) {
        const currentPos = this.interpolateBbox(bestTrack, nowMs);
        bestTrack.prevBbox = currentPos;
        bestTrack.targetBbox = [...det.bbox_norm];
        bestTrack.confidence = det.confidence;
        bestTrack.transitionStartMs = nowMs;
        bestTrack.updatedAtMs = nowMs;
        usedTrackIds.add(bestTrack.id);
      } else {
        const id = this.nextId++;
        this.tracks.push({
          id,
          class: det.class,
          category: det.category,
          confidence: det.confidence,
          static: det.static,
          prevBbox: [...det.bbox_norm],
          targetBbox: [...det.bbox_norm],
          updatedAtMs: nowMs,
          transitionStartMs: nowMs,
        });
        usedTrackIds.add(id);
      }
    }
  }

  pruneExpired(nowMs: number, ttlMs: number): void {
    this.tracks = this.tracks.filter((t) => nowMs - t.updatedAtMs <= ttlMs);
  }

  getRenderableBoxes(
    nowMs: number,
    ttlMs: number,
    includeStatic: boolean
  ): Array<{
    id: number;
    class: string;
    category: 'persona' | 'animal' | 'vehiculo';
    confidence: number;
    static: boolean;
    bbox_norm: [number, number, number, number];
    alpha: number;
  }> {
    this.pruneExpired(nowMs, ttlMs);
    const fadeWindowMs = Math.min(180, ttlMs * 0.25);
    const out = [];
    for (const t of this.tracks) {
      if (t.static && !includeStatic) continue;
      const ageMs = nowMs - t.updatedAtMs;
      const remainingMs = ttlMs - ageMs;
      const alpha = remainingMs < fadeWindowMs ? Math.max(0.15, remainingMs / fadeWindowMs) : 1.0;
      out.push({
        id: t.id,
        class: t.class,
        category: t.category,
        confidence: t.confidence,
        static: t.static,
        bbox_norm: this.interpolateBbox(t, nowMs),
        alpha,
      });
    }
    return out;
  }

  clear(): void {
    this.tracks = [];
    this.pendingQueue = [];
  }

  private interpolateBbox(
    track: TrackedOverlayBox,
    nowMs: number,
    durationMs: number = 220
  ): [number, number, number, number] {
    const elapsed = Math.max(0, nowMs - track.transitionStartMs);
    const rawT = Math.min(1, elapsed / durationMs);
    // Ease-out cubic for natural motion interpolation without overshoot
    const t = 1 - Math.pow(1 - rawT, 3);
    return [
      track.prevBbox[0] + (track.targetBbox[0] - track.prevBbox[0]) * t,
      track.prevBbox[1] + (track.targetBbox[1] - track.prevBbox[1]) * t,
      track.prevBbox[2] + (track.targetBbox[2] - track.prevBbox[2]) * t,
      track.prevBbox[3] + (track.targetBbox[3] - track.prevBbox[3]) * t,
    ];
  }
}

export function renderLiveDetectionsOnCanvas(
  ctx: CanvasRenderingContext2D,
  cssWidth: number,
  cssHeight: number,
  dpr: number,
  mediaRect: MediaRect,
  boxes: ReturnType<LiveDetectionTracker['getRenderableBoxes']>,
  osdSafeNormY: number = 0.11
): void {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  ctx.font = '600 12px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';

  for (const box of boxes) {
    const rect = normBboxToCanvasRect(box.bbox_norm, mediaRect);
    if (rect.w < 2 || rect.h < 2) continue;

    const palette = box.static
      ? AI_STATIC_BOX_STYLE
      : (AI_CATEGORY_COLORS[box.category] || AI_CATEGORY_COLORS.vehiculo);

    ctx.save();
    ctx.globalAlpha = box.static ? box.alpha * 0.78 : box.alpha;
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = box.static ? 1.75 : 2.25;
    if (box.static) {
      ctx.setLineDash([6, 4]);
    } else {
      ctx.setLineDash([]);
    }
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);

    const confPct = Math.round(box.confidence * 100);
    const labelText = box.static
      ? `IA · ${box.class} ${confPct}% (estático)`
      : `IA · ${box.class} ${confPct}%`;
    const metrics = ctx.measureText(labelText);
    const pillW = Math.ceil(metrics.width + 10);
    const pillH = 19;
    const pillPos = computeSafeLabelPosition(rect, mediaRect, pillW, pillH, osdSafeNormY);

    ctx.setLineDash([]);
    ctx.fillStyle = palette.fill;
    ctx.fillRect(pillPos.x, pillPos.y, pillPos.w, pillPos.h);
    ctx.fillStyle = palette.text;
    ctx.fillText(labelText, pillPos.x + 5, pillPos.y + pillPos.h / 2 + 0.5);
    ctx.restore();
  }

  ctx.restore();
}
