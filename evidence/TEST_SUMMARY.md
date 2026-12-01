# Redacted Test Evidence Summary (`evidence/TEST_SUMMARY.md`)

- **Generated (UTC):** 2026-11-30T21:22:17.796Z
- **Environment:** Executed locally via Docker Compose on Ubuntu 24.04 (WSL2) — NOT on SAFI Cloud Desktop, SAFI Git, or AWS.
- **Git SHA:** `5c6b0a6e54d16ffad73033aaa405c05bc4d2b7ab`

| Test ID | Verdict | Expected | Observed |
| :--- | :--- | :--- | :--- |
| **A01** | **PASS** | All services healthy and manifest digests/workflow hashes match | postgres, listmonk, validator, n8n healthy; template & workflow SHA-256 digests match manifest |
| **A02** | **PASS** | Two cases created; invalid JSON, duplicate idempotency_key, and unauthenticated call rejected | Created local-case-a-a0c77bea & local-case-b-a0c77bea; rejected unauth (403), invalid JSON (400), duplicate (409) |
| **A03** | **PASS** | Real Listmonk invitation sent via configured SMTP, unapproved recipient rejected (403), acknowledgement recorded (confirm inbox receipt manually per SOW 5.3) | Sent invitation 6e4759d2-80a7-426d-a5c6-3ca7d394ee94; unapproved rejected (403); Case A state IN_PROGRESS rev 3 |
| **A04** | **PASS** | Real AI guidance proposed valid step without advancing state; staff confirmed | AI proposed 'confirm_billing_budget'; state stayed unchanged until staff update rev 4 |
| **A05** | **PASS** | Case state and evidence persist after n8n restart with no duplicate invitation | Restarted n8n; local-case-a-a0c77bea persisted at AWAITING_CUSTOMER rev 5 with 1 invitation |
| **A06** | **PASS** | Stale revision rejected (409), correction appended with earlier_record_id, UPDATE/DELETE blocked | Rejected stale rev; correction appended (4f9aeb9a-14a6-4a89-90cf-d954e41d86c9); DB blocked UPDATE/DELETE |
| **A07** | **PASS** | Reminder dispatched via configured SMTP and replay of same notification_key blocked (confirm inbox receipt manually per SOW 5.3) | Sent reminder eff3f708-2e35-42db-9976-1a63ab655349; replay returned ALREADY_CLAIMED |
| **A08** | **PASS** | Suspended/opted-out cases send nothing; ambiguous timeout flags DELIVERY_UNKNOWN and blocks auto-resend; zero secret leaks | Verified suppression for SUSPENDED and opt_out_flag=true; paused Listmonk triggered DELIVERY_UNKNOWN and blocked retry (BLOCKED_DELIVERY_UNKNOWN); zero secrets in evidence |
| **A09** | **PASS** | Handoff succeeds only after verified checklist; premature handoff refused | Case A transitioned to READY_FOR_TECHNICAL_HANDOFF (rev 8); premature handoff on Case B refused (409 HANDOFF_GATES_INCOMPLETE) |
| **N01** | **PASS** | Cyclic, unauthorized, and credential directed bindings rejected | Validator rejected invalid directed bindings with 4 error(s) |
| **N02** | **PASS** | SQL injection/invalid intake rejected and cases table intact | Rejected invalid payload (400); cases table row count intact (26) |
| **N03** | **PASS** | Cancelled case cannot be resumed | Resume on cancelled local-case-b-a0c77bea rejected (409 TERMINAL_CANCELLED) |
| **N04** | **PASS** | Reminder sequence beyond max 3 is suppressed | 4th reminder attempt on local-case-cap-a0c77bea returned SUPPRESSED_OVER_LIMIT |
| **A10** | **PASS** | Backup/restore roundtrip, docs, AI_LOG.md, and 4 extra negative tests verified | Backup & restore verified (local-case-a-a0c77bea preserved); AI_LOG.md, manifest, and N01-N04 verified |
| **A11** | **PENDING_SAFI_INDEPENDENT_DRILL** | Independent SAFI operator runs live drill within 30 minutes | Rehearsed internally via automated A01-A10 flow; A11 belongs solely to SAFI. |
