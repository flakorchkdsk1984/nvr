import { Injectable, signal, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, tap, catchError, of } from 'rxjs';
import {
  HealthStatus,
  PresetInfo,
  PtzConfig,
  PtzMetrics,
  DaySummary,
  SegmentInfo,
  StorageStats,
  LogEntry,
  LightState,
  DayNightState,
  MotionEvent,
  AiStatusResponse,
  RecorderStatus,
  TimelineItem,
  TimelinePagination,
  TimelineResponse,
  EventRecordingMatch,
  StatsMetaResponse,
  StatsSummaryResponse,
  StatsTimeseriesResponse,
  StatsHeatmapResponse,
  StatsBreakdownResponse,
  StatsQualityResponse,
  StatsBucket,
  EffectiveSettings,
  StorageValidationResult,
  CameraTestResult,
  UiPreferences,
} from '../models/nvr.models';

@Injectable({
  providedIn: 'root',
})
export class NvrService {
  private http = inject(HttpClient);

  // Reactive state signals
  currentUser = signal<string | null>(null);
  health = signal<HealthStatus | null>(null);
  storage = signal<StorageStats | null>(null);
  presets = signal<PresetInfo[]>([]);
  ptzConfig = signal<PtzConfig>({ speed: 5, continuous: false });
  ptzMetrics = signal<PtzMetrics>({
    lastLatencyMs: null,
    avgLatencyMs: null,
    minLatencyMs: null,
    maxLatencyMs: null,
    totalCommands: 0,
    successCount: 0,
    failCount: 0,
    coalescedCount: 0,
    queueDepth: 0,
    inFlight: false,
    lastAction: null,
    lastSuccess: null,
    lastError: null,
    lastUpdatedAt: null,
  });
  days = signal<DaySummary[]>([]);
  currentDate = signal<string>('');
  segments = signal<SegmentInfo[]>([]);
  logs = signal<LogEntry[]>([]);
  light = signal<LightState>({ on: false, mode: 'manual', updatedAt: '' });
  dayNight = signal<DayNightState>({ state: 'unknown', source: 'inferred', saturation: 0, brightness: 0, updatedAt: '' });
  recorderStatus = signal<RecorderStatus>({ mode: 'continuous', active: false, isRecordingMotion: false, prerollBufferCount: 0 });
  events = signal<MotionEvent[]>([]);
  aiStatus = signal<AiStatusResponse | null>(null);
  timelineItems = signal<TimelineItem[]>([]);
  timelinePagination = signal<TimelinePagination>({ page: 1, limit: 20, totalItems: 0, totalPages: 1, sort: 'desc' });
  timelineLoading = signal<boolean>(false);
  motionActive = signal<boolean>(false);
  motionScore = signal<number>(0);

  // Auth
  checkAuth(): Observable<{ user: string } | null> {
    return this.http.get<{ user: string }>('/api/auth/me').pipe(
      tap((res) => this.currentUser.set(res.user)),
      catchError(() => {
        this.currentUser.set(null);
        return of(null);
      })
    );
  }

  login(username: string, password: string): Observable<{ success: boolean; user: string }> {
    return this.http.post<{ success: boolean; user: string }>('/api/auth/login', { username, password }).pipe(
      tap((res) => {
        if (res.success) {
          this.currentUser.set(res.user);
          this.refreshAll();
        }
      })
    );
  }

