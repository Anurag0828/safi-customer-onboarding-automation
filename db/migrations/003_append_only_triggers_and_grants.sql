-- 003_append_only_triggers_and_grants.sql
-- Enforces append-only case_evidence, transactional state transitions, and least-privilege grants.

CREATE OR REPLACE FUNCTION prevent_case_evidence_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'case_evidence is append-only; insert a CORRECTION referencing earlier_record_id instead'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_case_evidence_append_only ON case_evidence;
CREATE TRIGGER trg_case_evidence_append_only
  BEFORE UPDATE OR DELETE ON case_evidence
  FOR EACH ROW
  EXECUTE FUNCTION prevent_case_evidence_mutation();

-- Transactional case intake (idempotent by idempotency_key)
CREATE OR REPLACE FUNCTION onboarding_create_case(
  p_case_id TEXT,
  p_idempotency_key TEXT,
  p_template_id TEXT,
  p_template_version TEXT,
  p_template_digest TEXT,
  p_contact_reference TEXT,
  p_business_name TEXT,
  p_authorized_contact_flag BOOLEAN,
  p_selected_needs JSONB,
  p_next_action TEXT,
  p_pending_step TEXT,
  p_created_by TEXT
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
  v_existing RECORD;
  v_default_checklist JSONB;
  v_rec_id UUID;
BEGIN
  IF p_authorized_contact_flag IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'authorized_contact_flag must be true' USING ERRCODE = '22023';
  END IF;

  SELECT case_id, revision, state INTO v_existing
  FROM cases
  WHERE idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN QUERY SELECT 'DUPLICATE_IDEMPOTENCY_KEY'::TEXT, v_existing.case_id, v_existing.revision, v_existing.state, NULL::UUID;
    RETURN;
  END IF;

  v_default_checklist := jsonb_build_object(
    'owner_funded_aws', jsonb_build_object('acknowledged', false, 'verified_by_staff', false, 'evidence_ref', null, 'updated_at', null),
    'billing_budget', jsonb_build_object('acknowledged', false, 'verified_by_staff', false, 'evidence_ref', null, 'updated_at', null),
    'delegated_iam', jsonb_build_object('acknowledged', false, 'verified_by_staff', false, 'evidence_ref', null, 'updated_at', null),
    'service_needs', jsonb_build_object('acknowledged', false, 'verified_by_staff', false, 'evidence_ref', null, 'updated_at', null),
    'next_technical_action', jsonb_build_object('defined', false, 'verified_by_staff', false, 'summary', null, 'updated_at', null)
  );

  INSERT INTO cases (
    case_id, idempotency_key, template_id, template_version, template_digest,
    contact_reference, business_name, authorized_contact_flag,
    selected_needs, checklist, state, revision, next_action, pending_step, created_by
  )
  VALUES (
    p_case_id, p_idempotency_key, p_template_id, p_template_version, p_template_digest,
    p_contact_reference, p_business_name, p_authorized_contact_flag,
    p_selected_needs, v_default_checklist, 'NEW', 1, p_next_action, p_pending_step, p_created_by
  );

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id,
    'CREATE_CASE',
    p_created_by,
    1,
    'SUCCESS',
    jsonb_build_object(
      'template_id', p_template_id,
      'template_version', p_template_version,
      'business_name', p_business_name,
      'selected_needs', p_selected_needs
    )
  )
  RETURNING record_id INTO v_rec_id;

  RETURN QUERY SELECT 'CREATED'::TEXT, p_case_id, 1, 'NEW'::TEXT, v_rec_id;
END;
$$;

