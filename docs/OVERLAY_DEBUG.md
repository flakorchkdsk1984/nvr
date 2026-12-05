# Diagnóstico End-to-End del Overlay IA en Vivo (Fase 1)

**Fecha:** 2026-12-04  
**Rama:** `feat/live-overlay` (`7d1c5d1`)  
**Evidencia almacenada en:** `data/overlay_debug/` (excluida de Git por `.gitignore`).

---

## 1. Tabla Etapa por Etapa (`etapa -> dato medido -> OK/FALLA`)

| Etapa | Hipótesis | Dato medido con evidencia real | Estado |
| :--- | :--- | :--- | :--- |
| **(a) Build servido y caché** | H1 | `http://127.0.0.1:8000` sirve `main-X6TEKTSB.js` (`1,096,551` bytes), idéntico al `dist/` compilado; contiene `/api/ai/live/stream` y `live-ai-overlay-canvas`; `cache-control: public, max-age=0`; sin Service Workers. No hay indicador visible de versión/hash en la UI para descartar caché en navegadores clientes. | **OK (parcial: falta badge de versión)** |
| **(b) `ai-engine` en vivo** | H3 | Con persona real en cuadro (`fase1_capture.json`), `total_inferences: 3206 -> 3346`, `avg_inference_ms: 97.7–175.4 ms`, `dropped_stale: 0` en live. Detectó `persona` (`0.7967`, `0.7445`, y `0.725` en `rtsp_sd_15.jpg`), pero `StaticVehicleFilter` dejó escapar autos estacionados (`auto 55%` con `static: false` en `fase1_live_03`) cuando cambió el modo `NIGHT -> DAY`. | **OK en personas / FALLA filtro estáticos ante cambio de luz** |
| **(c) Origen de frames (`rtsp://127.0.0.1:8554/c2l_sd`)** | H3 | Captura de 10 frames consecutivos (`walk_rtsp_00..09.jpg`): **`10/10` hashes SHA-1 distintos**, resolución `640x360` (`16:9`). **Cuello de botella grave en arranque:** el primer frame tardó **`16,481 ms` (16.5 s)** en llegar por el intervalo de IDR de la cámara (al activar el interruptor o volver desde la pestaña Eventos, el modo live queda ciego ~10–17 s tras el único snapshot inicial). | **FALLA latencia de arranque (16.5 s)** |
| **(d) Backend / SSE (`/api/ai/live/stream`)** | H2 / H5 | En 65 s reales (`fase1_capture.json`): `HTTP 200` SSE + heartbeats `200` cada 10 s; `127` mensajes `live_ai_frame`, `31` con detecciones (`persona 0.80`, `persona 0.74`, `auto 0.55`, `auto estático`). **Degradación prematura:** a los `15 s` bajó `effective_fps` de **`4 -> 2 fps`** y no recuperó por umbral rígido (`< 150 ms` x12), quedando en `1.7–2.3 fps` reales. | **FALLA parcial (degradación clavada en 2 fps)** |
| **(e) Navegador real (Chromium unmocked)** | H2 / H4 / H6 | Playwright real contra `http://127.0.0.1:8000`: 0 errores `401`/CORS; dibujó en canvas (`fase1_live_01`: `6,670 px` `persona 80%`, `fase1_live_02`: `3,839 px` `persona 74%`, `fase1_live_03`: `4,564 px` `auto 55%` alineado al `4:3` `1280x960` del `<video>`). Sin embargo: (1) al cambiar a pestaña Eventos y volver, `selectTab()` cierra SSE y vuelve a esperar ~16 s; (2) el TTL fijo de `750 ms` a `~1–2 fps` hace desaparecer/parpadear cajas entre detecciones; (3) el cartel flotante `🚨 MOVIMIENTO` sigue tapando la esquina del video (H6). | **FALLA parcial de UX/continuidad y parpadeo** |
| **(f) Desfase video vs datos** | H5 | Latencia `frame_ts -> navegador`: **`110–495 ms`** (media ~220 ms). Mientras `<video>` en MSE arrancó en frío con **`videoTime = 0` (`128x96`) durante los primeros ~13 s** (`fase1_live_01` y `02` tenían caja dibujada sobre pantalla aún negra), una vez reproduciendo (`videoTime = 13.88s`), `AI_LIVE_OVERLAY_DELAY_MS=350` compensó el buffer MSE (~0.2–0.8 s), aunque a `2 fps` (cada `500 ms`) con `TTL=750 ms` y umbral IR nocturno el seguimiento pierde continuidad cuando la persona se mueve rápido o baja temporalmente la confianza. | **FALLA seguimiento fluido a 0.7–2 fps y arranque negro** |

