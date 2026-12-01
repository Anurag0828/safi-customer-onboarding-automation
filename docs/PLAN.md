# Implementation & Verification Plan (PLAN): SAFI Customer Onboarding Automation (SOW 038 v1.1)

**Source of Truth:** [SOW_038_v1.1.docx](../SOW_038_v1.1.docx) and [docs/PRD.md](./PRD.md)  
**Target Environment:** Portable Linux / Docker Compose (built locally, deployable cleanly on company Linux/Docker systems)

---

## 1. Architecture & Network Layout

### 1.1 Services (Docker Compose)
All services run on a single isolated Docker bridge network (`onboarding_net`), with named persistent volumes and healthchecks. **n8n is the sole workflow orchestrator.**

| Service | Role | Image / Pinning | Ports | Healthcheck |
| :--- | :--- | :--- | :--- | :--- |
| `postgres` | Single PostgreSQL instance hosting 3 isolated DBs (`n8n`, `listmonk`, `onboarding`) with least-privilege roles. | `postgres:16.6-alpine` (+ exact digest pinned on pull) | Internal `5432` only (no public port) | `pg_isready -U postgres` |
| `listmonk` | Self-hosted transactional email sender exposing REST `/api/tx` to `onboarding_net`. | `listmonk/listmonk:v4.1.0` or `v6.x` verified tag (+ exact digest pinned on pull) | Internal `9000` (optional `127.0.0.1:${LISTMONK_LOCAL_PORT}:9000` only if local debug enabled, default internal) | HTTP check on `/api/health` |
| `validator` | Stateless JSON Schema Draft 2020-12 (`ajv/dist/2020`) + Directed Binding validation microservice. **Not an orchestrator**—pure stateless HTTP validator. | Local build from `node:22.14.0-alpine` (+ digest) | Internal `3001` only | `wget -qO- http://127.0.0.1:3001/health` |
| `n8n` | Sole workflow engine & authenticated staff operator surface (n8n Forms + authenticated operator API webhooks + reminder Cron). | `n8nio/n8n:1.82.3` (or verified stable pinned release + digest) | Published `${N8N_BIND_HOST:-127.0.0.1}:${N8N_PORT:-5678}:5678` | `wget -qO- http://127.0.0.1:5678/healthz` |

*(Note: Reverse proxy TLS termination is documented in `README.md` for production/company deployment in front of port `5678`; no extra proxy infrastructure is added.)*

### 1.2 Data Flow & Transaction Pattern
1. **Staff Intake / Update:** Authenticated n8n Form or authenticated Webhook -> calls `validator` (`/validate/case-intake` or `/validate/checklist-update`) -> executes parameterized PostgreSQL transaction (`BEGIN` -> `SELECT ... FOR UPDATE` + revision check -> `UPDATE/INSERT cases` -> `INSERT case_evidence` -> `COMMIT`).
2. **Invitation / Reminder Dispatch:** Transactional claim (`INSERT notifications` with `delivery_state = 'CLAIMED'`, unique `notification_key`) -> n8n HTTP call to Listmonk `POST /api/tx` (timeout 10s, no auto-retry on post-send timeout) -> if 2xx -> `UPDATE notifications SET delivery_state = 'SENT'` + append `case_evidence`; if pre-send 4xx -> `FAILED_PRE_SEND`; if timeout/ambiguous -> `DELIVERY_UNKNOWN` + `DELIVERY_UNKNOWN_FLAGGED` in `case_evidence` + halt auto-resend.
3. **AI Guidance:** n8n reads sanitized case/checklist subset (no PII/secrets) -> single HTTP call to `${AI_API_URL}` -> calls `validator` (`/validate/ai-guidance`) -> appends `case_evidence` (`AI_GUIDANCE`) -> returns proposed step + explanation to staff (**never alters `cases.state`**).

---

## 2. Exact Repository Structure (SOW Section 7 + Requested Docs/Evidence)

