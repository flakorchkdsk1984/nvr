# Métricas y Diseño de Estadísticas Locales (`v1.4.0`)

Este documento define de forma transparente qué mide la pestaña **Estadísticas** del NVR, qué supuestos y sesgos existen, cómo se precalculan los agregados en SQLite (`data/events.sqlite`) y cómo se gestionan la retención y la privacidad.

---

## 1. Taxonomía y definiciones estrictas

El NVR **no** realiza seguimiento persistente entre frames desconectados ni reconocimiento de identidad. Por ello **nunca** afirma métricas como *"personas únicas"* o *"individuos distintos"*. Todas las métricas se expresan en tres niveles auditables:

1. **Detección (frame)**  
   Un bounding box individual devuelto por YOLOX-Tiny en un snapshot analizado (`ai_detections`). Un único frame puede contener múltiples detecciones (p. ej. `1 persona` + `2 autos`).
2. **Evento (`motion_events`)**  
   Unidad consolidada por el detector de movimiento por píxeles (`MOTION_COOLDOWN_S=5`), enriquecida con IA durante movimiento + post-roll (`AI_POSTROLL_S=4`) usando cooldown por clase (`AI_CLASS_COOLDOWN_S=8`) y prioridad `persona > animal > vehiculo`. Cada evento posee una clase ganadora (`ai_class`), confianza máxima (`ai_confidence`), duración (`duration_s`) y estado día/noche (`day_night`).
3. **Aparición / Visita (`visits`)** *(métrica principal de conteo)*  
   Cadena de eventos cerrados consecutivos de la **misma cámara (`camera_id`) y misma clase (`ai_class`)** donde la brecha `(evento_siguiente.start_time - evento_anterior.end_time) <= STATS_VISIT_GAP_S` (`120 s` por defecto).  
   - **Extensibilidad futura:** La tabla `visits` incluye la columna nullable `external_track_id` para enlazar futuros trackers multi-cámara o Re-ID sin romper los endpoints ni el frontend.
   - **Duración e intervalo:** Se reporta la **mediana (p50)** como métrica principal de duración (inmune a eventos legados largos), junto a media, máximo y tiempo promedio/mediano entre apariciones consecutivas.

---

## 2. Cobertura, sesgos y evolución del pipeline

Los conteos observados dependen de cuándo estuvo activo el NVR y qué versión de IA estaba corriendo:

- **Cobertura del sistema (`coverage_intervals`)**:
  - Desde `v1.4.0`: el backend registra intervalos continuos cada 60 s (`camera_online`, `recorder_active`, `ai_enabled`, `ai_online`, `ai_fps_sum/samples`, `app_version`, `inferred = 0`).
  - Histórico previo a `v1.4.0`: se infiere activación contigua entre eventos separados por `< STATS_LEGACY_GAP_HOURS` (`1 h`) con etiqueta explícita `inferred = 1`. Las brechas mayores (como apagados de cámara o contenedores) **se sombrean como *"Sistema inactivo / sin cobertura"*** en la serie temporal y no se grafican como cero actividad.
- **Comparabilidad histórica (`PIPELINE_MILESTONES`)**:
  - **Pre-`v1.1.0` (`2026-11-22` → `2026-12-04`)**: solo eventos de movimiento por píxeles (`ai_class IS NULL`, legados).
  - **`v1.1.0`**: activa YOLOX-Tiny MVP sin supresión de autos estacionados.
  - **`v1.2.0`**: agrega `StaticVehicleFilter` (`AI_SUPPRESS_STATIC_VEHICLES`), reduciendo drásticamente falsos conteos de vehículos estacionados.
  - **`v1.3.0-live`**: mejora umbral nocturno, recobro de vehículos rápidos y seguimiento en vivo.
  - **`v1.4.0`**: registra `day_night`, `camera_id` y `suppressed_static_count` por evento + panel Estadísticas. Eventos históricos mantienen `day_night = NULL` (*"Sin dato histórico"*).
- **Calidad del dato y comparativas**:
  - Variación porcentual (`vs período anterior`) marca **`Pocos datos`** cuando la base previa es menor a `STATS_SMALL_SAMPLE_MIN` (`5`) o `0`, evitando variaciones engañosas (p. ej. `+900%` al pasar de `1` a `10`).
  - Se muestra advertencia explícita cuando existen detecciones `gato` o `perro` con confianza `< 0.55` por posible confusión entre clases pequeñas.

---

## 3. Modelo de datos, zona horaria y rendimiento

- **Zona horaria (`STATS_TZ=America/Santiago`)**: todos los timestamps se almacenan en UTC ISO-8601 y se proyectan con ICU `Intl.DateTimeFormat` a `(local_date, local_hour, local_dow, tz_offset_min)` en `stats_hourly_rollup`. La clave primaria incluye `bucket_utc`, garantizando días de 23 h y 25 h en cambios de horario de verano (DST) sin duplicar ni perder horas.
- **Pre-agregados (`stats_hourly_rollup`)**: agrupa por hora UTC, cámara, categoría, clase, modo día/noche y `conf_bucket` (`0.05` en `0.05`, o `-1` para legados), almacenando además histograma de duración de visitas (`visit_dur_b0..b4`) e intervalos (`visit_gap_sum_s`, `visit_gap_count`).
- **Actualización incremental y reconciliación**:
  - `syncEventIntoStats()` actualiza `stats_hourly_rollup`, `visits` y `event_stats_state` en una transacción SQLite `BEGIN IMMEDIATE` al cerrar eventos o enriquecerlos en post-roll, e invalida la caché de corta vida (`STATS_CACHE_TTL_S=15`).
  - Un job diario ejecuta `reconcileStatsWithEvents()` y `cleanupOldStats(STATS_RETENTION_DAYS=365)` para detectar deriva y purgar estadísticas antiguas sin afectar grabaciones ni eventos base.
  - Si `ai-engine` está caído, las estadísticas de movimiento, cobertura y consultas históricas siguen funcionando normalmente.

---

## 4. Privacidad, exportación y configuración

- **100 % local y sin imágenes**: los endpoints `/api/stats/*` y `export.csv` (máx. `STATS_MAX_EXPORT_ROWS=10000` filas) solo exponen conteos agregados y metadatos de visita, nunca snapshots ni rutas de archivos multimedia.
- **Retención independiente**: `STATS_RETENTION_DAYS=365` conserva estadísticas mucho más tiempo que la purga de video (`RETENTION_DAYS=7`) o snapshots IA.
- **Borrado bajo confirmación**: `DELETE /api/stats` requiere sesión autenticada JWT y cuerpo `{ "confirm": "DELETE_STATS" }`.
- **Variables `.env`**: `STATS_TZ`, `STATS_VISIT_GAP_S`, `STATS_RETENTION_DAYS`, `STATS_MIN_CONF_DEFAULT`, `STATS_SMALL_SAMPLE_MIN`, `STATS_CACHE_TTL_S`, `STATS_MAX_RANGE_DAYS`, `STATS_LEGACY_GAP_HOURS`, `STATS_MAX_EXPORT_ROWS`.
