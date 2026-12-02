# Deployment Handover Guide (`DEPLOYMENT_HANDOVER.md`)

**Project:** SAFI Customer Onboarding Automation (SOW 038 v1.1)  
**Target Environment:** Company Linux / Docker Host (or SAFI Linux Cloud Desktop / Scoped AWS)

---

## 1. Local Development vs. Company Environment Disclosure

This repository was developed and validated locally using **Docker Compose on Linux (Ubuntu 24.04 / WSL2)**—**not** on SAFI Cloud Desktop, SAFI Git, or AWS infrastructure.

Before declaring live readiness on SAFI / company infrastructure, the company developer must deploy from a clean clone on their target Linux/Docker host, supply authorized test credentials in a private env file, and re-run the full verification suite (`A01–A10` + `N01–N08`).

---

## 2. Exact Values & Resources the Company Developer Must Provide / Replace

Copy `.env.example` to a private env file on the deployment host and replace **every** required placeholder below. The file may be outside the repository (recommended), for example `~/.safi_test.env`; set permissions with `chmod 600 ~/.safi_test.env`. Never commit or transfer a developer's personal env file. Pass the same file to each command with `ENV_FILE="$HOME/.safi_test.env"`.

### A. PostgreSQL Credentials (Single Instance, Separate DBs & Roles)
- `POSTGRES_ADMIN_USER`, `POSTGRES_ADMIN_PASSWORD`
- `ONBOARDING_DB`, `ONBOARDING_DB_USER`, `ONBOARDING_DB_PASSWORD`
- `N8N_DB`, `N8N_DB_USER`, `N8N_DB_PASSWORD`
- `LISTMONK_DB`, `LISTMONK_DB_USER`, `LISTMONK_DB_PASSWORD`
*(Note: If reusing an authorized SAFI PostgreSQL / Supabase PostgreSQL instance instead of the bundled `postgres` container, update host/credentials and verify `db/migrations/*.sql` are applied to the `onboarding` DB.)*

### B. n8n Authentication & Public Endpoint
- `N8N_BIND_HOST` (use `127.0.0.1` when a TLS reverse proxy sits on the same host)
- `N8N_PORT` (default `5678`)
- `N8N_PUBLIC_URL`, `N8N_PROTOCOL`, `N8N_HOST` (set to your TLS reverse-proxy URL, e.g. `https://onboarding.company.com`, `https`, `onboarding.company.com`)
- `N8N_ENCRYPTION_KEY` (generate a new 32+ char random secret)
- `N8N_OWNER_EMAIL`, `N8N_OWNER_PASSWORD` (strong operator password; no default credentials)
- `STAFF_API_TOKEN` (generate a new 32+ char random bearer token for authenticated staff API webhooks)

### C. Listmonk & Real SMTP Sender (Replace Local Test Gmail SMTP)
- `LISTMONK_ADMIN_USER`, `LISTMONK_ADMIN_PASSWORD`
- `LISTMONK_TX_API_USER`, `LISTMONK_TX_API_TOKEN` (created/bootstrapped as a narrowly-scoped `/api/tx` API user)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_TLS_TYPE`, `SENDER_EMAIL`
  *(Swap the local Gmail App Password SMTP settings for the company's authorized SMTP relay and sender address.)*
- `ALLOWED_TEST_RECIPIENTS` (comma-separated list of consenting test recipient email addresses)

### D. AI Model Endpoint & Key
- `AI_API_URL` (set to SAFI `ProxyAI` endpoint if available, or an authorized OpenAI-compatible Chat Completions endpoint)
- `AI_MODEL` (approved model name)
- `AI_API_KEY` (real API key; without this, `A04` cannot run live)

### E. Policy & Reminder Intervals
- `REMINDER_COOLDOWN_SECONDS` (set to `15` during short-interval `A07`/`A08` testing; set to `86400` for 24-hour production cadence)
- `REMINDER_MAX_COUNT=3`
- `TEST_CONTACT_RETENTION_DAYS=30`

### F. Staff Portal & TLS Reverse Proxy (Documented Infrastructure Requirement)
- Bind `PORTAL_BIND_HOST=127.0.0.1` (`PORTAL_PORT`, default `3100`) and `N8N_BIND_HOST=127.0.0.1` (`N8N_PORT`, default `5678`), and terminate HTTPS/TLS at your reverse proxy (Nginx / Caddy / Traefik) in front of both endpoints.
- Do **not** publish `postgres` (`5432`), `validator` (`3001`), or `listmonk` (`9000`) ports publicly.

---

## 3. Clean-Run Deployment & Verification Checklist (`A01–A10`)

Run all commands from the repository root on your Linux/Docker host:

- [ ] **Step 1 — Clone & Configure:** Clone pinned commit from Git; create a private env file from `.env.example`; populate all values in Section 2. Set `N8N_PUBLIC_URL` to the HTTPS URL SAFI testers can reach. Keep the Compose service URLs (`postgres`, `listmonk`, `validator`) internal to this stack unless a separately scoped integration is implemented.
- [ ] **Step 2 — Preflight:** Run `ENV_FILE="$HOME/.safi_test.env" ./deploy/preflight.sh` and confirm Docker, SMTP TCP reachability, and AI endpoint reachability pass.
- [ ] **Step 3 — Start & Bootstrap:** Run `ENV_FILE="$HOME/.safi_test.env" ./deploy/start.sh` (starts `postgres`, `listmonk`, `validator`, `n8n`; runs `deploy/migrate.sh`, `listmonk/init-listmonk.sh`, and imports/activates n8n workflows + creates n8n credentials per `n8n/CREDENTIALS_GUIDE.md`).
- [ ] **Step 4 — Verify n8n Credentials (Manual Check if Needed):** Follow `n8n/CREDENTIALS_GUIDE.md` if rotating credentials in UI (remember workflow exports never carry secrets).
- [ ] **Step 5 — Run Automated Suite (`A01–A10` + `N01–N08`):** Execute `ENV_FILE="$HOME/.safi_test.env" ./tests/run-all.sh` on the host running the Compose stack. For remote manual testing, use the same `N8N_PUBLIC_URL` and the webhook paths documented in `README.md`.
- [ ] **Step 6 — Verify Real Mailbox Delivery (`A03`, `A07`):** Verify the invitation using the actual test mailbox and record its reference in the portal. Move the case to `AWAITING_CUSTOMER` with an explicit due time. Observe one scheduled WF05 send in the same mailbox and verify its receipt. Replay its notification key and confirm the recipient received one reminder for that step.
- [ ] **Step 7 — Verify Manifest & Logs (`A10`):** Confirm `release-manifest.json` matches running container digests, template digest, and workflow hashes. The manifest `git_sha` identifies the tested source commit; `git_tag` identifies the release snapshot. Record the full release snapshot SHA with `git rev-parse <git_tag>` in the acceptance record, and confirm `evidence/test-report.json` preserves the test execution SHA and any documented history-rewrite mapping. Keep outbound test allowlists restricted before SAFI operator use.
- [ ] **Step 8 — Handover for SAFI Drill (`A11`):** Provide the blank `acceptance/SAFI_DRILL.md` and `acceptance/END_USER_ACCEPTANCE.md` templates along with staff login access and `README.md` so an independent SAFI operator can run `A11` within 30 minutes.