  logout(): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>('/api/auth/logout', {}).pipe(
      tap(() => {
        this.currentUser.set(null);
      })
    );
  }

  // Health
  fetchHealth(): Observable<HealthStatus> {
    return this.http.get<HealthStatus>('/api/health').pipe(
      tap((h) => this.health.set(h))
    );
  }

  // Recorder control
  startRecorder(): Observable<{ success: boolean; message: string; active: boolean }> {
    return this.http.post<{ success: boolean; message: string; active: boolean }>('/api/recorder/start', {}).pipe(
      tap(() => this.fetchHealth().subscribe())
    );
  }

  stopRecorder(): Observable<{ success: boolean; message: string; active: boolean }> {
    return this.http.post<{ success: boolean; message: string; active: boolean }>('/api/recorder/stop', {}).pipe(
      tap(() => this.fetchHealth().subscribe())
    );
  }

  // PTZ
  movePtz(action: string, step: number = 1, speed: number = 5): Observable<any> {
    return this.http.post<any>('/api/ptz/move', { action, step, speed }).pipe(
      tap((res) => {
        if (res?.metrics) this.ptzMetrics.set(res.metrics);
      })
    );
  }

  triggerPreset(action: 'goto' | 'set' | 'meta', number: number, name?: string, emoji?: string): Observable<any> {
    return this.http.post<any>('/api/ptz/preset', { action, number, name, emoji }).pipe(
      tap((res) => {
        if (res?.metrics) this.ptzMetrics.set(res.metrics);
        this.fetchPresets().subscribe();
      })
    );
  }

  fetchPresets(): Observable<PresetInfo[]> {
    return this.http.get<PresetInfo[]>('/api/ptz/presets').pipe(
      tap((list) => this.presets.set(list))
    );
  }

  fetchPtzConfig(): Observable<PtzConfig> {
    return this.http.get<PtzConfig>('/api/ptz/config').pipe(
      tap((cfg) => this.ptzConfig.set(cfg))
    );
  }

  savePtzConfig(speed: number, continuous: boolean): Observable<{ success: boolean; config: PtzConfig }> {
    return this.http.post<{ success: boolean; config: PtzConfig }>('/api/ptz/config', { speed, continuous }).pipe(
      tap((res) => {
        if (res?.config) this.ptzConfig.set(res.config);
      })
    );
  }

  fetchPtzMetrics(): Observable<PtzMetrics> {
    return this.http.get<PtzMetrics>('/api/ptz/metrics').pipe(
      tap((m) => this.ptzMetrics.set(m))
    );
  }

  // Recordings
  fetchDays(): Observable<DaySummary[]> {
    return this.http.get<DaySummary[]>('/api/recordings').pipe(
      tap((d) => {
        this.days.set(d);
        if (d.length > 0 && !this.currentDate()) {
          this.loadDateSegments(d[0].date);
        }
      })
    );
  }

  loadDateSegments(date: string): Observable<SegmentInfo[]> {
    this.currentDate.set(date);
    return this.http.get<SegmentInfo[]>(`/api/recordings?date=${date}`).pipe(
      tap((list) => this.segments.set(list))
    );
  }

  deleteSegment(date: string, file: string): Observable<any> {
    return this.http.delete(`/api/recordings/${date}/${file}`).pipe(
      tap(() => {
        this.loadDateSegments(date).subscribe();
        this.fetchStorage().subscribe();
      })
    );
  }

  deleteDay(date: string): Observable<{ success: boolean; date: string; deletedCount: number; freedBytes: number }> {
    return this.http.delete<{ success: boolean; date: string; deletedCount: number; freedBytes: number }>(`/api/recordings/${date}`).pipe(
      tap(() => {
        if (this.currentDate() === date) {
          this.currentDate.set('');
          this.segments.set([]);
        }
        this.fetchDays().subscribe();
        this.fetchStorage().subscribe();
        this.fetchLogs().subscribe();
      })
    );
  }

  exportClip(date: string, file: string, startSeconds: number, durationSeconds: number): Observable<{ downloadUrl: string }> {
    return this.http.post<{ downloadUrl: string }>('/api/recordings/clip', {
      date,
      file,
      startSeconds,
      durationSeconds,
    });
  }

  // Storage
  fetchStorage(): Observable<StorageStats> {
    return this.http.get<StorageStats>('/api/storage').pipe(
      tap((s) => this.storage.set(s))
    );
  }

  runRetention(): Observable<any> {
    return this.http.post('/api/retention/run', {}).pipe(
      tap(() => {
        this.fetchStorage().subscribe();
        this.fetchDays().subscribe();
        this.fetchLogs().subscribe();
      })
    );
  }

  // Config (Camera IP, Recordings Dir, Retention)
  fetchConfig(): Observable<{ cameraHost: string; cameraPort: number; cameraUser: string; recordingsDir: string; retentionDays: number }> {
    return this.http.get<any>('/api/config');
  }

  saveConfig(data: { cameraHost: string; cameraPort: number; recordingsDir?: string; retentionDays?: number }): Observable<any> {
    return this.http.post('/api/config', data).pipe(
      tap(() => {
        this.fetchHealth().subscribe();
        this.fetchStorage().subscribe();
        this.fetchLogs().subscribe();
      })
    );
  }

  // Persisted Settings & Validation (Fase 1-4)
  fetchSettings(): Observable<EffectiveSettings> {
    return this.http.get<EffectiveSettings>('/api/settings');
  }

  saveSettings(data: {
    cameraHost?: string;
    cameraPort?: number;
    cameraUser?: string;
    newCameraPass?: string;
    recordingsDir?: string;
    retentionDays?: number;
    recordingMode?: 'continuous' | 'motion' | 'paused';
    ui?: Partial<UiPreferences>;
  }): Observable<{
    ok: boolean;
    savedAt: string;
    streamRestarted: boolean;
    storage?: StorageValidationResult;
    effective: EffectiveSettings;
  }> {
    return this.http.put<any>('/api/settings', data).pipe(
      tap(() => {
        this.fetchHealth().subscribe();
        this.fetchStorage().subscribe();
        this.fetchLogs().subscribe();
      })
    );
  }

  testCameraConnection(data: {
    cameraHost?: string;
    cameraPort?: number;
    cameraUser?: string;
    newCameraPass?: string;
  }): Observable<CameraTestResult> {
    return this.http.post<CameraTestResult>('/api/settings/test-camera', data);
  }

  testStorageTarget(recordingsDir?: string): Observable<StorageValidationResult> {
    return this.http.post<StorageValidationResult>('/api/settings/test-storage', { recordingsDir });
  }

  fetchPresetsList(): Observable<{ presets: PresetInfo[] }> {
    return this.http.get<{ presets: PresetInfo[] }>('/api/presets').pipe(
      tap((res) => {
        if (res?.presets) this.presets.set(res.presets);
      })
    );
  }

  savePresetsList(presets: PresetInfo[]): Observable<{ ok: boolean; presets: PresetInfo[] }> {
    return this.http.put<{ ok: boolean; presets: PresetInfo[] }>('/api/presets', { presets }).pipe(
      tap((res) => {
        if (res?.presets) this.presets.set(res.presets);
      })
    );
  }

  // Light & Day/Night Control
  fetchLight(): Observable<LightState> {
    return this.http.get<LightState>('/api/light').pipe(
      tap((s) => this.light.set(s))
    );
  }

  fetchDayNight(): Observable<DayNightState> {
    return this.http.get<DayNightState>('/api/daynight').pipe(
      tap((s) => this.dayNight.set(s))
    );
  }

  setLight(on: boolean): Observable<{ success: boolean; state: LightState }> {
    return this.http.post<{ success: boolean; state: LightState }>('/api/light', { on }).pipe(
      tap((res) => {
        if (res.state) this.light.set(res.state);
      })
    );
  }

  // Recorder Modes
  fetchRecorderStatus(): Observable<RecorderStatus> {
    return this.http.get<RecorderStatus>('/api/recorder/mode').pipe(
      tap((s) => this.recorderStatus.set(s))
    );
  }

  setRecorderMode(mode: 'continuous' | 'motion' | 'ia' | 'paused'): Observable<{ success: boolean; status: RecorderStatus }> {
    return this.http.post<{ success: boolean; status: RecorderStatus }>('/api/recorder/mode', { mode }).pipe(
      tap((res) => {
        if (res.status) {
          this.recorderStatus.set(res.status);
          this.fetchHealth().subscribe();
        }
      })
    );
  }

  toggleManualRecording(): Observable<{
    success: boolean;
    message: string;
    fileName?: string;
    date?: string;
    sizeBytes?: number;
    status: RecorderStatus;
  }> {
    return this.http.post<any>('/api/recorder/manual/toggle', {}).pipe(
      tap((res) => {
        if (res?.status) {
          this.recorderStatus.set(res.status);
        }
        if (res?.fileName) {
          this.fetchDays().subscribe();
          this.fetchStorage().subscribe();
          this.fetchLogs().subscribe();
        }
      })
    );
  }

  // Motion Events & AI Status
  fetchAiStatus(): Observable<AiStatusResponse> {
    return this.http.get<AiStatusResponse>('/api/ai/status').pipe(
      tap((st) => this.aiStatus.set(st)),
      catchError(() => {
        this.aiStatus.set(null);
        return of({
          enabled: false,
          online: false,
          sampleFps: 1,
          postrollSeconds: 4,
          classCooldownSeconds: 8,
          activeEventId: null,
          lastCheckAt: null,
          lastError: 'No disponible',
          engine: null,
        });
      })
    );
  }

  sendLiveAiHeartbeat(viewerId: string): Observable<any> {
    return this.http.post('/api/ai/live/heartbeat', { viewerId });
  }

  stopLiveAiViewer(viewerId: string): void {
    try {
      fetch('/api/ai/live/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ viewerId }),
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    } catch {}
  }

  fetchEvents(date?: string, category?: string): Observable<MotionEvent[]> {
    const params: string[] = [];
    if (date) params.push(`date=${encodeURIComponent(date)}`);
    if (category) params.push(`category=${encodeURIComponent(category)}`);
    const url = params.length ? `/api/events?${params.join('&')}` : '/api/events';
    return this.http.get<MotionEvent[]>(url).pipe(
      tap((list) => this.events.set(list))
    );
  }

  // Timeline with Pagination & Recording Resolution
  fetchTimeline(
    page: number = 1,
    limit: number = 20,
    sort: 'asc' | 'desc' = 'asc',
    date?: string,
    search?: string,
    category?: string,
    minConfidence?: number,
    extra?: { from?: string; to?: string; aiClass?: string; dayNight?: 'day' | 'night' }
  ): Observable<TimelineResponse> {
    this.timelineLoading.set(true);
    const params: string[] = [`page=${page}`, `limit=${limit}`, `sort=${sort}`];
    if (date) params.push(`date=${encodeURIComponent(date)}`);
    if (search) params.push(`search=${encodeURIComponent(search)}`);
    if (category) params.push(`category=${encodeURIComponent(category)}`);
    if (extra?.aiClass) params.push(`class=${encodeURIComponent(extra.aiClass)}`);
    if (extra?.from) params.push(`from=${encodeURIComponent(extra.from)}`);
    if (extra?.to) params.push(`to=${encodeURIComponent(extra.to)}`);
    if (extra?.dayNight) params.push(`dayNight=${encodeURIComponent(extra.dayNight)}`);
    if (minConfidence && minConfidence > 0) params.push(`minConfidence=${minConfidence}`);
    const url = `/api/timeline?${params.join('&')}`;

    return this.http.get<TimelineResponse>(url).pipe(
      tap((res) => {
        this.timelineItems.set(res.items);
        this.timelinePagination.set(res.pagination);
        this.timelineLoading.set(false);
      }),
      catchError((err) => {
        this.timelineLoading.set(false);
        throw err;
      })
    );
  }

  // Statistics & Analytics (v1.4.0)
  private buildStatsParams(filter: {
    fromUtc?: string;
    toUtc?: string;
    camera?: string;
    category?: string;
    className?: string;
    minConfidence?: number;
    dayNight?: string;
  }): URLSearchParams {
    const p = new URLSearchParams();
    if (filter.fromUtc && filter.toUtc) {
      p.set('from', filter.fromUtc);
      p.set('to', filter.toUtc);
    }
    if (filter.camera) p.set('camera', filter.camera);
    if (filter.category) p.set('category', filter.category);
    if (filter.className) p.set('class', filter.className);
    if (filter.minConfidence !== undefined && filter.minConfidence > 0) {
      p.set('minConfidence', filter.minConfidence.toFixed(2));
    }
    if (filter.dayNight) p.set('dayNight', filter.dayNight);
    return p;
  }

  fetchStatsMeta(): Observable<StatsMetaResponse> {
    return this.http.get<StatsMetaResponse>('/api/stats/meta');
  }

  fetchStatsSummary(filter: any): Observable<StatsSummaryResponse> {
    const q = this.buildStatsParams(filter).toString();
    return this.http.get<StatsSummaryResponse>(`/api/stats/summary?${q}`);
  }

  fetchStatsTimeseries(
    filter: any,
    bucket: StatsBucket,
    compare: 'previous' | 'none',
    movingAvg: number
  ): Observable<StatsTimeseriesResponse> {
    const p = this.buildStatsParams(filter);
    p.set('bucket', bucket);
    p.set('compare', compare);
    p.set('movingAvg', String(movingAvg));
    return this.http.get<StatsTimeseriesResponse>(`/api/stats/timeseries?${p.toString()}`);
  }

  fetchStatsHeatmap(filter: any): Observable<StatsHeatmapResponse> {
    const q = this.buildStatsParams(filter).toString();
    return this.http.get<StatsHeatmapResponse>(`/api/stats/heatmap?${q}`);
  }

  fetchStatsBreakdown(filter: any): Observable<StatsBreakdownResponse> {
    const q = this.buildStatsParams(filter).toString();
    return this.http.get<StatsBreakdownResponse>(`/api/stats/breakdown?${q}`);
  }

  fetchStatsQuality(filter: any): Observable<StatsQualityResponse> {
    const q = this.buildStatsParams(filter).toString();
    return this.http.get<StatsQualityResponse>(`/api/stats/quality?${q}`);
  }

  getStatsExportCsvUrl(filter: any): string {
    const q = this.buildStatsParams(filter).toString();
    return `/api/stats/export.csv?${q}`;
  }

  deleteAllStats(): Observable<{ cleared: boolean; clearedAt: string }> {
    return this.http.delete<{ cleared: boolean; clearedAt: string }>('/api/stats', {
      body: { confirm: 'DELETE_STATS' },
    });
  }

  fetchEventRecording(id: number): Observable<EventRecordingMatch & { eventId: number }> {
    return this.http.get<EventRecordingMatch & { eventId: number }>(`/api/events/${id}/recording`);
  }

  initMotionLiveStream(): () => void {
    const eventSource = new EventSource('/api/events/live');

    eventSource.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'init') {
          if (msg.status) {
            this.motionActive.set(msg.status.active);
            this.motionScore.set(msg.status.score || 0);
          }
          if (msg.daynight) {
            this.dayNight.set(msg.daynight);
          }
        } else if (msg.type === 'daynight_change' && msg.data) {
          this.dayNight.set(msg.data);
        } else if (msg.type === 'motion_start' && msg.event) {
          this.motionActive.set(true);
          this.motionScore.set(msg.event.score || 0);
          this.events.update((list) => [msg.event, ...list.filter(e => e.id !== msg.event.id)]);
          const pag = this.timelinePagination();
          if (pag.page === 1 && pag.sort === 'desc') {
            const newItem: TimelineItem = {
              ...msg.event,
              camera: 'C2L-Y-A (HD)',
              recording: { hasRecording: false, camera: 'C2L-Y-A (HD)' },
            };
            this.timelineItems.update((list) => [newItem, ...list.filter(e => e.id !== msg.event.id)].slice(0, pag.limit));
          }
        } else if (msg.type === 'motion_active') {
          this.motionActive.set(true);
          if (msg.data?.score !== undefined) {
            this.motionScore.set(msg.data.score);
          }
        } else if (msg.type === 'motion_end' && msg.event) {
          this.motionActive.set(false);
          this.motionScore.set(0);
          this.events.update((list) =>
            list.map((e) => (e.id === msg.event.id ? msg.event : e))
          );
          this.timelineItems.update((list) =>
            list.map((item) => (item.id === msg.event.id ? { ...item, ...msg.event } : item))
          );
        } else if (msg.type === 'ai_detection' && msg.event) {
          this.events.update((list) =>
            list.map((e) => (e.id === msg.event.id ? { ...e, ...msg.event } : e))
          );
          this.timelineItems.update((list) =>
            list.map((item) => (item.id === msg.event.id ? { ...item, ...msg.event } : item))
          );
        }
      } catch {}
    };

    return () => {
      eventSource.close();
    };
  }

  // Logs
  fetchLogs(limit = 50): Observable<LogEntry[]> {
    return this.http.get<LogEntry[]>(`/api/logs?limit=${limit}`).pipe(
      tap((l) => this.logs.set(l))
    );
  }

  refreshAll() {
    this.fetchHealth().subscribe();
    this.fetchPresets().subscribe();
    this.fetchPtzConfig().subscribe();
    this.fetchPtzMetrics().subscribe();
    this.fetchDays().subscribe();
    this.fetchStorage().subscribe();
    this.fetchLogs().subscribe();
    this.fetchLight().subscribe();
    this.fetchDayNight().subscribe();
    this.fetchRecorderStatus().subscribe();
    this.fetchEvents().subscribe();
    this.fetchAiStatus().subscribe();
  }
}
