#!/bin/bash
# ==============================================================================
# C2L NVR Service Controller (delegates to unified scripts/)
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${1:-}" in
  start)
    shift
    exec "$SCRIPT_DIR/scripts/start.sh" "$@"
    ;;
  stop)
    shift
    exec "$SCRIPT_DIR/scripts/stop.sh" "$@"
    ;;
  status)
    shift
    exec "$SCRIPT_DIR/scripts/status.sh" "$@"
    ;;
  logs)
    shift
    exec "$SCRIPT_DIR/scripts/logs.sh" "$@"
    ;;
  -h|--help|help)
    cat <<EOF
Uso: $(basename "$0") {start|stop|status|logs} [opciones]
Wrapper de compatibilidad hacia scripts/{start,stop,status,logs}.sh.
Ejecuta './scripts/start.sh --help' para más detalle.
EOF
    exit 0
    ;;
  *)
    echo "Uso: $(basename "$0") {start|stop|status|logs} [opciones]" >&2
    exit 1
    ;;
esac
