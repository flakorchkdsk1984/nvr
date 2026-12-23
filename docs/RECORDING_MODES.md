# Modos de Grabación C2L NVR

## 1. Modos disponibles
- **Continuo (`continuous`)**: graba 24/7 en segmentos MP4 de 15 minutos (`-c copy`).
- **Movimiento (`motion`)**: graba cuando `SoftwareMotionSource` detecta movimiento en el sub-stream SD, incluyendo el buffer de pre-roll (`data/preroll`) y post-roll.
- **Grabar con IA (`ia`)**: graba cuando la IA confirma un objeto relevante dentro de un evento de movimiento (con pre-roll `AI_REC_PREROLL_S=15s`, post-roll `AI_REC_POSTROLL_S=25s` y duración máxima `AI_REC_MAX_CLIP_S=900s`).
  - *Limitación*: depende de que el detector de movimiento dispare el muestreo hacia `ai-engine`.
- **Pausado (`paused`)**: detiene la grabación automática.

## 2. Definición de "IA activa" (`isAiActive()`)
La opción **IA** solo puede activarse y mantenerse si se cumplen todas estas condiciones:
1. `AI_ENABLED=true`
2. `ai-engine` responde `healthy` (`/health`)
3. Token entre servicios válido y ping/inferencia dentro de `AI_MODE_HEALTH_MAX_AGE_S`

Si `POST /api/recorder/mode` recibe `mode: "ia"` con la IA inactiva, responde `409 Conflict` con el motivo exacto.

## 3. Respaldo automático y seguridad
- Si estando en modo `ia` la IA cae o el detector queda mudo > `AI_MODE_DETECTOR_MAX_SILENCE_S`, el sistema conmuta automáticamente a `AI_MODE_FALLBACK=motion` (sin perder grabación) y regresa tras `AI_MODE_RECOVERY_HYSTERESIS_S=60s` de estabilidad.

## 4. Parámetros (`config.ts` / `.env`)
- `AI_REC_CLASSES=persona,perro,gato,auto,moto,bicicleta`
- `AI_REC_MIN_CONFIDENCE=0.45`
- `AI_REC_CONFIRM_FRAMES=1` / `AI_REC_CONFIRM_WINDOW_S=5`
- `AI_REC_PREROLL_S=15` / `AI_REC_POSTROLL_S=25` / `AI_REC_MAX_CLIP_S=900`
- `AI_MODE_FALLBACK=motion`
- `AI_MODE_HEALTH_MAX_AGE_S=45` / `AI_MODE_RECOVERY_HYSTERESIS_S=60` / `AI_MODE_DETECTOR_MAX_SILENCE_S=60`