-- Transactional state / checklist update with row locking, optimistic revision check, and handoff gate
CREATE OR REPLACE FUNCTION onboarding_update_case(
  p_case_id TEXT,
  p_expected_revision INTEGER,
  p_actor TEXT,
  p_target_state TEXT,
  p_next_action TEXT,
  p_pending_step TEXT,
  p_due_at TIMESTAMPTZ,
  p_opt_out_flag BOOLEAN,
  p_checklist_patch JSONB,
  p_is_correction BOOLEAN,
  p_earlier_record_id UUID,
  p_reason TEXT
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
  v_new_state TEXT;
  v_new_checklist JSONB;
  v_new_revision INTEGER;
  v_rec_id UUID;
  v_now TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_key TEXT;
  v_merged JSONB;
  v_susp_from TEXT;
BEGIN
  SELECT * INTO v_case FROM cases WHERE case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, p_case_id, NULL::INTEGER, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_case.revision <> p_expected_revision THEN
    INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
    VALUES (
      p_case_id, 'STALE_REVISION_REJECTED', p_actor, v_case.revision, 'REJECTED',
      jsonb_build_object('expected_revision', p_expected_revision, 'actual_revision', v_case.revision)
    ) RETURNING record_id INTO v_rec_id;
    RETURN QUERY SELECT 'STALE_REVISION'::TEXT, p_case_id, v_case.revision, v_case.state, v_rec_id;
    RETURN;
  END IF;

  IF v_case.state = 'CANCELLED' THEN
    RETURN QUERY SELECT 'TERMINAL_CANCELLED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF v_case.state = 'READY_FOR_TECHNICAL_HANDOFF' AND p_target_state IS NOT NULL AND p_target_state <> 'READY_FOR_TECHNICAL_HANDOFF' THEN
    RETURN QUERY SELECT 'TERMINAL_HANDOFF'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF v_case.state = 'SUSPENDED' AND p_target_state IS NOT NULL AND p_target_state NOT IN ('RESUME', 'CANCELLED', 'SUSPENDED') THEN
    RETURN QUERY SELECT 'SUSPENDED_BLOCKED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF p_is_correction IS TRUE AND p_earlier_record_id IS NULL THEN
    RAISE EXCEPTION 'earlier_record_id is required when is_correction is true' USING ERRCODE = '22023';
  END IF;

  v_new_checklist := v_case.checklist;
  IF p_checklist_patch IS NOT NULL THEN
    FOR v_key IN SELECT jsonb_object_keys(p_checklist_patch) LOOP
      v_merged := coalesce(v_new_checklist->v_key, '{}'::jsonb) || (p_checklist_patch->v_key) || jsonb_build_object('updated_at', v_now);
      v_new_checklist := jsonb_set(v_new_checklist, ARRAY[v_key], v_merged, true);
    END LOOP;
  END IF;

  v_susp_from := v_case.suspended_from_state;
  IF p_target_state IS NULL THEN
    v_new_state := v_case.state;
  ELSIF p_target_state = 'SUSPENDED' THEN
    IF v_case.state <> 'SUSPENDED' THEN
      v_susp_from := v_case.state;
    END IF;
    v_new_state := 'SUSPENDED';
  ELSIF p_target_state = 'RESUME' THEN
    IF v_case.state <> 'SUSPENDED' OR v_case.suspended_from_state IS NULL THEN
      RETURN QUERY SELECT 'NOT_SUSPENDED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
      RETURN;
    END IF;
    v_new_state := v_case.suspended_from_state;
    v_susp_from := NULL;
  ELSE
    v_new_state := p_target_state;
  END IF;

  IF v_new_state = 'READY_FOR_TECHNICAL_HANDOFF' THEN
    IF NOT (
      coalesce((v_new_checklist->'owner_funded_aws'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'owner_funded_aws'->>'verified_by_staff')::boolean, false) AND
      coalesce((v_new_checklist->'billing_budget'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'billing_budget'->>'verified_by_staff')::boolean, false) AND
      coalesce((v_new_checklist->'delegated_iam'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'delegated_iam'->>'verified_by_staff')::boolean, false) AND
      coalesce((v_new_checklist->'service_needs'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'service_needs'->>'verified_by_staff')::boolean, false) AND
      coalesce((v_new_checklist->'next_technical_action'->>'defined')::boolean, false) AND
      coalesce((v_new_checklist->'next_technical_action'->>'verified_by_staff')::boolean, false)
    ) THEN
      INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
      VALUES (
        p_case_id, 'PREMATURE_HANDOFF_REJECTED', p_actor, v_case.revision, 'REJECTED',
        jsonb_build_object('reason', 'Checklist acknowledgements and staff verifications incomplete')
      ) RETURNING record_id INTO v_rec_id;
      RETURN QUERY SELECT 'HANDOFF_GATES_INCOMPLETE'::TEXT, p_case_id, v_case.revision, v_case.state, v_rec_id;
      RETURN;
    END IF;
  END IF;

  v_new_revision := v_case.revision + 1;

  UPDATE cases
  SET
    state = v_new_state,
    suspended_from_state = v_susp_from,
    checklist = v_new_checklist,
    next_action = coalesce(p_next_action, next_action),
    pending_step = coalesce(p_pending_step, pending_step),
    due_at = CASE WHEN v_new_state IN ('SUSPENDED', 'CANCELLED', 'READY_FOR_TECHNICAL_HANDOFF') THEN NULL ELSE coalesce(p_due_at, due_at) END,
    opt_out_flag = coalesce(p_opt_out_flag, opt_out_flag),
    revision = v_new_revision,
    updated_at = now()
  WHERE case_id = p_case_id;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details, earlier_record_id)
  VALUES (
    p_case_id,
    CASE WHEN p_is_correction IS TRUE THEN 'CORRECTION'
         WHEN v_new_state = 'READY_FOR_TECHNICAL_HANDOFF' THEN 'READY_FOR_HANDOFF'
         WHEN p_target_state = 'SUSPENDED' THEN 'SUSPEND'
         WHEN p_target_state = 'RESUME' THEN 'RESUME'
         WHEN p_target_state = 'CANCELLED' THEN 'CANCEL'
         ELSE 'CHECKLIST_UPDATE'
    END,
    p_actor,
    v_new_revision,
    'SUCCESS',
    jsonb_build_object(
      'from_state', v_case.state,
      'to_state', v_new_state,
      'reason', p_reason,
      'checklist_patch', p_checklist_patch
    ),
    p_earlier_record_id
  )
  RETURNING record_id INTO v_rec_id;

  RETURN QUERY SELECT 'UPDATED'::TEXT, p_case_id, v_new_revision, v_new_state, v_rec_id;