---

## 2. Causas Raíz Probables (Lista Corta)

1. **Bloqueo de arranque ~10–17 s cada vez que se enciende el overlay o se cambia de pestaña (H3/H5):** Al conectar un nuevo `ffmpeg` a `rtsp://127.0.0.1:8554/c2l_sd`, la cámara tarda `9.2–16.5 s` en enviar un keyframe IDR (`walk_rtsp_00` a `16,481 ms`). Como `selectTab()` apaga la suscripción al ir a *Eventos* y el snapshot de arranque es un solo tiro en `t=0`, si sales a caminar durante esos primeros 10–16 s (o si estás en otro navegador con pestaña recién abierta), **el modo live aún no tiene stream RTSP activo** mientras los eventos (que usan `/snapshot.jpg`) sí guardan la caja.
2. **FPS real clavado en `0.7–2.0 fps` + `TTL=750 ms` demasiado justo (H5):** Un pico breve >260 ms bajó `effective_fps` a `2 fps` y la histéresis de subida (`12` frames `< 150 ms`) impidió recuperar `4 fps`. Con 1–2 fps reales (`500–1000 ms` entre inferencias) y `TTL=750 ms`, las cajas desaparecen entre frames en lugar de seguir fluidamente a la persona.
3. **`StaticVehicleFilter` sensible a transiciones de luz (`NIGHT -> DAY`) y umbrales nocturnos (H3):** Al encenderse una luz/color (`fase1_live_03`), el `absdiff` > 5% clasificó un auto estacionado en la misma posición (`[0.0063, 0.1417, 0.2297, 0.4417]`) como móvil (`static: false`), mientras que personas lejanas en IR (`#1980`: `0.475`) quedan muy cerca del umbral nocturno.
4. **Visibilidad de build y confusión con HUD de movimiento (H1/H6):** Sin hash de compilación visible en la UI para confirmar recarga limpia en el navegador del usuario, y el badge flotante `🚨 MOVIMIENTO` sobre el video compite/confunde con el overlay de IA.

---

## 3. Correcciones Aplicadas en Fase 2

- **Arranque inmediato sin punto ciego (`H3/H5`):** `AiEngineBridge` ejecuta muestreo temporal `/snapshot.jpg` a `1 fps` **únicamente** mientras `!liveFirstRtspFrame` y pasa de inmediato a `rtsp://127.0.0.1:8554/c2l_sd` (con `-analyzeduration 500000 -probesize 500000`) en cuanto llega el primer frame RTSP (cero peticiones extra a la cámara en régimen estable).
- **Histéresis FPS y TTL dinámico (`H5`):** `computeAdaptiveFps` requiere `4` frames consecutivos `> max(320 ms, 115% presupuesto)` para degradar y recupera con `8` frames `<= 230 ms`, evitando quedarse clavado en `2 fps`. En el navegador, `computeEffectiveBoxTtlMs` adapta el TTL (`750–2000 ms`) según el FPS real y `LiveDetectionTracker` asocia por `IoU >= 0.15` o distancia normalizada `<= 0.18` con interpolación de `220 ms`.
- **Filtro de estáticos resistente a luz día/noche (`H3`):** `StaticVehicleFilter` combina delta de brillo normalizado con persistencia espacial `IoU >= 0.80` (`>= 2.0 s`), manteniendo vehículos estacionados marcados como `static: true` incluso en cambios IR/color; `persona` y `animal` nunca se marcan como estáticos.
- **Trazabilidad de build y separación del HUD (`H1/H6`):** Eliminado el cartel flotante rojo `🚨 MOVIMIENTO` sobre el video (se mantiene `🚨 Sensor mov.` en la barra inferior), etiquetas IA con prefijo `IA · <clase> <conf>%`, cabecera `no-cache, no-store` para HTML y badge `APP_BUILD` (`v1.3.0-live`) visible en la UI. Sobre `web/backend/dist/`: permanece ignorado en `.gitignore` y reconstruido automáticamente en el multi-stage de `Dockerfile` (los archivos legados previos no se reescriben en historial ni se modifican en commits).
