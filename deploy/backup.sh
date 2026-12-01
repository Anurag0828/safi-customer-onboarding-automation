#!/usr/bin/env bash
set -euo pipefail

# Backs up all PostgreSQL databases (onboarding, n8n, listmonk) to backups/.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
BACKUP_DIR="${BACKUP_DIR:-${REPO_ROOT}/backups}"

[[ -f "${ENV_FILE}" ]] || { echo "[backup][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

mkdir -p "${BACKUP_DIR}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${1:-${BACKUP_DIR}/safi-onboarding-${TS}.sql.gz}"

docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" exec -T postgres \
  pg_dumpall -U "${POSTGRES_ADMIN_USER}" --clean --if-exists | gzip > "${OUT_FILE}"

echo "[backup] Created backup: ${OUT_FILE}"
