# SAFI AI-Assisted Customer Onboarding Automation (SOW 038 v1.1)

A portable, self-hosted, staff-operated onboarding product built on **Docker Compose**, **n8n**, **Listmonk**, **PostgreSQL**, **JSON Schema Draft 2020-12 (Ajv)**, and **one real AI model call**, implementing **SOW 038 v1.1**.

> **Environment Disclosure:** Developed and verified locally via Docker Compose on Linux (Ubuntu 24.04 / WSL2). **Not** tested on SAFI Cloud Desktop, SAFI Git, or AWS infrastructure. See [docs/DEPLOYMENT_HANDOVER.md](./docs/DEPLOYMENT_HANDOVER.md) for company deployment and re-verification instructions.

---

## Architecture Overview

- **`postgres`** (`postgres:16.8-alpine`): Single PostgreSQL instance with separate databases and least-privilege roles (`onboarding` / `onboarding_app`, `n8n` / `n8n_role`, `listmonk` / `listmonk_role`). Stored-procedure-only write access for `onboarding_app`. Internal network only.
- **`listmonk`** (`listmonk/listmonk:v6.2.0`): Self-hosted transactional email sender (`/api/tx`) configured with fixed templates and real SMTP. Internal network only (no public port).
- **`validator`** (Node 22.15 + Ajv Draft 2020-12): Stateless internal schema & directed-binding validation service. **Not a second orchestrator.**
- **`n8n`** (`n8nio/n8n:1.123.22`): Sole workflow engine and authenticated staff operator surface (native n8n Form Trigger + authenticated API webhooks + reminder scheduler).
- **`portal`** (`safi-onboarding-portal:1.3.0`, Node 22.15): Authenticated **Staff Case Console & Interactive AI Onboarding Assistant UI** (`http://127.0.0.1:${PORTAL_PORT:-3100}`) calling `n8n` workflows and displaying live SOW safeguards and test evidence with zero CLI required.

---

## Repository Layout

- `docs/` — [PRD.md](./docs/PRD.md), [PLAN.md](./docs/PLAN.md), [DEPLOYMENT_HANDOVER.md](./docs/DEPLOYMENT_HANDOVER.md)
- `template/` — Immutable Root Customer Onboarding Template & validated/invalid example payloads
- `schemas/` — Unmodified JSON Schema Draft 2020-12 schemas
- `db/` — Role/DB initialization (`db/init/`) and ordered idempotent SQL migrations (`db/migrations/`)
- `listmonk/` — Listmonk bootstrap script (`init-listmonk.sh`) and fixed transactional HTML templates
- `n8n/` — Exported workflows (`n8n/workflows/*.json`, zero secrets) and [CREDENTIALS_GUIDE.md](./n8n/CREDENTIALS_GUIDE.md)
- `deploy/` — `docker-compose.yml`, `preflight.sh`, `start.sh`, `stop.sh`, `migrate.sh`, `bootstrap-n8n.sh`, `backup.sh`, `restore.sh`, `purge-test-contacts.sh`, and `validator/`
- `tests/` — Single-command automated test suite (`./tests/run-all.sh`) covering `A01–A10` + `N01–N09`
- `acceptance/` — Blank SAFI operator templates: [SAFI_DRILL.md](./acceptance/SAFI_DRILL.md) and [END_USER_ACCEPTANCE.md](./acceptance/END_USER_ACCEPTANCE.md)
- `evidence/` — Redacted test execution evidence
- `release-manifest.json` — Pinned image tags/digests, template digest, workflow hashes, tested source SHA, and release tag
- `AI_LOG.md` — Contemporaneous AI-first development log

---

## 1. Install & Configure

### Prerequisites (Linux / Docker Host)
- Docker Engine & Docker Compose plugin (`docker compose version`)
- `bash`, `python3` (or `nc`), `git`, `openssl`, `curl`, `node` (v22+ for running `tests/`)

### Configure `.env`
```bash
cp .env.example .env
# Edit .env and set strong passwords, SMTP credentials (e.g., Gmail App Password),
# ALLOWED_TEST_RECIPIENTS, STAFF_API_TOKEN, N8N_ENCRYPTION_KEY, and AI_API_KEY.
```
Never commit `.env`. Every variable is documented in [.env.example](./.env.example).

---

