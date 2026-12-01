#!/usr/bin/env bash
set -euo pipefail

# Purges or anonymizes test contact data older than TEST_CONTACT_RETENTION_DAYS (default 30 days)
# or all test contact PII when invoked with --all-after-acceptance (SOW 038 v1.1 Section 5.3).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
MODE="${1:-expired}"

[[ -f "${ENV_FILE}" ]] || { echo "[purge][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

DAYS="${TEST_CONTACT_RETENTION_DAYS:-30}"

if [[ "${MODE}" == "--all-after-acceptance" ]]; then
  echo "[purge] Anonymizing all test contact data in onboarding and listmonk after acceptance..."
  WHERE_CLAUSE="TRUE"
else
  echo "[purge] Anonymizing test contact data older than ${DAYS} days..."
  WHERE_CLAUSE="created_at < now() - interval '${DAYS} days'"
fi

docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" <<SQL
UPDATE notifications
SET recipient_reference = 'redacted@deleted.local',
    provider_response = jsonb_strip_nulls(coalesce(provider_response, '{}'::jsonb) || '{"redacted": true}'::jsonb),
    updated_at = now()
WHERE case_id IN (SELECT case_id FROM cases WHERE ${WHERE_CLAUSE});

UPDATE cases
SET contact_reference = 'redacted+' || case_id || '@deleted.local',
    business_name = 'REDACTED_TEST_CUSTOMER',
    opt_out_flag = true,
    updated_at = now()
WHERE ${WHERE_CLAUSE};
SQL

docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${LISTMONK_DB}" <<SQL
DELETE FROM subscribers WHERE ${WHERE_CLAUSE};
SQL

BACKUP_DIR_PATH="${BACKUP_DIR:-${REPO_ROOT}/backups}"
if [[ -d "${BACKUP_DIR_PATH}" ]]; then
  if [[ "${MODE}" == "--all-after-acceptance" ]]; then
    find "${BACKUP_DIR_PATH}" -maxdepth 1 -type f -name '*.sql.gz' -delete
    echo "[purge] Removed all backup archives from ${BACKUP_DIR_PATH}."
  else
    find "${BACKUP_DIR_PATH}" -maxdepth 1 -type f -name '*.sql.gz' -mtime +"${RETENTION_DAYS}" -delete
    echo "[purge] Pruned backup archives older than ${RETENTION_DAYS} days from ${BACKUP_DIR_PATH}."
  fi
fi

echo "[purge] Contact purge completed cleanly (append-only case_evidence preserved without PII)."
