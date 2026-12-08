#!/bin/bash
# ==============================================================================
# C2L NVR - Shared helper functions for operational scripts
# ==============================================================================

NVR_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NVR_ROOT_DIR="$(cd "$NVR_SCRIPTS_DIR/.." && pwd)"
NVR_ENV_FILE="${NVR_ENV_FILE:-$NVR_ROOT_DIR/.env}"

log_info()  { printf '[NVR INFO] %s\n' "$*"; }
log_warn()  { printf '[NVR WARN] %s\n' "$*" >&2; }
log_error() { printf '[NVR ERROR] %s\n' "$*" >&2; }

# Parse .env safely line by line without printing secrets or expanding '$' in hashes
load_env_safe() {
  if [ ! -f "$NVR_ENV_FILE" ]; then
    log_error "No se encontró el archivo .env en: $NVR_ENV_FILE"
    log_error "Copia .env.example a .env y define CAMERA_HOST=<IP_DE_LA_CAMARA>."
    return 1
  fi

  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|\#*) continue ;;
    esac
    if [[ "$line" == export\ * ]]; then
      line="${line#export }"
    fi
    if [[ "$line" != *=* ]]; then
      continue
    fi
    key="${line%%=*}"
    val="${line#*=}"
    key="${key//[[:space:]]/}"
    if [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      continue
    fi
    if [[ "$val" =~ ^\"(.*)\"$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
      val="${BASH_REMATCH[1]}"
    fi
    if [ -z "${!key+x}" ]; then
      export "$key=$val"
    fi
  done < "$NVR_ENV_FILE"

  if [ -z "${CAMERA_HOST:-}" ]; then
    log_error "CAMERA_HOST no está definido en $NVR_ENV_FILE."
    log_error "Agrega CAMERA_HOST=<IP_ACTUAL> en $NVR_ENV_FILE antes de continuar."
    return 1
  fi

  export CAMERA_PORT="${CAMERA_PORT:-80}"
  export CAMERA_USER="${CAMERA_USER:-admin}"
  export CAMERA_PASS="${CAMERA_PASS:-}"
  export PORT="${PORT:-8000}"
  export AI_ENABLED="${AI_ENABLED:-true}"
}

check_dependencies() {
  local missing=0
  for cmd in docker curl; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      log_error "Dependencia faltante: '$cmd' no está instalado o no está en PATH."
      missing=1
    fi
  done
  if ! docker compose version >/dev/null 2>&1; then
    log_error "Docker Compose v2 ('docker compose') no está disponible."
    missing=1
  fi
  [ "$missing" -eq 0 ]
}

check_camera_reachable() {
  local host="${CAMERA_HOST:?}"
  local port="${CAMERA_PORT:-80}"
  local user="${CAMERA_USER:-admin}"
  local pass="${CAMERA_PASS:-}"

  if command -v ping >/dev/null 2>&1; then
    if ! ping -c 1 -W 2 "$host" >/dev/null 2>&1; then
      log_warn "La cámara no responde a ICMP ping en $host (probando HTTP snapshot)..."
    fi
  fi

  local code
  code="$(curl -s -u "${user}:${pass}" -o /dev/null -w "%{http_code}" --connect-timeout 3 --max-time 5 "http://${host}:${port}/snapshot.jpg" || echo "000")"
  if [ "$code" != "200" ]; then
    log_error "La cámara NO responde en CAMERA_HOST=${host}:${port} (HTTP ${code})."
    log_error "Verifica que la cámara esté encendida y actualiza CAMERA_HOST en $NVR_ENV_FILE si cambió su IP."
    return 1
  fi
  log_info "Cámara OK en ${host}:${port} (snapshot HTTP 200)."
}

list_legacy_host_processes() {
  pgrep -af "(/home/chkdsk/bin/go2rtc|scripts/recorder\.sh|/home/chkdsk/bin/ffmpeg.*c2l_hd|web/backend/dist/server\.js)" || true
}

docker_compose_cmd() {
  (cd "$NVR_ROOT_DIR" && docker compose --env-file "$NVR_ENV_FILE" "$@")
}
