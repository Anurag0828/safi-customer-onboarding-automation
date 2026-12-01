# Product Requirements Document (PRD): SAFI Customer Onboarding Automation (SOW 038 v1.1)

**Document Version:** 1.0  
**Date:** 2026-11-30  
**Source of Truth:** [SOW_038_v1.1.docx](../SOW_038_v1.1.docx) (`SAFI STATEMENT OF WORK 038`, Version 1.1, 30 November 2026)

---

## 1. Source of Truth, Authorization Context, and Reported Conflicts

### 1.1 Source of Truth & Precedence
This PRD is governed strictly by **SOW 038 v1.1 ("AI-Assisted Customer Onboarding Automation — An independently usable n8n-based Product for SAFI staff")**. Per project governance, if any downstream request or convenience choice conflicts with SOW 038 v1.1, the SOW wins and conflicts are reported explicitly below rather than silently resolved.

### 1.2 Reported Conflicts & Environment Discrepancies
1. **SOW Draft Banner vs. Stated Approval:**
   - **SOW text:** The file `SOW_038_v1.1.docx` carries the header `Version 1.1 | 30 November 2026 | REVISED DRAFT FOR SAFI AUTHORIZATION` and Section 13 states *"Version 1.1 replaces the proposed scope of v1.0 only upon SAFI authorization."*
   - **User directive:** SOW 038 v1.1 is confirmed approved by SAFI.
   - **Resolution:** Proceed on the v1.1 scope per user confirmation while recording the source document's draft banner honestly in documentation and `evidence/`.
2. **SAFI Cloud Desktop / SAFI Git / AWS vs. Local Ubuntu Linux Docker Environment:**
   - **SOW text (Sections 2, 4, 7, 11):** SAFI supplies an individual Linux Cloud Desktop, authorized SAFI Git, and scoped AWS access; Developer deploys there, pushes to SAFI Git, and leaves the Product running for SAFI's independent drill (`A11`).
   - **User directive:** Developer has no SAFI Cloud Desktop or AWS access; build and test locally via Docker Compose on the local Ubuntu 24.04 Linux environment (`WSL2`) and hand over the Git repository to the company developer to deploy on their infrastructure.
   - **Resolution:** Build cleanly and portably for Linux/Docker Compose driven entirely by `.env`; never claim tests ran on SAFI infrastructure; document exact handover steps in `docs/DEPLOYMENT_HANDOVER.md`.
