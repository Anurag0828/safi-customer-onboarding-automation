#!/usr/bin/env bash
set -euo pipefail

# Single documented command to execute A01-A10 + N01-N04 against the live running stack.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"

[[ -f "${ENV_FILE}" ]] || { echo "[tests][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=../deploy/load-env.sh
source "${REPO_ROOT}/deploy/load-env.sh"
load_env_file "${ENV_FILE}"

export ENV_FILE
export REPO_ROOT
GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse HEAD 2>/dev/null || echo 'UNCOMMITTED')"
export GIT_SHA

if command -v node >/dev/null 2>&1 && command -v docker >/dev/null 2>&1; then
  node "${SCRIPT_DIR}/test-suite.mjs"
else
  RUNNER_IMAGE="safi-onboarding-test-runner:1.2.0"
  docker build -q -t "${RUNNER_IMAGE}" -f "${SCRIPT_DIR}/Dockerfile" "${SCRIPT_DIR}" >/dev/null
  docker run --rm -i \
    --network host \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${REPO_ROOT}:${REPO_ROOT}" \
    -v "${ENV_FILE}:${ENV_FILE}:ro" \
    -w "${SCRIPT_DIR}" \
    --env-file "${ENV_FILE}" \
    -e ENV_FILE="${ENV_FILE}" \
    -e REPO_ROOT="${REPO_ROOT}" \
    -e GIT_SHA="${GIT_SHA}" \
    "${RUNNER_IMAGE}" \
    node "${SCRIPT_DIR}/test-suite.mjs"
fi
