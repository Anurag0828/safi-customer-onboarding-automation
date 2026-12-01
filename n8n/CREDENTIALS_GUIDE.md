# n8n Credentials & Bootstrap Guide (`n8n/CREDENTIALS_GUIDE.md`)

**Security Rule (SOW 038 v1.1 & Security Standards):**  
Exported n8n workflows (`n8n/workflows/*.json`) **never carry secrets or credential values**. Every workflow references credentials by fixed ID and name. On a fresh deployment, credentials are created automatically from `.env` by `deploy/start.sh` (via `deploy/bootstrap-n8n.sh`), **or** you can create/rotate them manually in the n8n UI using the exact specifications below.

---

## Required n8n Credentials

### 1. `SAFI Onboarding Postgres`
- **Credential Type in n8n:** `Postgres` (`postgres`)
- **Fixed Credential ID (used by workflow exports):** `safi-onboarding-postgres`
- **Fields (from `.env`):**
  - **Host:** `postgres` (Docker Compose service name on `onboarding_net`)
  - **Database:** `${ONBOARDING_DB}` (default: `onboarding`)
  - **User:** `${ONBOARDING_DB_USER}` (default: `onboarding_app` — least-privilege role; cannot `UPDATE`/`DELETE` `case_evidence`)
  - **Password:** `${ONBOARDING_DB_PASSWORD}`
  - **Port:** `5432`
  - **SSL:** `Disable` (internal Docker network only; enable `Require` if connecting to external managed Postgres/Supabase)

### 2. `Listmonk TX API`
- **Credential Type in n8n:** `Header Auth` (`httpHeaderAuth`) — or `Basic Auth` (`httpBasicAuth`) matching your Listmonk API user format
- **Fixed Credential ID:** `safi-listmonk-tx-api`
- **Fields (from `.env`):**
  - **Name (Header):** `Authorization`
  - **Value:** `token ${LISTMONK_TX_API_USER}:${LISTMONK_TX_API_TOKEN}`
- **Scope Note:** Uses the narrowly-scoped Listmonk transactional API user (`${LISTMONK_TX_API_USER}`) created by `listmonk/init-listmonk.sh` with permissions limited to transactional sending (`/api/tx`) and subscriber lookup/upsert for transactional sends—not Listmonk superadmin.

### 3. `SAFI AI Model Key`
- **Credential Type in n8n:** `Header Auth` (`httpHeaderAuth`)
- **Fixed Credential ID:** `safi-ai-model-key`
- **Fields (from `.env`):**
  - **Name (Header):** `Authorization`
  - **Value:** `Bearer ${AI_API_KEY}`
- **Notes:** Used solely by `wf04_ai_guidance.json` against `${AI_API_URL}`. Never send PII, email addresses, passwords, or payment records in the prompt payload.

### 4. `Staff Webhook Auth`
- **Credential Type in n8n:** `Header Auth` (`httpHeaderAuth`)
- **Fixed Credential ID:** `safi-staff-webhook-auth`
- **Fields (from `.env`):**
  - **Name (Header):** `Authorization`
  - **Value:** `Bearer ${STAFF_API_TOKEN}`
- **Notes:** Enforces authentication on every staff API webhook trigger so no unauthenticated state-changing webhook is ever exposed.

### 5. `Staff Basic Auth`
- **Credential Type in n8n:** `Basic Auth` (`httpBasicAuth`)
- **Fixed Credential ID:** `safi-staff-basic-auth`
- **Fields (from `.env`):**
  - **User:** `${N8N_OWNER_EMAIL}`
  - **Password:** `${N8N_OWNER_PASSWORD}`
- **Notes:** Protects n8n Form Trigger UI endpoints (`wf01`) so only authenticated SAFI staff can submit forms.

---

## Rotating Credentials After Setup
1. Update the secret value in `.env` (never commit `.env`).
2. Update the corresponding credential inside **n8n -> Settings / Credentials** (or re-run `./deploy/bootstrap-n8n.sh` after restarting n8n).
3. Re-run `./tests/run-all.sh` to verify all workflows continue passing.
