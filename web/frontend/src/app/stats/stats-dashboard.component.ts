import {
  Component,
  OnInit,
  OnDestroy,
  AfterViewInit,
  ElementRef,
  ViewChild,
  Input,
  Output,
  EventEmitter,
  inject,
  signal,
  computed,
  effect,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { forkJoin } from 'rxjs';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, HeatmapChart, PieChart } from 'echarts/charts';
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  VisualMapComponent,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
  AriaComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { NvrService } from '../services/nvr.service';
import {
  StatsBreakdownResponse,
  StatsBucket,
  StatsHeatmapResponse,
  StatsMetaResponse,
  StatsQualityResponse,
  StatsSummaryResponse,
  StatsTimeseriesResponse,
} from '../models/nvr.models';
import { AI_CATEGORY_COLORS } from '../utils/live-overlay.utils';

echarts.use([
  BarChart,
  LineChart,
  HeatmapChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  VisualMapComponent,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
  AriaComponent,
  CanvasRenderer,
]);

export interface StatsDrilldownEvent {
  fromUtc?: string;
  toUtc?: string;
  localDate?: string;
  category?: string;
  aiClass?: string;
  minConfidence?: number;
  dayNight?: 'day' | 'night';
  label: string;
}

type RangePreset = 'today' | '7d' | '30d' | 'custom';

const DOW_LABELS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

@Component({
  selector: 'app-stats-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './stats-dashboard.component.html',
  styleUrls: ['./stats-dashboard.component.scss'],
})
export class StatsDashboardComponent implements OnInit, AfterViewInit, OnDestroy {
  public nvr = inject(NvrService);

  @Input() themeSkin: 'default' | 'cyberpunk' = 'default';
  @Output() drilldownToEvents = new EventEmitter<StatsDrilldownEvent>();

  @ViewChild('timeseriesChart') timeseriesChartRef?: ElementRef<HTMLDivElement>;
  @ViewChild('heatmapChart') heatmapChartRef?: ElementRef<HTMLDivElement>;
  @ViewChild('classBarChart') classBarChartRef?: ElementRef<HTMLDivElement>;
  @ViewChild('dayNightChart') dayNightChartRef?: ElementRef<HTMLDivElement>;
  @ViewChild('durationChart') durationChartRef?: ElementRef<HTMLDivElement>;

  // Filter signals
  preset = signal<RangePreset>('7d');
  customFromDate = signal<string>('');
  customToDate = signal<string>('');
  camera = signal<string>('');
  category = signal<string>('');
  className = signal<string>('');
  minConfidence = signal<number>(0.4);
  dayNight = signal<string>('');
  bucket = signal<StatsBucket>('day');
  comparePrevious = signal<boolean>(true);
  movingAvg = signal<number>(0);

  // Data signals
  meta = signal<StatsMetaResponse | null>(null);
  summary = signal<StatsSummaryResponse | null>(null);
  timeseries = signal<StatsTimeseriesResponse | null>(null);
  heatmap = signal<StatsHeatmapResponse | null>(null);
  breakdown = signal<StatsBreakdownResponse | null>(null);
  quality = signal<StatsQualityResponse | null>(null);

  loading = signal<boolean>(true);
  errorMsg = signal<string>('');
  copiedMsg = signal<string>('');
  showDeleteModal = signal<boolean>(false);
  deleteLoading = signal<boolean>(false);
  deleteMessage = signal<string>('');
  activeTooltipKey = signal<string | null>(null);

  readonly hasAnyVisits = computed(() => {
    const s = this.summary();
    return s ? s.totals.visits > 0 : false;
  });

  readonly timeZone = computed(() => this.meta()?.timeZone || 'America/Santiago');

  readonly formattedPeakSummary = computed(() => {
    const hm = this.heatmap();
    if (!hm || hm.peakHour === null || hm.peakDow === null) return 'Sin actividad clasificada';
    const hourStr = `${String(hm.peakHour).padStart(2, '0')}:00`;
    const dowStr = DOW_LABELS[hm.peakDow] ?? '';
    return `Hora pico ${hourStr} · Día más activo ${dowStr}`;
  });