3. **Email Delivery — Gmail SMTP with App Password (Generic SMTP vs. Gmail OAuth Exclusion):**
   - **SOW text (Sections 2, 4, 5.3, 10, 12.1):** Requires *"actual authorized test email sender and reachable test mailboxes"*, *"Actual Listmonk invitation reaches a consenting test mailbox"*, and *"No mock email"*, while Section 12.1 excludes *"Gmail/OAuth qualification"*.
   - **User directive:** Use **Gmail SMTP with an App Password** as the local test email sender.
   - **Resolution:** Listmonk connects via standard generic SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` in `.env` — no Gmail OAuth connector or OAuth qualification is built). Because it delivers via real SMTP to real reachable mailboxes, it satisfies SOW real-delivery testing locally while keeping the SMTP configuration completely swappable via `.env` for company deployment.

---

## 2. Objective, Users, Scope, and Explicit Exclusions

### 2.1 Objective (SOW Section 1)
Deliver one reusable, self-contained, staff-operated **Customer Onboarding Product** using **n8n**, **Listmonk**, **PostgreSQL**, **JSON Schema Draft 2020-12**, and **one real AI model**. SAFI staff can enter a consenting prospective Customer, send an approved invitation, obtain AI-assisted guidance on outstanding actions, record verified progress/acknowledgements, schedule bounded reminders, pause/resume interrupted cases across restarts, and record readiness for technical handoff.

### 2.2 Target Users & Roles (SOW Sections 1, 5)
| Role | Description & Access | Permitted Actions |
| :--- | :--- | :--- |
| **SAFI Staff Operator** | Authenticated SAFI staff member operating via private n8n forms/workflows (no public exposure). | Create cases, list/inspect cases and next actions, approve & trigger invitations, invoke AI guidance, record Customer acknowledgements/evidence, suspend/resume/cancel cases, approve `READY_FOR_TECHNICAL_HANDOFF`. |
| **Prospective Customer (Owner)** | Consenting business owner (no direct n8n UI, no portal in v1.1). | Receives authorized Listmonk transactional emails; replies/acknowledges via approved correspondence; SAFI staff records verified responses. |
| **AI Guidance Role** | Single real LLM call invoked from n8n on non-sensitive case/checklist fields. | Proposes next allowed step + plain-English explanation in structured JSON. **Cannot** send emails, advance state, approve readiness, or access credentials/PII. |

### 2.3 Explicit Exclusions (SOW Sections 6.2 & 12.1)
The following are **explicitly out of scope and deferred** (must NOT be built or claimed):
- General-purpose CRM, public lead capture, mass marketing, or campaign-design platform.
- Customer portal or `assistant-ui` integration.
- External provider connector development, Gmail/OAuth qualification, SES production approval.
- Customer-side AWS provisioning, live AWS account setup, or actual Safi-Office qualification.
- Operational central SAFI Platform services: Windmill deployment, Calnode booking, ProxyAI dependency (prefer ProxyAI only if available; otherwise use any authorized AI endpoint via `.env`), central Registry/GUID issuer, or Z Kernel History.
- Any dependency on SOWs 030–037.
- Local evidence/records must never be misrepresented as Z Kernel History or SAFI-issued central GUIDs.

---

## 3. Product Contract and Lifecycle (SOW Section 5)

### 3.1 Lifecycle States (SOW Section 5.2)
- `NEW` — Case created and validated against JSON Schema; no invitation sent yet.
- `INVITED` — Staff-approved invitation sent via Listmonk (`SENT` or `DELIVERED_VERIFIED`).
- `IN_PROGRESS` — Active onboarding; Customer correspondence/acknowledgements being collected.
- `AWAITING_CUSTOMER` — Waiting on Customer action/acknowledgement; eligible for due reminders.
- `AWAITING_SAFI` — Waiting on SAFI staff review or action.
- `READY_FOR_TECHNICAL_HANDOFF` — Staff-approved coordination milestone confirming required checklist items are acknowledged and verified (not a certification of AWS/Office qualification).
- `SUSPENDED` — Temporarily paused; reminders and advancement blocked; preserves `suspended_from_state` and prior evidence for authorized resume.
- `CANCELLED` — Permanently stopped (terminal); reminders and advancement blocked; minimal audit evidence preserved.

### 3.2 Allowed State Transitions & Guards
Every transition executes inside a **single PostgreSQL transaction** locking the `cases` row (`SELECT ... FOR UPDATE`), checking `expected_revision`, verifying actor authorization, and inserting an append-only `case_evidence` row in the same transaction.

| From State | To State | Trigger / Actor | Required Guards / Evidence | Side Effects |
| :--- | :--- | :--- | :--- | :--- |
| *(none)* | `NEW` | Staff intake | Valid JSON Schema 2020-12 payload; `authorized_contact_flag = true`; unique `idempotency_key` (repeat returns existing/rejects duplicate). | Insert `cases` (`revision = 1`) + `case_evidence` (`CREATE_CASE`). |
| `NEW` | `INVITED` | Staff approves invitation | `expected_revision` matches; recipient in authorized test allowlist; notification key claimed before Listmonk call; Listmonk acceptance recorded. | Update `state`, `revision + 1`; record `notifications` + `case_evidence`. |
| `INVITED` | `IN_PROGRESS` / `AWAITING_CUSTOMER` | Staff records response or starts guided step | `expected_revision` matches; initial acknowledgement or step progression logged. | Update `state`, `revision + 1`, `next_action`, `due_at`; append `case_evidence`. |
| `IN_PROGRESS` | `AWAITING_CUSTOMER` / `AWAITING_SAFI` | Staff updates step | `expected_revision` matches; valid checklist update. | Update `state`, `revision + 1`, `due_at`; append `case_evidence`. |
| `AWAITING_CUSTOMER` | `AWAITING_SAFI` / `IN_PROGRESS` | Staff records Customer acknowledgement | `expected_revision` matches; verified acknowledgement evidence recorded. | Update `state`, `revision + 1`; append `case_evidence`. |
| `AWAITING_SAFI` / `IN_PROGRESS` | `AWAITING_CUSTOMER` | Staff requests Customer follow-up | `expected_revision` matches; `next_action` and `due_at` set. | Update `state`, `revision + 1`; append `case_evidence`. |
| `IN_PROGRESS` / `AWAITING_SAFI` | `READY_FOR_TECHNICAL_HANDOFF` | **Staff approval only** | All required checklist items (`owner_funded_aws`, `billing_budget`, `delegated_iam`, `service_needs`, `next_technical_action`) are `acknowledged = true` and `verified_by_staff = true`. Premature attempt rejected. | Update `state`, `revision + 1`; stop future reminders; append `case_evidence`. |
| Any non-terminal (`NEW`..`AWAITING_SAFI`) | `SUSPENDED` | Staff suspends | `expected_revision` matches; reason logged; `suspended_from_state` saved. | Update `state = SUSPENDED`, `revision + 1`; halt reminders; append `case_evidence`. |
| `SUSPENDED` | `suspended_from_state` | Staff resumes | `expected_revision` matches; prior evidence intact. | Restore prior state, `revision + 1`; append `case_evidence`. |
| Any non-terminal (incl. `SUSPENDED`) | `CANCELLED` | Staff cancels | `expected_revision` matches; reason logged. | Update `state = CANCELLED`, `revision + 1`; halt all future reminders/transitions; append `case_evidence`. |

**Forbidden Transitions:**
- Any transition from `CANCELLED` or `READY_FOR_TECHNICAL_HANDOFF` (except read/audit or explicit cancellation not allowed once handed off unless specified—`READY_FOR_TECHNICAL_HANDOFF` is terminal for onboarding reminders/advancement).
- Any state change triggered directly by AI output without staff confirmation.
- Any state change triggered by a scheduled reminder job (reminders only send mail and record `notifications` + `case_evidence`; they do not advance onboarding state).
- Any transition with stale `expected_revision` or missing `idempotency_key`.

---

## 4. Data Model (PostgreSQL — SOW 5.1, 5.2, 5.3)

One PostgreSQL instance with separate databases and least-privilege roles:
- `listmonk` database + `listmonk_role`
- `n8n` database + `n8n_role`
- `onboarding` database + `onboarding_app` role (and migration role `onboarding_admin`)

### 4.1 `cases`
| Column | Type | Constraints / Notes |
| :--- | :--- | :--- |
| `case_id` | `TEXT PRIMARY KEY` | Locally generated unique ID clearly marked local, e.g., `local-case-<uuid>`. |
| `idempotency_key` | `TEXT UNIQUE NOT NULL` | Prevents duplicate case creation on intake retry. |
| `template_id` | `TEXT NOT NULL` | e.g., `local:template:customer-onboarding`. |
| `template_version` | `TEXT NOT NULL` | Fixed version, e.g., `1.1.0`. |
| `template_digest` | `TEXT NOT NULL` | SHA-256 hex digest of canonical template JSON. |
| `contact_reference` | `TEXT NOT NULL` | Authorized test contact email/reference (minimal PII). |
| `business_name` | `TEXT NOT NULL` | Customer business name. |
| `authorized_contact_flag` | `BOOLEAN NOT NULL` | Must be `true` at intake (consenting recipient). |
| `opt_out_flag` | `BOOLEAN NOT NULL DEFAULT false` | Suppresses all future emails/reminders when `true`. |
| `selected_needs` | `JSONB NOT NULL` | Validated array/object of requested services. |
| `checklist` | `JSONB NOT NULL` | Structured checklist states (see Section 4.2). |
| `state` | `TEXT NOT NULL` | `CHECK` constraint enforcing valid lifecycle states. |
| `suspended_from_state` | `TEXT NULL` | Saved state before suspension for accurate resume. |
| `revision` | `INTEGER NOT NULL DEFAULT 1` | Optimistic concurrency token (`>= 1`). |
| `next_action` | `TEXT NOT NULL` | Current outstanding step/action. |
| `pending_step` | `TEXT NOT NULL` | Logical step key used for reminder keying/limits. |
| `due_at` | `TIMESTAMPTZ NULL` | When next review/reminder becomes eligible. |
| `created_by` | `TEXT NOT NULL` | Authenticated staff identifier. |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Creation timestamp. |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Last state change timestamp. |

### 4.2 `checklist` JSONB Structure (Validated by JSON Schema Draft 2020-12)
Tracks the 5 mandatory SOW 5.1 checklist domains (no presumed qualification):
1. `owner_funded_aws`: `{ acknowledged: bool, verified_by_staff: bool, evidence_ref: string|null, updated_at: string|null }`
2. `billing_budget`: `{ acknowledged: bool, verified_by_staff: bool, evidence_ref: string|null, updated_at: string|null }`
3. `delegated_iam`: `{ acknowledged: bool, verified_by_staff: bool, evidence_ref: string|null, updated_at: string|null }`
4. `service_needs`: `{ acknowledged: bool, verified_by_staff: bool, selected: string[], evidence_ref: string|null, updated_at: string|null }`
5. `next_technical_action`: `{ defined: bool, verified_by_staff: bool, summary: string|null, updated_at: string|null }`

### 4.3 `notifications`
| Column | Type | Constraints / Notes |
| :--- | :--- | :--- |
| `notification_id` | `UUID PRIMARY KEY` | Unique notification record ID. |
| `notification_key` | `TEXT UNIQUE NOT NULL` | Unique claim key: `<case_id>:<pending_step>:<purpose>:<sequence>`. Claimed in DB **before** calling Listmonk. |
| `case_id` | `TEXT NOT NULL REFERENCES cases(case_id)` | Target case. |
| `purpose` | `TEXT NOT NULL` | `INVITATION` \| `REMINDER` \| `HANDOFF_NOTICE`. |
| `pending_step` | `TEXT NOT NULL` | Step associated with notification. |
| `sequence` | `INTEGER NOT NULL` | `1` for invitation; `1..3` for reminders per pending step. |
| `recipient_reference` | `TEXT NOT NULL` | Server-resolved recipient email (must pass allowlist). |
| `template_id` | `INTEGER NOT NULL` | Listmonk transactional template ID. |
| `delivery_state` | `TEXT NOT NULL` | `CLAIMED` \| `SENT` \| `DELIVERED_VERIFIED` \| `DELIVERY_UNKNOWN` \| `FAILED_PRE_SEND` \| `SUPPRESSED`. |
| `provider_response` | `JSONB NULL` | Redacted Listmonk API acceptance metadata (no secrets). |
| `evidence_reference` | `TEXT NULL` | Mailbox receipt / verification reference. |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Claim timestamp. |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Last update timestamp. |

### 4.4 `case_evidence` (Append-Only)
Enforced append-only at the DB layer via a `BEFORE UPDATE OR DELETE` trigger raising an exception **and** `REVOKE UPDATE, DELETE ON case_evidence FROM onboarding_app`.
| Column | Type | Constraints / Notes |
| :--- | :--- | :--- |
| `record_id` | `UUID PRIMARY KEY` | Unique evidence record ID. |
| `case_id` | `TEXT NOT NULL REFERENCES cases(case_id)` | Related case. |
| `operation` | `TEXT NOT NULL` | e.g., `CREATE_CASE`, `SEND_INVITATION`, `AI_GUIDANCE`, `CHECKLIST_UPDATE`, `CORRECTION`, `REMINDER_SENT`, `DELIVERY_UNKNOWN_FLAGGED`, `SUSPEND`, `RESUME`, `CANCEL`, `READY_FOR_HANDOFF`. |
| `actor` | `TEXT NOT NULL` | Authenticated staff ID or `system:scheduler`. |
| `revision` | `INTEGER NOT NULL` | Case revision at time of event. |
| `result` | `TEXT NOT NULL` | `SUCCESS` \| `REJECTED` \| `DELIVERY_UNKNOWN` \| `FAILED_SAFE`. |
| `details` | `JSONB NOT NULL` | Redacted structured details (no secrets, passwords, payment data, raw sensitive chat). |
| `earlier_record_id` | `UUID NULL REFERENCES case_evidence(record_id)` | Required when `operation = 'CORRECTION'`; points to prior record without modifying it. |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT now()` | Immutable timestamp. |

