# Redacted Test Evidence Summary (`evidence/TEST_SUMMARY.md`)

- **Generated (UTC):** 2026-12-01T21:17:51.819Z
- **Environment:** Executed locally via Docker Compose on Ubuntu 24.04 (WSL2) — NOT on SAFI Cloud Desktop, SAFI Git, or AWS.
- **Git SHA:** `12e7a8d04cfe6ebff9861a928a0c3fc94918473e`

| Test ID | Verdict | Expected | Observed |
| :--- | :--- | :--- | :--- |
| **A01** | **PASS** | All services healthy and manifest digests/workflow hashes match | postgres, listmonk, validator, n8n healthy; template & workflow SHA-256 digests match manifest |
| **A02** | **PASS** | Two cases created; invalid JSON, duplicate idempotency_key, and unauthenticated call rejected | Created local-case-a-13b309fa & local-case-b-13b309fa; rejected unauth (403), invalid JSON (400), duplicate (409) |
| **A03** | **PENDING_MAILBOX_CONFIRMATION** | Real Listmonk invitation dispatched (SENT), unapproved recipient rejected (403); operator confirms mailbox manually before marking DELIVERED_VERIFIED (SOW 5.3) | Dispatched invitation 92cd27fe-6ac2-4647-b520-10afcb08472b (delivery_state=SENT); unapproved rejected (403); Case A state IN_PROGRESS rev 3; inbox confirmation pending manual check |
| **A04** | **PASS** | Real AI guidance proposed valid step without advancing state; staff confirmed | AI proposed 'await_customer_reply'; state stayed unchanged until staff update rev 4 |
| **A05** | **PASS** | Case state and evidence persist after n8n restart with no duplicate invitation | Restarted n8n; local-case-a-13b309fa persisted at AWAITING_CUSTOMER rev 5 with 1 invitation |
| **A06** | **PASS** | Stale revision rejected (409), correction appended with earlier_record_id, UPDATE/DELETE blocked | Rejected stale rev; correction appended (d34f8dc8-6e0c-42c7-99e7-f75f3215fb81); DB blocked UPDATE/DELETE |
| **A07** | **PENDING_MAILBOX_CONFIRMATION** | Reminder dispatched via configured SMTP (SENT) and replay of same notification_key blocked (ALREADY_CLAIMED); confirm inbox receipt manually per SOW 5.3 | Dispatched reminder df445e7a-5c1c-4a8a-914d-9ae5be8d734a; replay returned ALREADY_CLAIMED; inbox confirmation pending manual check |
| **A08** | **PASS** | Suspended/opted-out cases send nothing; ambiguous timeout flags DELIVERY_UNKNOWN and blocks auto-resend; zero secret leaks | Verified suppression for SUSPENDED and opt_out_flag=true; paused Listmonk triggered DELIVERY_UNKNOWN and blocked retry (BLOCKED_DELIVERY_UNKNOWN); zero secrets in DB or workflows |
| **A09** | **PASS** | Handoff succeeds only after verified checklist; premature handoff refused | Case A transitioned to READY_FOR_TECHNICAL_HANDOFF (rev 8); premature handoff on Case B refused (409 HANDOFF_GATES_INCOMPLETE) |
| **N01** | **PASS** | Cyclic, unauthorized, and credential directed bindings rejected | Validator rejected invalid directed bindings with 4 error(s) |
| **N02** | **PASS** | SQL injection/invalid intake rejected and cases table intact | Rejected invalid payload (400); cases table row count intact (23) |
| **N03** | **PASS** | Cancelled case cannot be resumed | Resume on cancelled local-case-b-13b309fa rejected (409 TERMINAL_CANCELLED) |
| **N04** | **PASS** | Reminder sequence beyond max 3 is suppressed | 4th reminder attempt on local-case-cap-13b309fa returned SUPPRESSED_OVER_LIMIT |
| **N06** | **PASS** | State machine, update idempotency, transactional receipt, and post-handoff lock enforced | Blocked invalid transitions & post-handoff edit (409); stale receipt left SENT intact; idempotent update replay stayed at rev 3 |
| **N05** | **PASS** | Future due_at prevents premature reminder dispatch | Reminder run for local-case-sm-13b309fa with 24h future due_at returned SUPPRESSED_NOT_DUE |
| **N07** | **PASS** | Direct table writes blocked for onboarding_app; no token in app_settings; CREATE_CASE evidence free of business_name | Verified REVOKE on cases/case_evidence/notifications, 0 token rows in app_settings, and sanitized CREATE_CASE evidence |
| **N08** | **PASS** | DELIVERY_UNKNOWN reconciles to FAILED_PRE_SEND and permits retry sequence 2 | Reconciled ce779fc3-8112-4da2-995e-3cc786acac93 -> FAILED_PRE_SEND and retried invitation sequence 2 (SENT) |
| **N09** | **PASS** | Portal requires auth (401), checks all 5 services, runs live guard probes, and calls non-PII AI Assistant cleanly | Verified Portal auth (401/200), 5 healthy services, 403/DB-delete guard probes, and read-only AI Assistant chat |
| **A10** | **PASS** | Backup/restore roundtrip, docs, AI_LOG.md, and 4 extra negative tests verified | Backup & restore verified (local-case-a-13b309fa preserved); AI_LOG.md, manifest, and N01-N04 verified |
| **A11** | **PENDING_SAFI_INDEPENDENT_DRILL** | Independent SAFI operator runs live drill within 30 minutes | Rehearsed internally via automated A01-A10 flow; A11 belongs solely to SAFI. |
