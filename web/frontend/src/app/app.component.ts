import {
  Component,
  OnInit,
  OnDestroy,
  AfterViewInit,
  HostListener,
  NgZone,
  inject,
  signal,
  ElementRef,
  ViewChild,
  ViewContainerRef,
  ComponentRef,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import Hls from 'hls.js';
import { NvrService } from './services/nvr.service';
import {
  SegmentInfo,
  DaySummary,
  PresetInfo,
  MotionEvent,
  TimelineItem,
  TimelinePagination,
  EventRecordingMatch,
  LiveOverlayState,
  ThemeSkin,
  EffectiveSettings,
  CameraTestResult,
  StorageValidationResult,
} from './models/nvr.models';
import {
  LiveDetectionTracker,
  computeEffectiveBoxTtlMs,
  computeRenderedMediaRect,
  computeSyncedOverlayDelayMs,
  renderLiveDetectionsOnCanvas,
  validateLiveAiFramePayload,
  validateLiveAiStatusPayload,
} from './utils/live-overlay.utils';
import type { StatsDrilldownEvent } from './stats/stats-dashboard.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
})
export class AppComponent implements OnInit, OnDestroy, AfterViewInit {
  public nvr = inject(NvrService);
  private ngZone = inject(NgZone);
  public readonly Math = Math;

  // Tab navigation
  activeTab = signal<'live' | 'recordings' | 'events' | 'stats' | 'system'>('live');

  // Login form
  loginUser = '';
  loginPass = '';
  loginError = signal<string>('');

  // Recorder control
  recorderLoading = signal<boolean>(false);

  // Light control
  lightLoading = signal<boolean>(false);

  // Selected snapshot for preview modal
  selectedSnapshotModal = signal<{
    url: string;
    boxUrl?: string;
    rawUrl?: string;
    showingBox?: boolean;
    title: string;
    aiLabel?: string;
  } | null>(null);

  // Motion stream cleanup
  private cleanupMotionStream?: () => void;

  // Live stream state
  selectedStream = signal<'c2l_hd' | 'c2l_sd'>('c2l_hd');
  streamMode = signal<'mse' | 'hls' | 'snapshot'>('mse');
  liveStats = signal<{ status: string; latency: string; buffer: string }>({
    status: 'Iniciando...',
    latency: '0s',
    buffer: '0s',
  });
  snapshotLoopUrl = signal<string>('/api/snapshot');

  // Audio State & Volume
  isMuted = signal<boolean>(true);
  volume = signal<number>(1.0);

  // HUD & OSD Overlay toggle
  showOverlayIndicators = signal<boolean>(
    typeof localStorage !== 'undefined' && localStorage.getItem('nvr_show_overlay_indicators') === 'true'
  );

  // Screen proportion (image vs controls) & compact UI preferences
  imageRatio = signal<number>(100);
  compactControls = signal<boolean>(true);
  videoFitMode = signal<'contain' | 'cover'>('contain');
  showLayoutBar = signal<boolean>(false);

  @ViewChild('liveVideo') liveVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('liveSnapshotImg') liveSnapshotImgRef?: ElementRef<HTMLImageElement>;
  @ViewChild('livePlayerWrapper') livePlayerWrapperRef?: ElementRef<HTMLDivElement>;
  @ViewChild('liveAiCanvas') liveAiCanvasRef?: ElementRef<HTMLCanvasElement>;
  private liveWs?: WebSocket;
  private mediaSource?: MediaSource;
  private sourceBuffer?: SourceBuffer;
  private bufferQueue: ArrayBuffer[] = [];
  private reconnectTimer: any = null;
  private hlsInstance?: Hls;
  private snapshotInterval: any = null;
  private isDestroyed = false;

