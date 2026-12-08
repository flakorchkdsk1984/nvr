# Changelog

## [v1.4.0] - 2026-12-08

### Added
- **Pestaña "Estadísticas" (`/api/stats/*` + Angular lazy-loaded dashboard)**:
  - Definiciones explícitas y honestas en [docs/STATS_METRICS.md](docs/STATS_METRICS.md): separación entre *detección* (frame), *evento* (`motion_events`), *aparición/visita* (`visits` por clase con brecha `STATS_VISIT_GAP_S=120s`, sin afirmar identidad única) y *cobertura* (`coverage_intervals`).
  - Migración reversible `002_add_stats_tables` (`up`/`down`) con tablas `visits`, `visit_events`, `stats_hourly_rollup`, `event_stats_state`, `coverage_intervals`, `stats_meta`, y columnas nullable `camera_id`, `day_night` y `suppressed_static_count` en `motion_events`.
  - Pre-agregación horaria consciente de zona horaria y horario de verano (`STATS_TZ=America/Santiago`), actualización transaccional incremental (`syncEventIntoStats`), backfill histórico idempotente y reconciliación diaria (`reconcileStatsWithEvents`).
  - API protegida (`/api/stats/summary`, `timeseries`, `heatmap`, `breakdown`, `quality`, `export.csv`, `meta`, `DELETE /api/stats` con confirmación) validada con Zod, caché corta (`STATS_CACHE_TTL_S=15`) y consulta `< 200 ms` verificada con `10 000` y `100 000` eventos sintéticos.
  - Visualización en Angular con carga diferida (`stats-dashboard-component` + Apache ECharts `6.1.0` tree-shakeable, Apache-2.0): filtros sincronizados con URL, KPIs con protección de muestras pequeñas (*"Pocos datos"*), serie temporal con bandas de sistema inactivo (`markArea`), mapa de calor hora × día, desglose por clase y día/noche, duración e intervalo entre apariciones, panel de calidad del dato, exportación CSV sin imágenes y drill-down clicable hacia Eventos.