## 2. Start

Run preflight validation, bring up the healthy stack, apply idempotent migrations, bootstrap Listmonk, and import/activate n8n workflows and credentials:

```bash
./deploy/preflight.sh
./deploy/start.sh
```

Access the **Staff Case Console & AI Assistant Portal** at `http://127.0.0.1:${PORTAL_PORT:-3100}` (and the `n8n` UI at `N8N_PUBLIC_URL`, default `http://127.0.0.1:5678`) using `N8N_OWNER_EMAIL` / `N8N_OWNER_PASSWORD`.  
For manual credential setup or rotation in n8n, see [n8n/CREDENTIALS_GUIDE.md](./n8n/CREDENTIALS_GUIDE.md).

---

## 3. Stop

Stop containers while preserving named persistent volumes (`postgres_data`, `listmonk_uploads`, `n8n_data`):

```bash
./deploy/stop.sh
```

---

## 4. Run Automated Tests (`A01–A10` + `N01–N09`)

Run the full live & negative test suite against the running stack with one command:

```bash
./tests/run-all.sh
```

- Uses real PostgreSQL, real n8n workflows, real Listmonk `/api/tx`, real SMTP (if configured), and real AI API calls (`AI_API_KEY`).
- Any test whose external secret (`AI_API_KEY` or real SMTP configuration) is absent is recorded honestly as `BLOCKED`—never mocked.
- For `A03`, HTTP 200 from Listmonk records dispatch only. Verify the invitation in the test mailbox and record the actual acknowledgement. The automated `A07` check covers suppression before receipt verification. Complete positive `A07` on the deployed release by verifying the invitation, leaving customer details outstanding, setting a short future due time, observing automatic dispatch, verifying the reminder in the mailbox, and checking that replay of its key sends no additional email.
- Redacted results and logs are written to `evidence/test-report.json`, `evidence/TEST_SUMMARY.md`, and `evidence/redacted-logs.txt`.

---

## Operator Usage Guide

> **Self-Contained Compose Stack:** The `wf01`–`wf08` n8n workflows depend on internal Compose hostnames (`postgres`, `listmonk`, `validator`), container environment variables, and provisioned n8n credential IDs. Testers should run this Compose stack with their own private env file (SMTP credentials, `ALLOWED_TEST_RECIPIENTS`, and `AI_API_KEY`) rather than importing individual workflow JSON files into an unprovisioned external n8n instance.

1. **Staff Intake Form (`wf08`):** `${N8N_PUBLIC_URL}/form/safi-staff-intake-form` (HTTP Basic Auth: `N8N_OWNER_EMAIL` / `N8N_OWNER_PASSWORD`), or `POST ${N8N_PUBLIC_URL}/webhook/safi/cases` (`Authorization: Bearer ${STAFF_API_TOKEN}`).
2. **Send Initial Invitation (`wf02`):** `POST ${N8N_PUBLIC_URL}/webhook/safi/cases/invite` with `{"case_id":"<uuid>","expected_revision":1,"actor":"<staff-id>"}` (sets `NEW -> INVITED` only on Listmonk HTTP 2xx).
3. **Check Status (`wf03`):** `GET ${N8N_PUBLIC_URL}/webhook/safi/cases/status?case_id=<uuid>`.
4. **Update Checklist / State / Mailbox Receipt (`wf03`):** `POST ${N8N_PUBLIC_URL}/webhook/safi/cases/update` with `expected_revision`, `idempotency_key`, optional `checklist_patch`, `receipt_notification_id` + `receipt_evidence_ref`, or `opt_out_flag`.
5. **AI Next-Step Guidance (`wf04`):** `POST ${N8N_PUBLIC_URL}/webhook/safi/cases/ai-guidance` (read-only guidance stored in `case_evidence`; never auto-advances `cases.state`).
6. **Scheduled Reminders (`wf05`):** Runs automatically on `REMINDER_CRON` (`*/1 * * * *` default). A reminder is sent only when `due_at` is set and reached, the contact is eligible, and staff has verified invitation receipt with evidence, and the case is `AWAITING_CUSTOMER`. Cases in `IN_PROGRESS` and cases with all four customer acknowledgements recorded with evidence receive no reminders. Cooldown and the three-reminder cap still apply. Staff can request a check with `POST ${N8N_PUBLIC_URL}/webhook/safi/reminders/run`; ineligible calls are suppressed by the workflow and by the database claim procedure.
7. **Reconcile Notification (`wf02`):** `POST ${N8N_PUBLIC_URL}/webhook/safi/notifications/reconcile` with `{"case_id":"<id>","notification_id":"<uuid>","resolution":"DELIVERED_VERIFIED|FAILED_PRE_SEND","actor":"<staff-id>","reason":"<note>","evidence_ref":"<mailbox-msg-id>"}` (clears `DELIVERY_UNKNOWN` or records verified delivery after mailbox inspection).
8. **Pause / Resume / Cancel (`wf06`) & Handoff Package (`wf07`):** `POST ${N8N_PUBLIC_URL}/webhook/safi/cases/control` and `POST ${N8N_PUBLIC_URL}/webhook/safi/cases/handoff` (requires all 4 acknowledgements with non-empty `evidence_ref` + non-empty `next_technical_action.summary`).

