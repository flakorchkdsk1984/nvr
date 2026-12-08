# Runbook Operativo — C2L NVR

Este runbook documenta cómo iniciar, detener, inspeccionar logs y actualizar la IP de la cámara de forma segura usando **un único punto de verdad (`CAMERA_HOST` en `.env`)**.

---

## 1. Requisitos previos

- Docker Engine + Docker Compose v2 (`docker compose version`)
- `curl` y `bash` (con `ping` opcional)
- Archivo `.env` en la raíz del proyecto (copiado desde `.env.example`) con `CAMERA_HOST` configurado.

---

## 2. Comandos diarios (idempotentes)

| Acción | Script | Notas |
| :--- | :--- | :--- |
| **Iniciar / actualizar** | `./scripts/start.sh` | Verifica dependencias, carga `.env`, comprueba `CAMERA_HOST` (`/snapshot.jpg` HTTP 200), levanta `c2l-nvr` + `ai-engine` y espera `/api/health`. Re-ejecutar no duplica procesos. |
| **Reconstruir e iniciar** | `./scripts/start.sh --build` | Recompila imágenes Docker manteniendo grabaciones y BD (`./recordings`, `./data`). |
| **Iniciar sin cámara en línea** | `./scripts/start.sh --skip-camera-check` | Útil si la cámara aún está arrancando. |
| **Ver estado completo** | `./scripts/status.sh` | Muestra `CAMERA_HOST`, conectividad HTTP de cámara, contenedores Docker, procesos heredados fuera de Docker, `/api/health` y la grabación más reciente. |
| **Ver / seguir logs** | `./scripts/logs.sh [c2l-nvr\|ai-engine\|all] [-f] [-n 200]` | Consulta logs de los contenedores. |
| **Detener stack** | `./scripts/stop.sh` | Detiene los contenedores sin tocar `./recordings` ni `./data`. |
| **Detener + procesos viejos** | `./scripts/stop.sh --include-legacy-host` | Detiene también procesos antiguos fuera de Docker (`go2rtc`, `recorder.sh`, `ffmpeg`, `node`) si quedaron ejecutándose en el host. |

Todos los scripts aceptan `--help` (`-h`) y están enlazados desde `./ctl.sh {start|stop|status|logs}`.

---

## 3. Qué hacer si cambia la IP de la cámara

La IP vive **exclusivamente** en `.env` (`CAMERA_HOST=...`). No modifiques código ni `go2rtc.yaml` a mano:

1. Edita `.env` y actualiza:
   ```env
   CAMERA_HOST=192.168.1.45
   ```
2. Aplica el cambio reiniciando el stack limpio:
   ```bash
   ./scripts/start.sh
   ```
   El contenedor (`docker-entrypoint.sh`) regenera automáticamente `/app/go2rtc.yaml` desde `go2rtc.yaml.template` (conservando `ffmpeg:c2l_hd#video=copy#audio=opus`) y apunta backend, detector e ingesta hacia la nueva IP.

### Fijar la IP por MAC en el router (recomendado)

Para evitar que DHCP vuelva a reasignar la IP tras cortes de luz:
1. Obtén la dirección MAC de la cámara en tu red local (desde el host Windows/Linux con `arp -a <CAMERA_HOST>` o en el panel del router).
2. En el router, entra a **DHCP / Static Lease / Address Reservation** y asocia esa **MAC** a `192.168.1.45`.

---

## 4. Solución rápida de problemas

- **`CAMERA_HOST no está definido en .env`**: copia `.env.example` a `.env` y define `CAMERA_HOST=<IP>`.
- **`La cámara NO responde en CAMERA_HOST (HTTP 000)`**: confirma que la cámara tiene energía y está en la misma subred LAN, o verifica si cambió de IP en el router.
- **Procesos heredados fuera de Docker detectados**: ejecuta `./scripts/stop.sh --include-legacy-host` y luego `./scripts/start.sh` para evitar doble consumo RTSP y grabaciones duplicadas.