```text
.
├── .env.example                  # Documented env vars (purpose, example, required/optional)
├── .gitignore                    # Excludes .env, node_modules, raw secrets, tmp logs
├── AI_LOG.md                     # Contemporaneous AI-first development log (no secrets)
├── README.md                     # Install, start, stop, upgrade, backup/restore, reset, 30-day delete, troubleshooting
├── release-manifest.json         # Pinned images, digests, runtime versions, template digest, workflow hashes, Git SHA
├── acceptance/
│   ├── SAFI_DRILL.md             # BLANK template for SAFI independent drill (A11)
│   └── END_USER_ACCEPTANCE.md    # BLANK template for SAFI operator acceptance verdict
├── db/
│   ├── init/
│   │   └── 00-init-dbs-and-roles.sh  # Idempotent creation of n8n, listmonk, onboarding DBs & least-privilege roles
│   └── migrations/
│       ├── 001_create_cases_and_evidence.sql
│       ├── 002_create_notifications.sql
│       └── 003_append_only_triggers_and_grants.sql
├── deploy/
│   ├── docker-compose.yml        # Full stack with healthchecks, depends_on, named volumes, restart policies
│   ├── preflight.sh              # Validates .env, LF/Linux tools, and connectivity (set -euo pipefail)
│   ├── migrate.sh                # Idempotent SQL migration runner
│   ├── backup.sh                 # PostgreSQL backup script
│   ├── restore.sh                # PostgreSQL restore script
│   ├── purge-test-contacts.sh    # 30-day / post-acceptance test contact deletion script
│   └── validator/                # Stateless Ajv Draft 2020-12 + binding validator service
│       ├── Dockerfile
│       ├── package.json
│       ├── package-lock.json
│       └── server.js
├── docs/
│   ├── PRD.md                    # Product Requirements Document
│   ├── PLAN.md                   # This implementation & test plan
│   └── DEPLOYMENT_HANDOVER.md    # Exact replacement guide & A01-A10 checklist for company developer
├── evidence/
│   └── .gitkeep                  # Redacted evidence artifacts & test execution reports
├── listmonk/
│   ├── init-listmonk.sh          # Idempotent Listmonk DB install + template seeding + scoped API user setup
│   └── templates/
│       ├── onboarding_invitation.html
│       ├── onboarding_reminder.html
│       └── onboarding_handoff_ready.html
├── n8n/
│   ├── CREDENTIALS_GUIDE.md      # Step-by-step guide to configure n8n credentials (exports hold no secrets)
│   └── workflows/
│       ├── wf01_staff_intake.json
│       ├── wf02_send_invitation.json
│       ├── wf03_case_status_and_update.json
│       ├── wf04_ai_guidance.json
│       ├── wf05_reminder_scheduler.json
│       ├── wf06_suspend_resume_cancel.json
│       └── wf07_handoff_readiness.json
├── schemas/
│   ├── template.schema.json
│   ├── directed-bindings.schema.json
│   ├── case-intake.schema.json
│   ├── checklist-update.schema.json
│   └── ai-guidance-response.schema.json
├── template/
│   ├── customer-onboarding.template.json
│   └── examples/
│       ├── case-valid-1.json
│       ├── case-valid-2.json
│       └── case-invalid-sample.json
└── tests/
    ├── package.json
    ├── package-lock.json
    ├── run-all.sh                # Single documented command running A01-A10 + N01-N04 (set -euo pipefail)
    └── test-suite.mjs            # Automated live & negative test suite
```

---

## 3. Ordered Implementation Task List (Aligned to SOW Section 8 Six-Hour Phases)

### Phase 0: Pre-Code Baseline & Docs (Before Implementation)
- [x] **T0.1** Inspect SOW 038 v1.1, identify conflicts/blockers, inspect local environment -> `docs/PRD.md`, `docs/PLAN.md` (`R09`)
- [x] **T0.2** Initialize Git repository, `.gitignore`, `.env.example`, and start `AI_LOG.md` -> `.gitignore`, `.env.example`, `AI_LOG.md` (`R08`, `R09`, `A10`)

### Phase 1 (`0:00–1:15`): Stack, Version Pinning, Preflight & Connectivity
- [x] **T1.1** Pin exact Docker images and digests (PostgreSQL, n8n, Listmonk, Node) -> `deploy/docker-compose.yml`, `release-manifest.json` (`R01`, `A01`)
- [x] **T1.2** Implement `deploy/preflight.sh` validating `.env` required variables, port availability, SMTP & AI endpoint reachability (`set -euo pipefail`) -> `deploy/preflight.sh` (`R01`, `A01`)
- [x] **T1.3** Implement PostgreSQL init script for separate DBs (`n8n`, `listmonk`, `onboarding`) and least-privilege roles -> `db/init/00-init-dbs-and-roles.sh` (`R01`, `R08`, `A01`)
- [x] **T1.4** Implement Listmonk bootstrap (`listmonk/init-listmonk.sh`) and fixed transactional HTML templates (`listmonk/templates/*.html`) -> `listmonk/` (`R03`, `R06`, `A03`)

