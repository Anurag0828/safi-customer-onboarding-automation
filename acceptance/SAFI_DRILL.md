# SAFI Independent Acceptance Drill (`SAFI_DRILL.md`) — SOW 038 v1.1 (A11)

> **Instructions for SAFI Operator / Observer:** This is a **blank acceptance template**. Complete all fields during independent hands-on testing without Developer operation. Developer-supplied test results are separate and do not constitute SAFI acceptance.

## Session Metadata
- **Operator / Tester Name:** ___________________________
- **Observer Name (if applicable):** ___________________________
- **Date / Time Started (UTC):** ___________________________
- **Environment / Endpoint URL:** ___________________________
- **Git Commit SHA:** ___________________________
- **Template Digest (`sha256`):** ___________________________
- **Time to First Use (Target <= 30 min):** ___________________________

---

## Hands-On Drill Checklist (SOW Section 11)

| Step | Action | Expected Result | Evidence Location / Reference | Verdict (`PASS` / `FAIL` / `BLOCKED`) | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **D01** | Start / access the Product using `README.md` instructions and authenticated n8n staff access. | Staff interface loads within 30 minutes; `n8n`, `listmonk`, `postgres`, and `validator` healthy; unauthenticated access rejected. | | | |
| **D02** | Create **two distinct onboarding cases** (Case 1 and Case 2) from the Root Template using authorized test email addresses. Tick only the services requested for each case. | Both cases use the selected services and have unique local `case_id`s, `state = NEW`, `revision = 1`. An empty service checklist is refused. Invalid payloads or duplicate `idempotency_key`s are rejected. | | | |
| **D03** | Approve and send the **invitation** for Case 1 via Listmonk `/api/tx`. | Case 1 moves to `INVITED`; real email arrives in test mailbox; recipient is not enrolled in any marketing list; unapproved email address rejected. | | | |
| **D04** | Record an actual partial Customer acknowledgement on Case 1, leaving at least one customer checklist detail outstanding for the reminder test. | Case 1 updates transactionally (`revision` increments); append-only `case_evidence` records acknowledgement. | | | |
| **D05** | Invoke **AI next-step guidance** on Case 1. | Real AI call returns valid structured proposal + explanation; state does **not** advance automatically until staff confirms. | | | |
| **D06** | Verify the invitation mailbox receipt with a reference. Choose the outstanding step and follow-up time in `AWAITING_CUSTOMER`. **Suspend** or restart the workflow service, then inspect/resume Case 1 by `case_id`. | Exact pending step, revision, and prior evidence persist after restart; no duplicate invitation sent. | | | |
| **D07** | Observe **one scheduled reminder** on eligible Case 1. Replay its notification key. Check that an unverified case and a case in `IN_PROGRESS` send none. | Real reminder arrives in test mailbox; replay of same `notification_key` is blocked (no duplicate send). | | | |
| **D08** | Test **duplicate, stale-revision, and unauthorized-access** protections. Use a separate disposable fixture for cancellation so Case 2 can stay pending. | Stale revision returns rejection; `case_evidence` rejects in-place edit/delete; suppressed/cancelled case sends 0 emails. | | | |
| **D09** | Attempt premature handoff on Case 2 (left pending). For Case 1, record the remaining customer acknowledgements and mailbox references. Choose **Save and send to SAFI review** directly from the checklist, then verify all five requirements and approve handoff. | Case 2 premature handoff is refused. Case 1 transitions to `AWAITING_SAFI` in the same save, then to `READY_FOR_TECHNICAL_HANDOFF` after staff approval. Review submission needs no new follow-up or due date. | | | |
| **D10** | Inspect append-only `case_evidence`, logs, and `release-manifest.json`. | Original records intact; corrections append referencing `earlier_record_id`; zero secrets/passwords/PII leakage in Git, logs, or evidence. | | | |

---

## Independent SAFI Verdict
- **Overall Result:** `PASS` / `FAIL` / `BLOCKED` *(circle one)*
- **Defects / Observations:**  
  _____________________________________________________________________________
- **Operator Signature & Date:** ___________________________