### Staff workflow after an invitation

1. In **Emails**, verify the invitation against the actual mailbox and enter its evidence reference.
2. If customer details are missing, choose **Set follow-up** or **Request missing information**. The checklist previews approved questions for outstanding details. Enter a due time and save. When the reminder is due, the workflow checks the current checklist again and skips the send if all customer details are recorded.
3. When the customer replies, open the original message in the approved staff mailbox. Record the actual acknowledgements and mailbox evidence references on the checklist. Choose **Save customer reply** to start staff work if details are still outstanding.
4. Once all four customer acknowledgements and evidence references are entered, choose **Save and send to SAFI review** below the checklist. The same action saves the evidence and moves the case from Invited, In progress, or Waiting for customer to `AWAITING_SAFI`. A follow-up is optional when details are outstanding.
5. In staff review, verify the four acknowledgements and the next technical action. **Approve technical handoff** records the staff decision.

Run the local portal regression checks with `node --test tests/portal-workflow.test.cjs`. Run the live SOW suite separately on an authorized test stack.

### Portal integration contract

- Authenticated case creation, case updates, suspend/resume/cancel, and handoff requests must include an `idempotency_key` of at least 8 characters. Generate one key for each logical request and reuse it unchanged after a timeout or uncertain network result. A new key means a new request.
- The browser staff workspace creates and reuses a key for an exact pending action. Other developers integrating through the portal API should implement the same retry behavior themselves.
- Reusing a case idempotency key prevents a duplicate case; two intentionally distinct onboarding cases may have the same business name or contact.
- Moving an invited case into active work requires an initial customer acknowledgement with evidence or a recorded next-step progression. The staff interface guides the operator and the database enforces the same gate.
- Handoff approval is only available from `AWAITING_SAFI`, after staff review and verification of all checklist gates. The database enforces this stage even if a caller bypasses the staff interface.
- Reminder availability is shown on the case. A missing due date, an unreached due date, an in-progress case, opt-out, unknown delivery, cooldown, or exhausted limit prevents dispatch.

### Tester handoff with tester-provided settings

The tester should create a private env file on the Linux/Docker host that will run this product, then configure that deployment with the tester's approved values. Keep the file outside the repository, for example `~/.safi_test.env`, and restrict its permissions. Do not send your personal `.env` or credentials to the tester:

```bash
cp .env.example "$HOME/.safi_test.env"
chmod 600 "$HOME/.safi_test.env"
${EDITOR:-nano} "$HOME/.safi_test.env"
```

Set `N8N_PUBLIC_URL` to the HTTPS URL assigned to this deployment by the company developer; it must resolve to this n8n instance and have TLS/reverse proxy and firewall access configured. Set `N8N_HOST`, `N8N_PROTOCOL=https`, and the reverse-proxy binding as described below. The tester's browser and test client use that base URL plus the webhook paths above. Use the tester's own approved values for `AI_API_URL`, `AI_MODEL`, `AI_API_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_TLS_TYPE`, `SENDER_EMAIL`, and `ALLOWED_TEST_RECIPIENTS`. Run setup and tests on the host running Docker Compose with the same env file:

```bash
ENV_FILE="$HOME/.safi_test.env" ./deploy/preflight.sh
ENV_FILE="$HOME/.safi_test.env" ./deploy/start.sh
ENV_FILE="$HOME/.safi_test.env" ./tests/run-all.sh
```

