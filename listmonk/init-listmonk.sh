#!/usr/bin/env bash
set -euo pipefail

# Idempotent Listmonk bootstrapper (SOW 038 v1.1 Section 4 & 5.3):
# - Ensures narrow TX API role in Listmonk DB
# - Configures SMTP & disables tracking via Listmonk REST API
# - Upserts fixed transactional templates
# - Creates/rotates narrow API user for /api/tx
# - Persists resolved template IDs in onboarding.app_settings

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${REPO_ROOT}/deploy/docker-compose.yml"

[[ -f "${ENV_FILE}" ]] || { echo "[listmonk-init][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=../deploy/load-env.sh
source "${REPO_ROOT}/deploy/load-env.sh"
load_env_file "${ENV_FILE}"

dc() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

# 1. Ensure narrow API role exists in Listmonk DB
ROLE_ID="$(dc exec -T postgres psql -qtA -U "${POSTGRES_ADMIN_USER}" -d "${LISTMONK_DB}" <<'SQL'
INSERT INTO roles (type, name, permissions)
SELECT 'user', 'SAFI Onboarding TX', ARRAY['tx:send', 'subscribers:get', 'subscribers:get_all', 'subscribers:manage', 'templates:get']
WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'SAFI Onboarding TX');
SELECT id FROM roles WHERE name = 'SAFI Onboarding TX' LIMIT 1;
SQL
)"
ROLE_ID="$(echo "${ROLE_ID}" | grep -E '^[0-9]+$' | tail -n 1 | tr -d '[:space:]')"
[[ -n "${ROLE_ID}" ]] || { echo "[listmonk-init][ERROR] Failed to resolve Listmonk TX role ID." >&2; exit 1; }

# 2. Run bootstrap.mjs inside the internal onboarding_net
RESULT_JSON="$(docker run --rm -i \
  --network safi-onboarding_onboarding_net \
  -v "${SCRIPT_DIR}/templates:/templates:ro" \
  -e LISTMONK_INTERNAL_URL="http://listmonk:9000" \
  -e LISTMONK_ADMIN_USER="${LISTMONK_ADMIN_USER}" \
  -e LISTMONK_ADMIN_PASSWORD="${LISTMONK_ADMIN_PASSWORD}" \
  -e LISTMONK_TX_API_USER="${LISTMONK_TX_API_USER}" \
  -e LISTMONK_TX_API_TOKEN="${LISTMONK_TX_API_TOKEN:-}" \
  -e LISTMONK_TX_ROLE_ID="${ROLE_ID}" \
  -e SMTP_HOST="${SMTP_HOST}" \
  -e SMTP_PORT="${SMTP_PORT}" \
  -e SMTP_USER="${SMTP_USER}" \
  -e SMTP_PASSWORD="${SMTP_PASSWORD}" \
  -e SMTP_TLS_TYPE="${SMTP_TLS_TYPE}" \
  -e SENDER_EMAIL="${SENDER_EMAIL}" \
  node:22.14.0-alpine@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944 \
  node - < "${SCRIPT_DIR}/bootstrap.mjs")"

# 3. Store template IDs in onboarding.app_settings and export token to caller if requested
PARSED="$(python3 - "${RESULT_JSON}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
t = d["templateIds"]
print(t["listmonk_template_invitation_id"])
print(t["listmonk_template_reminder_id"])
print(t["listmonk_template_handoff_id"])
print(d.get("apiToken", ""))
PY
)"

INV_ID="$(echo "${PARSED}" | sed -n '1p')"
REM_ID="$(echo "${PARSED}" | sed -n '2p')"
HND_ID="$(echo "${PARSED}" | sed -n '3p')"
TX_TOKEN="$(echo "${PARSED}" | sed -n '4p')"

dc exec -T postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_ADMIN_USER}" -d "${ONBOARDING_DB}" <<SQL
INSERT INTO app_settings (key, value) VALUES
  ('listmonk_template_invitation_id', '${INV_ID}'),
  ('listmonk_template_reminder_id', '${REM_ID}'),
  ('listmonk_template_handoff_id', '${HND_ID}'),
  ('listmonk_tx_api_token', '${TX_TOKEN}')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
SQL

if [[ -n "${TX_TOKEN}" && -n "${LISTMONK_TOKEN_OUT:-}" ]]; then
  printf '%s' "${TX_TOKEN}" > "${LISTMONK_TOKEN_OUT}"
  chmod 600 "${LISTMONK_TOKEN_OUT}"
fi

echo "[listmonk-init] Templates configured (invitation=${INV_ID}, reminder=${REM_ID}, handoff=${HND_ID})."
