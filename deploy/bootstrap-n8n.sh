#!/usr/bin/env bash
set -euo pipefail

# Idempotent n8n bootstrap:
# 1. Configures owner user (no default credentials)
# 2. Creates/updates the 5 required n8n credentials from .env (zero secrets in Git)
# 3. Imports workflows from n8n/workflows/*.json and activates them

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"

[[ -f "${ENV_FILE}" ]] || { echo "[n8n-init][ERROR] Missing ${ENV_FILE}" >&2; exit 1; }
# shellcheck source=load-env.sh
source "${SCRIPT_DIR}/load-env.sh"
load_env_file "${ENV_FILE}"

dc() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

TX_TOKEN="${LISTMONK_TX_API_TOKEN:-}"
if [[ -z "${TX_TOKEN}" && -n "${LISTMONK_TOKEN_OUT:-}" && -f "${LISTMONK_TOKEN_OUT}" ]]; then
  TX_TOKEN="$(cat "${LISTMONK_TOKEN_OUT}")"
fi
if [[ -z "${TX_TOKEN}" ]]; then
  # Preserve existing decrypted credential token if bootstrap-n8n.sh is re-run standalone
  EXISTING_CRED="$(dc exec -T n8n n8n export:credentials --id=safi-listmonk-tx-api --decrypted 2>/dev/null || true)"
  TX_TOKEN="$(python3 - "${EXISTING_CRED}" "${LISTMONK_TX_API_USER}" <<'PY'
import json, sys
raw, lm_user = sys.argv[1:3]
try:
    arr = json.loads(raw[raw.find('['):])
    val = arr[0]['data']['value']
    prefix = f"token {lm_user}:"
    if val.startswith(prefix) and len(val) > len(prefix):
        print(val[len(prefix):], end="")
except Exception:
    pass
PY
)"
fi

AI_KEY_VAL="${AI_API_KEY:-UNCONFIGURED}"
N8N_LOCAL_URL="http://127.0.0.1:${N8N_PORT:-5678}"

# 1. Owner setup + login check via n8n REST API
python3 - "${N8N_LOCAL_URL}" "${N8N_OWNER_EMAIL}" "${N8N_OWNER_FIRST_NAME:-SAFI}" "${N8N_OWNER_LAST_NAME:-Operator}" "${N8N_OWNER_PASSWORD}" <<'PY'
import json, sys, urllib.request, urllib.error, http.cookiejar

base, email, first, last, pw = sys.argv[1:6]
cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def post(path, payload):
    req = urllib.request.Request(
        base + path,
        data=json.dumps(payload).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST'
    )
    try:
        with opener.open(req, timeout=15) as resp:
            return resp.status, resp.read().decode('utf-8')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8')

status, body = post('/rest/owner/setup', {
    'email': email,
    'firstName': first,
    'lastName': last,
    'password': pw
})
if status not in (200, 201, 400):
    raise SystemExit(f"Unexpected /rest/owner/setup status {status}: {body}")

l_status, l_body = post('/rest/login', {
    'emailOrLdapLoginId': email,
    'password': pw
})
if l_status != 200:
    raise SystemExit(f"n8n owner login failed ({l_status}): {l_body}")
print("[n8n-init] Owner setup/login verified.")
PY

# 2. Generate temporary credentials JSON from .env and import into n8n (never saved to repo)
TMP_CREDS="$(mktemp)"
trap 'rm -f "${TMP_CREDS}"' EXIT

python3 - "${TMP_CREDS}" \
  "${ONBOARDING_DB}" "${ONBOARDING_DB_USER}" "${ONBOARDING_DB_PASSWORD}" \
  "${LISTMONK_TX_API_USER}" "${TX_TOKEN}" \
  "${AI_KEY_VAL}" "${STAFF_API_TOKEN}" \
  "${N8N_OWNER_EMAIL}" "${N8N_OWNER_PASSWORD}" <<'PY'
import json, sys

out_path, db_name, db_user, db_pass, lm_user, lm_token, ai_key, staff_token, owner_email, owner_pass = sys.argv[1:11]