END;
$$;

-- Transactional notification claim before external Listmonk call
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

  -- Block any automatic resend if prior attempt is DELIVERY_UNKNOWN
  SELECT count(*) INTO v_unknown_cnt
  FROM notifications
  WHERE case_id = p_case_id AND pending_step = p_pending_step AND delivery_state = 'DELIVERY_UNKNOWN';
  IF v_unknown_cnt > 0 THEN
    RETURN QUERY SELECT 'BLOCKED_DELIVERY_UNKNOWN'::TEXT, NULL::UUID, NULL::TEXT, 'DELIVERY_UNKNOWN'::TEXT;
    RETURN;
  END IF;

  -- Enforce reminder cap (max 3)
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
  )
  VALUES (
    p_notification_key, p_case_id, p_purpose, p_pending_step, p_sequence, v_case.contact_reference, p_template_id, 'CLAIMED'
  )
  RETURNING notification_id INTO v_nid;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id, 'NOTIFICATION_CLAIMED', p_actor, v_case.revision, 'SUCCESS',
    jsonb_build_object('notification_key', p_notification_key, 'purpose', p_purpose, 'sequence', p_sequence)
  );

  RETURN QUERY SELECT 'CLAIMED'::TEXT, v_nid, v_case.contact_reference, 'CLAIMED'::TEXT;
END;
$$;

-- Least-privilege grants
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO onboarding_app;
GRANT SELECT, INSERT, UPDATE ON cases, notifications TO onboarding_app;
GRANT SELECT, INSERT ON case_evidence TO onboarding_app;
REVOKE UPDATE, DELETE ON case_evidence FROM onboarding_app;
GRANT SELECT ON schema_migrations TO onboarding_app;
GRANT EXECUTE ON FUNCTION onboarding_create_case, onboarding_update_case, onboarding_claim_notification TO onboarding_app;
