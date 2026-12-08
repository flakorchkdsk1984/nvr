#!/bin/bash
# ==============================================================================
# C2L NVR - Idempotent Stop Script
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
source "$SCRIPT_DIR/lib.sh"

INCLUDE_LEGACY=0

show_help() {
  cat <<EOF
Uso: $(basename "$0") [opciones]

Detiene limpiamente los contenedores Docker de C2L NVR sin borrar grabaciones ni eventos.

Opciones:
  --include-legacy-host   Detiene también procesos antiguos en host (recorder.sh/go2rtc/ffmpeg fuera de Docker)
  -h, --help              Muestra esta ayuda
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --include-legacy-host) INCLUDE_LEGACY=1 ;;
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
if [ -f "$NVR_ENV_FILE" ]; then
  load_env_safe || true
fi

log_info "Deteniendo stack Docker C2L NVR..."
docker_compose_cmd stop

if [ "$INCLUDE_LEGACY" -eq 1 ]; then
  log_info "Deteniendo procesos heredados fuera de Docker..."
  pkill -TERM -f "scripts/recorder\.sh" 2>/dev/null || true
  pkill -TERM -f "/home/chkdsk/bin/ffmpeg.*c2l_hd" 2>/dev/null || true
  pkill -TERM -f "/home/chkdsk/bin/go2rtc" 2>/dev/null || true
  pkill -TERM -f "web/backend/dist/server\.js" 2>/dev/null || true
  sleep 1
fi

log_info "C2L NVR detenido correctamente."
