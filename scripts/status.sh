#!/bin/bash
# ==============================================================================
# C2L NVR - Status Script
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib.sh
source "$SCRIPT_DIR/lib.sh"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  cat <<EOF
Uso: $(basename "$0")

Muestra el estado completo de CAMERA_HOST (.env), contenedores Docker, procesos host heredados y salud de API.
EOF
  exit 0
fi

check_dependencies
load_env_safe

echo "=========================================================="
echo " C2L NVR Estado del Sistema"
echo "=========================================================="
echo " CAMERA_HOST (.env) : ${CAMERA_HOST}:${CAMERA_PORT}"

check_camera_reachable || true

echo ""
echo "--- Contenedores Docker ---"
docker_compose_cmd ps

echo ""
echo "--- Procesos heredados en host (fuera de Docker) ---"
legacy="$(list_legacy_host_processes)"
if [ -n "$legacy" ]; then
  printf '%s\n' "$legacy"
else
  echo "  Ninguno (limpio)"
fi

echo ""
echo "--- Salud API Backend ---"
curl -s --max-time 3 "http://127.0.0.1:${PORT}/api/health" || echo "Backend no responde en :${PORT}"
echo ""
echo "--- Última grabación ---"
latest_rec="$(find "$NVR_ROOT_DIR/recordings" -type f -name '*.mp4' -printf '%T@ %Tc %p\n' 2>/dev/null | sort -nr | head -n 1 || true)"
echo "  ${latest_rec:-Sin grabaciones aún}"