creds = [
  {
    "id": "safi-onboarding-postgres",
    "name": "SAFI Onboarding Postgres",
    "type": "postgres",
    "data": {
      "host": "postgres",
      "port": 5432,
      "database": db_name,
      "user": db_user,
      "password": db_pass,
      "ssl": "disable",
      "allowUnauthorizedCerts": False
    }
  },
  {
    "id": "safi-listmonk-tx-api",
    "name": "Listmonk TX API",
    "type": "httpHeaderAuth",
    "data": {
      "name": "Authorization",
      "value": f"token {lm_user}:{lm_token}"
    }
  },
  {
    "id": "safi-ai-model-key",
    "name": "SAFI AI Model Key",
    "type": "httpHeaderAuth",
    "data": {
      "name": "Authorization",
      "value": f"Bearer {ai_key}"
    }
  },
  {
    "id": "safi-staff-webhook-auth",
    "name": "Staff Webhook Auth",
    "type": "httpHeaderAuth",
    "data": {
      "name": "Authorization",
      "value": f"Bearer {staff_token}"
    }
  },
  {
    "id": "safi-staff-basic-auth",
    "name": "Staff Basic Auth",
    "type": "httpBasicAuth",
    "data": {
      "user": owner_email,
      "password": owner_pass
    }
  }
]

with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(creds, f)
PY

dc exec -T n8n sh -c 'cat > /tmp/safi_creds.json' < "${TMP_CREDS}"
dc exec -T n8n sh -c 'n8n import:credentials --input=/tmp/safi_creds.json && rm -f /tmp/safi_creds.json'

# Verify safi-listmonk-tx-api authenticates cleanly against Listmonk without printing any secret
dc exec -T n8n node -e '
  const { execSync } = require("child_process");
  const raw = execSync("n8n export:credentials --id=safi-listmonk-tx-api --decrypted", { encoding: "utf8" });
  const arr = JSON.parse(raw.slice(raw.indexOf("[")));
  const auth = arr[0].data.value;
  fetch("http://listmonk:9000/api/templates", { headers: { Authorization: auth } })
    .then(r => {
      if (r.status !== 200) {
        console.error("[n8n-init][ERROR] Listmonk TX credential check returned HTTP " + r.status);
        process.exit(1);
      }
    })
    .catch(err => {
      console.error("[n8n-init][ERROR] Listmonk TX credential check failed:", err.message);
      process.exit(1);
    });
'

# 3. Import workflows if present and activate them (injecting REMINDER_CRON into wf05 cleanly)
if compgen -G "${REPO_ROOT}/n8n/workflows/*.json" >/dev/null; then
  dc exec -T -e REMINDER_CRON_VAL="${REMINDER_CRON:-*/1 * * * *}" n8n sh -c '
    rm -rf /tmp/safi_wf_import && mkdir -p /tmp/safi_wf_import &&
    cp /opt/safi/workflows/*.json /tmp/safi_wf_import/ &&
    node -e "
      const fs = require(\"fs\");
      const p = \"/tmp/safi_wf_import/wf05_reminder_scheduler.json\";
      const wf = JSON.parse(fs.readFileSync(p, \"utf8\"));
      const cron = (process.env.REMINDER_CRON_VAL || \"*/1 * * * *\").trim();
      const sched = wf.nodes.find(n => n.id === \"wf05-cron\");
      if (sched) sched.parameters = { rule: { interval: [{ field: \"cronExpression\", expression: cron }] } };
      fs.writeFileSync(p, JSON.stringify(wf, null, 2));
    " &&
    n8n import:workflow --separate --input=/tmp/safi_wf_import &&
    rm -rf /tmp/safi_wf_import
  '
  for wf in "${REPO_ROOT}"/n8n/workflows/*.json; do
    wf_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "${wf}")"
    dc exec -T n8n n8n update:workflow --id="${wf_id}" --active=true >/dev/null
  done
  dc restart n8n >/dev/null
  for _ in $(seq 1 45); do
    if dc exec -T n8n wget -qO- http://127.0.0.1:5678/healthz >/dev/null 2>&1; then
      code="$(python3 -c "import urllib.request,urllib.error; req=urllib.request.Request('${N8N_LOCAL_URL}/webhook/safi/cases/status', headers={'Authorization':'Bearer ${STAFF_API_TOKEN}'}); 
try: print(urllib.request.urlopen(req,timeout=3).status)
except urllib.error.HTTPError as e: print(e.code)
except Exception: print(0)")"
      if [[ "${code}" == "200" ]]; then
        break
      fi
    fi
    sleep 2
  done
  echo "[n8n-init] Workflows imported and activated."
else
  echo "[n8n-init] No workflow JSON files found yet; skipping import."
fi
