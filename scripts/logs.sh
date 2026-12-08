#!/bin/bash
# ==============================================================================
# C2L NVR - Logs Viewer Script
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
source "$SCRIPT_DIR/lib.sh"

SERVICE=""
FOLLOW=0
TAIL_LINES=100

show_help() {
  cat <<EOF
Uso: $(basename "$0") [servicio] [opciones]

Servicios: c2l-nvr | ai-engine | all (por defecto: all)

Opciones:
  -f, --follow     Seguir logs en vivo
  -n, --lines N    Cantidad de líneas iniciales (por defecto: 100)
  -h, --help       Muestra esta ayuda
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    c2l-nvr|ai-engine) SERVICE="$1" ;;
    all) SERVICE="" ;;
    -f|--follow) FOLLOW=1 ;;
    -n|--lines)
      shift
      TAIL_LINES="${1:-100}"
      ;;
    -h|--help) show_help; exit 0 ;;
    *)
      log_error "Argumento desconocido: $1"
      show_help
      exit 2
      ;;
  esac
  shift
done

check_dependencies
[ -f "$NVR_ENV_FILE" ] && load_env_safe || true

args=(logs --tail "$TAIL_LINES")
[ "$FOLLOW" -eq 1 ] && args+=(-f)
[ -n "$SERVICE" ] && args+=("$SERVICE")

docker_compose_cmd "${args[@]}"