  // Live AI Overlay state & off-zone render loop
  liveAiEnabled = signal<boolean>(
    typeof localStorage !== 'undefined' && localStorage.getItem('nvr_live_ai_enabled') === 'true'
  );
  liveAiShowStatic = signal<boolean>(
    typeof localStorage !== 'undefined' && localStorage.getItem('nvr_live_ai_show_static') === 'true'
  );
  liveAiDelayMs = signal<number>(350);
  liveAiState = signal<LiveOverlayState>('idle');
  liveAiRealFps = signal<number>(0);
  liveAiErrorReason = signal<string | null>(null);
  liveAiCounts = signal<{ persona: number; animal: number; vehiculo: number; staticCount: number }>({
    persona: 0,
    animal: 0,
    vehiculo: 0,
    staticCount: 0,
  });
  private liveAiBoxTtlMs = 750;
  private liveAiEffectiveFps = 4;
  private liveAiViewerId = `v_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  private liveAiEventSource?: EventSource;
  private liveAiHeartbeatTimer: any = null;
  private liveAiRafId: number | null = null;
  private liveAiResizeObserver?: ResizeObserver;
  private liveAiTracker = new LiveDetectionTracker();
  private lastDrawnCssW = 0;
  private lastDrawnCssH = 0;
  private lastDrawnDpr = 0;
  private mseCurrentLatencyMs = 0;

  // System Config (Camera IP, Recordings dir, etc.)
  configCameraHost = '';
  configCameraPort = 80;
  configRecordingsDir = '/home/chkdsk/c2l_nvr/recordings';
  configRetentionDays = 7;
  configSaving = signal<boolean>(false);
  configMsg = signal<string>('');
  configMsgIsError = signal<boolean>(false);

  // PTZ state
  ptzSpeed = 5;
  ptzContinuous = false;
  isHolding = false;
  holdInterval: any = null;
  private activeHoldAction: string | null = null;
  ptzMoveInFlight = signal<boolean>(false);
  ptzClientRttMs = signal<number | null>(null);
  ptzConfigSaving = signal<boolean>(false);
  ptzConfigSavedMsg = signal<string>('');
  private ptzConfigMsgTimer: any = null;

  // Digital Zoom & Pan state
  digitalZoom = signal<number>(1.0);
  zoomPanX = signal<number>(0);
  zoomPanY = signal<number>(0);
  isPanning = false;
  panStartX = 0;
  panStartY = 0;

  // Preset editor modal
  editingPreset = signal<PresetInfo | null>(null);
  presetNameInput = '';
  presetEmojiInput = '🎯';
  readonly presetEmojiOptions = [
    '🎯', '🏠', '🚪', '🔒', '🚗', '🌳', '📦', '🐶',
    '⚡', '👀', '🛋️', '🛣️', '🪟', '💡', '🚨', '📸',
  ];

  // Recordings & Player state
  activeSegment = signal<SegmentInfo | null>(null);
  playbackSpeed = 1.0;
  playerState = signal<'idle' | 'loading' | 'playing' | 'paused' | 'waiting' | 'error'>('idle');
  playerErrorMsg = signal<string>('');
  playerMuted = signal<boolean>(true);
  private pendingMainSeek: number | null = null;
  @ViewChild('videoPlayer') videoPlayerRef!: ElementRef<HTMLVideoElement>;

  // Timeline & Event Mini-Player State
  timelineViewMode = signal<'timeline' | 'cards'>('cards');
  timelineSort = signal<'asc' | 'desc'>('desc');
  timelineDateFilter = signal<string>('');
  timelineSearchFilter = signal<string>('');
  timelineCategoryFilter = signal<string>('');
  timelineFromUtcFilter = signal<string>('');
  timelineToUtcFilter = signal<string>('');
  timelineClassFilter = signal<string>('');
  timelineMinConfFilter = signal<number>(0);
  timelineDayNightFilter = signal<'day' | 'night' | ''>('');
  timelineDrilldownLabel = signal<string>('');
  timelinePage = signal<number>(1);
  timelineLimit = signal<number>(20);

  // Lazy Stats module state
  statsChunkLoading = signal<boolean>(false);
  statsChunkError = signal<string>('');
  @ViewChild('statsHost', { read: ViewContainerRef }) statsHostRef?: ViewContainerRef;
  private statsCompRef: ComponentRef<any> | null = null;
  private statsDrillSub?: { unsubscribe(): void };

  selectedEvent = signal<TimelineItem | null>(null);
  miniPlayerState = signal<'idle' | 'loading' | 'playing' | 'paused' | 'waiting' | 'error' | 'no_recording'>('idle');
  miniPlayerMuted = signal<boolean>(true);
  miniPlayerErrorMsg = signal<string>('');

  // Clip Export Modal state
  exportingSegment = signal<SegmentInfo | null>(null);
  clipStartSeconds = 0;
  clipDurationSeconds = 60;
  exportingLoading = signal<boolean>(false);
  exportedDownloadUrl = signal<string | null>(null);

  // Delete Day Confirmation Modal state
  deletingDay = signal<DaySummary | null>(null);
  deleteDayLoading = signal<boolean>(false);

  // Manual quick recording & UI Skin state
  themeSkin = signal<ThemeSkin>('default');
  settingsSection = signal<'camera' | 'recordings' | 'presets' | 'ai' | 'appearance' | 'system'>('camera');
  effectiveSettings = signal<EffectiveSettings | null>(null);
  settingsBaseline = signal<string>('');
  settingsSavedAt = signal<string | null>(null);
  cameraTestResult = signal<CameraTestResult | null>(null);
  storageTestResult = signal<StorageValidationResult | null>(null);
  cameraTesting = signal(false);
  storageTesting = signal(false);
  configCameraUser = 'admin';
  configNewCameraPass = '';
  configRecordingMode: 'continuous' | 'motion' | 'paused' = 'motion';
  presetsDraft = signal<PresetInfo[]>([]);
  presetsSaving = signal(false);
  presetsMsg = signal('');
  manualRecordLoading = signal<boolean>(false);
  manualElapsedText = signal<string>('00:00');
  manualLastSavedMsg = signal<string>('');
  private manualElapsedInterval: any = null;
  private manualSavedTimeout: any = null;

  // Polling intervals
  private healthInterval: any = null;

  ngOnInit() {
    try {
      const storedVol = localStorage.getItem('nvr_audio_volume');
      if (storedVol !== null) {
        const v = parseFloat(storedVol);
        if (!isNaN(v) && v >= 0 && v <= 1) {
          this.volume.set(v);
        }
      }
      const storedMuted = localStorage.getItem('nvr_audio_muted');
      if (storedMuted !== null) {
        this.isMuted.set(storedMuted === 'true');
      }
      const storedSkin = localStorage.getItem('nvr_theme_skin');
      if (storedSkin === 'cyberpunk' || storedSkin === 'default') {
        this.applyThemeSkin(storedSkin);
      }
      const storedPtzSpeed = localStorage.getItem('nvr_ptz_speed');
      if (storedPtzSpeed !== null) {
        const s = parseInt(storedPtzSpeed, 10);
        if (!isNaN(s) && s >= 1 && s <= 8) this.ptzSpeed = s;
      }
      const storedPtzCont = localStorage.getItem('nvr_ptz_continuous');
      if (storedPtzCont !== null) {
        this.ptzContinuous = storedPtzCont === 'true';
      }
      const storedRatio = localStorage.getItem('nvr_image_ratio_v2');
      if (storedRatio !== null) {
        const r = parseInt(storedRatio, 10);
        if (r === 100 || (!isNaN(r) && r >= 65 && r <= 90)) {
          this.imageRatio.set(r);
        }
      }
      const storedCompact = localStorage.getItem('nvr_compact_controls');
      if (storedCompact !== null) {
        this.compactControls.set(storedCompact === 'true');
      }
      const storedFit = localStorage.getItem('nvr_video_fit');
      if (storedFit === 'contain' || storedFit === 'cover') {
        this.videoFitMode.set(storedFit);
      }
      const storedAiDelay = localStorage.getItem('nvr_live_ai_delay_ms');
      if (storedAiDelay !== null) {
        const d = parseInt(storedAiDelay, 10);
        if (!isNaN(d) && d >= 0 && d <= 1500) {
          this.liveAiDelayMs.set(d);
        }
      }
    } catch {}

    this.manualElapsedInterval = setInterval(() => {
      const st = this.nvr.recorderStatus();
      if (st.isRecordingManual && st.manualStartedAt) {
        const diffSec = Math.max(0, Math.floor((Date.now() - new Date(st.manualStartedAt).getTime()) / 1000));
        const mins = Math.floor(diffSec / 60).toString().padStart(2, '0');
        const secs = (diffSec % 60).toString().padStart(2, '0');
        this.manualElapsedText.set(`${mins}:${secs}`);
      } else {
        this.manualElapsedText.set('00:00');
      }
    }, 1000);

    this.nvr.checkAuth().subscribe((user) => {
      if (user) {
        this.nvr.refreshAll();
        this.loadConfig();
        this.loadPtzConfigFromServer();
        this.startHealthPolling();
        this.cleanupMotionStream = this.nvr.initMotionLiveStream();
        try {
          const tabParam = new URLSearchParams(window.location.search).get('tab');
          if (tabParam === 'stats' || tabParam === 'events' || tabParam === 'recordings' || tabParam === 'system') {
            this.selectTab(tabParam);
            return;
          }
        } catch {}
        setTimeout(() => this.initLivePlayer(), 150);
      }
    });
  }

  ngAfterViewInit() {
    if (this.nvr.currentUser() && this.activeTab() === 'live') {
      setTimeout(() => this.initLivePlayer(), 150);
    }
  }

  ngOnDestroy() {
    this.isDestroyed = true;
    if (this.manualElapsedInterval) {
      clearInterval(this.manualElapsedInterval);
      this.manualElapsedInterval = null;
    }
    if (this.manualSavedTimeout) {
      clearTimeout(this.manualSavedTimeout);
      this.manualSavedTimeout = null;
    }
    if (this.ptzConfigMsgTimer) {
      clearTimeout(this.ptzConfigMsgTimer);
      this.ptzConfigMsgTimer = null;
    }
    if (this.cleanupMotionStream) {
      this.cleanupMotionStream();
      this.cleanupMotionStream = undefined;
    }
    this.unmountStatsComponent();
    this.stopHealthPolling();
    this.stopHolding();
    this.stopLiveAiOverlay();
    this.destroyLiveStream();
  }

  @HostListener('window:beforeunload')
  onBeforeUnload() {
    this.stopLiveAiOverlay();
  }

  startHealthPolling() {
    this.stopHealthPolling();
    this.healthInterval = setInterval(() => {
      if (this.nvr.currentUser()) {
        this.nvr.fetchHealth().subscribe();
        this.nvr.fetchStorage().subscribe();
        this.nvr.fetchLight().subscribe();
        this.nvr.fetchRecorderStatus().subscribe();
      }
    }, 8000);
  }

  stopHealthPolling() {
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
  }

  // Auth
  onLogin() {
    this.loginError.set('');
    if (!this.loginUser || !this.loginPass) {
      this.loginError.set('Ingresa usuario y contraseña.');
      return;
    }
    this.nvr.login(this.loginUser, this.loginPass).subscribe({
      next: () => {
        this.loginPass = '';
        this.loadPtzConfigFromServer();
        this.startHealthPolling();
        this.cleanupMotionStream = this.nvr.initMotionLiveStream();
        setTimeout(() => this.initLivePlayer(), 150);
      },
      error: (err) => {
        this.loginError.set(err.error?.error || 'Error al iniciar sesión');
      },
    });
  }

  onLogout() {
    if (this.cleanupMotionStream) {
      this.cleanupMotionStream();
      this.cleanupMotionStream = undefined;
    }
    this.unmountStatsComponent();
    this.stopLiveAiOverlay();
    this.destroyLiveStream();
    this.nvr.logout().subscribe(() => {
      this.stopHealthPolling();
    });
  }

  // Navigation & Tabs
  selectTab(tab: 'live' | 'recordings' | 'events' | 'stats' | 'system') {
    if (this.activeTab() === 'live' && tab !== 'live') {
      this.stopLiveAiOverlay();
      this.destroyLiveStream();
    }
    if (this.activeTab() === 'stats' && tab !== 'stats') {
      this.unmountStatsComponent();
    }
    this.activeTab.set(tab);
    if (tab === 'live') {
      setTimeout(() => this.initLivePlayer(), 150);
    } else if (tab === 'events') {
      this.nvr.fetchEvents().subscribe();
      this.nvr.fetchAiStatus().subscribe();
      this.loadTimeline();
    } else if (tab === 'stats') {
      setTimeout(() => void this.mountStatsComponent(), 0);
    }
  }

  private async mountStatsComponent() {
    if (!this.statsHostRef || this.isDestroyed) return;
    this.statsChunkLoading.set(true);
    this.statsChunkError.set('');
    try {
      const { StatsDashboardComponent } = await import('./stats/stats-dashboard.component');
      if (this.activeTab() !== 'stats' || !this.statsHostRef || this.isDestroyed) return;
      this.unmountStatsComponent();
      this.statsCompRef = this.statsHostRef.createComponent(StatsDashboardComponent);
      this.statsCompRef.setInput('themeSkin', this.themeSkin());
      this.statsDrillSub = this.statsCompRef.instance.drilldownToEvents.subscribe((ev: StatsDrilldownEvent) => {
        this.onStatsDrilldown(ev);
      });
      this.statsChunkLoading.set(false);
    } catch (err: any) {
      this.statsChunkLoading.set(false);
      this.statsChunkError.set(err?.message || 'No se pudo cargar el módulo de estadísticas.');
    }
  }

  private unmountStatsComponent() {
    this.statsDrillSub?.unsubscribe();
    this.statsDrillSub = undefined;
    if (this.statsCompRef) {
      this.statsCompRef.destroy();
      this.statsCompRef = null;
    }
    this.statsHostRef?.clear();
  }

  onStatsDrilldown(ev: StatsDrilldownEvent) {
    this.timelineDateFilter.set('');
    this.timelineSearchFilter.set('');
    this.timelineCategoryFilter.set(ev.category || '');
    this.timelineClassFilter.set(ev.aiClass || '');
    this.timelineFromUtcFilter.set(ev.fromUtc || '');
    this.timelineToUtcFilter.set(ev.toUtc || '');
    this.timelineMinConfFilter.set(ev.minConfidence || 0);
    this.timelineDayNightFilter.set(ev.dayNight || '');
    this.timelineDrilldownLabel.set(ev.label);
    this.timelinePage.set(1);
    this.selectTab('events');
  }

  // Audio Controls & Volume
  toggleMute() {
    const video = this.liveVideoRef?.nativeElement;
    const newMuted = !this.isMuted();
    this.isMuted.set(newMuted);
    try {
      localStorage.setItem('nvr_audio_muted', String(newMuted));
    } catch {}

    if (video) {
      video.muted = newMuted;
      video.volume = this.volume();
      if (!newMuted) {
        video.play().catch(() => {});
      }
    }
  }

  onVolumeChange(event: Event) {
    const input = event.target as HTMLInputElement;
    const val = parseFloat(input.value);
    this.volume.set(val);
    try {
      localStorage.setItem('nvr_audio_volume', String(val));
    } catch {}

    const video = this.liveVideoRef?.nativeElement;
    if (video) {
      video.volume = val;
      if (val > 0 && this.isMuted()) {
        this.toggleMute();
      }
    }
  }

  onUserFirstGesture() {
    try {
      const prefMuted = localStorage.getItem('nvr_audio_muted');
      if (prefMuted === 'false') {
        const video = this.liveVideoRef?.nativeElement;
        if (video && video.muted) {
          video.muted = false;
          video.volume = this.volume();
          this.isMuted.set(false);
        }
      }
    } catch {}
  }

  toggleOverlayIndicators() {
    const next = !this.showOverlayIndicators();
    this.showOverlayIndicators.set(next);
    try {
      localStorage.setItem('nvr_show_overlay_indicators', String(next));
    } catch {}
  }

  // Screen proportion & UI compactness controls
  toggleLayoutBar() {
    this.showLayoutBar.update((v) => !v);
  }

  setImageRatio(ratio: number) {
    const clamped = ratio >= 95 ? 100 : Math.min(90, Math.max(65, Math.round(ratio)));
    this.imageRatio.set(clamped);
    try {
      localStorage.setItem('nvr_image_ratio_v2', String(clamped));
    } catch {}
  }

  onImageRatioInput(event: Event) {
    const val = parseInt((event.target as HTMLInputElement).value, 10);
    if (!isNaN(val)) {
      this.setImageRatio(val);
    }
  }

  toggleCompactControls() {
    const next = !this.compactControls();
    this.compactControls.set(next);
    try {
      localStorage.setItem('nvr_compact_controls', String(next));
    } catch {}
  }

  toggleVideoFitMode() {
    const next = this.videoFitMode() === 'cover' ? 'contain' : 'cover';
    this.videoFitMode.set(next);
    try {
      localStorage.setItem('nvr_video_fit', next);
    } catch {}
  }

  getLiveGridColumns(): string {
    const ratio = this.imageRatio();
    if (ratio >= 100) return 'minmax(0, 1fr)';
    return `minmax(0, ${ratio}fr) minmax(210px, ${100 - ratio}fr)`;
  }

  // Light Control (Deprecated/Inferred)
  toggleLight() {
    if (this.lightLoading()) return;
    this.lightLoading.set(true);
    const target = !this.nvr.light().on;
    this.nvr.setLight(target).subscribe({
      next: () => {
        this.lightLoading.set(false);
      },
      error: (err) => {
        console.error('Error al cambiar luz:', err);
        this.lightLoading.set(false);
      },
    });
  }

  // Recorder Mode Control
  setRecordingMode(mode: 'continuous' | 'motion' | 'ia' | 'paused') {
    this.recorderLoading.set(true);
    this.nvr.setRecorderMode(mode).subscribe({
      next: () => {
        this.recorderLoading.set(false);
      },
      error: (err) => {
        console.error('Error al cambiar modo de grabación:', err);
        this.recorderLoading.set(false);
      },
    });
  }

  // Independent Manual Quick Record (PTZ panel)
  toggleManualRecord() {
    if (this.manualRecordLoading()) return;
    this.manualRecordLoading.set(true);
    this.nvr.toggleManualRecording().subscribe({
      next: (res) => {
        this.manualRecordLoading.set(false);
        if (res.fileName) {
          this.manualLastSavedMsg.set(`Guardado: ${res.fileName}`);
          if (this.manualSavedTimeout) clearTimeout(this.manualSavedTimeout);
          this.manualSavedTimeout = setTimeout(() => this.manualLastSavedMsg.set(''), 5000);
        }
      },
      error: (err) => {
        console.error('Error en grabación rápida manual:', err);
        this.manualRecordLoading.set(false);
      },
    });
  }

  // UI Skin Switcher (Oscuro | Claro | Wasteland)
  setThemeSkin(skin: ThemeSkin, persistToBackend = true) {
    this.applyThemeSkin(skin);
    try {
      localStorage.setItem('nvr_theme_skin', skin);
    } catch {}
    if (persistToBackend && this.nvr.currentUser()) {
      this.nvr.saveSettings({ ui: { themeSkin: skin } }).subscribe({ error: () => {} });
    }
  }

  toggleThemeSkin() {
    const order: ThemeSkin[] = ['default', 'light', 'wasteland', 'cyberpunk', 'coquette'];
    const idx = order.indexOf(this.themeSkin());
    const nextSkin = order[(idx + 1) % order.length];
    this.setThemeSkin(nextSkin);
  }

  private applyThemeSkin(skin: ThemeSkin) {
    this.themeSkin.set(skin);
    if (typeof document !== 'undefined') {
      if (skin === 'default') {
        document.documentElement.removeAttribute('data-theme');
      } else {
        document.documentElement.setAttribute('data-theme', skin);
      }
    }
  }

  // Snapshot modal for events
  openSnapshotModal(url: string, title: string) {
    this.selectedSnapshotModal.set({ url, title });
  }

  openEventSnapshotModal(item: TimelineItem) {
    const rawUrl = item.snapshot_path
      ? `/api/events/${item.id}/snapshot?variant=raw`
      : (item.recording.thumbUrl || '');
    const hasBox = Boolean(item.ai_snapshot_path);
    const boxUrl = hasBox ? `/api/events/${item.id}/snapshot?variant=box` : undefined;
    const aiLabel = item.ai_class && item.ai_confidence
      ? `${this.formatAiCategoryIcon(item.ai_category)} ${item.ai_class} (${Math.round(item.ai_confidence * 100)}%)`
      : undefined;

    this.selectedSnapshotModal.set({
      url: boxUrl || rawUrl,
      boxUrl,
      rawUrl,
      showingBox: hasBox,
      title: `Captura Evento #${item.id} (${item.start_time.slice(0, 19).replace('T', ' ')})`,
      aiLabel,
    });
  }

  toggleSnapshotBoxVariant() {
    const cur = this.selectedSnapshotModal();
    if (!cur || !cur.boxUrl || !cur.rawUrl) return;
    const nextBox = !cur.showingBox;
    this.selectedSnapshotModal.set({
      ...cur,
      showingBox: nextBox,
      url: nextBox ? cur.boxUrl : cur.rawUrl,
    });
  }

  closeSnapshotModal() {
    this.selectedSnapshotModal.set(null);
  }

  formatAiCategoryIcon(cat?: string | null): string {
    if (cat === 'persona') return '🧑';
    if (cat === 'animal') return '🐾';
    if (cat === 'vehiculo') return '🚗';
    return '👁️';
  }

  getEventThumbSrc(item: TimelineItem): string | null {
    if (item.ai_snapshot_path) {
      return `/api/events/${item.id}/snapshot?variant=box`;
    }
    if (item.recording?.hasRecording && item.recording.thumbUrl) {
      return item.recording.thumbUrl;
    }
    if (item.snapshot_path) {
      return `/api/events/${item.id}/snapshot?variant=raw`;
    }
    return null;
  }

  // Legacy Recorder Control (toggles continuous <-> paused)
  toggleRecorder() {
    const isPaused = this.nvr.recorderStatus().mode === 'paused';
    const nextMode = isPaused ? 'continuous' : 'paused';
    this.setRecordingMode(nextMode);
  }

  // Stream Controls
  changeMode(mode: 'mse' | 'hls' | 'snapshot') {
    this.streamMode.set(mode);
    this.initLivePlayer();
  }

  changeStream(stream: 'c2l_hd' | 'c2l_sd') {
    this.selectedStream.set(stream);
    this.initLivePlayer();
  }

  initLivePlayer() {
    if (this.activeTab() !== 'live' || !this.nvr.currentUser()) return;
    const mode = this.streamMode();
    const stream = this.selectedStream();
    if (mode === 'mse') {
      this.startMsePlayer(stream);
    } else if (mode === 'hls') {
      this.startHlsPlayer(stream);
    } else if (mode === 'snapshot') {
      this.startSnapshotLoop();
    }
    if (this.liveAiEnabled()) {
      setTimeout(() => this.startLiveAiOverlay(), 50);
    }
  }

  // =========================================================================
  // Live AI Overlay Controls, Heartbeat & Canvas Rendering
  // =========================================================================

  toggleLiveAi() {
    const next = !this.liveAiEnabled();
    this.liveAiEnabled.set(next);
    try {
      localStorage.setItem('nvr_live_ai_enabled', String(next));
    } catch {}
    if (next) {
      this.startLiveAiOverlay();
    } else {
      this.stopLiveAiOverlay();
    }
  }

  toggleLiveAiStatic() {
    const next = !this.liveAiShowStatic();
    this.liveAiShowStatic.set(next);
    try {
      localStorage.setItem('nvr_live_ai_show_static', String(next));
    } catch {}
  }

  onLiveAiDelayInput(event: Event) {
    const val = parseInt((event.target as HTMLInputElement).value, 10);
    if (!isNaN(val)) {
      const clamped = Math.max(0, Math.min(1500, val));
      this.liveAiDelayMs.set(clamped);
      try {
        localStorage.setItem('nvr_live_ai_delay_ms', String(clamped));
      } catch {}
    }
  }

  startLiveAiOverlay() {
    if (!this.liveAiEnabled() || this.activeTab() !== 'live' || !this.nvr.currentUser() || this.isDestroyed) {
      return;
    }
    if (this.liveAiEventSource) return;

    this.liveAiState.set('live_loading');
    this.liveAiTracker.clear();

    this.ngZone.runOutsideAngular(() => {
      const url = `/api/ai/live/stream?viewerId=${encodeURIComponent(this.liveAiViewerId)}`;
      const es = new EventSource(url);
      this.liveAiEventSource = es;

      es.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          const statusMsg = validateLiveAiStatusPayload(parsed);
          if (statusMsg) {
            if (statusMsg.config?.boxTtlMs && statusMsg.config.boxTtlMs >= 200) {
              this.liveAiBoxTtlMs = statusMsg.config.boxTtlMs;
            }
            if (statusMsg.effective_fps) {
              this.liveAiEffectiveFps = statusMsg.effective_fps;
            }
            if (
              statusMsg.config?.defaultDelayMs !== undefined &&
              typeof localStorage !== 'undefined' &&
              localStorage.getItem('nvr_live_ai_delay_ms') === null
            ) {
              this.ngZone.run(() => this.liveAiDelayMs.set(statusMsg.config!.defaultDelayMs));
            }
            if (
              this.liveAiState() !== statusMsg.status ||
              this.liveAiRealFps() !== (statusMsg.real_fps || 0) ||
              this.liveAiErrorReason() !== (statusMsg.lastError || null)
            ) {
              this.ngZone.run(() => {
                this.liveAiState.set(statusMsg.status);
                this.liveAiRealFps.set(statusMsg.real_fps || 0);
                this.liveAiErrorReason.set(statusMsg.lastError || null);
              });
            }
            return;
          }

          const frameMsg = validateLiveAiFramePayload(parsed);
          if (!frameMsg) return;

          if (frameMsg.effective_fps) {
            this.liveAiEffectiveFps = frameMsg.effective_fps;
          }

          const effectiveDelay = computeSyncedOverlayDelayMs(
            this.streamMode(),
            this.liveAiDelayMs(),
            this.mseCurrentLatencyMs,
            frameMsg.pipeline_age_ms ?? frameMsg.inference_ms
          );

          this.liveAiTracker.enqueueFrame(frameMsg, performance.now(), effectiveDelay);

          if (
            this.liveAiState() !== frameMsg.status ||
            this.liveAiRealFps() !== frameMsg.real_fps ||
            this.liveAiErrorReason() !== null
          ) {
            this.ngZone.run(() => {
              this.liveAiState.set(frameMsg.status);
              this.liveAiRealFps.set(frameMsg.real_fps);
              this.liveAiErrorReason.set(null);
            });
          }
        } catch {}
      };

      es.onerror = () => {
        if (this.liveAiEnabled() && this.liveAiState() !== 'ai_unavailable') {
          this.ngZone.run(() => this.liveAiState.set('ai_unavailable'));
        }
      };

      this.liveAiHeartbeatTimer = setInterval(() => {
        if (this.liveAiEnabled() && !this.isDestroyed) {
          this.nvr.sendLiveAiHeartbeat(this.liveAiViewerId).subscribe({ error: () => {} });
        }
      }, 10000);

      const wrapperEl = this.livePlayerWrapperRef?.nativeElement;
      if (wrapperEl && typeof ResizeObserver !== 'undefined') {
        this.liveAiResizeObserver = new ResizeObserver(() => {
          this.syncLiveAiCanvasSize();
        });
        this.liveAiResizeObserver.observe(wrapperEl);
      }
      this.syncLiveAiCanvasSize();

      const drawTick = (nowMs: number) => {
        if (!this.liveAiEnabled() || this.isDestroyed) {
          this.liveAiRafId = null;
          return;
        }
        const effTtl = computeEffectiveBoxTtlMs(
          this.liveAiBoxTtlMs,
          this.liveAiRealFps(),
          this.liveAiEffectiveFps
        );
        this.liveAiTracker.flushDueFrames(nowMs, effTtl);
        this.renderLiveAiOverlayFrame(nowMs, effTtl);
        this.liveAiRafId = requestAnimationFrame(drawTick);
      };
      this.liveAiRafId = requestAnimationFrame(drawTick);
    });
  }

  stopLiveAiOverlay() {
    const hadSession = Boolean(this.liveAiEventSource || this.liveAiHeartbeatTimer);
    if (this.liveAiRafId !== null) {
      cancelAnimationFrame(this.liveAiRafId);
      this.liveAiRafId = null;
    }
    if (this.liveAiResizeObserver) {
      this.liveAiResizeObserver.disconnect();
      this.liveAiResizeObserver = undefined;
    }
    if (this.liveAiHeartbeatTimer) {
      clearInterval(this.liveAiHeartbeatTimer);
      this.liveAiHeartbeatTimer = null;
    }
    if (this.liveAiEventSource) {
      this.liveAiEventSource.close();
      this.liveAiEventSource = undefined;
    }
    if (hadSession) {
      this.nvr.stopLiveAiViewer(this.liveAiViewerId);
    }
    this.liveAiTracker.clear();
    this.clearLiveAiCanvas();
    this.liveAiState.set('idle');
    this.liveAiRealFps.set(0);
    this.liveAiErrorReason.set(null);
    this.liveAiCounts.set({ persona: 0, animal: 0, vehiculo: 0, staticCount: 0 });
  }

  private syncLiveAiCanvasSize() {
    const wrapper = this.livePlayerWrapperRef?.nativeElement;
    const canvas = this.liveAiCanvasRef?.nativeElement;
    if (!wrapper || !canvas) return;
    const cssW = wrapper.clientWidth;
    const cssH = wrapper.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cssW !== this.lastDrawnCssW || cssH !== this.lastDrawnCssH || dpr !== this.lastDrawnDpr) {
      canvas.width = Math.max(1, Math.round(cssW * dpr));
      canvas.height = Math.max(1, Math.round(cssH * dpr));
      this.lastDrawnCssW = cssW;
      this.lastDrawnCssH = cssH;
      this.lastDrawnDpr = dpr;
    }
  }

  private clearLiveAiCanvas() {
    const canvas = this.liveAiCanvasRef?.nativeElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  private renderLiveAiOverlayFrame(nowMs: number, effectiveTtlMs: number) {
    const wrapper = this.livePlayerWrapperRef?.nativeElement;
    const canvas = this.liveAiCanvasRef?.nativeElement;
    if (!wrapper || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    this.syncLiveAiCanvasSize();
    const cssW = wrapper.clientWidth;
    const cssH = wrapper.clientHeight;
    const dpr = this.lastDrawnDpr || 1;

    let mediaW = 0;
    let mediaH = 0;
    if (this.streamMode() === 'snapshot') {
      const img = this.liveSnapshotImgRef?.nativeElement;
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        mediaW = img.naturalWidth;
        mediaH = img.naturalHeight;
      }
    } else {
      const vid = this.liveVideoRef?.nativeElement;
      if (vid && vid.videoWidth > 0 && vid.videoHeight > 0) {
        mediaW = vid.videoWidth;
        mediaH = vid.videoHeight;
      }
    }
    if (mediaW <= 0 || mediaH <= 0) {
      mediaW = this.selectedStream() === 'c2l_hd' ? 1280 : 640;
      mediaH = this.selectedStream() === 'c2l_hd' ? 720 : 360;
    }

    const mediaRect = computeRenderedMediaRect(cssW, cssH, mediaW, mediaH, this.videoFitMode());
    const boxes = this.liveAiTracker.getRenderableBoxes(nowMs, effectiveTtlMs, this.liveAiShowStatic());
    renderLiveDetectionsOnCanvas(ctx, cssW, cssH, dpr, mediaRect, boxes);

    let persona = 0;
    let animal = 0;
    let vehiculo = 0;
    let staticCount = 0;
    for (const b of boxes) {
      if (b.static) {
        staticCount++;
      } else if (b.category === 'persona') {
        persona++;
      } else if (b.category === 'animal') {
        animal++;
      } else if (b.category === 'vehiculo') {
        vehiculo++;
      }
    }
    const prev = this.liveAiCounts();
    if (
      prev.persona !== persona ||
      prev.animal !== animal ||
      prev.vehiculo !== vehiculo ||
      prev.staticCount !== staticCount
    ) {
      this.ngZone.run(() => {
        this.liveAiCounts.set({ persona, animal, vehiculo, staticCount });
      });
    }
  }

  startMsePlayer(streamName: string) {
    this.destroyLiveStream();
    const video = this.liveVideoRef?.nativeElement;
    if (!video) return;

    video.muted = this.isMuted();
    video.volume = this.volume();
    this.liveStats.set({ status: 'Conectando...', latency: '0s', buffer: '0s' });

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/go2rtc/api/ws?src=${encodeURIComponent(streamName)}`;
    const ws = new WebSocket(wsUrl);
    this.liveWs = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      this.liveStats.set({ status: 'Sincronizando stream...', latency: '0s', buffer: '0s' });
      const supportedCodecs = [
        'avc1.640029', 'avc1.64002A', 'avc1.640033', 'avc1.4de028',
        'mp4a.40.2', 'opus'
      ].filter(codec => {
        try {
          return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`);
        } catch {
          return false;
        }
      }).join(',');
      ws.send(JSON.stringify({ type: 'mse', value: supportedCodecs || 'avc1.640029,mp4a.40.2' }));
    };

    const ms = new MediaSource();
    this.mediaSource = ms;
    video.src = URL.createObjectURL(ms);

    ms.addEventListener(
      'sourceopen',
      () => {
        URL.revokeObjectURL(video.src);
      },
      { once: true }
    );

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'mse' && msg.value) {
            const codec = msg.value;
            if (!this.sourceBuffer && ms.readyState === 'open') {
              const sb = ms.addSourceBuffer(codec);
              sb.mode = 'segments';
              this.sourceBuffer = sb;

              const appendFromQueue = () => {
                if (this.sourceBuffer && !this.sourceBuffer.updating && this.bufferQueue.length > 0) {
                  const chunk = this.bufferQueue.shift()!;
                  try {
                    this.sourceBuffer.appendBuffer(chunk);
                  } catch (e) {
                    console.warn('MSE append error:', e);
                  }
                }
              };

              sb.addEventListener('updateend', () => {
                if (video && sb.buffered.length > 0) {
                  const end = sb.buffered.end(sb.buffered.length - 1);
                  const start = sb.buffered.start(0);
                  const current = video.currentTime;
                  const latency = Math.max(0, end - current);
                  this.mseCurrentLatencyMs = latency * 1000;

                  this.liveStats.set({
                    status: 'En vivo (MSE Fluido)',
                    latency: `${latency.toFixed(2)}s`,
                    buffer: `${(end - start).toFixed(1)}s`,
                  });

                  // Ensure playback continues smoothly
                  if (video.paused) {
                    video.play().catch(() => {});
                  }

                  // Latency catch-up: keep MSE tight so live overlay stays locked to motion
                  if (current < start || latency > 1.8) {
                    // Far behind: seek close to the live edge
                    video.currentTime = Math.max(start, end - 0.2);
                    video.playbackRate = 1.0;
                  } else if (latency > 0.45) {
                    // Slightly behind: speed up gently by 6% without stutter
                    video.playbackRate = 1.06;
                  } else {
                    video.playbackRate = 1.0;
                  }

                  // Buffer management:
                  // Only evict when more than 25s accumulated.
                  // Always keep at least 15s behind current playhead!
                  if (end - start > 25 && !sb.updating) {
                    const safeEvictEnd = Math.min(end - 15, current - 5);
                    if (safeEvictEnd > start + 5) {
                      sb.remove(start, safeEvictEnd);
                      return;
                    }
                  }
                }
                appendFromQueue();
              });

              appendFromQueue();
            }
          }
        } catch (e) {
          console.error('Error handling go2rtc message:', e);
        }
      } else if (event.data instanceof ArrayBuffer) {
        if (this.sourceBuffer && !this.sourceBuffer.updating && this.bufferQueue.length === 0) {
          try {
            this.sourceBuffer.appendBuffer(event.data);
          } catch {
            this.bufferQueue.push(event.data);
          }
        } else {
          this.bufferQueue.push(event.data);
        }
      }
    };

    ws.onclose = () => {
      this.liveStats.set({ status: 'Reconectando stream...', latency: '-', buffer: '-' });
      if (!this.isDestroyed) {
        this.reconnectTimer = setTimeout(() => {
          if (this.activeTab() === 'live' && this.streamMode() === 'mse') {
            this.startMsePlayer(this.selectedStream());
          }
        }, 2000);
      }
    };
  }

  startHlsPlayer(streamName: string) {
    this.destroyLiveStream();
    const video = this.liveVideoRef?.nativeElement;
    if (!video) return;

    video.muted = this.isMuted();
    video.volume = this.volume();
    this.liveStats.set({ status: 'Iniciando HLS...', latency: '~2s', buffer: '-' });
    const hlsUrl = `/go2rtc/api/stream.m3u8?src=${encodeURIComponent(streamName)}`;

    if (Hls.isSupported()) {
      const hls = new Hls({
        liveSyncDurationCount: 2,
        maxLiveSyncPlaybackRate: 1.1,
      });
      this.hlsInstance = hls;
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
        this.liveStats.set({ status: 'En vivo (HLS)', latency: '~2s', buffer: 'OK' });
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          this.liveStats.set({ status: 'Reintentando HLS...', latency: '-', buffer: '-' });
          hls.startLoad();
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.play().catch(() => {});
      this.liveStats.set({ status: 'En vivo (HLS)', latency: '~2s', buffer: 'OK' });
    }
  }

  startSnapshotLoop() {
    this.destroyLiveStream();
    this.liveStats.set({ status: 'Snapshot (1s)', latency: '1.0s', buffer: '-' });
    this.snapshotLoopUrl.set(`/api/snapshot?t=${Date.now()}`);
    this.snapshotInterval = setInterval(() => {
      this.snapshotLoopUrl.set(`/api/snapshot?t=${Date.now()}`);
    }, 1000);
  }

  stopSnapshotLoop() {
    if (this.snapshotInterval) {
      clearInterval(this.snapshotInterval);
      this.snapshotInterval = null;
    }
  }

  destroyLiveStream() {
    this.stopSnapshotLoop();
    this.mseCurrentLatencyMs = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.liveWs) {
      this.liveWs.onclose = null;
      this.liveWs.onerror = null;
      this.liveWs.onmessage = null;
      this.liveWs.close();
      this.liveWs = undefined;
    }
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = undefined;
    }
    this.bufferQueue = [];
    if (this.sourceBuffer) {
      try {
        if (this.mediaSource && this.mediaSource.readyState === 'open') {
          this.mediaSource.removeSourceBuffer(this.sourceBuffer);
        }
      } catch {}
      this.sourceBuffer = undefined;
    }
    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch {}
      this.mediaSource = undefined;
    }
    if (this.liveVideoRef?.nativeElement) {
      this.liveVideoRef.nativeElement.src = '';
      this.liveVideoRef.nativeElement.load();
    }
  }

  // Snapshot
  downloadSnapshot() {
    const a = document.createElement('a');
    a.href = `/api/snapshot?t=${Date.now()}`;
    a.download = `snapshot_${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  toggleFullscreen(elem: HTMLElement) {
    if (!document.fullscreenElement) {
      elem.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  // PTZ Config & Control
  loadPtzConfigFromServer() {
    this.nvr.fetchPtzConfig().subscribe({
      next: (cfg) => {
        this.ptzSpeed = cfg.speed;
        this.ptzContinuous = cfg.continuous;
        try {
          localStorage.setItem('nvr_ptz_speed', String(cfg.speed));
          localStorage.setItem('nvr_ptz_continuous', String(cfg.continuous));
        } catch {}
      },
      error: () => {},
    });
  }

  savePtzConfig() {
    if (this.ptzConfigSaving()) return;
    this.ptzConfigSaving.set(true);
    this.ptzConfigSavedMsg.set('');
    const speed = Math.min(8, Math.max(1, Number(this.ptzSpeed) || 5));
    const continuous = !!this.ptzContinuous;
    this.ptzSpeed = speed;
    this.ptzContinuous = continuous;

    try {
      localStorage.setItem('nvr_ptz_speed', String(speed));
      localStorage.setItem('nvr_ptz_continuous', String(continuous));
    } catch {}

    this.nvr.savePtzConfig(speed, continuous).subscribe({
      next: () => {
        this.ptzConfigSaving.set(false);
        this.ptzConfigSavedMsg.set('Guardado');
        if (this.ptzConfigMsgTimer) clearTimeout(this.ptzConfigMsgTimer);
        this.ptzConfigMsgTimer = setTimeout(() => this.ptzConfigSavedMsg.set(''), 3000);
      },
      error: (err) => {
        console.warn('Error guardando config PTZ:', err);
        this.ptzConfigSaving.set(false);
      },
    });
  }

  refreshPtzMetrics() {
    this.nvr.fetchPtzMetrics().subscribe({ error: () => {} });
  }

  private sendPtzMoveCommand(action: string, step: number) {
    const start = performance.now();
    this.ptzMoveInFlight.set(true);
    this.nvr.movePtz(action, step, this.ptzSpeed).subscribe({
      next: () => {
        this.ptzMoveInFlight.set(false);
        this.ptzClientRttMs.set(Math.round(performance.now() - start));
      },
      error: () => {
        this.ptzMoveInFlight.set(false);
        this.ptzClientRttMs.set(Math.round(performance.now() - start));
        this.nvr.fetchPtzMetrics().subscribe({ error: () => {} });
      },
    });
  }

  onDpadMouseDown(event: MouseEvent, action: string) {
    if (event.button !== 0) return;
    this.startMove(action);
  }

  onDpadTouchStart(event: TouchEvent, action: string) {
    // Prevent synthetic mousedown from double-firing on touch screens
    event.preventDefault();
    this.startMove(action);
  }

  startMove(action: string) {
    if (this.ptzContinuous) {
      if (this.activeHoldAction === action) return;
      this.activeHoldAction = action;
      this.isHolding = true;
      this.sendPtzMoveCommand(action, 0);

      clearInterval(this.holdInterval);
      // Gentle keepalive only if no request is already running against camera CGI
      this.holdInterval = setInterval(() => {
        if (this.isHolding && this.activeHoldAction === action && !this.ptzMoveInFlight()) {
          this.sendPtzMoveCommand(action, 0);
        }
      }, 1400);
    } else {
      this.isHolding = false;
      this.activeHoldAction = null;
      this.sendPtzMoveCommand(action, 1);
    }
  }

  stopHolding() {
    const wasHolding = this.isHolding || this.activeHoldAction !== null;
    this.isHolding = false;
    this.activeHoldAction = null;
    clearInterval(this.holdInterval);
    this.holdInterval = null;
    if (wasHolding) {
      this.sendPtzMoveCommand('stop', 0);
    }
  }

  sendPtzStop() {
    this.isHolding = false;
    this.activeHoldAction = null;
    clearInterval(this.holdInterval);
    this.holdInterval = null;
    this.sendPtzMoveCommand('stop', 0);
  }

  // Zoom Controls (Digital smooth scaling + Hardware CGI command)
  zoomIn(step: number = 0.5) {
    const current = this.digitalZoom();
    const next = Math.min(5.0, Math.round((current + step) * 10) / 10);
    this.digitalZoom.set(next);
    this.clampPan();
    this.nvr.movePtz('zoomin', 1, this.ptzSpeed).subscribe({ error: () => {} });
  }

  zoomOut(step: number = 0.5) {
    const current = this.digitalZoom();
    const next = Math.max(1.0, Math.round((current - step) * 10) / 10);
    this.digitalZoom.set(next);
    if (next === 1.0) {
      this.zoomPanX.set(0);
      this.zoomPanY.set(0);
    } else {
      this.clampPan();
    }
    this.nvr.movePtz('zoomout', 1, this.ptzSpeed).subscribe({ error: () => {} });
  }

  resetZoom() {
    this.digitalZoom.set(1.0);
    this.zoomPanX.set(0);
    this.zoomPanY.set(0);
    this.nvr.movePtz('stop', 0, this.ptzSpeed).subscribe({ error: () => {} });
  }

  onPlayerWheel(event: WheelEvent) {
    event.preventDefault();
    if (event.deltaY < 0) {
      this.zoomIn(0.25);
    } else if (event.deltaY > 0) {
      this.zoomOut(0.25);
    }
  }

  onPlayerDblClick(event: MouseEvent) {
    event.preventDefault();
    if (this.digitalZoom() > 1.0) {
      this.resetZoom();
    } else {
      this.zoomIn(1.0);
    }
  }

  startPan(event: MouseEvent) {
    if (this.digitalZoom() <= 1.0 || event.button !== 0) return;
    event.preventDefault();
    this.isPanning = true;
    this.panStartX = event.clientX - this.zoomPanX();
    this.panStartY = event.clientY - this.zoomPanY();
  }

  doPan(event: MouseEvent) {
    if (!this.isPanning || this.digitalZoom() <= 1.0) return;
    event.preventDefault();
    this.zoomPanX.set(event.clientX - this.panStartX);
    this.zoomPanY.set(event.clientY - this.panStartY);
    this.clampPan();
  }

  stopPan() {
    this.isPanning = false;
  }

  startTouchPan(event: TouchEvent) {
    if (this.digitalZoom() <= 1.0 || event.touches.length !== 1) return;
    this.isPanning = true;
    this.panStartX = event.touches[0].clientX - this.zoomPanX();
    this.panStartY = event.touches[0].clientY - this.zoomPanY();
  }

  doTouchPan(event: TouchEvent) {
    if (!this.isPanning || this.digitalZoom() <= 1.0 || event.touches.length !== 1) return;
    this.zoomPanX.set(event.touches[0].clientX - this.panStartX);
    this.zoomPanY.set(event.touches[0].clientY - this.panStartY);
    this.clampPan();
  }

  private clampPan() {
    const zoom = this.digitalZoom();
    if (zoom <= 1.0) {
      this.zoomPanX.set(0);
      this.zoomPanY.set(0);
      return;
    }
    const maxPanX = (zoom - 1) * 350;
    const maxPanY = (zoom - 1) * 200;
    const curX = this.zoomPanX();
    const curY = this.zoomPanY();
    this.zoomPanX.set(Math.max(-maxPanX, Math.min(maxPanX, curX)));
    this.zoomPanY.set(Math.max(-maxPanY, Math.min(maxPanY, curY)));
  }

  // Presets
  gotoPreset(num: number) {
    this.nvr.triggerPreset('goto', num).subscribe({
      next: () => {},
      error: (err) => {
        console.warn('Error moviendo al preset:', err);
      },
    });
  }

  openSavePresetModal(preset: PresetInfo) {
    this.editingPreset.set(preset);
    this.presetNameInput = preset.name;
    this.presetEmojiInput = preset.emoji || '🎯';
  }

  selectPresetEmoji(emoji: string) {
    this.presetEmojiInput = emoji;
  }

  savePreset() {
    const preset = this.editingPreset();
    if (!preset) return;
    const name = this.presetNameInput.trim() || preset.name;
    const emoji = this.presetEmojiInput.trim() || preset.emoji || '🎯';
    this.nvr.triggerPreset('set', preset.number, name, emoji).subscribe({
      next: () => {
        this.editingPreset.set(null);
      },
      error: (err) => {
        console.warn('Error guardando preset:', err);
        this.editingPreset.set(null);
      },
    });
  }

  savePresetMetaOnly() {
    const preset = this.editingPreset();
    if (!preset) return;
    const name = this.presetNameInput.trim() || preset.name;
    const emoji = this.presetEmojiInput.trim() || preset.emoji || '🎯';
    this.nvr.triggerPreset('meta', preset.number, name, emoji).subscribe({
      next: () => {
        this.editingPreset.set(null);
      },
      error: (err) => {
        console.warn('Error actualizando preset:', err);
        this.editingPreset.set(null);
      },
    });
  }

  // Keyboard navigation
  @HostListener('window:keydown', ['$event'])
  handleKeyboard(event: KeyboardEvent) {
    // Only handle when not typing in inputs
    if (['INPUT', 'TEXTAREA'].includes((event.target as HTMLElement)?.tagName)) {
      return;
    }

    if (this.activeTab() === 'live') {
      switch (event.key) {
        case 'ArrowUp':
          event.preventDefault();
          if (!event.repeat) this.startMove('up');
          break;
        case 'ArrowDown':
          event.preventDefault();
          if (!event.repeat) this.startMove('down');
          break;
        case 'ArrowLeft':
          event.preventDefault();
          if (!event.repeat) this.startMove('left');
          break;
        case 'ArrowRight':
          event.preventDefault();
          if (!event.repeat) this.startMove('right');
          break;
        case ' ':
          event.preventDefault();
          if (!event.repeat) this.sendPtzStop();
          break;
      }
    } else if (this.activeTab() === 'recordings' && this.videoPlayerRef) {
      const vid = this.videoPlayerRef.nativeElement;
      switch (event.key) {
        case ' ':
          event.preventDefault();
          vid.paused ? vid.play() : vid.pause();
          break;
        case 'ArrowLeft':
          event.preventDefault();
          vid.currentTime = Math.max(0, vid.currentTime - 10);
          break;
        case 'ArrowRight':
          event.preventDefault();
          vid.currentTime = Math.min(vid.duration || vid.currentTime, vid.currentTime + 10);
          break;
        case 'f':
        case 'F':
          event.preventDefault();
          this.toggleFullscreen(vid);
          break;
      }
    }
  }

  @HostListener('window:keyup', ['$event'])
  handleKeyUp(event: KeyboardEvent) {
    if (this.activeTab() !== 'live') return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
      this.stopHolding();
    }
  }

  @HostListener('window:blur')
  handleWindowBlur() {
    this.stopHolding();
  }

  // Recordings Methods
  selectDate(date: string) {
    this.activeSegment.set(null);
    this.nvr.loadDateSegments(date).subscribe((segs) => {
      if (segs.length > 0) {
        this.playSegment(segs[0]);
      }
    });
  }

  playSegment(seg: SegmentInfo, seekOffset?: number) {
    this.pendingMainSeek = seekOffset && seekOffset > 0 ? seekOffset : null;
    this.activeSegment.set(seg);
    this.playerState.set('loading');
    this.playerErrorMsg.set('');

    setTimeout(() => {
      const video = this.videoPlayerRef?.nativeElement;
      if (video) {
        video.playbackRate = this.playbackSpeed;
        video.muted = this.playerMuted();
        const promise = video.play();
        if (promise !== undefined) {
          promise
            .then(() => {
              this.playerState.set('playing');
            })
            .catch((err) => {
              console.warn('Autoplay prevented or waiting for interaction:', err);
              this.playerState.set('paused');
            });
        }
      }
    }, 60);
  }

  onPlayerLoadedMetadata() {
    const video = this.videoPlayerRef?.nativeElement;
    if (video && this.pendingMainSeek && this.pendingMainSeek > 0) {
      const dur = video.duration;
      const target = isFinite(dur) && dur > 1
        ? Math.min(this.pendingMainSeek, Math.max(0, dur - 0.5))
        : this.pendingMainSeek;
      video.currentTime = target;
      this.pendingMainSeek = null;
    }
  }

  onPlayerCanPlay() {
    if (this.playerState() === 'loading' || this.playerState() === 'waiting') {
      this.playerState.set('playing');
    }
  }

  onPlayerPlaying() {
    this.playerState.set('playing');
  }

  onPlayerPause() {
    if (this.playerState() !== 'error') {
      this.playerState.set('paused');
    }
  }

  onPlayerWaiting() {
    this.playerState.set('waiting');
  }

  onPlayerError(event: any) {
    console.error('Player error event:', event);
    this.playerState.set('error');
    this.playerErrorMsg.set('No se pudo reproducir el archivo de grabación.');
  }

  retryPlayer() {
    const cur = this.activeSegment();
    const video = this.videoPlayerRef?.nativeElement;
    if (cur && video) {
      this.playerState.set('loading');
      this.playerErrorMsg.set('');
      video.src = `/api/recordings/${cur.date}/${cur.fileName}`;
      video.load();
      video.muted = this.playerMuted();
      video.play().catch(() => this.playerState.set('paused'));
    } else if (cur) {
      this.playSegment(cur);
    }
  }

  togglePlayerMute() {
    const next = !this.playerMuted();
    this.playerMuted.set(next);
    if (this.videoPlayerRef?.nativeElement) {
      this.videoPlayerRef.nativeElement.muted = next;
    }
  }

  setSpeed(speed: number) {
    this.playbackSpeed = speed;
    if (this.videoPlayerRef) {
      this.videoPlayerRef.nativeElement.playbackRate = speed;
    }
  }

  // ==========================================
  // TIMELINE & MINI PLAYER METHODS
  // ==========================================
  loadTimeline(page?: number) {
    if (page) this.timelinePage.set(page);
    this.nvr
      .fetchTimeline(
        this.timelinePage(),
        this.timelineLimit(),
        this.timelineSort(),
        this.timelineDateFilter() || undefined,
        this.timelineSearchFilter() || undefined,
        this.timelineCategoryFilter() || undefined,
        this.timelineMinConfFilter() > 0 ? this.timelineMinConfFilter() : undefined,
        {
          from: this.timelineFromUtcFilter() || undefined,
          to: this.timelineToUtcFilter() || undefined,
          aiClass: this.timelineClassFilter() || undefined,
          dayNight: this.timelineDayNightFilter() || undefined,
        }
      )
      .subscribe();
  }

  setTimelineSort(sort: 'asc' | 'desc') {
    this.timelineSort.set(sort);
    this.timelinePage.set(1);
    this.loadTimeline();
  }

  setTimelinePage(page: number) {
    const max = this.nvr.timelinePagination().totalPages;
    if (page < 1 || (max > 0 && page > max)) return;
    this.timelinePage.set(page);
    this.loadTimeline();
  }

  setTimelineLimit(limit: number) {
    this.timelineLimit.set(limit);
    this.timelinePage.set(1);
    this.loadTimeline();
  }

  onTimelineFilterChange() {
    this.timelinePage.set(1);
    this.loadTimeline();
  }

  clearTimelineFilters() {
    this.timelineDateFilter.set('');
    this.timelineSearchFilter.set('');
    this.timelineCategoryFilter.set('');
    this.timelineFromUtcFilter.set('');
    this.timelineToUtcFilter.set('');
    this.timelineClassFilter.set('');
    this.timelineMinConfFilter.set(0);
    this.timelineDayNightFilter.set('');
    this.timelineDrilldownLabel.set('');
    this.timelinePage.set(1);
    this.loadTimeline();
  }

  toggleEventSelection(item: TimelineItem) {
    if (this.selectedEvent()?.id === item.id) {
      this.selectedEvent.set(null);
      this.miniPlayerState.set('idle');
      return;
    }

    this.selectedEvent.set(item);
    if (!item.recording || !item.recording.hasRecording) {
      this.miniPlayerState.set('no_recording');
      return;
    }

    this.miniPlayerState.set('loading');
    this.miniPlayerErrorMsg.set('');

    setTimeout(() => {
      const v = document.getElementById(`miniVideo-${item.id}`) as HTMLVideoElement | null;
      if (v) {
        v.muted = this.miniPlayerMuted();
        const promise = v.play();
        if (promise !== undefined) {
          promise
            .then(() => this.miniPlayerState.set('playing'))
            .catch(() => this.miniPlayerState.set('paused'));
        }
      }
    }, 80);
  }

  onMiniPlayerLoadedMetadata(item: TimelineItem, event: Event) {
    const v = event.target as HTMLVideoElement | null;
    if (v && item.recording?.offsetSeconds && item.recording.offsetSeconds > 0) {
      const dur = v.duration;
      const target = isFinite(dur) && dur > 1
        ? Math.min(item.recording.offsetSeconds, Math.max(0, dur - 0.5))
        : item.recording.offsetSeconds;
      v.currentTime = target;
    }
  }

  toggleMiniPlayerMute(item: TimelineItem) {
    const next = !this.miniPlayerMuted();
    this.miniPlayerMuted.set(next);
    const v = document.getElementById(`miniVideo-${item.id}`) as HTMLVideoElement | null;
    if (v) {
      v.muted = next;
    }
  }

  onMiniPlayerCanPlay() {
    if (this.miniPlayerState() === 'loading' || this.miniPlayerState() === 'waiting') {
      this.miniPlayerState.set('playing');
    }
  }

  onMiniPlayerPlaying() {
    this.miniPlayerState.set('playing');
  }

  onMiniPlayerPause() {
    if (this.miniPlayerState() !== 'error') {
      this.miniPlayerState.set('paused');
    }
  }

  onMiniPlayerWaiting() {
    this.miniPlayerState.set('waiting');
  }

  onMiniPlayerError(item: TimelineItem) {
    this.miniPlayerState.set('error');
    this.miniPlayerErrorMsg.set('No se pudo decodificar el fragmento de video.');
  }

  openEventInMainPlayer(item: TimelineItem) {
    if (!item.recording || !item.recording.hasRecording || !item.recording.fileName || !item.recording.date) {
      return;
    }

    const seg: SegmentInfo = {
      fileName: item.recording.fileName,
      date: item.recording.date,
      startTime: item.start_time.slice(11, 19),
      fullTimestamp: item.start_time,
      sizeBytes: 0,
      durationSeconds: item.recording.durationSeconds || item.duration_s || 30,
      isRecording: false,
      hasThumb: true,
    };

    this.selectTab('recordings');
    this.playSegment(seg, item.recording.offsetSeconds || 0);
  }

  playNextSegment() {
    const cur = this.activeSegment();
    if (!cur) return;
    const segs = this.nvr.segments();
    const idx = segs.findIndex((s) => s.fileName === cur.fileName);
    if (idx !== -1 && idx + 1 < segs.length) {
      this.playSegment(segs[idx + 1]);
    }
  }

  deleteRecording(seg: SegmentInfo) {
    if (confirm(`¿Deseas eliminar permanentemente el archivo ${seg.fileName}?`)) {
      this.nvr.deleteSegment(seg.date, seg.fileName).subscribe(() => {
        if (this.activeSegment()?.fileName === seg.fileName) {
          this.activeSegment.set(null);
        }
      });
    }
  }

  isDayProtected(date: string, index?: number): boolean {
    if (!date) return true;
    if (index === 0) return true;
    const days = this.nvr.days();
    if (days.length > 0 && days[0].date === date) return true;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const todayLocal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const todayUtc = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
    return date >= todayLocal || date >= todayUtc;
  }

  openDeleteDayModal(day: DaySummary, event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    if (this.isDayProtected(day.date)) return;
    this.deletingDay.set(day);
  }

  openCurrentDayDeleteModal() {
    const cur = this.nvr.currentDate();
    if (!cur || this.isDayProtected(cur)) return;
    const found = this.nvr.days().find((d) => d.date === cur);
    this.deletingDay.set(
      found || {
        date: cur,
        segmentCount: this.nvr.segments().length,
        totalSizeBytes: this.nvr.segments().reduce((acc, s) => acc + s.sizeBytes, 0),
      }
    );
  }

  cancelDeleteDay() {
    if (this.deleteDayLoading()) return;
    this.deletingDay.set(null);
  }

  confirmDeleteDay() {
    const day = this.deletingDay();
    if (!day || this.deleteDayLoading()) return;

    this.deleteDayLoading.set(true);
    this.nvr.deleteDay(day.date).subscribe({
      next: () => {
        if (this.activeSegment()?.date === day.date) {
          this.activeSegment.set(null);
        }
        this.deleteDayLoading.set(false);
        this.deletingDay.set(null);
      },
      error: (err) => {
        this.deleteDayLoading.set(false);
        alert(`Error al eliminar el día ${day.date}: ${err.error?.error || err.message}`);
      },
    });
  }

  openExportClipModal(seg: SegmentInfo) {
    this.exportingSegment.set(seg);
    this.clipStartSeconds = 0;
    this.clipDurationSeconds = Math.min(60, seg.durationSeconds || 60);
    this.exportedDownloadUrl.set(null);
  }

  submitExportClip() {
    const seg = this.exportingSegment();
    if (!seg) return;
    this.exportingLoading.set(true);
    this.exportedDownloadUrl.set(null);

    this.nvr
      .exportClip(seg.date, seg.fileName, this.clipStartSeconds, this.clipDurationSeconds)
      .subscribe({
        next: (res) => {
          this.exportingLoading.set(false);
          this.exportedDownloadUrl.set(res.downloadUrl);
        },
        error: (err) => {
          this.exportingLoading.set(false);
          alert(`Error al exportar clip: ${err.error?.error || err.message}`);
        },
      });
  }

  // System & Storage
  private currentSettingsSignature(): string {
    return JSON.stringify({
      cameraHost: this.configCameraHost.trim(),
      cameraPort: Number(this.configCameraPort),
      cameraUser: this.configCameraUser.trim(),
      newCameraPass: this.configNewCameraPass,
      recordingsDir: this.configRecordingsDir,
      retentionDays: Number(this.configRetentionDays),
      recordingMode: this.configRecordingMode,
    });
  }

  isSettingsDirty(): boolean {
    const base = this.settingsBaseline();
    if (!base) return false;
    return base !== this.currentSettingsSignature();
  }

  loadConfig() {
    this.nvr.fetchSettings().subscribe({
      next: (cfg) => {
        if (cfg) {
          this.effectiveSettings.set(cfg);
          this.configCameraHost = cfg.cameraHost;
          this.configCameraPort = cfg.cameraPort;
          this.configCameraUser = cfg.cameraUser;
          this.configNewCameraPass = '';
          this.configRecordingsDir = cfg.recordingsDir;
          this.configRetentionDays = cfg.retentionDays;
          this.configRecordingMode = cfg.recordingMode;
          this.storageTestResult.set(cfg.storageValidation);
          if (cfg.ui?.themeSkin) {
            this.applyThemeSkin(cfg.ui.themeSkin);
          }
          this.settingsBaseline.set(this.currentSettingsSignature());
        }
      },
      error: () => {
        this.nvr.fetchConfig().subscribe({
          next: (cfg) => {
            if (cfg) {
              this.configCameraHost = cfg.cameraHost;
              this.configCameraPort = cfg.cameraPort;
              this.configRecordingsDir = cfg.recordingsDir;
              this.configRetentionDays = cfg.retentionDays;
              this.settingsBaseline.set(this.currentSettingsSignature());
            }
          },
        });
      },
    });
    this.nvr.fetchPresetsList().subscribe({
      next: (res) => {
        if (res?.presets) this.presetsDraft.set(res.presets.map((p) => ({ ...p })));
      },
    });
  }

  revertSettings() {
    const cfg = this.effectiveSettings();
    if (!cfg) return;
    this.configCameraHost = cfg.cameraHost;
    this.configCameraPort = cfg.cameraPort;
    this.configCameraUser = cfg.cameraUser;
    this.configNewCameraPass = '';
    this.configRecordingsDir = cfg.recordingsDir;
    this.configRetentionDays = cfg.retentionDays;
    this.configRecordingMode = cfg.recordingMode;
    this.configMsg.set('');
    this.configMsgIsError.set(false);
    this.settingsBaseline.set(this.currentSettingsSignature());
  }

  testCamera() {
    this.cameraTesting.set(true);
    this.cameraTestResult.set(null);
    this.nvr
      .testCameraConnection({
        cameraHost: this.configCameraHost,
        cameraPort: this.configCameraPort,
        cameraUser: this.configCameraUser,
        newCameraPass: this.configNewCameraPass || undefined,
      })
      .subscribe({
        next: (res) => {
          this.cameraTesting.set(false);
          this.cameraTestResult.set(res);
        },
        error: (err) => {
          this.cameraTesting.set(false);
          this.cameraTestResult.set({
            ok: false,
            latencyMs: 0,
            error: err.error?.error || err.message || 'Error de conexión',
          });
        },
      });
  }

  testStorage() {
    this.storageTesting.set(true);
    this.nvr.testStorageTarget(this.configRecordingsDir).subscribe({
      next: (res) => {
        this.storageTesting.set(false);
        this.storageTestResult.set(res);
      },
      error: (err) => {
        this.storageTesting.set(false);
        this.storageTestResult.set({
          path: this.configRecordingsDir,
          exists: false,
          writable: false,
          persistentMount: false,
          freeBytes: 0,
          totalBytes: 0,
          error: err.error?.error || err.message || 'Error al validar almacenamiento',
        });
      },
    });
  }

  addPresetRow() {
    const list = this.presetsDraft();
    const nextNum = list.length > 0 ? Math.max(...list.map((p) => p.number)) + 1 : 1;
    this.presetsDraft.set([...list, { number: Math.min(255, nextNum), name: `Posición ${nextNum}`, emoji: '📍' }]);
  }

  removePresetRow(index: number) {
    const list = [...this.presetsDraft()];
    list.splice(index, 1);
    this.presetsDraft.set(list);
  }

  movePresetRow(index: number, delta: -1 | 1) {
    const list = [...this.presetsDraft()];
    const target = index + delta;
    if (target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    this.presetsDraft.set(list);
  }

  savePresetsDraft() {
    this.presetsSaving.set(true);
    this.presetsMsg.set('');
    this.nvr.savePresetsList(this.presetsDraft()).subscribe({
      next: (res) => {
        this.presetsSaving.set(false);
        this.presetsDraft.set(res.presets.map((p) => ({ ...p })));
        this.presetsMsg.set(`Presets guardados (${res.presets.length})`);
      },
      error: (err) => {
        this.presetsSaving.set(false);
        this.presetsMsg.set(err.error?.error || 'Error guardando presets');
      },
    });
  }

  saveConfig() {
    this.configSaving.set(true);
    this.configMsg.set('');
    this.nvr
      .saveSettings({
        cameraHost: this.configCameraHost.trim(),
        cameraPort: Number(this.configCameraPort),
        cameraUser: this.configCameraUser.trim(),
        newCameraPass: this.configNewCameraPass || undefined,
        recordingsDir: this.configRecordingsDir,
        retentionDays: Number(this.configRetentionDays),
        recordingMode: this.configRecordingMode,
      })
      .subscribe({
        next: (res) => {
          this.configSaving.set(false);
          this.configMsgIsError.set(!res.ok);
          if (res.effective) {
            this.effectiveSettings.set(res.effective);
            this.configCameraHost = res.effective.cameraHost;
            this.configCameraPort = res.effective.cameraPort;
            this.configCameraUser = res.effective.cameraUser;
            this.configNewCameraPass = '';
            this.configRecordingsDir = res.effective.recordingsDir;
            this.configRetentionDays = res.effective.retentionDays;
            this.configRecordingMode = res.effective.recordingMode;
            this.storageTestResult.set(res.effective.storageValidation);
            this.settingsBaseline.set(this.currentSettingsSignature());
          }
          const hhmm = new Date(res.savedAt || Date.now()).toLocaleTimeString('es-CL', {
            hour: '2-digit',
            minute: '2-digit',
          });
          this.settingsSavedAt.set(hhmm);
          this.configMsg.set(`Guardado y verificado a las ${hhmm}`);
          if (res.streamRestarted) {
            setTimeout(() => {
              if (this.activeTab() === 'live') {
                this.initLivePlayer();
              }
            }, 2000);
          }
        },
        error: (err) => {
          this.configSaving.set(false);
          this.configMsgIsError.set(true);
          this.configMsg.set(err.error?.error || err.message || 'Error al guardar configuración');
        },
      });
  }

  triggerManualRetention() {
    if (confirm('¿Ejecutar ciclo de limpieza y retención manual ahora?')) {
      this.nvr.runRetention().subscribe();
    }
  }

  formatBytes(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  formatDuration(seconds: number): string {
    if (!seconds) return '00:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
}
