#!/bin/bash
# Smoke & unit verification for operational .sh scripts (safe, non-destructive)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0

assert_ok() {
  local desc="$1"; shift
  if "$@"; then
    echo "  ✔ $desc"
    PASS=$((PASS + 1))
  else
    echo "  ✖ $desc" >&2
    exit 1
  fi
}

echo "▶ Script Syntax, Permissions & CRLF Check"
for f in \
  "$ROOT_DIR/ctl.sh" \
  "$ROOT_DIR/docker-entrypoint.sh" \
  "$ROOT_DIR/scripts/lib.sh" \
  "$ROOT_DIR/scripts/start.sh" \
  "$ROOT_DIR/scripts/stop.sh" \
  "$ROOT_DIR/scripts/status.sh" \
  "$ROOT_DIR/scripts/logs.sh" \
  "$ROOT_DIR/scripts/recorder.sh"; do
  assert_ok "bash -n $(basename "$f")" bash -n "$f"
  assert_ok "executable $(basename "$f")" test -x "$f"
  if grep -q $'\r' "$f"; then
    echo "  ✖ CRLF line endings detected in $f" >&2
    exit 1
  fi
  echo "  ✔ LF clean $(basename "$f")"
  PASS=$((PASS + 1))
done

echo "▶ CLI --help Smoke Check"
for f in start.sh stop.sh status.sh logs.sh; do
  assert_ok "$f --help exits 0" bash -c "'$ROOT_DIR/scripts/$f' --help >/dev/null"
done
assert_ok "ctl.sh --help exits 0" bash -c "'$ROOT_DIR/ctl.sh' --help >/dev/null"

echo "▶ Single-Source CAMERA_HOST Validation"
TMP_ENV="$(mktemp)"
trap 'rm -f "$TMP_ENV"' EXIT
printf 'PORT=8000\nAUTH_PASS_HASH=$2a$10$dummyhashwithdollar$sign\n' > "$TMP_ENV"
if NVR_ENV_FILE="$TMP_ENV" bash -c "source '$ROOT_DIR/scripts/lib.sh' && load_env_safe" 2>/dev/null; then
  echo "  ✖ load_env_safe should fail when CAMERA_HOST is missing" >&2
  exit 1
fi
echo "  ✔ load_env_safe rejects missing CAMERA_HOST"
PASS=$((PASS + 1))

printf 'CAMERA_HOST=192.168.1.99\nAUTH_PASS_HASH=$2a$10$dummy$hash\n' > "$TMP_ENV"
LOADED_CHECK="$(NVR_ENV_FILE="$TMP_ENV" bash -c "source '$ROOT_DIR/scripts/lib.sh' && load_env_safe && printf '%s|%s' \"\$CAMERA_HOST\" \"\$AUTH_PASS_HASH\"")"
if [ "$LOADED_CHECK" != '192.168.1.99|$2a$10$dummy$hash' ]; then
  echo "  ✖ load_env_safe corrupted values: $LOADED_CHECK" >&2
  exit 1
fi
echo "  ✔ load_env_safe preserves CAMERA_HOST and '$' in bcrypt hash without leaking"
PASS=$((PASS + 1))

echo "✔ All $PASS script checks passed."