---

## 5. Template, JSON Schema Draft 2020-12, and Directed Bindings (SOW 5.1)

- **Immutable Root Template** (`template/customer-onboarding.template.json`):
  - **Identity:** `template_id` (`local:template:customer-onboarding`), `version` (`1.1.0`), `local_marker: true` (explicitly marked local, not central SAFI Registry GUID), `digest` (computed SHA-256).
  - **Standard JSON Schema:** Unmodified Draft 2020-12 schemas in `schemas/` (`template.schema.json`, `case-intake.schema.json`, `checklist-update.schema.json`, `ai-guidance-response.schema.json`, `directed-bindings.schema.json`). Validated via **Ajv 2020** (`ajv/dist/2020` + `ajv-formats`) before persistence.
  - **Guests:** Declares `local:guest:n8n`, `local:guest:listmonk`, `local:guest:postgres`, `local:guest:ai-model`.
  - **Directed Bindings:** Documented using SAFI notation `TargetGUID/Path <- SourceGUID/Path`, e.g.:
    - `local:case/communications/sender <- local:guest:listmonk/sender/default`
    - `local:case/ai/model_profile <- local:guest:ai-model/profile/id`
    - `local:case/persistence/engine <- local:guest:postgres/database/onboarding`
  - **Binding Validation Rules (Separate from Standard JSON Schema):** Reject missing paths, cycles, self-references, unauthorized guest paths, and any attempt to bind credential/secret values (e.g., keys matching `password`, `secret`, `token`, `api_key`).

