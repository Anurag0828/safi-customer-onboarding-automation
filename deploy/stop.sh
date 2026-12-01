#!/usr/bin/env bash
set -euo pipefail

# Stops the SAFI Customer Onboarding stack while preserving named volumes.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"

[[ -f "${ENV_FILE}" ]] || { echo "[stop][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }

docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" stop
echo "[stop] Stack stopped (persistent volumes preserved)."
