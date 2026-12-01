#!/usr/bin/env bash
set -euo pipefail

# Idempotent SQL migration runner for the onboarding PostgreSQL database.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
MIGRATIONS_DIR="${REPO_ROOT}/db/migrations"

[[ -f "${ENV_FILE}" ]] || { echo "[migrate][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

dc() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

# Ensure roles and databases exist idempotently even on pre-existing volumes
dc exec -T postgres bash -c "
  export ONBOARDING_DB='${ONBOARDING_DB}'
  export ONBOARDING_DB_USER='${ONBOARDING_DB_USER}'
  export ONBOARDING_DB_PASSWORD='${ONBOARDING_DB_PASSWORD}'
  export N8N_DB='${N8N_DB}'
  export N8N_DB_USER='${N8N_DB_USER}'
  export N8N_DB_PASSWORD='${N8N_DB_PASSWORD}'
  export LISTMONK_DB='${LISTMONK_DB}'
  export LISTMONK_DB_USER='${LISTMONK_DB_USER}'
  export LISTMONK_DB_PASSWORD='${LISTMONK_DB_PASSWORD}'
  /docker-entrypoint-initdb.d/00-init-dbs-and-roles.sh
"

dc exec -T postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SQL

shopt -s nullglob
for file in "${MIGRATIONS_DIR}"/*.sql; do
  version="$(basename "${file}")"
  already_applied="$(dc exec -T postgres psql -At -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" \
    -c "SELECT 1 FROM schema_migrations WHERE version = '${version}';")"
  if [[ "${already_applied}" == "1" ]]; then
    echo "[migrate] Skipping already applied migration: ${version}"
    continue
  fi
  echo "[migrate] Applying migration: ${version}"
  dc exec -T postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" < "${file}"
  dc exec -T postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" \
    -c "INSERT INTO schema_migrations (version) VALUES ('${version}') ON CONFLICT DO NOTHING;"
done

echo "[migrate] All migrations applied."
