#!/usr/bin/env bash
set -euo pipefail

# Preflight check for SAFI Customer Onboarding Automation (SOW 038 v1.1).
# Validates .env configuration, Docker Compose readiness, and external connectivity
# before starting the stack.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"

log() { echo "[preflight] $*"; }
fail() { echo "[preflight][ERROR] $*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "docker CLI is not installed or not in PATH."
docker info >/dev/null 2>&1 || fail "Docker daemon is not running or inaccessible."
docker compose version >/dev/null 2>&1 || fail "Docker Compose plugin is not available."

[[ -f "${ENV_FILE}" ]] || fail "Missing ${ENV_FILE}. Copy .env.example to .env and fill in real values."

# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

REQUIRED_VARS=(
  POSTGRES_ADMIN_USER
  POSTGRES_ADMIN_PASSWORD
  ONBOARDING_DB
  ONBOARDING_DB_USER
  ONBOARDING_DB_PASSWORD
  N8N_DB
  N8N_DB_USER
  N8N_DB_PASSWORD
  LISTMONK_DB
  LISTMONK_DB_USER
  LISTMONK_DB_PASSWORD
  N8N_BIND_HOST
  N8N_PORT
  N8N_PUBLIC_URL
  N8N_PROTOCOL
  N8N_HOST
  N8N_ENCRYPTION_KEY
  N8N_OWNER_EMAIL
  N8N_OWNER_PASSWORD
  STAFF_API_TOKEN
  LISTMONK_ADMIN_USER
  LISTMONK_ADMIN_PASSWORD
  LISTMONK_TX_API_USER
  SMTP_HOST
  SMTP_PORT
  SMTP_USER
  SMTP_PASSWORD
  SMTP_TLS_TYPE
  SENDER_EMAIL
  ALLOWED_TEST_RECIPIENTS
  AI_API_URL
  AI_MODEL
  REMINDER_COOLDOWN_SECONDS
  REMINDER_MAX_COUNT
  TEST_CONTACT_RETENTION_DAYS
)

for var in "${REQUIRED_VARS[@]}"; do
  val="${!var:-}"
  if [[ -z "${val}" ]]; then
    fail "Required variable '${var}' is empty in ${ENV_FILE}."
  fi
  if [[ "${val}" == CHANGE_ME* ]]; then
    fail "Required variable '${var}' still holds a CHANGE_ME placeholder in ${ENV_FILE}."
  fi
done

if [[ ${#N8N_ENCRYPTION_KEY} -lt 24 ]]; then
  fail "N8N_ENCRYPTION_KEY must be at least 24 characters (32+ recommended)."
fi

if [[ "${N8N_OWNER_PASSWORD}" == "admin" || "${N8N_OWNER_PASSWORD}" == "password" || ${#N8N_OWNER_PASSWORD} -lt 10 ]]; then
  fail "N8N_OWNER_PASSWORD must be strong (minimum 10 characters, no default passwords)."
fi

# Validate Compose configuration renders cleanly
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" config --quiet \
  || fail "docker-compose.yml failed validation."

# Check if N8N_BIND_HOST:N8N_PORT and PORTAL_BIND_HOST:PORTAL_PORT are already bound by an unrelated service
if command -v python3 >/dev/null 2>&1; then
  OUR_N8N_RUNNING="$(docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" ps -q n8n 2>/dev/null || true)"
  if [[ -z "${OUR_N8N_RUNNING}" ]]; then
    python3 - "${N8N_BIND_HOST}" "${N8N_PORT}" <<'PY' || fail "Port ${N8N_BIND_HOST}:${N8N_PORT} is already in use by another process/container. Update N8N_PORT in .env."
import socket, sys
s = socket.socket()
s.settimeout(2)
in_use = s.connect_ex((sys.argv[1], int(sys.argv[2]))) == 0
s.close()
sys.exit(1 if in_use else 0)
PY
  fi
  OUR_PORTAL_RUNNING="$(docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" ps -q portal 2>/dev/null || true)"
  PORTAL_BIND_VAL="${PORTAL_BIND_HOST:-127.0.0.1}"
  PORTAL_PORT_VAL="${PORTAL_PORT:-3100}"
  if [[ -z "${OUR_PORTAL_RUNNING}" ]]; then
    python3 - "${PORTAL_BIND_VAL}" "${PORTAL_PORT_VAL}" <<'PY' || fail "Port ${PORTAL_BIND_VAL}:${PORTAL_PORT_VAL} is already in use by another process/container. Update PORTAL_PORT in .env."
import socket, sys
s = socket.socket()
s.settimeout(2)
in_use = s.connect_ex((sys.argv[1], int(sys.argv[2]))) == 0
s.close()
sys.exit(1 if in_use else 0)
PY
  fi
fi

# Check TCP reachability for SMTP host:port
check_tcp() {
  local host="$1"
  local port="$2"
  local label="$3"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$host" "$port" <<'PY' || fail "${label} unreachable at ${host}:${port}."
import socket, sys
s = socket.socket()
s.settimeout(5)
s.connect((sys.argv[1], int(sys.argv[2])))
s.close()
PY
  elif command -v nc >/dev/null 2>&1; then
    nc -z -w 5 "$host" "$port" || fail "${label} unreachable at ${host}:${port}."
  else
    log "WARNING: Neither python3 nor nc found on host; skipping TCP check for ${label}."
  fi
}

log "Checking SMTP reachability (${SMTP_HOST}:${SMTP_PORT})..."
check_tcp "${SMTP_HOST}" "${SMTP_PORT}" "SMTP server"

# Check AI endpoint host/port reachability
AI_HOST_PORT="$(python3 - "${AI_API_URL}" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlparse(sys.argv[1])
port = u.port or (443 if u.scheme == 'https' else 80)
print(f"{u.hostname} {port}")
PY
)"
AI_HOST="${AI_HOST_PORT%% *}"
AI_PORT="${AI_HOST_PORT##* }"
log "Checking AI endpoint reachability (${AI_HOST}:${AI_PORT})..."
check_tcp "${AI_HOST}" "${AI_PORT}" "AI endpoint"

if [[ -z "${AI_API_KEY:-}" || "${AI_API_KEY}" == CHANGE_ME* ]]; then
  log "WARNING: AI_API_KEY is not set; live AI test A04 will report BLOCKED until configured."
fi

log "Preflight checks passed."
