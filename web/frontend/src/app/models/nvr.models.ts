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
  mode: 'continuous' | 'motion' | 'ia' | 'paused';
  active: boolean;
  isRecordingMotion: boolean;
  isRecordingManual?: boolean;
  manualStartedAt?: string;
  currentSegment?: string;
  prerollBufferCount: number;
}

export type StatsBucket = 'hour' | 'day' | 'week' | 'month';

export interface StatsCategoryMeta {
  id: 'persona' | 'animal' | 'vehiculo';
  label: string;
  color: string;
  symbol: string;
}

export interface StatsClassMeta {
  id: 'persona' | 'perro' | 'gato' | 'auto' | 'moto' | 'bicicleta';
  category: 'persona' | 'animal' | 'vehiculo';
  label: string;
  pluralLabel: string;
  color: string;
  symbol: string;
}

export interface StatsMilestone {
  version: string;
  timestampUtc: string;
  label: string;
  note: string;
  bucketKey?: string;
}

export interface StatsMetaResponse {
  schemaVersion: string;
  appBuild: string;
  timeZone: string;
  visitGapSeconds: number;
  retentionDays: number;
  minConfidenceDefault: number;
  smallSampleMin: number;
  maxRangeDays: number;
  maxExportRows: number;
  cameras: string[];
  categories: StatsCategoryMeta[];
  classes: StatsClassMeta[];
  milestones: StatsMilestone[];
  dataRange: {
    earliestUtc: string | null;
    latestUtc: string | null;
    totalEvents: number;
  };
  definitions: {
    detection: string;
    event: string;
    visit: string;
    coverage: string;
  };
}

export interface StatsComparison {
  current: number;
  previous: number;
  deltaAbs: number;
  deltaPct: number | null;
  lowSample: boolean;
  label: string;
}

export interface StatsKpiCard {
  id: string;
  label: string;
  color: string;
  symbol: string;
  visits: number;
  events: number;
  comparison: StatsComparison;
  medianDurationS: number;
  avgInterVisitS: number | null;
  lastSeenUtc: string | null;
  lastSeenAgoS: number | null;
}

export interface StatsSummaryResponse {
  range: { fromUtc: string; toUtc: string; prevFromUtc: string; prevToUtc: string };
  totals: {
    visits: number;
    visitsComparison: StatsComparison;
    motionEvents: number;
    aiEventsAllConfidence: number;
    aiEventsFiltered: number;
    legacyEvents: number;
    suppressedStaticCount: number;
  };
  kpis: {
    personas: StatsKpiCard;
    gatos: StatsKpiCard;
    perros: StatsKpiCard;
    vehiculos: StatsKpiCard;
  };
  coverage: {
    coveragePct: number;
    coveredHours: number;
    totalHours: number;
    gapCount: number;
    inferredHours: number;
    telemetryHours: number;
  };
}

export interface StatsTimeseriesPoint {
  key: string;
  label: string;
  startUtc: string;
  endUtc: string;
  persona: number;
  animal: number;
  vehiculo: number;
  totalVisits: number;
  legacyEvents: number;
  aiEvents: number;
  coveredPct: number;
  inactive: boolean;
  previousVisits: number | null;
  movingAvg: number | null;
}

export interface StatsTimeseriesResponse {
  bucket: StatsBucket;
  timeZone: string;
  points: StatsTimeseriesPoint[];
  gaps: Array<{ startUtc: string; endUtc: string; durationHours: number }>;
  milestones: StatsMilestone[];
}

export interface StatsHeatmapResponse {
  cells: Array<{ dow: number; hour: number; visits: number; events: number }>;
  maxVisits: number;
  peakCell: { dow: number; hour: number; visits: number } | null;
  peakHour: number | null;
  peakDow: number | null;
  totalsByDow: number[];
  totalsByHour: number[];
}

export interface StatsBreakdownResponse {
  byClass: Array<{
    className: string;
    category: string;
    label: string;
    color: string;
    symbol: string;
    visits: number;
    events: number;
    avgConfidence: number | null;
  }>;
  byCategory: Array<{
    category: string;
    label: string;
    color: string;
    symbol: string;
    visits: number;
    events: number;
  }>;
  byDayNight: Array<{
    mode: string;
    label: string;
    visits: number;
    aiEvents: number;
    motionEvents: number;
  }>;
  byCamera: Array<{
    cameraId: string;
    visits: number;
    motionEvents: number;
    aiEvents: number;
  }>;
  durationDistribution: Array<{ label: string; count: number }>;
  durationStatsByClass: Array<{
    className: string;
    label: string;
    color: string;
    symbol: string;
    visitCount: number;
    medianDurationS: number;
    avgDurationS: number;
    maxDurationS: number;
    medianIntervalS: number | null;
    avgIntervalS: number | null;
  }>;
}

export interface StatsQualityResponse {
  coverage: {
    totalHours: number;
    coveredHours: number;
    coveragePct: number;
    telemetryHours: number;
    inferredHours: number;
    avgAiFps: number | null;
    aiOnlinePct: number;
    gaps: Array<{ startUtc: string; endUtc: string; durationHours: number }>;
  };
  eventsBreakdown: {
    motionTotal: number;
    aiTotal: number;
    legacyTotal: number;
    aiRatioPct: number;
    legacyRatioPct: number;
    excludedByMinConfidence: number;
    suppressedStaticCount: number;
  };
  confidenceHistogram: Array<{ label: string; count: number }>;
  petConfusionWarning: {
    active: boolean;
    lowConfidencePetEvents: number;
    totalPetEvents: number;
    message: string;
  };
  aiHealth: {
    enabled: boolean;
    online: boolean;
    sampleFps: number;
    historicalAvgFps: number | null;
    aiOnlinePct: number;
  };
  storage: {
    recordingsSizeBytes: number;
    totalSegments: number;
    recordingEstimatedHours: number;
    percentUsed: number;
    retentionDays: number;
    statsRetentionDays: number;
  };
  milestones: StatsMilestone[];
}

export type ThemeSkin = 'default' | 'light' | 'wasteland' | 'cyberpunk' | 'coquette';
export type SettingSource = 'default' | 'env' | 'settings.json';

export interface UiPreferences {
  themeSkin: ThemeSkin;
  compactControls: boolean;
  imageRatio: number;
  showOverlayIndicators: boolean;
  liveAiEnabled: boolean;
  liveAiShowStatic: boolean;
  liveAiDelayMs: number;
}

export interface StorageValidationResult {
  path: string;
  exists: boolean;
  writable: boolean;
  persistentMount: boolean;
  freeBytes: number;
  totalBytes: number;
  error?: string;
}

export interface EffectiveSettings {
  schemaVersion: number;
  updatedAt: string | null;
  recoveryWarning: string | null;
  cameraHost: string;
  cameraPort: number;
  cameraUser: string;
  hasCameraPass: boolean;
  recordingsDir: string;
  recordingsHostPath: string;
  whitelistedRecordingsDirs: string[];
  storageValidation: StorageValidationResult;
  retentionDays: number;
  recordingMode: 'continuous' | 'motion' | 'paused';
  ui: UiPreferences;
  sources: Record<string, SettingSource>;
}

export interface CameraTestResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  bytes?: number;
  error?: string;
}