  private charts: Array<{ key: string; instance: echarts.ECharts }> = [];
  private resizeObserver: ResizeObserver | null = null;
  private isDestroyed = false;

  constructor() {
    effect(() => {
      // Re-render ECharts cleanly when any dataset updates
      const ts = this.timeseries();
      const hm = this.heatmap();
      const bd = this.breakdown();
      if (!this.loading() && !this.errorMsg() && (ts || hm || bd)) {
        setTimeout(() => this.renderAllCharts(), 20);
      }
    });
  }

  ngOnInit() {
    this.restoreFiltersFromUrl();
    this.nvr.fetchStatsMeta().subscribe({
      next: (m) => {
        this.meta.set(m);
        if (!this.hasExplicitMinConfInUrl()) {
          this.minConfidence.set(m.minConfidenceDefault);
        }
        if (!this.customFromDate() || !this.customToDate()) {
          this.initCustomDatesFromPreset(this.preset());
        }
        this.loadAllStats();
      },
      error: () => {
        this.initCustomDatesFromPreset(this.preset());
        this.loadAllStats();
      },
    });
  }

  ngAfterViewInit() {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        for (const c of this.charts) {
          try {
            c.instance.resize();
          } catch {}
        }
      });
    }
  }

  ngOnDestroy() {
    this.isDestroyed = true;
    this.resizeObserver?.disconnect();
    this.disposeCharts();
  }

  private hasExplicitMinConfInUrl(): boolean {
    try {
      return new URLSearchParams(window.location.search).has('minConf');
    } catch {
      return false;
    }
  }

  private restoreFiltersFromUrl() {
    try {
      const p = new URLSearchParams(window.location.search);
      const pr = p.get('preset');
      if (pr === 'today' || pr === '7d' || pr === '30d' || pr === 'custom') this.preset.set(pr);
      const fromD = p.get('fromDate');
      const toD = p.get('toDate');
      if (fromD && /^\d{4}-\d{2}-\d{2}$/.test(fromD)) this.customFromDate.set(fromD);
      if (toD && /^\d{4}-\d{2}-\d{2}$/.test(toD)) this.customToDate.set(toD);
      const cam = p.get('camera');
      if (cam) this.camera.set(cam);
      const cat = p.get('category');
      if (cat === 'persona' || cat === 'animal' || cat === 'vehiculo') this.category.set(cat);
      const cls = p.get('cls');
      if (cls) this.className.set(cls);
      const mc = p.get('minConf');
      if (mc !== null && !isNaN(Number(mc))) {
        this.minConfidence.set(Math.max(0, Math.min(1, Number(mc))));
      }
      const dn = p.get('dayNight');
      if (dn === 'day' || dn === 'night' || dn === 'unknown') this.dayNight.set(dn);
      const b = p.get('bucket');
      if (b === 'hour' || b === 'day' || b === 'week' || b === 'month') this.bucket.set(b);
    } catch {}
  }

  private syncFiltersToUrl() {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'stats');
      url.searchParams.set('preset', this.preset());
      if (this.customFromDate()) url.searchParams.set('fromDate', this.customFromDate());
      if (this.customToDate()) url.searchParams.set('toDate', this.customToDate());
      this.setOrDeleteParam(url.searchParams, 'camera', this.camera());
      this.setOrDeleteParam(url.searchParams, 'category', this.category());
      this.setOrDeleteParam(url.searchParams, 'cls', this.className());
      url.searchParams.set('minConf', this.minConfidence().toFixed(2));
      this.setOrDeleteParam(url.searchParams, 'dayNight', this.dayNight());
      url.searchParams.set('bucket', this.bucket());
      window.history.replaceState({}, '', url.toString());
    } catch {}
  }

  private setOrDeleteParam(params: URLSearchParams, k: string, v: string) {
    if (v) params.set(k, v);
    else params.delete(k);
  }

  private todayInTz(tz: string): string {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      return fmt.format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  private shiftYmd(ymd: string, deltaDays: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
  }

  private localDateMidnightUtc(ymd: string, tz: string): string {
    const [y, m, d] = ymd.split('-').map(Number);
    const approx = Date.UTC(y, m - 1, d, 3, 0, 0);
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const toLocalStr = (ms: number) => {
      const parts = fmt.formatToParts(new Date(ms));
      const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
      return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
    };
    const target = `${ymd} 00:00`;
    let cur = approx;
    for (let i = 0; i < 48; i++) {
      const s = toLocalStr(cur);
      if (s === target) break;
      if (s < target) cur += 30 * 60_000;
      else cur -= 30 * 60_000;
    }
    while (toLocalStr(cur - 60_000) >= target) cur -= 60_000;
    while (toLocalStr(cur) < target) cur += 60_000;
    return new Date(cur).toISOString();
  }

  private initCustomDatesFromPreset(p: RangePreset) {
    const tz = this.timeZone();
    const today = this.todayInTz(tz);
    if (p === 'today') {
      this.customFromDate.set(today);
      this.customToDate.set(today);
      if (this.bucket() === 'day') this.bucket.set('hour');
    } else if (p === '7d') {
      this.customFromDate.set(this.shiftYmd(today, -6));
      this.customToDate.set(today);
    } else if (p === '30d') {
      this.customFromDate.set(this.shiftYmd(today, -29));
      this.customToDate.set(today);
    }
  }

  selectPreset(p: RangePreset) {
    this.preset.set(p);
    if (p !== 'custom') {
      this.initCustomDatesFromPreset(p);
      if (p === 'today') this.bucket.set('hour');
      else if (this.bucket() === 'hour' && p === '30d') this.bucket.set('day');
      else if (p === '7d' && this.bucket() !== 'hour') this.bucket.set('day');
    }
    this.loadAllStats();
  }

  onFilterChanged() {
    this.loadAllStats();
  }

  onCategoryChanged(nextCat: string) {
    this.category.set(nextCat);
    if (nextCat && this.className()) {
      const clsMeta = this.meta()?.classes.find((c) => c.id === this.className());
      if (clsMeta && clsMeta.category !== nextCat) {
        this.className.set('');
      }
    }
    this.loadAllStats();
  }

  resetLowFilters() {
    this.minConfidence.set(0);
    this.category.set('');
    this.className.set('');
    this.dayNight.set('');
    this.selectPreset('30d');
  }

  buildCurrentFilter() {
    const tz = this.timeZone();
    const fromYmd = this.customFromDate() || this.shiftYmd(this.todayInTz(tz), -6);
    const toYmd = this.customToDate() || this.todayInTz(tz);
    const orderedFrom = fromYmd <= toYmd ? fromYmd : toYmd;
    const orderedTo = fromYmd <= toYmd ? toYmd : fromYmd;

    return {
      fromUtc: this.localDateMidnightUtc(orderedFrom, tz),
      toUtc: this.localDateMidnightUtc(this.shiftYmd(orderedTo, 1), tz),
      camera: this.camera() || undefined,
      category: this.category() || undefined,
      className: this.className() || undefined,
      minConfidence: this.minConfidence(),
      dayNight: this.dayNight() || undefined,
    };
  }

  loadAllStats() {
    this.syncFiltersToUrl();
    const filter = this.buildCurrentFilter();
    this.loading.set(true);
    this.errorMsg.set('');

    forkJoin({
      summary: this.nvr.fetchStatsSummary(filter),
      timeseries: this.nvr.fetchStatsTimeseries(
        filter,
        this.bucket(),
        this.comparePrevious() ? 'previous' : 'none',
        this.movingAvg()
      ),
      heatmap: this.nvr.fetchStatsHeatmap(filter),
      breakdown: this.nvr.fetchStatsBreakdown(filter),
      quality: this.nvr.fetchStatsQuality(filter),
    }).subscribe({
      next: (res) => {
        if (this.isDestroyed) return;
        this.summary.set(res.summary);
        this.timeseries.set(res.timeseries);
        this.heatmap.set(res.heatmap);
        this.breakdown.set(res.breakdown);
        this.quality.set(res.quality);
        this.loading.set(false);
      },
      error: (err) => {
        if (this.isDestroyed) return;
        this.loading.set(false);
        this.errorMsg.set(err?.error?.error || 'No se pudieron cargar las estadísticas.');
      },
    });
  }

  copyShareUrl() {
    this.syncFiltersToUrl();
    try {
      navigator.clipboard.writeText(window.location.href).then(() => {
        this.copiedMsg.set('Enlace copiado');
        setTimeout(() => this.copiedMsg.set(''), 2500);
      });
    } catch {}
  }

  exportCsv() {
    const url = this.nvr.getStatsExportCsvUrl(this.buildCurrentFilter());
    window.open(url, '_blank');
  }

  confirmDeleteStats() {
    if (this.deleteLoading()) return;
    this.deleteLoading.set(true);
    this.deleteMessage.set('');
    this.nvr.deleteAllStats().subscribe({
      next: () => {
        this.deleteLoading.set(false);
        this.showDeleteModal.set(false);
        this.deleteMessage.set('Estadísticas borradas correctamente.');
        this.loadAllStats();
        setTimeout(() => this.deleteMessage.set(''), 4000);
      },
      error: (err) => {
        this.deleteLoading.set(false);
        this.deleteMessage.set(err?.error?.error || 'Error borrando estadísticas.');
      },
    });
  }

  toggleTooltip(key: string) {
    this.activeTooltipKey.update((cur) => (cur === key ? null : key));
  }

  formatDurationHuman(sec: number | null | undefined): string {
    if (sec === null || sec === undefined) return '—';
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min ${s % 60} s`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h ${m % 60} m`;
    const d = Math.floor(h / 24);
    return `${d} d ${h % 24} h`;
  }

  formatAgoHuman(sec: number | null | undefined): string {
    if (sec === null || sec === undefined) return 'Nunca';
    if (sec < 60) return `hace ${sec} s`;
    if (sec < 3600) return `hace ${Math.floor(sec / 60)} min`;
    if (sec < 86400) return `hace ${Math.floor(sec / 3600)} h`;
    return `hace ${Math.floor(sec / 86400)} d`;
  }

  formatBytes(bytes: number): string {
    if (!bytes) return '0 B';
    const gb = bytes / 1024 ** 3;
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = bytes / 1024 ** 2;
    return `${mb.toFixed(1)} MB`;
  }

  private getOrCreateChart(key: string, el?: ElementRef<HTMLDivElement>): echarts.ECharts | null {
    if (!el?.nativeElement) return null;
    const dom = el.nativeElement;
    const existing = this.charts.find((c) => c.key === key);
    if (existing) {
      if (existing.instance.getDom() === dom) {
        return existing.instance;
      }
      try {
        existing.instance.dispose();
      } catch {}
      this.charts = this.charts.filter((c) => c.key !== key);
    }
    const inst = echarts.init(dom, undefined, { renderer: 'canvas' });
    this.charts.push({ key, instance: inst });
    this.resizeObserver?.observe(dom);
    return inst;
  }

  private disposeCharts() {
    for (const c of this.charts) {
      try {
        c.instance.dispose();
      } catch {}
    }
    this.charts = [];
  }

  private renderAllCharts() {
    if (this.isDestroyed) return;
    this.renderTimeseriesChart();
    this.renderHeatmapChart();
    this.renderClassBarChart();
    this.renderDayNightChart();
    this.renderDurationChart();
  }

  private renderTimeseriesChart() {
    const data = this.timeseries();
    const chart = this.getOrCreateChart('timeseries', this.timeseriesChartRef);
    if (!chart || !data) return;

    const labels = data.points.map((p) => p.label);
    const markAreaData: any[] = [];
    for (let i = 0; i < data.points.length; i++) {
      if (data.points[i].inactive) {
        let j = i;
        while (j + 1 < data.points.length && data.points[j + 1].inactive) j++;
        markAreaData.push([
          { name: 'Sistema inactivo', xAxis: i },
          { xAxis: j },
        ]);
        i = j;
      }
    }

    const markLines: any[] = [];
    for (const ms of data.milestones) {
      const idx = labels.findIndex((_, i) => data.points[i]?.key === ms.bucketKey);
      if (idx >= 0) {
        markLines.push({
          xAxis: idx,
          name: ms.version,
          label: { formatter: ms.version, color: '#e2e8f0', fontSize: 10 },
          lineStyle: { type: 'dashed', color: '#94a3b8' },
        });
      }
    }

    const series: any[] = [
      {
        name: 'Persona (🧑)',
        type: 'bar',
        stack: 'visits',
        color: AI_CATEGORY_COLORS.persona.fill,
        data: data.points.map((p) => p.persona),
        markArea:
          markAreaData.length > 0
            ? {
                silent: true,
                itemStyle: { color: 'rgba(148, 163, 184, 0.14)' },
                label: { color: '#94a3b8', fontSize: 10, position: 'insideTop' },
                data: markAreaData,
              }
            : undefined,
        markLine: markLines.length > 0 ? { symbol: 'none', data: markLines } : undefined,
      },
      {
        name: 'Animal (🐾)',
        type: 'bar',
        stack: 'visits',
        color: AI_CATEGORY_COLORS.animal.fill,
        data: data.points.map((p) => p.animal),
      },
      {
        name: 'Vehículo (🚗)',
        type: 'bar',
        stack: 'visits',
        color: AI_CATEGORY_COLORS.vehiculo.fill,
        data: data.points.map((p) => p.vehiculo),
      },
    ];

    if (this.comparePrevious()) {
      series.push({
        name: 'Período anterior',
        type: 'line',
        smooth: 0.2,
        symbol: 'none',
        lineStyle: { type: 'dashed', width: 2, color: '#cbd5e1' },
        itemStyle: { color: '#cbd5e1' },
        data: data.points.map((p) => p.previousVisits ?? 0),
      });
    }

    if (this.movingAvg() > 1) {
      series.push({
        name: `Media móvil (${this.movingAvg()})`,
        type: 'line',
        smooth: true,
        symbol: 'none',
        lineStyle: { width: 2, color: '#22d3ee' },
        itemStyle: { color: '#22d3ee' },
        data: data.points.map((p) => p.movingAvg),
      });
    }

    chart.setOption(
      {
        aria: { enabled: true },
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          backgroundColor: '#0f172a',
          borderColor: '#334155',
          textStyle: { color: '#f8fafc', fontSize: 12 },
          formatter: (params: any) => {
            const arr = Array.isArray(params) ? params : [params];
            const idx = arr[0]?.dataIndex ?? 0;
            const pt = data.points[idx];
            if (!pt) return '';
            const status = pt.inactive
              ? '<span style="color:#f87171">Sin cobertura (sistema inactivo)</span>'
              : `Cobertura: ${pt.coveredPct}%`;
            const lines = arr.map((a: any) => `${a.marker} ${a.seriesName}: <b>${a.value ?? 0}</b>`).join('<br/>');
            const legacyNote = pt.legacyEvents > 0 ? `<br/>Legados sin clase: <b>${pt.legacyEvents}</b>` : '';
            return `<b>${pt.label}</b><br/>${status}<br/>Total apariciones: <b>${pt.totalVisits}</b> (${pt.aiEvents} eventos IA)<br/>${lines}${legacyNote}<br/><small style="color:#94a3b8">Clic para abrir en Eventos</small>`;
          },
        },
        legend: {
          top: 0,
          textStyle: { color: '#cbd5e1', fontSize: 12 },
        },
        grid: { left: 42, right: 20, top: 44, bottom: 56 },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: '#94a3b8', fontSize: 11 },
          axisLine: { lineStyle: { color: '#334155' } },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          axisLabel: { color: '#94a3b8', fontSize: 11 },
          splitLine: { lineStyle: { color: 'rgba(51, 65, 85, 0.5)' } },
        },
        dataZoom: [
          { type: 'inside' },
          {
            type: 'slider',
            height: 20,
            bottom: 8,
            borderColor: '#334155',
            textStyle: { color: '#94a3b8' },
          },
        ],
        series,
      },
      true
    );

    chart.off('click');
    chart.on('click', (params: any) => {
      const pt = data.points[params.dataIndex];
      if (!pt) return;
      const cat =
        params.seriesName?.includes('Persona')
          ? 'persona'
          : params.seriesName?.includes('Animal')
          ? 'animal'
          : params.seriesName?.includes('Vehículo')
          ? 'vehiculo'
          : this.category() || undefined;
      this.drilldownToEvents.emit({
        fromUtc: pt.startUtc,
        toUtc: pt.endUtc,
        category: cat,
        aiClass: this.className() || undefined,
        minConfidence: this.minConfidence(),
        dayNight: this.dayNight() === 'day' || this.dayNight() === 'night' ? (this.dayNight() as 'day' | 'night') : undefined,
        label: `${pt.label}${cat ? ' · ' + cat : ''}`,
      });
    });
  }

  private renderHeatmapChart() {
    const hm = this.heatmap();
    const chart = this.getOrCreateChart('heatmap', this.heatmapChartRef);
    if (!chart || !hm) return;

    const hours = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}h`);
    const maxV = Math.max(1, hm.maxVisits);

    chart.setOption(
      {
        aria: { enabled: true },
        backgroundColor: 'transparent',
        tooltip: {
          position: 'top',
          backgroundColor: '#0f172a',
          borderColor: '#334155',
          textStyle: { color: '#f8fafc', fontSize: 12 },
          formatter: (p: any) => {
            const [hour, dow, visits, events] = p.value;
            return `<b>${DOW_LABELS[dow]} ${String(hour).padStart(2, '0')}:00–${String((hour + 1) % 24).padStart(2, '0')}:00</b><br/>Apariciones: <b>${visits}</b><br/>Eventos IA: ${events}<br/><small style="color:#94a3b8">Clic para filtrar en Eventos</small>`;
          },
        },
        grid: { left: 42, right: 16, top: 14, bottom: 52 },
        xAxis: {
          type: 'category',
          data: hours,
          splitArea: { show: true, areaStyle: { color: ['rgba(15,23,42,0.4)', 'rgba(30,41,59,0.35)'] } },
          axisLabel: { color: '#94a3b8', fontSize: 10 },
        },
        yAxis: {
          type: 'category',
          data: DOW_LABELS,
          inverse: true,
          axisLabel: { color: '#cbd5e1', fontSize: 11 },
        },
        visualMap: {
          min: 0,
          max: maxV,
          calculable: true,
          orient: 'horizontal',
          left: 'center',
          bottom: 4,
          itemHeight: 110,
          textStyle: { color: '#94a3b8', fontSize: 11 },
          inRange: {
            color: ['#1e293b', '#0ea5e9', '#10b981', '#f59e0b'],
          },
        },
        series: [
          {
            name: 'Apariciones',
            type: 'heatmap',
            data: hm.cells.map((c) => [c.hour, c.dow, c.visits, c.events]),
            emphasis: {
              itemStyle: { borderColor: '#f8fafc', borderWidth: 1.5 },
            },
          },
        ],
      },
      true
    );

    chart.off('click');
    chart.on('click', (params: any) => {
      const [hour, dow] = params.value as [number, number];
      const matchPt = this.findLatestMatchingDateForDow(dow);
      if (matchPt) {
        const tz = this.timeZone();
        const dayStartUtc = Date.parse(this.localDateMidnightUtc(matchPt, tz));
        const hourFrom = new Date(dayStartUtc + hour * 3600_000).toISOString();
        const hourTo = new Date(dayStartUtc + (hour + 1) * 3600_000).toISOString();
        this.drilldownToEvents.emit({
          fromUtc: hourFrom,
          toUtc: hourTo,
          localDate: matchPt,
          category: this.category() || undefined,
          aiClass: this.className() || undefined,
          minConfidence: this.minConfidence(),
          dayNight: this.dayNight() === 'day' || this.dayNight() === 'night' ? (this.dayNight() as 'day' | 'night') : undefined,
          label: `${DOW_LABELS[dow]} ${matchPt} ${String(hour).padStart(2, '0')}:00`,
        });
      }
    });
  }

  private findLatestMatchingDateForDow(targetDow: number): string | null {
    const to = this.customToDate() || this.todayInTz(this.timeZone());
    const from = this.customFromDate() || this.shiftYmd(to, -6);
    const mapDow: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
    let cursor = to;
    for (let i = 0; i < 60 && cursor >= from; i++) {
      const [y, m, d] = cursor.split('-').map(Number);
      const wd = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(
        new Date(Date.UTC(y, m - 1, d))
      );
      if (mapDow[wd] === targetDow) return cursor;
      cursor = this.shiftYmd(cursor, -1);
    }
    return to;
  }

  private renderClassBarChart() {
    const bd = this.breakdown();
    const chart = this.getOrCreateChart('classBar', this.classBarChartRef);
    if (!chart || !bd) return;

    const ordered = [...bd.byClass].reverse();
    chart.setOption(
      {
        aria: { enabled: true },
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          backgroundColor: '#0f172a',
          borderColor: '#334155',
          textStyle: { color: '#f8fafc', fontSize: 12 },
          formatter: (p: any) => {
            const idx = p[0]?.dataIndex ?? 0;
            const c = ordered[idx];
            if (!c) return '';
            const conf = c.avgConfidence !== null ? `${Math.round(c.avgConfidence * 100)}%` : '—';
            return `<b>${c.symbol} ${c.label}</b><br/>Apariciones: <b>${c.visits}</b><br/>Eventos IA: ${c.events}<br/>Confianza media: ${conf}`;
          },
        },
        grid: { left: 95, right: 32, top: 12, bottom: 24 },
        xAxis: {
          type: 'value',
          minInterval: 1,
          axisLabel: { color: '#94a3b8', fontSize: 11 },
          splitLine: { lineStyle: { color: 'rgba(51, 65, 85, 0.45)' } },
        },
        yAxis: {
          type: 'category',
          data: ordered.map((c) => `${c.symbol} ${c.label}`),
          axisLabel: { color: '#e2e8f0', fontSize: 12 },
        },
        series: [
          {
            type: 'bar',
            data: ordered.map((c) => ({
              value: c.visits,
              itemStyle: { color: c.color, borderRadius: [0, 4, 4, 0] },
            })),
            label: { show: true, position: 'right', color: '#e2e8f0', fontSize: 11 },
          },
        ],
      },
      true
    );
  }

  private renderDayNightChart() {
    const bd = this.breakdown();
    const chart = this.getOrCreateChart('dayNight', this.dayNightChartRef);
    if (!chart || !bd) return;

    const colorMap: Record<string, string> = {
      day: '#f59e0b',
      night: '#6366f1',
      unknown: '#64748b',
    };

    chart.setOption(
      {
        aria: { enabled: true },
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'item',
          backgroundColor: '#0f172a',
          borderColor: '#334155',
          textStyle: { color: '#f8fafc', fontSize: 12 },
          formatter: (p: any) => {
            const d = bd.byDayNight[p.dataIndex];
            return `<b>${d.label}</b><br/>Apariciones: <b>${d.visits}</b> (${p.percent}%)<br/>Eventos mov.: ${d.motionEvents}`;
          },
        },
        legend: {
          bottom: 0,
          textStyle: { color: '#cbd5e1', fontSize: 11 },
        },
        series: [
          {
            type: 'pie',
            radius: ['45%', '72%'],
            center: ['50%', '44%'],
            label: { show: false },
            data: bd.byDayNight.map((d) => ({
              name: d.label,
              value: d.visits > 0 ? d.visits : d.motionEvents,
              itemStyle: { color: colorMap[d.mode] || '#64748b' },
            })),
          },
        ],
      },
      true
    );
  }

  private renderDurationChart() {
    const bd = this.breakdown();
    const chart = this.getOrCreateChart('duration', this.durationChartRef);
    if (!chart || !bd) return;

    chart.setOption(
      {
        aria: { enabled: true },
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#0f172a',
          borderColor: '#334155',
          textStyle: { color: '#f8fafc', fontSize: 12 },
        },
        grid: { left: 42, right: 16, top: 16, bottom: 28 },
        xAxis: {
          type: 'category',
          data: bd.durationDistribution.map((d) => d.label),
          axisLabel: { color: '#94a3b8', fontSize: 11 },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          axisLabel: { color: '#94a3b8', fontSize: 11 },
          splitLine: { lineStyle: { color: 'rgba(51, 65, 85, 0.45)' } },
        },
        series: [
          {
            name: 'Apariciones',
            type: 'bar',
            itemStyle: { color: '#06b6d4', borderRadius: [4, 4, 0, 0] },
            data: bd.durationDistribution.map((d) => d.count),
          },
        ],
      },
      true
    );
  }
}
