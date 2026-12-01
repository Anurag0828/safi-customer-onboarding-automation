#!/usr/bin/env bash
set -euo pipefail

# Restores a PostgreSQL backup created by deploy/backup.sh.
# Usage: ./deploy/restore.sh backups/safi-onboarding-YYYYMMDDTHHMMSSZ.sql.gz

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"

BACKUP_FILE="${1:-}"
[[ -n "${BACKUP_FILE}" && -f "${BACKUP_FILE}" ]] || {
  echo "[restore][ERROR] Provide an existing .sql.gz backup file path." >&2
  exit 1
}

[[ -f "${ENV_FILE}" ]] || { echo "[restore][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

echo "[restore] Stopping n8n, listmonk, and portal before restoring database..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" stop n8n listmonk portal >/dev/null

echo "[restore] Restoring from ${BACKUP_FILE}..."
gunzip -c "${BACKUP_FILE}" \
  | sed -E '/DROP ROLE IF EXISTS (postgres|'"${POSTGRES_ADMIN_USER}"');/d; /CREATE ROLE (postgres|'"${POSTGRES_ADMIN_USER}"');/d; /ALTER ROLE (postgres|'"${POSTGRES_ADMIN_USER}"') /d' \
  | docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d postgres >/dev/null

echo "[restore] Restarting listmonk, n8n, and portal..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" start listmonk n8n portal >/dev/null

echo "[restore] Restore complete."