`N8N_PUBLIC_URL` is the externally reachable product URL; it does not replace the internal Compose services. PostgreSQL, Listmonk, and the validator are provisioned by this stack and use internal service names by default. `AI_API_URL` and SMTP are the configurable external provider endpoints. This handoff does not make the workflows portable to a separately managed SAFI n8n/PostgreSQL/Listmonk installation; that would require a separate integration and credential/bootstrap procedure. After setup, give the tester the product URL, staff login, and bearer token through an approved secure channel, plus the exact Git SHA and instructions in `acceptance/SAFI_DRILL.md`.

---

## 5. TLS Reverse Proxy Guidance (Production / Company Deployment)

Do **not** expose n8n directly on plain HTTP to untrusted networks. Bind `N8N_BIND_HOST=127.0.0.1` in `.env` and terminate TLS at a reverse proxy (Nginx, Caddy, or Traefik) in front of `127.0.0.1:${N8N_PORT}`:

```nginx
server {
    listen 443 ssl http2;
    server_name onboarding.yourcompany.com;
    # ssl_certificate / ssl_certificate_key configured per your PKI

    location / {
        proxy_pass http://127.0.0.1:5678;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```
Update `N8N_PROTOCOL=https`, `N8N_HOST=onboarding.yourcompany.com`, and `N8N_PUBLIC_URL=https://onboarding.yourcompany.com` in `.env`. Keep `postgres` (`5432`), `listmonk` (`9000`), and `validator` (`3001`) internal-only.

---

## 6. Upgrade Procedure

1. Update pinned image tag **and** `sha256` digest in `deploy/docker-compose.yml` and `release-manifest.json` (never use `latest`).
2. Back up PostgreSQL first (`./deploy/backup.sh`).
3. Pull and recreate containers: `./deploy/start.sh` (runs `./deploy/migrate.sh` idempotently).
4. Re-run `./tests/run-all.sh` and update `release-manifest.json` hashes/Git SHA.

---

## 7. Backup & Restore (PostgreSQL)

- **Backup all databases (`onboarding`, `n8n`, `listmonk`):**
  ```bash
  ./deploy/backup.sh
  # Outputs backups/safi-onboarding-YYYYMMDDTHHMMSSZ.sql.gz
  ```
- **Restore from backup:**
  ```bash
  ./deploy/restore.sh backups/safi-onboarding-YYYYMMDDTHHMMSSZ.sql.gz
  ```

---

## 8. Reset Test Data & 30-Day Contact Deletion Rule

- **Delete/anonymize expired test contact PII (> `TEST_CONTACT_RETENTION_DAYS`, default 30 days):**
  ```bash
  ./deploy/purge-test-contacts.sh
  ```
- **Purge all test contact PII immediately after SAFI acceptance:**
  ```bash
  ./deploy/purge-test-contacts.sh --all-after-acceptance
  ```
- **Full clean-environment reset (destroys all Docker volumes and data):**
  ```bash
  docker compose --env-file .env -f deploy/docker-compose.yml down -v
  ```

---

## 9. Troubleshooting & Recovery After Crash

1. **Preflight fails:** Check missing variables or `CHANGE_ME_*` placeholders in `.env`, and verify outbound TCP connectivity to `SMTP_HOST:SMTP_PORT` and `AI_API_URL`.
2. **Container unhealthy:** Inspect logs with `docker compose --env-file .env -f deploy/docker-compose.yml logs -f <service>`.
3. **Crash / Restart recovery:** Case state and pending steps live in PostgreSQL (`cases`, `notifications`, `case_evidence`), **not** n8n memory. After restarting (`./deploy/start.sh`), query/resume any case directly by `case_id`.
4. **`DELIVERY_UNKNOWN` notification lock:** If Listmonk timed out after dispatch, the step is intentionally locked against automatic resend. Inspect the recipient mailbox and Listmonk logs, then reconcile explicitly in PostgreSQL/n8n (`DELIVERED_VERIFIED` or `FAILED_PRE_SEND` via new sequence) before attempting any new send.
5. **Append-only evidence corrections:** Never edit `case_evidence`. Submit an update with `is_correction: true` and `earlier_record_id` set to the original `record_id`.
