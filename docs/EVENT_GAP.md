# Investigación de Incidente: Salto de Eventos (~33 h) y Corte de Grabación (~9 h)

**Fecha de investigación:** 2026-12-22  
**Modo:** Solo lectura (sin cambios en código, configuración ni datos).  
**Evidencia guardada en:** `data/event_gap_debug/`

---

## 1. Normalización de Tiempo (Paso 1)

- **Host Windows/WSL2 (`America/Santiago`):** `UTC-03:00` (horario de verano).
- **Contenedor `c2l_nvr`:** `UTC` (`TZ=` vacío).
- **SQLite (`data/events.sqlite`):** Todos los timestamps (`start_time`, `end_time`, `start_time_utc`, `end_time_utc`) están en **UTC (`...Z`)**.
- **UI Angular:** Convierte los timestamps UTC a hora local del navegador (`America/Santiago`, `UTC-03:00`).
  - `#3157`: `2026-12-21T13:19:24.302Z` = **2026-12-21 10:19:24 -03:00**
  - `#3158`: `2026-12-22T22:26:12.156Z` = **2026-12-22 19:26:12 -03:00**
  - **Duración exacta del salto:** **33.11 horas** (`33 h 06 min 48 s`).

---

## 2. Línea de Tiempo Unificada (Hora Local `-03:00` / UTC)

| Hora Local (`-03:00`) | Hora UTC | Fuente | Evidencia / Qué ocurrió |
|---|---|---|---|
| `2026-12-18 14:31` | `17:31Z` | `who -b` / `uptime` | Último arranque de WSL2 (sin reinicios del host en la ventana). |
| `2026-12-21 10:19:24` | `13:19:24Z` | `motion_events` (#3157) + disco | Último evento (`auto`, 80 %, 7.1 s) y último segmento `c2l_20261221_131924.mp4` (49 KB). |
| `2026-12-21 10:19` -> `2026-12-22 19:16` | `13:19Z` -> `22:16Z` | `coverage_intervals` (#163–#175) | **Cobertura continua registrada**: `camera_online = 1`, `recorder_active = 1`, `ai_enabled = 1`, `ai_online = 1`, `inferred = 0`. Solo micro-cortes de 1 min (`#164, #166, #168, #170, #172, #174`). |
| `2026-12-22 19:17` -> `19:23` | `22:17Z` -> `22:23Z` | `coverage_intervals` (#176–#178) | Breve caída de cámara (`camera_online = 0`, ~2 min) y recuperación. |
| `2026-12-22 19:26:12` | `22:26:12Z` | `motion_events` (#3158) + disco | Primer evento tras el salto (`persona`, 52 %, 17.6 s) y primer segmento `c2l_20261222_222612.mp4` (4.6 MB). |

---

## 3. Tabla de Hipótesis (H1–H9)

| Hipótesis | Estado | Evidencia |
|---|---|---|
| **H1: Ausencia real de movimiento / escena sin disparo** | **Confirmada (parcial / principal)** | `coverage_intervals` (#163–#175) confirma `camera_online=1`, `recorder_active=1`, `ai_online=1` durante toda la ventana. Además, en el historial de `motion_events` existen otros 7 huecos mayores (de 42 h a 145 h). |
| **H2: Host apagado / suspendido / Docker detenido** | **Descartada** | `uptime` = 4 días 8 h (`system boot 2026-12-18 14:31`), sin cortes en `coverage_intervals`. |
| **H3: Detector de movimiento colgado sin frames** | **No concluyente / Probable cofactor** | Aunque `camera_online=1` en `coverage_intervals`, el health check consulta `/snapshot.jpg`, no si `SoftwareMotionSource` sigue recibiendo frames de `c2l_sd` en `go2rtc`. |
| **H4: Cámara offline o cambio de IP** | **Descartada** | `coverage_intervals` muestra `camera_online=1` continuo (salvo micro-pulsos de 1–2 min). |
| **H5: Fallo de escritura SQLite** | **Descartada** | `coverage_intervals` escribió normalmente en `events.sqlite` durante toda la ventana y `#3158` se insertó sin errores. |
| **H6: Grabador en modo `paused` o `motion`** | **Confirmada para el corte de grabación** | El grabador está en modo **`motion`** (`"recorder":{"active":true,"mode":"motion"}`). Sin eventos de movimiento no se crean segmentos MP4, por eso ambos huecos (eventos y grabaciones) coinciden exactamente. |
| **H7: Desfase de zona horaria (UTC vs local)** | **Descartada** | La UI convierte correctamente `UTC` a `-03:00`; el intervalo real sigue siendo de `33.11 h`. |
| **H8: UI/API oculta eventos existentes** | **Descartada** | Consulta directa a `motion_events` confirma IDs consecutivos `3157 -> 3158` sin filas intermedias. |
| **H9: Retención borró eventos o snapshots** | **Descartada** | No hay huecos de IDs (`3157` seguido inmediatamente de `3158`). |

---

## 4. Conclusión y Relación entre Ambos Cortes

1. **¿Son la misma causa?** **Sí.** El grabador está en modo `motion`, por lo que solo graba clips cuando `SoftwareMotionSource` dispara un evento. Al no haber eventos entre `2026-12-21 10:19:24` y `2026-12-22 19:26:12` (`33.11 h`), tampoco hubo archivos `.mp4` nuevos (el corte de hoy de `~9 h` desde las `00:00` hasta las `19:26` es la porción del día 22 de ese mismo salto).
2. **Estado del sistema:** El host, Docker, la cámara y SQLite estuvieron **operativos** (`coverage_intervals` continuo). La causa directa es ausencia de disparos de movimiento (ya sea por escena sin movimiento o por sensibilidad/umbral del detector `SoftwareMotionSource` en `c2l_sd`).

---

## 5. Señales de Alerta y Propuesta de Corrección (sin aplicar)

- **Señal que habría detectado el problema a tiempo:** Alerta en `/api/health` y UI cuando `camera_online = 1` pero **no hay frames nuevos en `SoftwareMotionSource` en > 30 s** o **no hay eventos en > N horas**.
- **Cambios propuestos (pendientes de tu OK):**
  1. Exponer en `/api/health` la frescura del último frame procesado por `SoftwareMotionSource` (`lastFrameAgeMs`) y reiniciar el lector RTSP si se congela > 30 s.
  2. Mostrar aviso visible en la UI si `SoftwareMotionSource` lleva > 30 s sin frames con cámara online.
  3. (Opcional) Si deseas grabación ininterrumpida aunque no haya disparo de movimiento, cambiar el modo de grabación a `continuous` en **Sistema -> Grabaciones**.

---

## 6. Preguntas para el Dueño

1. Entre el **21-dic 10:19** y el **22-dic 19:26**, ¿hubo movimiento real frente a la cámara (personas o autos) que debió haberse registrado?
2. ¿Prefieres dejar el modo en `motion` (ahorro de espacio) o cambiarlo a `continuous` ahora que las grabaciones están en `F:`?
