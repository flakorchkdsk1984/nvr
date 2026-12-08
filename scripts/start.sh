#!/bin/bash
# ==============================================================================
# C2L NVR - Idempotent Start Script
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
source "$SCRIPT_DIR/lib.sh"

SKIP_CAMERA_CHECK=0
BUILD_ARG=()

show_help() {
  cat <<EOF
Uso: $(basename "$0") [opciones]

Inicia de forma idempotente la suite C2L NVR (c2l-nvr + ai-engine) con Docker Compose,
cargando CAMERA_HOST y el resto de variables exclusivamente desde .env.

Opciones:
  --skip-camera-check   No abortar si la cámara aún no responde en CAMERA_HOST
  --build               Reconstruir imágenes antes de levantar
  -h, --help            Muestra esta ayuda
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-camera-check) SKIP_CAMERA_CHECK=1 ;;
    --build) BUILD_ARG+=(--build) ;;
    -h|--help) show_help; exit 0 ;;
    *)
      log_error "Opción desconocida: $1"
      show_help
      exit 2
      ;;
  esac
  shift
done

check_dependencies
load_env_safe

legacy="$(list_legacy_host_processes)"
if [ -n "$legacy" ]; then
  log_warn "Se detectaron procesos heredados en el host fuera de Docker (pueden duplicar el stream o grabaciones):"
  printf '%s\n' "$legacy" >&2
  log_warn "Ejecuta './scripts/stop.sh --include-legacy-host' antes si deseas detenerlos limpiamente."
fi

if [ "$SKIP_CAMERA_CHECK" -eq 0 ]; then
  check_camera_reachable
else
  log_warn "Omitiendo verificación previa de cámara (--skip-camera-check)."
fi

log_info "Levantando contenedores C2L NVR (CAMERA_HOST=${CAMERA_HOST}:${CAMERA_PORT})..."
docker_compose_cmd up -d "${BUILD_ARG[@]}"

log_info "Esperando salud de http://127.0.0.1:${PORT}/api/health (máx 45s)..."
healthy=0
for _ in $(seq 1 45); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/tmp/c2l_health.json 2>/dev/null; then
    healthy=1
    break
  fi
  sleep 1
done

if [ "$healthy" -ne 1 ]; then
  log_error "El backend NVR no respondió en http://127.0.0.1:${PORT}/api/health tras 45s."
  docker_compose_cmd ps || true
  exit 1
fi

ai_state="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' c2l_ai_engine 2>/dev/null || echo "desconocido")"
log_info "Panel Web listo en http://localhost:${PORT}"
log_info "Estado ai-engine: ${ai_state}"
cat /tmp/c2l_health.json
rm -f /tmp/c2l_health.json
printf '\n'