### Phase 2 (`1:15–2:45`): Schemas, Template, Migrations, Intake & Invitation
- [x] **T2.1** Author unmodified JSON Schema Draft 2020-12 files (`schemas/*.schema.json`) and immutable Root Template (`template/customer-onboarding.template.json` + examples) with local IDs clearly marked local -> `schemas/`, `template/` (`R02`, `A02`)
- [x] **T2.2** Build stateless `validator` service (`ajv/dist/2020` + directed binding cycle/path/secret checks) -> `deploy/validator/` (`R02`, `A02`)
- [x] **T2.3** Author ordered idempotent SQL migrations (`001`–`003`: `cases`, `case_evidence` append-only trigger, `notifications`, grants) and `deploy/migrate.sh` -> `db/migrations/`, `deploy/migrate.sh` (`R05`, `R08`, `A05`, `A06`)
- [x] **T2.4** Build & export `wf01_staff_intake.json` (auth form/webhook, Ajv validation, idempotency key, transactional insert) and `wf02_send_invitation.json` (allowlist check, claim notification key, Listmonk `/api/tx`, `DELIVERY_UNKNOWN` handling) -> `n8n/workflows/` (`R02`, `R03`, `A02`, `A03`)

### Phase 3 (`2:45–3:45`): AI Guidance, Case Updates, Reminders, Suspend/Resume/Cancel, Handoff
- [x] **T3.1** Build & export `wf03_case_status_and_update.json` (list/inspect by `case_id`, transactional checklist update with `FOR UPDATE` + `expected_revision`, append-only `CORRECTION` evidence) -> `n8n/workflows/` (`R05`, `A05`, `A06`)
- [x] **T3.2** Build & export `wf04_ai_guidance.json` (non-sensitive prompt, single real AI HTTP call, Ajv output validation, fail-safe logging, no state change) -> `n8n/workflows/` (`R04`, `A04`)
- [x] **T3.3** Build & export `wf05_reminder_scheduler.json` (Cron schedule, due eligible query, 1-per-step cooldown, max 3 cap, stop on opt-out/suspend/cancel/handoff, claim-before-send) -> `n8n/workflows/` (`R06`, `A07`, `A08`)
- [x] **T3.4** Build & export `wf06_suspend_resume_cancel.json` and `wf07_handoff_readiness.json` (gating `READY_FOR_TECHNICAL_HANDOFF` on verified checklist items) -> `n8n/workflows/` (`R05`, `R07`, `A08`, `A09`)

### Phase 4 (`3:45–5:00`): Operations Scripts, Automated Live & Negative Tests, Clean Rebuild
- [x] **T4.1** Implement `deploy/backup.sh`, `deploy/restore.sh`, and `deploy/purge-test-contacts.sh` (30-day rule) -> `deploy/` (`R08`, `R09`)
- [x] **T4.2** Implement automated test runner `tests/run-all.sh` and `tests/test-suite.mjs` covering `A01–A10` plus 4 negative tests (`N01–N04`) -> `tests/` (`R01–R09`, `A01–A10`)
- [x] **T4.3** Run clean-environment rebuild test (destroy volumes, follow `README.md` only, rerun `tests/run-all.sh`) and fix defects -> `evidence/` (`R01`, `R09`, `A10`)

### Phase 5 (`5:00–6:00`): Documentation, Acceptance Templates, Manifest Freeze & Handover
- [x] **T5.1** Author `README.md`, `n8n/CREDENTIALS_GUIDE.md`, and `docs/DEPLOYMENT_HANDOVER.md` -> `README.md`, `n8n/`, `docs/` (`R09`, `A10`, `A11`)
- [x] **T5.2** Author blank `acceptance/SAFI_DRILL.md` and `acceptance/END_USER_ACCEPTANCE.md` templates -> `acceptance/` (`R09`, `A11`)
- [x] **T5.3** Compute workflow SHA-256 hashes, template digest, image digests, Git SHA into `release-manifest.json`; record redacted `evidence/` results (explicitly `PASS`/`FAIL`/`BLOCKED`, never masking blockers); finalize `AI_LOG.md` and Git commit -> `release-manifest.json`, `evidence/`, `AI_LOG.md` (`R01`, `R09`, `A10`)

---

## 4. Test Plan (`A01–A10` + 4 Extra Negative Tests + `A11` Rehearsal)

