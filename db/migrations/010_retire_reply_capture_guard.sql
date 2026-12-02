-- Remove the retired capture guard from installations that applied migration 009.
-- Retain existing checklist evidence and append-only case history.
BEGIN;
DROP TRIGGER IF EXISTS guard_customer_reply_checklist ON cases;
DROP FUNCTION IF EXISTS onboarding_check_customer_reply_consistency();
COMMIT;
