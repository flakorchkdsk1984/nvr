export interface HealthStatus {
  status: 'ok' | 'degraded' | 'error';
  build?: string;
  timestamp: string;
  camera: {
    online: boolean;
    host: string;
    responseTimeMs?: number;
  };
  go2rtc: {
    online: boolean;
    url: string;
    streams?: Record<string, any>;
  };
  recorder: {
    active: boolean;
  };
}

export interface PresetInfo {
  number: number;
  name: string;
  emoji?: string;
  updatedAt?: string;
}

export interface PtzConfig {
  speed: number;
  continuous: boolean;
  updatedAt?: string;
}

export interface PtzMetrics {
  lastLatencyMs: number | null;
  avgLatencyMs: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  totalCommands: number;
  successCount: number;
  failCount: number;
  coalescedCount: number;
  queueDepth: number;
  inFlight: boolean;
  lastAction: string | null;
  lastSuccess: boolean | null;
  lastError: string | null;
  lastUpdatedAt: string | null;
}

export interface DaySummary {
  date: string;
  segmentCount: number;
  totalSizeBytes: number;
}

export interface SegmentInfo {
  fileName: string;
  date: string;
  startTime: string;
  fullTimestamp: string;
  sizeBytes: number;
  durationSeconds: number;
  isRecording: boolean;
  hasThumb: boolean;
}

export interface StorageStats {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  percentUsed: number;
  recordingsSizeBytes: number;
  totalSegments: number;
  effectiveRetentionDays: number;
  avgDailyBytes: number;
  retentionTargetDays: number;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  details?: any;
}

export interface LightState {
  on: boolean;
  mode: 'manual' | 'auto';
  updatedAt: string;
  source?: string;
  state?: 'day' | 'night' | 'unknown';
}

export interface DayNightState {
  state: 'day' | 'night' | 'unknown';
  source: 'inferred';
  saturation: number;
  brightness: number;
  updatedAt: string;
}

export interface MotionEvent {
  id: number;
  start_time: string;
  end_time: string | null;
  duration_s: number;
  score: number;
  snapshot_path: string | null;
  source: string;
  created_at: string;
  ai_class?: string | null;
  ai_category?: 'persona' | 'animal' | 'vehiculo' | string | null;
  ai_confidence?: number | null;
  ai_bbox?: string | null;
  ai_detections?: string | null;
  ai_snapshot_path?: string | null;
}

export type LiveOverlayState = 'idle' | 'live_loading' | 'live_active' | 'ai_unavailable';

export interface LiveAiDetection {
  class: string;
  category: 'persona' | 'animal' | 'vehiculo';
  confidence: number;
  bbox_norm: [number, number, number, number];
  static: boolean;
}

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
  config?: {
    defaultDelayMs: number;
    boxTtlMs: number;
    idleTimeoutS: number;
    targetFps: number;
  };
}

export interface AiStatusResponse {
  enabled: boolean;
  online: boolean;
  sampleFps: number;
  postrollSeconds: number;
  classCooldownSeconds: number;
  activeEventId: number | null;
  lastCheckAt: string | null;
  lastError: string | null;
  live?: {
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
  engine: {
    status?: string;
    model?: string;
    model_version?: string;
    model_license?: string;
    last_inference_ms?: number | null;
    avg_inference_ms?: number | null;
    total_inferences?: number;
    total_detections?: number;
    rss_mb?: number;
    cpu_percent?: number;
    queue_size?: number;
    dropped_stale?: number;
  } | null;
}

export interface EventRecordingMatch {
  hasRecording: boolean;
  camera: string;
  date?: string;
  fileName?: string;
  videoUrl?: string;
  thumbUrl?: string;
  offsetSeconds?: number;
  durationSeconds?: number;
  message?: string;
}

export interface TimelineItem extends MotionEvent {
  camera: string;
  recording: EventRecordingMatch;
}

export interface TimelinePagination {
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  sort: 'asc' | 'desc';
}

export interface TimelineResponse {
  items: TimelineItem[];
  pagination: TimelinePagination;
}

export interface RecorderStatus {
  mode: 'continuous' | 'motion' | 'paused';
  active: boolean;
  isRecordingMotion: boolean;
  isRecordingManual?: boolean;
  manualStartedAt?: string;
  currentSegment?: string;
  prerollBufferCount: number;
}