---

## 6. Communication Rules and Safeguards (SOW 5.3)

1. **Listmonk `/api/tx` Only:** Fixed pre-seeded transactional templates (`onboarding_invitation`, `onboarding_reminder`, `onboarding_handoff_ready`); fixed sender from `.env`; single server-resolved recipient.
2. **Allowlist & Consent Enforcement:** Every outbound attempt verifies `authorized_contact_flag = true`, `opt_out_flag = false`, and recipient matches `ALLOWED_TEST_RECIPIENTS` (comma-separated allowlist in `.env`). Unapproved recipients are rejected before sending and logged.
3. **No Marketing Auto-Enrollment:** Listmonk API user has minimal permissions; subscriber is never added to marketing lists automatically.
4. **Claim-Before-Send & `DELIVERY_UNKNOWN`:**
   - Transactionally insert `notifications` with unique `notification_key` (`CLAIMED`) before calling Listmonk.
   - If Listmonk returns explicit pre-send validation/4xx error -> record `FAILED_PRE_SEND` (may be retried under explicit new attempt/reconciliation).
   - If Listmonk request times out or experiences an ambiguous post-send failure -> record `DELIVERY_UNKNOWN`, log `DELIVERY_UNKNOWN_FLAGGED` in `case_evidence`, **stop automatic resends**, and require explicit staff reconciliation before any new send.
   - API HTTP 200 marks `SENT`, **not** `DELIVERED_VERIFIED`. Actual mailbox receipt verification updates `evidence_reference` and sets `DELIVERED_VERIFIED` via staff/test confirmation.
