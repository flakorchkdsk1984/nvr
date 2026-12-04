# Analítica IA Local (`ai-engine`) — C2L NVR

## 1. Arquitectura y Aislamiento

```
┌───────────────────────────────────────────┐
│               Host LAN                    │
│  Cámara EseeCloud C2L-Y-A (192.168.1.40)  │
└────────────────────┬──────────────────────┘
                     │ RTSP / HTTP snapshot.jpg
┌────────────────────▼──────────────────────┐       Red interna Docker (`ai_internal`, `internal: true`)
│         Contenedor `c2l_nvr`              │ ──────────────────────────────────────────────────────────┐
│  - go2rtc + RecorderManager + Motion      │   POST /v1/analyze (JPEG, event_id, day_night)            │
│  - Node.js/Fastify + SQLite + SSE         │   Header: Authorization: Bearer <AI_ENGINE_TOKEN>         │
│  - AiEngineBridge (solo durante motion)   │ ◄──────────────────────────────────────────────────────────┤
└───────────────────────────────────────────┘   Detecciones + PNG/JPEG anotado con Bounding Boxes       │
                                                                                                         ▼
                                                ┌────────────────────────────────────────────────────────┐
                                                │             Contenedor `c2l_ai_engine`                 │
                                                │  Python 3.11 + FastAPI + OpenCV + ONNX Runtime CPU     │
                                                │  - Modelo: YOLOX-Tiny (Apache-2.0, SHA-256 verificado) │
                                                │  - Sin puertos al host, sin acceso a internet          │
                                                │  - Límites: 1.5 CPU / 512 MiB RAM                      │
                                                │  - Cola acotada (maxsize=1, descarta frames viejos)    │
                                                └────────────────────────────────────────────────────────┘
```

- **Aislamiento total:** Si `c2l_ai_engine` se detiene o falla, `AiEngineBridge` registra un aviso con rate-limit (máx. 1 por minuto) y **el NVR sigue grabando, capturando snapshots y generando eventos de movimiento exactamente igual que antes**.
- **Consumo cero en reposo:** El análisis solo se dispara en `motion-start`, muestrea snapshots a `AI_SAMPLE_FPS` (por defecto `1 fps`) y mantiene `AI_POSTROLL_S` (`4 s`) tras `motion-end`. Sin movimiento, no se invoca inferencia ni red.
- **Cola acotada (`maxsize=1`):** `BoundedInferenceWorker` reemplaza automáticamente cualquier frame en espera si llega uno más nuevo (`dropped_stale`), evitando acumulación de retraso.

---

## 2. Contrato Interno entre Servicios

### `POST http://ai-engine:8090/v1/analyze`
- **Autenticación:** `Authorization: Bearer <AI_ENGINE_TOKEN>` (comparación en tiempo constante).
- **Body (`multipart/form-data`):**
  - `image`: Frame JPEG (`c2l-y-a`, máx. `5 MB`).
  - `event_id`: ID numérico del evento en SQLite (`motion_events.id`).
  - `camera_id`: Identificador de cámara (`AI_CAMERA_ID`, por defecto `c2l-y-a`).
  - `day_night`: Estado inferido actual (`day` | `night` | `unknown`).
- **Respuesta (`200 OK`):**
  ```json
  {
    "status": "ok",
    "camera_id": "c2l-y-a",
    "event_id": 1720,
    "day_night": "day",
    "inference_ms": 74.8,
    "detections": [
      {
        "camera_id": "c2l-y-a",
        "class_name": "persona",
        "category": "persona",
        "confidence": 0.86,
        "bbox": [140, 82, 230, 310],
        "bbox_norm": [0.2188, 0.2278, 0.3594, 0.8611],
        "area_ratio": 0.089,
        "timestamp": "2026-12-04T22:50:00Z"
      }
    ],
    "best": { "...": "..." },
    "annotated_jpeg_b64": "<base64 JPEG con bounding boxes>"
  }
  ```

### Endpoints públicos autenticados en Backend NVR (`:8000`)
- `GET /api/ai/status`: Estado de salud, modelo, versión, hash SHA-256 verificado, latencia y uso de recursos del motor IA (protegido con sesión JWT y rate limit; nunca expone `AI_ENGINE_TOKEN`).
- `GET /api/events` y `GET /api/timeline`: Soportan filtros validados por lista blanca (`category=persona|animal|vehiculo`, `class=persona|perro|gato|auto|moto|bicicleta`, `date=YYYY-MM-DD`, `minConfidence=0..1`).
- `GET /api/events/:id/snapshot?variant=box|raw`: Devuelve la miniatura anotada con bounding box (`box`) o la captura original limpia sin caja (`raw`).
- `GET /api/events/live` (SSE): Emite eventos `{ type: "ai_detection", event }` cuando un evento en curso recibe clasificación IA.

---

