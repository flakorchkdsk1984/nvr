# Auditoría de Confiabilidad de Grabación (`fix/recording-reliability`)

**Fecha:** 2026-12-24  
**Zona horaria de referencia:** `America/Santiago` (`UTC-03:00`). Contenedor `c2l_nvr`: `UTC`.  
**Evidencia preservada en:** `data/recording_debug/`

---

## 1. Línea de Tiempo Unificada

| Fecha/Hora Local (`-03:00`) | Fecha/Hora UTC | Fuente | Evento / Evidencia |
|---|---|---|---|
| `2026-12-22 23:49:47` | `2026-12-23T02:49:47Z` | `F:\c2l_nvr\recordings` | Último segmento MP4 escrito (`c2l_20261223_024927.mp4`, 3.57 MB). |
| `2026-12-23 02:16:24` | `2026-12-23T05:16:24Z` | `events.sqlite` (#3345) | Último evento de movimiento (`score: 52.9`, `duration_s: 5.4`). |
| `2026-12-23` -> `2026-12-24` | `2026-12-24T01:20:46Z` | `recorder_mode.json` + `c2l_nvr.log` | Cambio de modo a `'ia'`. `RecorderManager` detuvo `'motion'` y quedó sin lazo activo para `'ia'`. |
| `2026-12-24 09:55` | `2026-12-24T12:55Z` | `/api/health` | Estado `degraded`; cámara `192.168.1.45` online (`273 ms`); `0` archivos en `2026-12-24` y `2026-12-25`. |

---

## 2. Tabla de Hipótesis (H1–H14)

| Hipótesis | Estado | Evidencia |
|---|---|---|
| **H1: Reinicio/mantenimiento Windows ~02:00** | **Descartada** | Host WSL2 sin reinicios; `c2l_nvr` siguió corriendo. |
| **H2: Docker Desktop / WSL detenido** | **Descartada** | Contenedores activos y respondiendo en `:8000`. |
| **H3: F: desconectado o dormido** | **Descartada** | `findmnt /mnt/f` y `df -h /mnt/f` muestran `F:\` montado (`30G`, `20G` libres). |
| **H4: Sombra de montaje en ext4** | **Descartada** | `F:\` está montado directamente en `/app/recordings`. |
| **H5: Disco lleno** | **Descartada** | `F:\` al 35 % (`20G` libres), `/` al 5 % (`913G` libres). |
| **H6: Grabador FFmpeg colgado/sin lazo** | **Confirmada** | Modo `'ia'` guardado en `recorder_mode.json` sin lazo activo implementado en `RecorderManager`. |
| **H7: Job nocturno bloqueando SQLite** | **Descartada** | Sin errores `SQLITE_BUSY` en `c2l_nvr.log`. |
| **H8: Retención borrando de más** | **Descartada** | Todos los ciclos de retención reportaron `Freed 0 files (0.00 MB)`. |
| **H9: Caída/cambio de IP de cámara** | **Parcial** | Cámara responde en `192.168.1.45`, pero hubo timeouts PTZ (`8048ms`) y `health=degraded`. |
| **H10: go2rtc sin productor/consumidor** | **Confirmada (parcial)** | `c2l_hd` tenía `consumers: []` en `health` antes del reinicio. |
| **H11: OOM o memory leak** | **Descartada** | `OOMKilled=false` en `docker_inspect.json`. |
| **H12: Cambio de modo desde UI** | **Confirmada** | Cambio a `'ia'` (`2026-12-24T01:20:46Z`) dejó el grabador inactivo. |
| **H13: Desfase de zona horaria** | **Descartada** | Confirmado `UTC` en contenedor vs `-03:00` local; el hueco es real. |
| **H14: Logs rotados** | **Descartada** | Logs completos preservados en `data/recording_debug/c2l_nvr.log`. |

---

## 3. Señales de Detección Requeridas
1. **Frescura de segmentos**: alerta si `mode !== 'paused'` y no hay segmento nuevo o bytes escritos en el intervalo esperado.
2. **Estado `ia` sin lazo activo**: `RecorderManager` debe ejecutar el lazo `ia` (movimiento + confirmación IA + respaldo automático a `motion`).
3. **Vigilante externo (Windows)** + **staging local -> F:** para tolerar caídas de `F:` o de la app web.