5. **Scheduled Reminders:**
   - Eligibility: `state IN ('INVITED', 'AWAITING_CUSTOMER')`, `due_at <= now()`, `authorized_contact_flag = true`, `opt_out_flag = false`.
   - Rate limit: Max **1 reminder per pending step per 24 hours** (`REMINDER_COOLDOWN_SECONDS`, default `86400`, overridable in `.env` to a short test interval like `15` seconds for testing).
   - Cap: Max **3 reminders** per pending step (`REMINDER_MAX_COUNT=3`).
   - Stop immediately on `SUSPENDED`, `CANCELLED`, `READY_FOR_TECHNICAL_HANDOFF`, or `opt_out_flag = true`.

---

## 7. AI Guidance Rules (SOW 3, 5.2, 10)

1. **One Real Model Call:** Invoked by n8n via configured AI endpoint (`AI_API_URL`, `AI_MODEL`, `AI_API_KEY` from `.env`). Prefer ProxyAI if configured; works with any OpenAI-compatible or standard HTTP model endpoint. No canned responses or mocks.
2. **Minimal Non-Sensitive Prompt Input:** Send only `case_id`, `state`, `pending_step`, `next_action`, and sanitized checklist flags (`acknowledged`/`verified_by_staff` booleans and `selected_needs`). **Never** send emails/contact PII, passwords, keys, payment info, or raw customer correspondence.
3. **Strict Structured Output Validation:** Response must parse as JSON and pass `schemas/ai-guidance-response.schema.json` (`proposed_next_step` enum limited to allowed checklist steps, `explanation` non-empty string, `suggested_checklist_items` subset of allowed keys, `requires_staff_approval: true`).
4. **Fail-Safe & Human-in-the-Loop:** On network timeout, HTTP error, or schema validation failure, record `AI_GUIDANCE` with `result = 'FAILED_SAFE'` in `case_evidence`, change **zero** case state, and return a clear error to the staff operator. Even on valid output, **AI never changes state, sends email, or approves handoff**—staff must explicitly confirm.

