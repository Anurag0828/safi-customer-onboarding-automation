-- Keep reminders inside the SOW eligibility boundary even for direct/manual calls,
-- and require a recorded first acknowledgement or step advance before work starts.

CREATE OR REPLACE FUNCTION onboarding_require_progress_evidence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_acknowledgement BOOLEAN;
  v_step_advanced BOOLEAN;
BEGIN
  IF NEW.state = 'READY_FOR_TECHNICAL_HANDOFF' AND OLD.state <> 'AWAITING_SAFI' THEN
    RAISE EXCEPTION 'HANDOFF_REQUIRES_SAFI_REVIEW'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'INVITED' AND NEW.state IN ('IN_PROGRESS', 'AWAITING_CUSTOMER', 'AWAITING_SAFI') THEN
    v_has_acknowledgement := (
      coalesce((NEW.checklist->'owner_funded_aws'->>'acknowledged')::boolean, false)
        AND NOT coalesce((OLD.checklist->'owner_funded_aws'->>'acknowledged')::boolean, false)
        AND length(trim(coalesce(NEW.checklist->'owner_funded_aws'->>'evidence_ref', ''))) > 0
    ) OR (
      coalesce((NEW.checklist->'billing_budget'->>'acknowledged')::boolean, false)
        AND NOT coalesce((OLD.checklist->'billing_budget'->>'acknowledged')::boolean, false)
        AND length(trim(coalesce(NEW.checklist->'billing_budget'->>'evidence_ref', ''))) > 0
    ) OR (
      coalesce((NEW.checklist->'delegated_iam'->>'acknowledged')::boolean, false)
        AND NOT coalesce((OLD.checklist->'delegated_iam'->>'acknowledged')::boolean, false)
        AND length(trim(coalesce(NEW.checklist->'delegated_iam'->>'evidence_ref', ''))) > 0
    ) OR (
      coalesce((NEW.checklist->'service_needs'->>'acknowledged')::boolean, false)
        AND NOT coalesce((OLD.checklist->'service_needs'->>'acknowledged')::boolean, false)
        AND length(trim(coalesce(NEW.checklist->'service_needs'->>'evidence_ref', ''))) > 0
    );

    v_step_advanced := NEW.pending_step IS DISTINCT FROM OLD.pending_step
      OR NEW.next_action IS DISTINCT FROM OLD.next_action;

    IF NOT v_has_acknowledgement AND NOT v_step_advanced THEN
      RAISE EXCEPTION 'INITIAL_ACKNOWLEDGEMENT_OR_STEP_PROGRESS_REQUIRED'
        USING ERRCODE = '23514';
    END IF;

    IF v_step_advanced THEN
      INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
      VALUES (
        NEW.case_id, 'STEP_PROGRESS_RECORDED', 'system:progress-gate', NEW.revision, 'SUCCESS',
        jsonb_build_object(
          'from_state', OLD.state,
          'to_state', NEW.state,
          'previous_pending_step', OLD.pending_step,
          'pending_step', NEW.pending_step,
          'next_action', NEW.next_action
        )
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION onboarding_handoff_gate(
  p_case_id TEXT,
  p_expected_revision INTEGER,
  p_actor TEXT,
  p_next_action TEXT,
  p_reason TEXT,
  p_idempotency_key TEXT
)
RETURNS TABLE (
  out_status TEXT,
  out_case_id TEXT,
  out_revision INTEGER,
  out_state TEXT,
  out_record_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_case RECORD;
  v_update RECORD;
BEGIN
  -- A retry after a successful response was lost must replay the prior result,
  -- even though the case is now in the handoff-complete state.
  SELECT * INTO v_update
  FROM case_update_idempotency
  WHERE idempotency_key = p_idempotency_key AND case_id = p_case_id;
  IF FOUND THEN
    RETURN QUERY SELECT v_update.out_status, v_update.case_id, v_update.out_revision,
                        v_update.out_state, v_update.out_record_id;
    RETURN;
  END IF;

  SELECT case_id, state, revision INTO v_case
  FROM cases WHERE case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, p_case_id, NULL::INTEGER, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Recheck after taking the case lock to serialize simultaneous retries.
  SELECT * INTO v_update
  FROM case_update_idempotency
  WHERE idempotency_key = p_idempotency_key AND case_id = p_case_id;
  IF FOUND THEN
    RETURN QUERY SELECT v_update.out_status, v_update.case_id, v_update.out_revision,
                        v_update.out_state, v_update.out_record_id;
    RETURN;
  END IF;

  IF v_case.state <> 'AWAITING_SAFI' THEN
    RETURN QUERY SELECT 'HANDOFF_REQUIRES_SAFI_REVIEW'::TEXT, p_case_id,
                        v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  RETURN QUERY SELECT * FROM onboarding_update_case(
    p_case_id, p_expected_revision, p_actor, 'READY_FOR_TECHNICAL_HANDOFF',
    p_next_action, 'technical_handoff', NULL, NULL, NULL, false, NULL,
    p_reason, p_idempotency_key, NULL, NULL, false
  );
END;
$$;

REVOKE ALL ON FUNCTION onboarding_handoff_gate(TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onboarding_handoff_gate(TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT)
TO onboarding_app;

DROP TRIGGER IF EXISTS cases_require_progress_evidence ON cases;
CREATE TRIGGER cases_require_progress_evidence
BEFORE UPDATE OF state ON cases
FOR EACH ROW EXECUTE FUNCTION onboarding_require_progress_evidence();
REVOKE ALL ON FUNCTION onboarding_require_progress_evidence() FROM PUBLIC;

CREATE OR REPLACE FUNCTION onboarding_claim_notification(
  p_notification_key TEXT,
  p_case_id TEXT,
  p_purpose TEXT,
  p_pending_step TEXT,
  p_sequence INTEGER,
  p_template_id INTEGER,
  p_actor TEXT
)
RETURNS TABLE (
  out_status TEXT,
  out_notification_id UUID,
  out_recipient TEXT,
  out_existing_state TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_case RECORD;
  v_notif RECORD;
  v_nid UUID;
  v_unknown_cnt INTEGER;
  v_sent_cnt INTEGER;
  v_inv_active_cnt INTEGER;
BEGIN
  SELECT * INTO v_case FROM cases WHERE case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'CASE_NOT_FOUND'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_case.opt_out_flag IS TRUE OR v_case.authorized_contact_flag IS DISTINCT FROM true THEN
    RETURN QUERY SELECT 'SUPPRESSED_OPT_OUT'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_case.state IN ('SUSPENDED', 'CANCELLED', 'READY_FOR_TECHNICAL_HANDOFF') THEN
    RETURN QUERY SELECT 'SUPPRESSED_STATE'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  -- The SOW permits reminders only while INVITED or AWAITING_CUSTOMER and only
  -- after an explicit due date. This also protects direct/manual WF05 calls.
  IF p_purpose = 'REMINDER' AND v_case.state NOT IN ('INVITED', 'AWAITING_CUSTOMER') THEN
    RETURN QUERY SELECT 'SUPPRESSED_STATE'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;
  IF p_purpose = 'REMINDER' AND (v_case.due_at IS NULL OR v_case.due_at > now()) THEN
    RETURN QUERY SELECT 'SUPPRESSED_NOT_DUE'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  SELECT count(*) INTO v_unknown_cnt
  FROM notifications
  WHERE case_id = p_case_id AND pending_step = p_pending_step AND delivery_state = 'DELIVERY_UNKNOWN';
  IF v_unknown_cnt > 0 THEN
    RETURN QUERY SELECT 'BLOCKED_DELIVERY_UNKNOWN'::TEXT, NULL::UUID, NULL::TEXT, 'DELIVERY_UNKNOWN'::TEXT;
    RETURN;
  END IF;

  IF p_purpose = 'INVITATION' THEN
    SELECT count(*) INTO v_inv_active_cnt
    FROM notifications
    WHERE case_id = p_case_id AND purpose = 'INVITATION'
      AND delivery_state IN ('CLAIMED', 'SENT', 'DELIVERED_VERIFIED', 'DELIVERY_UNKNOWN');
    IF v_inv_active_cnt > 0 THEN
      SELECT notification_id, delivery_state INTO v_notif
      FROM notifications
      WHERE case_id = p_case_id AND purpose = 'INVITATION'
      ORDER BY sequence DESC LIMIT 1;
      RETURN QUERY SELECT 'ALREADY_CLAIMED'::TEXT, v_notif.notification_id, v_case.contact_reference, v_notif.delivery_state;
      RETURN;
    END IF;
  END IF;

  IF p_purpose = 'REMINDER' THEN
    SELECT count(*) INTO v_sent_cnt
    FROM notifications
    WHERE case_id = p_case_id AND pending_step = p_pending_step AND purpose = 'REMINDER'
      AND delivery_state IN ('CLAIMED', 'SENT', 'DELIVERED_VERIFIED', 'DELIVERY_UNKNOWN');
    IF v_sent_cnt >= 3 OR p_sequence > 3 THEN
      RETURN QUERY SELECT 'SUPPRESSED_OVER_LIMIT'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT;
      RETURN;
    END IF;
  END IF;

  SELECT notification_id, delivery_state INTO v_notif
  FROM notifications
  WHERE notification_key = p_notification_key;
  IF FOUND THEN
    RETURN QUERY SELECT 'ALREADY_CLAIMED'::TEXT, v_notif.notification_id, v_case.contact_reference, v_notif.delivery_state;
    RETURN;
  END IF;

  INSERT INTO notifications (
    notification_key, case_id, purpose, pending_step, sequence, recipient_reference, template_id, delivery_state
  ) VALUES (
    p_notification_key, p_case_id, p_purpose, p_pending_step, p_sequence,
    v_case.contact_reference, p_template_id, 'CLAIMED'
  ) RETURNING notification_id INTO v_nid;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id, 'NOTIFICATION_CLAIMED', p_actor, v_case.revision, 'SUCCESS',
    jsonb_build_object('notification_key', p_notification_key, 'purpose', p_purpose, 'sequence', p_sequence)
  );

  RETURN QUERY SELECT 'CLAIMED'::TEXT, v_nid, v_case.contact_reference, 'CLAIMED'::TEXT;
END;
$$;
