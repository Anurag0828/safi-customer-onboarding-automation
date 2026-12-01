#!/usr/bin/env bash
set -euo pipefail

# Starts, migrates, bootstraps, and verifies the full SAFI Onboarding stack.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"

export ENV_FILE
"${SCRIPT_DIR}/preflight.sh"

echo "[start] Bringing up Docker Compose services..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --build --wait

echo "[start] Applying idempotent SQL migrations..."
"${SCRIPT_DIR}/migrate.sh"

TMP_TOKEN_FILE="$(mktemp)"
trap 'rm -f "${TMP_TOKEN_FILE}"' EXIT
export LISTMONK_TOKEN_OUT="${TMP_TOKEN_FILE}"

echo "[start] Bootstrapping Listmonk settings, transactional templates, and TX API user..."
"${REPO_ROOT}/listmonk/init-listmonk.sh"

echo "[start] Bootstrapping n8n owner, credentials, and workflows..."
"${SCRIPT_DIR}/bootstrap-n8n.sh"

echo "[start] Stack is up and verified."