---

## 8. Security, Privacy, and Non-Functional Requirements

### 8.1 Security & Privacy
- **Authentication:** n8n user authentication enabled (`N8N_USER_MANAGEMENT_*` / owner setup via `.env`, no default passwords); staff endpoints/forms/webhooks require authenticated sessions or shared API token header verified server-side (`STAFF_API_TOKEN` from `.env` for programmatic operator workflows). No unauthenticated state-changing webhooks.
- **Network & Exposure:** PostgreSQL and Listmonk admin bound to internal Docker network (`onboarding_net`) only—never published to public interfaces. Only the n8n staff endpoint port is published, with documentation explaining TLS termination via reverse proxy (Nginx/Caddy/Traefik) in front of it.
- **Least Privilege & Parameterized SQL:** Separate PostgreSQL roles (`n8n_role`, `listmonk_role`, `onboarding_app`); all queries parameterized; input validated with Ajv 2020 before DB writes.
- **No Secret Leakage:** `.env` gitignored; `.env.example` documented; `n8n` exports stripped of credentials; logs and `evidence/` redacted.

### 8.2 Non-Functional Requirements
- **Portability:** 100% `.env`-driven; LF line endings; `set -euo pipefail` in all shell scripts; Linux/Docker compatible; zero hardcoded `localhost`, Windows paths, or developer usernames.
- **Reliability & Restart Persistence:** Docker Compose `healthcheck` on `postgres`, `listmonk`, `n8n`, and `validator`; `depends_on: condition: service_healthy`; `restart: unless-stopped`; named persistent volumes; idempotent ordered migrations (`db/migrations/`).
- **Observability & Operations:** Correlation by `case_id` in structured logs and `case_evidence`; backup & restore scripts tested; 30-day test contact deletion script/procedure documented and implemented.

