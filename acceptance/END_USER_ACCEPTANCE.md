# End-User Acceptance Sign-Off (`END_USER_ACCEPTANCE.md`) — SOW 038 v1.1

> **Instructions:** Completed **solely by SAFI** after independent verification of the delivered Customer Onboarding Product (`A11`).

## Release & Environment Details
- **Product:** SAFI Customer Onboarding Automation (SOW 038 v1.1)
- **Tested Environment URL:** ___________________________
- **Verified Git SHA:** ___________________________
- **Manifest Version / Digest Check (`release-manifest.json`):** `MATCH` / `MISMATCH`
- **SAFI Staff Operator:** ___________________________
- **Review Date:** ___________________________

---

## Mandatory Acceptance Gates (SOW Section 10 — A01–A11)

| Test ID | Acceptance Criterion | Evidence Reference (Redacted) | Verdict (`PASS` / `FAIL` / `BLOCKED`) | Operator Remarks |
| :--- | :--- | :--- | :--- | :--- |
| **A01** | `n8n`, `Listmonk`, `PostgreSQL`, and authorized AI endpoint operate; recorded versions and workflow hashes match deployed services. | | | |
| **A02** | Staff creates two distinct test cases from same Template; invalid config & repeat request rejected; unauthorized staff access fails. | | | |
| **A03** | Actual Listmonk invitation reaches consenting test mailbox; actual acknowledgement recorded; unapproved recipient rejected. | | | |
| **A04** | Real AI response proposes allowed outstanding step & explains it; invalid proposal cannot advance state; staff confirms action. | | | |
| **A05** | Pause at `AWAITING_CUSTOMER`, restart workflow service, return to same case; exact step & prior evidence persist; no duplicate invite. | | | |
| **A06** | Stale revision & duplicate update refused; correction appends evidence referencing earlier record. | | | |
| **A07** | Real scheduled reminder reaches eligible mailbox; replay of same notification key cannot create second send. | | | |
| **A08** | Suspended/cancelled/opted-out/over-limit case sends nothing; uncertain dispatch flagged (`DELIVERY_UNKNOWN`), no auto-resend; no secrets in artifacts. | | | |
| **A09** | Staff reviews checklist acknowledgements and records `READY_FOR_TECHNICAL_HANDOFF` only when required steps pass; other case stays pending; premature handoff refused. | | | |
| **A10** | Reproducible install/start, manifest, redacted logs supplied; `AI_LOG.md` current; >=3 additional negative tests passed. | | | |
| **A11** | Independent SAFI operator begins using live Product within 30 minutes of working access and instructions. | | | |

---

## Final SAFI Acceptance Decision (General Section & Section 12.2)
- **Acceptance Status:** `ACCEPTED BY ACTUAL USE` / `NOT ACCEPTED` *(circle one)*
- **Actual Costs / Charges Incurred (if any):** ___________________________
- **Conditions / Follow-Up Notes (e.g., 30-day test contact deletion):** ___________________________
- **SAFI Authorized Representative Name & Signature:** ___________________________
- **Date:** ___________________________
