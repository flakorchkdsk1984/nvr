# Auditoría de Cierre — C2L NVR (`v1.2.0`)

**Fecha de auditoría:** 2026-12-04  
**Rama / Versión:** `chore/closeout` -> `main` (`v1.2.0`)

---

## 1. Estado de Servicios, Healthchecks y Recursos

| Servicio | Contenedor | Restart Policy | Healthcheck | CPU (reposo/uso) | RAM | Puertos |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `c2l-nvr` | `c2l_nvr` | `unless-stopped` | `HTTP 200 /api/health` (`healthy`) | `2.37%–4.57%` | `124 MiB / 7.58 GiB` | `8000, 8554, 1984, 8555` |
| `ai-engine` | `c2l_ai_engine` | `unless-stopped` | `HTTP 200 /health` (`healthy`) | `0.14%–0.21%` | `144.5 MiB / 512 MiB` | Solo red interna `ai_internal` |

- **Recuperación tras reinicio (`docker compose restart`):** Verificado que `go2rtc`, grabador (`motion`), backend Node y `ai-engine` arrancan automáticamente y reportan `status: "ok"` + `healthy` en ~4 segundos.
- **Almacenamiento (`/dev/sdd`, 1007 GiB):** `42 GiB` usados (**5%**, `914 GiB` libres).
  - `recordings/`: `453 MB`
  - `data/events/`: `52 MB` (`data/` total: `183 MB`)
  - `data/preroll/`: `2.3 MB`
  - `cache/`: `3.7 MB`

---

## 2. Verificación Medida de Audio (Bloque 2)

Prueba realizada directamente sobre stream RTSP en vivo, negociación MSE WebSocket y archivo MP4 real grabado por `RecorderManager`:

1. **Grabación MP4 (`recordings/2026-12-04/c2l_20261204_231508.mp4`):**
   - `ffprobe`: `Stream #0:1 Audio: aac (LC) (mp4a), 8000 Hz, mono, fltp, 18 kb/s`, `573 frames`, duración `73.462s`.
   - `ffmpeg -af volumedetect`: `n_samples: 586184`, **`mean_volume: -39.3 dB`**, **`max_volume: -5.5 dB`** (audio real grabado, no silencio digital).
2. **Stream RTSP en vivo (`rtsp://127.0.0.1:8554/c2l_hd`, captura 4s):**
   - `Stream #0:1: Audio: aac (LC), 8000 Hz, mono`, `n_samples: 32000`, `mean_volume: -76.9 dB`, `max_volume: -56.5 dB` (ruido ambiente nocturno real decodificado a PCM).
3. **MSE WebSocket navegador (`ws://127.0.0.1:1984/api/ws?src=c2l_hd`):**
   - Negociado: `video/mp4; codecs="avc1.640029,mp4a.40.2"` con segmento inicial conteniendo pistas `vide/avc1` y `soun/mp4a`.
   - Nota operativa: el reproductor web inicia silenciado por defecto (`isMuted=true`) para cumplir políticas de autoplay de navegadores; el usuario debe pulsar `🔊 Sonido` para escuchar en vivo.

---

## 3. Corrección del Defecto de Objetos Estáticos (`v1.1.0 -> v1.2.0`)

- **Problema observado en `v1.1.0`:** Autos estacionados en la escena (`~0.83` de confianza) quedaban guardados como evento `vehiculo: auto` cuando el movimiento lo disparaba el viento en ramas (`#1924`).
- **Medición de contraste ROI normalizado en brillo (`t` vs `t+1s` en video real `c2l_20261204_231508.mp4`):**
  - Auto estacionado rojo: `MAD = 0.63`, píxeles cambiados `= 0.035%`.
  - Auto estacionado azul: `MAD = 0.76`, píxeles cambiados `= 0.059%`.
  - Vehículo circulando en la calle: `MAD = 78.1`, píxeles cambiados `= 87.0%`.
- **Solución (`StaticVehicleFilter` en `ai-engine/app/detector.py`):**
  - Solo aplicable a categoría `vehiculo` (`auto`, `moto`, `bicicleta`); `persona` y `animal` se emiten siempre sin retardo.
  - Exige cambio normalizado `>= AI_STATIC_MIN_CHANGED_PCT` (`5.0%` por defecto) respecto al frame semilla del evento o frame previo reciente (`<= 30s`). Si no existe baseline previo en `t=0`, espera 1 muestra (`t=1s`) antes de confirmar un vehículo.

---

## 4. Capacidades Fuera de Alcance, Seguridad y Cierre `v1.3.0-live`

- **Luz / Modo Día-Noche físico:** No controlable localmente por HTTP (`403 Forbidden`); solo lectura inferida (`/api/daynight`, saturación HSV). Ver `docs/DAYNIGHT_PROBE.md`.
- **Micrófono ("hablar" hacia cámara), PTZ y funciones fuera de alcance:** `PTZ` presenta fallo físico/mecánico en el hardware de la cámara; tracking pesado, zonas virtuales y notificaciones quedan fuera de alcance.
- **Seguridad y privacidad operativa:**
  - La cámara `192.168.1.41` opera actualmente con contraseña vacía para `admin` y apunta a la fachada/entrada del hogar; mantener el NVR exclusivamente en LAN/VPN privada, configurar contraseña en la app móvil EseeCloud (`CAMERA_PASS` en `.env`) y no subir capturas reales (`data/overlay_debug/`, `data/events/`, `.env` excluidos en `.gitignore`).
- **Política de artefactos de compilación (`dist/`):** `web/backend/dist/` queda excluido del control de versiones en `.gitignore` y se reconstruye en el stage multi-etapa de `Dockerfile` (`npm run build`), sin reescribir historial previo.
- **Cierre de overlay en vivo (`v1.3.0-live`):**
  - Verificado con persona real caminando (`53` frames `IA · persona` `38%–77%`, latencia media `279 ms`, `3.7–4.0 fps` reales, vehículos estacionados filtrados `suppressed_static_total: 799` tras `2,291` inferencias y `dropped_stale: 0`).
  - Estabilidad continua (~13 min activos): `c2l_nvr` `27.60% CPU` (`227.4 MiB / 7.58 GiB`), `c2l_ai_engine` `86.19% CPU` (`163.1 MiB / 512 MiB`), grabación en modo `motion` generando clips MP4 completos sin pérdida de segmentos (`c2l_20261205_013347.mp4` a `014058.mp4`). Ver detalle completo en [docs/OVERLAY_DEBUG.md](OVERLAY_DEBUG.md).
  - Retorno bajo demanda tras apagar el interruptor (`52e10d3`): `942` inferencias (`avg_inference_ms: 92.75 ms`, `suppressed_static_total: 460/510`, `dropped_stale: 0`); al desconectar (`viewerCount: 0`, `status: "idle"`), **`c2l_ai_engine` bajó a `0.18% CPU`** (`168.3 MiB`) y **`c2l_nvr` a `4.77% CPU`** (`145.6 MiB`).