---

## 9. Requirements & Acceptance Test Traceability (SOW 9 & 10)

| Req ID | Requirement Summary | Verification / Acceptance Tests | Implementation Components |
| :--- | :--- | :--- | :--- |
| **R01** | Deploy & reproduce real stack; pin versions, commit, Template digest | `A01`, `A10`, clean rebuild test | `docker-compose.yml`, `release-manifest.json`, `deploy/preflight.sh`, `template/` |
| **R02** | Create & inspect 2 cases from same Template; reject invalid & duplicate | `A02`, `N01` | `schemas/`, `db/migrations/`, n8n intake workflow, Ajv validator |
| **R03** | Send real authorized invitation, record receipt & acknowledgement | `A03`, `N02` | Listmonk `/api/tx`, `notifications` claim-before-send, n8n invite workflow |
| **R04** | Real AI proposes valid next step; staff alone authorizes transitions | `A04`, `N03` | n8n AI guidance workflow, `ai-guidance-response.schema.json` |
| **R05** | Persist progress, resume after restart, reject stale updates, append evidence | `A05`, `A06`, `N04` | PostgreSQL transactions (`FOR UPDATE`), revision checks, append-only trigger |
| **R06** | Send eligible reminders with limits; suppress ineligible & unsafe resends | `A07`, `A08` | n8n reminder scheduler, `notifications` key claim, `DELIVERY_UNKNOWN` handling |
| **R07** | Staff records readiness for handoff; reject premature handoff | `A09` | n8n checklist/handoff workflow, SQL/workflow checklist gates |
| **R08** | Enforce private access, no secret leakage, safe test-data handling | `A02`, `A08`, `A09`, `N01–N04` | n8n auth, webhook auth token, allowlist, DB least privilege, retention script |
| **R09** | AI-first log, real evidence, reproducible instructions for 30-min operator start | `A10`, `A11` (SAFI only) | `AI_LOG.md`, `README.md`, `evidence/`, `acceptance/SAFI_DRILL.md`, `END_USER_ACCEPTANCE.md` |

---

## 10. Assumptions and Items Left Undefined by SOW 038 v1.1

1. **Exact Model Provider & Endpoint:** SOW allows any authorized model via n8n AI/HTTP node (prefer ProxyAI if available). System abstracts this via `AI_API_URL`, `AI_MODEL`, and `AI_API_KEY` (OpenAI-compatible `/chat/completions` contract).
2. **Exact SMTP Relay:** SOW requires an authorized test sender. System abstracts via `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_TLS`, `SENDER_EMAIL`.
3. **Short Test Reminder Interval:** SOW 5.3 says *"use an explicit short test interval to exercise scheduling"* without fixing a number. System makes `REMINDER_COOLDOWN_SECONDS` configurable via `.env` (default `86400`, test value e.g. `15`).
4. **Staff UI Surface Details:** SOW 4 specifies n8n *"native forms or authorized operator workflows"*. System provides authenticated n8n Form Triggers for human operators plus authenticated webhook/sub-workflow endpoints for deterministic automated testing of `A01–A10` and `N01–N04`.
5. **Validation Runtime Inside Docker:** Because n8n's built-in Code node does not bundle `ajv` Draft 2020-12 by default without custom packages/images, a tiny stateless internal Node service (`validator`) running pinned `ajv` (Draft 2020-12) + `ajv-formats` on `onboarding_net` (not a second orchestrator—purely a stateless schema/binding validation endpoint called by n8n and tests) guarantees standards-compliant Draft 2020-12 validation cleanly and reproducibly.