## 3. Modelo Elegido, Benchmark y Licencia

Benchmark ejecutado sobre **28 frames reales** de la cámara (`data/ai_bench/`, día, noche con alumbrado público, visión nocturna IR B&W y HD) en **Intel Core i7-4800MQ (AVX2, `ONNX Runtime 1.23.2 CPU`, `threads=2`)**:

| Modelo | Licencia | Tamaño ONNX / Input | Latencia media / p95 | RSS total | Resultado en frames reales |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **YOLOX-Tiny (`v0.1.1rc0`)** | **Apache-2.0** | 20 MB (`416x416`) | **74.8 ms** / 91.0 ms | 178.8 MB | **Elegido:** 10 detecciones de persona (0.69–0.91 día, 0.82 noche urbana, 0.79 IR) + autos. Sin falsos positivos críticos. |
| YOLOX-Nano (`v0.1.1rc0`) | Apache-2.0 | 3.5 MB (`416x416`) | 30.1 ms / 38.4 ms | 119.3 MB | Muy rápido, pero falló persona con polera oscura de noche (`train` 0.62). |
| D-FINE-N (ICLR 2025) | Apache-2.0 | 15 MB (`640x640`) | 181.8 ms / 216.1 ms | 190.9 MB | Pesado en CPU y perdió personas en 3 de 4 escenas clave. |
| YOLO11n (Ultralytics) | AGPL-3.0 | 11 MB (`640x640`) | 126.7 ms / 147.0 ms | 207.2 MB | Mayor CPU + copyleft de red AGPL-3.0 + FP en arbustos (`potted plant`). |
| YOLO26n (Ultralytics) | AGPL-3.0 | 9.5 MB (`640x640`) | 97.4 ms / 114.6 ms | 229.3 MB | 0 detecciones en IR nocturno sobre nuestros frames a `>= 0.35`. |

- **Versión y Hash fijados:** `YOLOX-Tiny v0.1.1rc0`, SHA-256 `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`.
- **Por qué no AGPL-3.0:** Exportar un modelo Ultralytics a ONNX no elimina la licencia AGPL-3.0; en un repositorio público con servicio accesible por red obligaría a licenciar el proyecto bajo AGPL-3.0 o adquirir licencia Enterprise. `YOLOX-Tiny` es **Apache-2.0**.

---

## 4. Ajuste de Umbrales y Consolidación

Variables en `.env` (ver `.env.example`):
- `AI_CONF_GLOBAL=0.45`: Umbral base si una clase no tiene valor propio.
- `AI_CONF_PER_CLASS=persona:0.42,perro:0.40,gato:0.40,auto:0.50,moto:0.45,bicicleta:0.45`: Umbral fino por clase.
- `AI_NIGHT_CONF_OFFSET=-0.05`: Ajuste automático cuando el NVR infiere modo `night` (IR B&W), compensando menor contraste nocturno (acotado entre `0.25` y `0.90`).
- `AI_MIN_AREA_RATIO=0.004`: Descarta cajas menores al 0.4% del área del frame para evitar ruido lejano.
- `AI_SUPPRESS_STATIC_VEHICLES=true` / `AI_STATIC_MIN_CHANGED_PCT=5.0`: Compara cada `vehiculo` detectado contra el frame inicial del evento (o frame previo `<= 30s`) normalizado en brillo; si `< 5.0%` de píxeles dentro del ROI cambió, se descarta como objeto estacionado para evitar falsos eventos por viento o ramas (mientras `persona` y `animal` pasan siempre de inmediato).
- `AI_SAMPLE_FPS=1` / `AI_POSTROLL_S=4`: Frecuencia de muestreo durante movimiento. Si el equipo estuviera cargado, bajar `AI_SAMPLE_FPS` a `0.5` (1 frame cada 2s).
- `AI_CLASS_COOLDOWN_S=8`: Cooldown por clase para evitar saturación, con **prioridad `persona > animal > vehiculo`** (una persona siempre actualiza inmediatamente aunque haya un auto estacionado en la escena).

---

## 5. Solución de Problemas

- **`⚠️ IA Offline` en la pestaña Eventos:**
  - Verifica estado del contenedor: `docker compose ps` y `docker logs --tail 50 c2l_ai_engine`.
  - Comprueba que `AI_ENGINE_TOKEN` coincida en ambos contenedores (`.env` compartido por `docker compose`).
- **Falsos positivos de `auto` o mascotas:** Sube el umbral específico en `AI_CONF_PER_CLASS` (por ejemplo `auto:0.60`) o incrementa `AI_MIN_AREA_RATIO=0.008` y reinicia `ai-engine`.
- **Revertir migración SQLite:** En caso necesario, `migrateDown001` en `web/backend/src/migrations.ts` revierte las columnas `ai_*` conservando intactos todos los eventos históricos de movimiento.
