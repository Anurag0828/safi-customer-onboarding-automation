# Redacted Test Evidence Summary (`evidence/TEST_SUMMARY.md`)

- **Generated (UTC):** 2026-12-01T20:53:15.935Z
- **Environment:** Executed locally via Docker Compose on Ubuntu 24.04 (WSL2) — NOT on SAFI Cloud Desktop, SAFI Git, or AWS.
- **Git SHA:** `16f2bbef6439d69b5c27bc1c94e0d64db0f99898`

| Test ID | Verdict | Expected | Observed |
| :--- | :--- | :--- | :--- |
| **A01** | **PASS** | All services healthy and manifest digests/workflow hashes match | postgres, listmonk, validator, n8n healthy; template & workflow SHA-256 digests match manifest |
| **A02** | **PASS** | Two cases created; invalid JSON, duplicate idempotency_key, and unauthenticated call rejected | Created local-case-a-2e433ea1 & local-case-b-2e433ea1; rejected unauth (403), invalid JSON (400), duplicate (409) |
| **A03** | **PENDING_MAILBOX_CONFIRMATION** | Real Listmonk invitation dispatched (SENT), unapproved recipient rejected (403); operator confirms mailbox manually before marking DELIVERED_VERIFIED (SOW 5.3) | Dispatched invitation 26b0ba0d-e62c-41c6-9b23-128b60fa4d78 (delivery_state=SENT); unapproved rejected (403); Case A state IN_PROGRESS rev 3; inbox confirmation pending manual check |
| **A04** | **PASS** | Real AI guidance proposed valid step without advancing state; staff confirmed | AI proposed 'await_customer_reply'; state stayed unchanged until staff update rev 4 |
| **A05** | **PASS** | Case state and evidence persist after n8n restart with no duplicate invitation | Restarted n8n; local-case-a-2e433ea1 persisted at AWAITING_CUSTOMER rev 5 with 1 invitation |
| **A06** | **PASS** | Stale revision rejected (409), correction appended with earlier_record_id, UPDATE/DELETE blocked | Rejected stale rev; correction appended (1d26124c-8c08-4453-8ca4-dde83387807f); DB blocked UPDATE/DELETE |
| **A07** | **PENDING_MAILBOX_CONFIRMATION** | Reminder dispatched via configured SMTP (SENT) and replay of same notification_key blocked (ALREADY_CLAIMED); confirm inbox receipt manually per SOW 5.3 | Dispatched reminder d1482966-eedb-4ecd-8abb-35d4d817ae20; replay returned ALREADY_CLAIMED; inbox confirmation pending manual check |
| **A08** | **PASS** | Suspended/opted-out cases send nothing; ambiguous timeout flags DELIVERY_UNKNOWN and blocks auto-resend; zero secret leaks | Verified suppression for SUSPENDED and opt_out_flag=true; paused Listmonk triggered DELIVERY_UNKNOWN and blocked retry (BLOCKED_DELIVERY_UNKNOWN); zero secrets in DB or workflows |
| **A09** | **PASS** | Handoff succeeds only after verified checklist; premature handoff refused | Case A transitioned to READY_FOR_TECHNICAL_HANDOFF (rev 8); premature handoff on Case B refused (409 HANDOFF_GATES_INCOMPLETE) |
| **N01** | **PASS** | Cyclic, unauthorized, and credential directed bindings rejected | Validator rejected invalid directed bindings with 4 error(s) |
| **N02** | **PASS** | SQL injection/invalid intake rejected and cases table intact | Rejected invalid payload (400); cases table row count intact (10) |
| **N03** | **PASS** | Cancelled case cannot be resumed | Resume on cancelled local-case-b-2e433ea1 rejected (409 TERMINAL_CANCELLED) |
| **N04** | **PASS** | Reminder sequence beyond max 3 is suppressed | 4th reminder attempt on local-case-cap-2e433ea1 returned SUPPRESSED_OVER_LIMIT |
| **N06** | **PASS** | State machine, update idempotency, transactional receipt, and post-handoff lock enforced | Blocked invalid transitions & post-handoff edit (409); stale receipt left SENT intact; idempotent update replay stayed at rev 3 |
| **N05** | **PASS** | Future due_at prevents premature reminder dispatch | Reminder run for local-case-sm-2e433ea1 with 24h future due_at returned SUPPRESSED_NOT_DUE |
| **N07** | **PASS** | Direct table writes blocked for onboarding_app; no token in app_settings; CREATE_CASE evidence free of business_name | Verified REVOKE on cases/case_evidence/notifications, 0 token rows in app_settings, and sanitized CREATE_CASE evidence |
| **N08** | **PASS** | DELIVERY_UNKNOWN reconciles to FAILED_PRE_SEND and permits retry sequence 2 | Reconciled dcc303c8-c746-4eb5-82fd-fa4c9535f91b -> FAILED_PRE_SEND and retried invitation sequence 2 (SENT) |
| **N09** | **PASS** | Portal requires auth (401), checks all 5 services, runs live guard probes, and calls non-PII AI Assistant cleanly | Verified Portal auth (401/200), 5 healthy services, 403/DB-delete guard probes, and read-only AI Assistant chat |
| **A10** | **PASS** | Backup/restore roundtrip, docs, AI_LOG.md, and 4 extra negative tests verified | Backup & restore verified (local-case-a-2e433ea1 preserved); AI_LOG.md, manifest, and N01-N04 verified |
| **A11** | **PENDING_SAFI_INDEPENDENT_DRILL** | Independent SAFI operator runs live drill within 30 minutes | Rehearsed internally via automated A01-A10 flow; A11 belongs solely to SAFI. |