| Test ID | Scope / What It Verifies Against Real Running Stack | Expected Outcome |
| :--- | :--- | :--- |
| **A01** | Preflight passes; `postgres`, `listmonk`, `validator`, `n8n` healthy; manifest image tags/digests & workflow hashes match deployed runtime. | PASS |
| **A02** | Staff creates 2 distinct cases from same Template; invalid JSON rejected by Ajv; duplicate `idempotency_key` does not create 2nd case; unauthenticated staff endpoint request returns `401/403`. | PASS |
| **A03** | Staff triggers invitation for Case 1; Listmonk `/api/tx` sends real email to allowlisted mailbox; unapproved recipient rejected; actual mailbox receipt recorded & Customer acknowledgement logged. | PASS (BLOCKED if only local sink / no real SMTP) |
| **A04** | Real AI call returns valid JSON proposing next step + explanation; invalid AI response fails safe without state mutation; staff confirms action to advance state. | PASS (BLOCKED if no `AI_API_KEY`) |
| **A05** | Case 1 paused at `AWAITING_CUSTOMER`; restart `n8n` (and stack); query by `case_id` confirms exact step, revision, and prior evidence persist with no duplicate invitation. | PASS |
| **A06** | Concurrent/stale `expected_revision` update rejected (`409`); correction appends new `case_evidence` with `earlier_record_id`; `UPDATE`/`DELETE` on `case_evidence` blocked by DB trigger. | PASS |
| **A07** | Short test reminder interval triggers 1 reminder for eligible Case 1; replaying same `notification_key` refuses duplicate send. | PASS (BLOCKED if no real SMTP) |
| **A08** | Suspended/cancelled/opted-out/over-limit (after 3 reminders) Case 2 sends 0 notifications; simulated post-send timeout marks `DELIVERY_UNKNOWN` and blocks auto-resend; secrets absent from logs/evidence. | PASS |
| **A09** | Case 1 checklist items acknowledged + verified -> staff approves `READY_FOR_TECHNICAL_HANDOFF`; Case 2 remains pending; premature handoff attempt on Case 2 rejected (`400/409`). | PASS |
| **A10** | Clean-environment rebuild from `README.md` passes; backup/restore verified; `AI_LOG.md` & `release-manifest.json` current; redacted `evidence/` generated. | PASS |
| **N01 (Extra)** | Directed binding negative test: cyclic binding, missing path, and credential-like key (`api_key`) in binding metadata rejected. | PASS |
| **N02 (Extra)** | SQL injection & malformed payload attempt on intake/status endpoints rejected by Ajv + parameterized SQL. | PASS |
| **N03 (Extra)** | Attempting `RESUME` on a `CANCELLED` case or advancing a `SUSPENDED` case rejected. | PASS |
| **N04 (Extra)** | Attempting to exceed `REMINDER_MAX_COUNT=3` sends nothing and records suppression/cap check. | PASS |
| **A11 (SAFI)** | Rehearsed internally only (`REHEARSED` note); final verdict left **blank** for independent SAFI operator. | Blank / Never marked PASS by Developer |

---

## 5. Version Pinning Plan

- **No `"latest"` tags anywhere** in `docker-compose.yml`, scripts, or `release-manifest.json`.
- Target pinned tags (exact `repo/image@sha256:...` digests recorded when pulled in Docker):
  - PostgreSQL: `postgres:16.6-alpine`
  - n8n: `n8nio/n8n:1.82.3`
  - Listmonk: `listmonk/listmonk:v4.1.0` *(or exact stable patched release verified on Docker Hub at pull time; SOW 038 v1.1 Section 4 requires Developer to select approved stable patched release and record exact image tag/digest)*
  - Node (validator & tests): `node:22.14.0-alpine` (matching local `package-lock.json`)

---

## 6. Production-Readiness Checklist (Mapped to Tasks)

- [ ] Zero hardcoded `localhost`/Windows paths/usernames (`T1.2`, `T5.1`)
- [ ] `.env.example` documents every var; `.env` never committed (`T0.2`, `T1.2`)
- [ ] Healthchecks, `depends_on` health conditions, restart policies, named volumes (`T1.1`)
- [ ] Idempotent SQL migrations + row-locked/revision-checked transitions (`T2.3`, `T2.4`, `T3.1`)
- [ ] n8n auth enabled, DB/Listmonk internal-only, authenticated webhooks, TLS proxy docs (`T1.1`, `T2.4`, `T5.1`)
- [ ] Backup/restore + 30-day contact purge script verified (`T4.1`)
- [ ] Clean rebuild from README verified (`T4.3`)

---

## 7. Current Risks & Notes (Observed Environment)

1. **Docker Runtime (Verified):** `Docker version 29.10.0` and `Docker Compose version v5.8.0` are installed and running inside `Ubuntu-24.04` (WSL2). All Linux scripts, container builds, migrations, and Compose tests run inside `Ubuntu-24.04` against `/mnt/d/Interworks/Customer Onboarding`.
2. **Credentials Needed in `.env` for Live External Tests (`A03`, `A04`, `A07`):** Live email delivery (Gmail SMTP + App Password to allowlisted test mailboxes) and live AI guidance (`AI_API_KEY`) require real credentials in `.env` at runtime. If any key is missing during a test run, that specific test (`A03`/`A07` or `A04`) must be recorded honestly as `BLOCKED` (never mocked).
3. **SOW Delivery Risk (Infrastructure):** Local testing in Ubuntu/WSL2 does not exercise SAFI Cloud Desktop, SAFI Git, or SAFI AWS; company developer must re-run `A01–A10` on SAFI infrastructure per `docs/DEPLOYMENT_HANDOVER.md`.
