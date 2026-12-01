-- 005_state_machine_and_hardening.sql
-- Enforces strict lifecycle state transitions, update idempotency, transactional receipt verification,
-- retry/reconciliation after failed sends, PII-free append-only evidence, and strict stored-proc-only grants.

CREATE TABLE IF NOT EXISTS case_update_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(case_id) ON DELETE RESTRICT,
  out_status TEXT NOT NULL,
  out_revision INTEGER NOT NULL,
  out_state TEXT NOT NULL,
  out_record_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Remove any legacy plaintext TX token from app_settings
DELETE FROM app_settings WHERE key = 'listmonk_tx_api_token';

-- 1. Update onboarding_create_case so PII (business_name) is NOT written into immutable case_evidence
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
      'selected_needs', p_selected_needs
    )
  )
  RETURNING record_id INTO v_rec_id;

  RETURN QUERY SELECT 'CREATED'::TEXT, p_case_id, 1, 'NEW'::TEXT, v_rec_id;
END;
$$;

-- 2. Replace onboarding_update_case with strict state machine, update idempotency,
--    post-handoff immutability, non-empty evidence_ref gate, and transactional receipt verification.
DROP FUNCTION IF EXISTS onboarding_update_case(TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN, JSONB, BOOLEAN, UUID, TEXT);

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
  p_reason TEXT,
  p_idempotency_key TEXT DEFAULT NULL,
  p_receipt_notification_id UUID DEFAULT NULL,
  p_receipt_evidence_ref TEXT DEFAULT NULL,
  p_allow_invited_transition BOOLEAN DEFAULT false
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
  v_idem RECORD;
  v_notif RECORD;
  v_new_state TEXT;
  v_new_checklist JSONB;
  v_new_revision INTEGER;
  v_rec_id UUID;
  v_now TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_key TEXT;
  v_merged JSONB;
  v_susp_from TEXT;
  v_invited_notif_cnt INTEGER;
  v_allowed BOOLEAN := false;
BEGIN
  SELECT * INTO v_case FROM cases WHERE case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, p_case_id, NULL::INTEGER, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Idempotent replay for identical update requests
  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    SELECT * INTO v_idem
    FROM case_update_idempotency
    WHERE idempotency_key = p_idempotency_key AND case_id = p_case_id;
    IF FOUND THEN
      RETURN QUERY SELECT v_idem.out_status, v_idem.case_id, v_idem.out_revision, v_idem.out_state, v_idem.out_record_id;
      RETURN;
    END IF;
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

  -- Terminal state guards (including blocking null-target field mutations on READY_FOR_TECHNICAL_HANDOFF)
  IF v_case.state = 'CANCELLED' THEN
    RETURN QUERY SELECT 'TERMINAL_CANCELLED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF v_case.state = 'READY_FOR_TECHNICAL_HANDOFF' THEN
    RETURN QUERY SELECT 'TERMINAL_HANDOFF'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF v_case.state = 'SUSPENDED' AND (p_target_state IS NULL OR p_target_state NOT IN ('RESUME', 'CANCELLED')) THEN
    RETURN QUERY SELECT 'SUSPENDED_BLOCKED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
    RETURN;
  END IF;

  IF p_is_correction IS TRUE AND p_earlier_record_id IS NULL THEN
    RAISE EXCEPTION 'earlier_record_id is required when is_correction is true' USING ERRCODE = '22023';
  END IF;

  v_susp_from := v_case.suspended_from_state;
  IF p_target_state IS NULL OR p_target_state = v_case.state THEN
    v_new_state := v_case.state;
    v_allowed := true;
  ELSIF p_target_state = 'SUSPENDED' THEN
    IF v_case.state IN ('NEW', 'INVITED', 'IN_PROGRESS', 'AWAITING_CUSTOMER', 'AWAITING_SAFI') THEN
      v_susp_from := v_case.state;
      v_new_state := 'SUSPENDED';
      v_allowed := true;
    END IF;
  ELSIF p_target_state = 'RESUME' THEN
    IF v_case.state <> 'SUSPENDED' OR v_case.suspended_from_state IS NULL THEN
      RETURN QUERY SELECT 'NOT_SUSPENDED'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
      RETURN;
    END IF;
    v_new_state := v_case.suspended_from_state;
    v_susp_from := NULL;
    v_allowed := true;
  ELSIF p_target_state = 'CANCELLED' THEN
    v_new_state := 'CANCELLED';
    v_allowed := true;
  ELSE
    v_new_state := p_target_state;
    CASE v_case.state
      WHEN 'NEW' THEN
        IF v_new_state = 'INVITED' AND p_allow_invited_transition IS TRUE THEN
          SELECT count(*) INTO v_invited_notif_cnt
          FROM notifications
          WHERE case_id = p_case_id AND purpose = 'INVITATION' AND delivery_state IN ('SENT', 'DELIVERED_VERIFIED');
          v_allowed := (v_invited_notif_cnt > 0);
        END IF;
      WHEN 'INVITED' THEN
        v_allowed := v_new_state IN ('IN_PROGRESS', 'AWAITING_CUSTOMER', 'AWAITING_SAFI');
      WHEN 'IN_PROGRESS' THEN
        v_allowed := v_new_state IN ('AWAITING_CUSTOMER', 'AWAITING_SAFI', 'READY_FOR_TECHNICAL_HANDOFF');
      WHEN 'AWAITING_CUSTOMER' THEN
        v_allowed := v_new_state IN ('IN_PROGRESS', 'AWAITING_SAFI');
      WHEN 'AWAITING_SAFI' THEN
        v_allowed := v_new_state IN ('IN_PROGRESS', 'AWAITING_CUSTOMER', 'READY_FOR_TECHNICAL_HANDOFF');
      ELSE
        v_allowed := false;
    END CASE;
  END IF;

  IF NOT v_allowed THEN
    INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
    VALUES (
      p_case_id, 'TRANSITION_REJECTED', p_actor, v_case.revision, 'REJECTED',
      jsonb_build_object('from_state', v_case.state, 'attempted_state', p_target_state)
    ) RETURNING record_id INTO v_rec_id;
    RETURN QUERY SELECT 'INVALID_TRANSITION'::TEXT, p_case_id, v_case.revision, v_case.state, v_rec_id;
    RETURN;
  END IF;

  v_new_checklist := v_case.checklist;
  IF p_checklist_patch IS NOT NULL THEN
    FOR v_key IN SELECT jsonb_object_keys(p_checklist_patch) LOOP
      v_merged := coalesce(v_new_checklist->v_key, '{}'::jsonb) || (p_checklist_patch->v_key) || jsonb_build_object('updated_at', v_now);
      v_new_checklist := jsonb_set(v_new_checklist, ARRAY[v_key], v_merged, true);
    END LOOP;
  END IF;

  -- Enforce all 5 checklist gates AND non-empty evidence_ref / summary before handoff
  IF v_new_state = 'READY_FOR_TECHNICAL_HANDOFF' THEN
    IF NOT (
      coalesce((v_new_checklist->'owner_funded_aws'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'owner_funded_aws'->>'verified_by_staff')::boolean, false) AND
      length(trim(coalesce(v_new_checklist->'owner_funded_aws'->>'evidence_ref', ''))) > 0 AND
      coalesce((v_new_checklist->'billing_budget'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'billing_budget'->>'verified_by_staff')::boolean, false) AND
      length(trim(coalesce(v_new_checklist->'billing_budget'->>'evidence_ref', ''))) > 0 AND
      coalesce((v_new_checklist->'delegated_iam'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'delegated_iam'->>'verified_by_staff')::boolean, false) AND
      length(trim(coalesce(v_new_checklist->'delegated_iam'->>'evidence_ref', ''))) > 0 AND
      coalesce((v_new_checklist->'service_needs'->>'acknowledged')::boolean, false) AND
      coalesce((v_new_checklist->'service_needs'->>'verified_by_staff')::boolean, false) AND
      length(trim(coalesce(v_new_checklist->'service_needs'->>'evidence_ref', ''))) > 0 AND
      coalesce((v_new_checklist->'next_technical_action'->>'defined')::boolean, false) AND
      coalesce((v_new_checklist->'next_technical_action'->>'verified_by_staff')::boolean, false) AND
      length(trim(coalesce(v_new_checklist->'next_technical_action'->>'summary', ''))) > 0
    ) THEN
      INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
      VALUES (
        p_case_id, 'PREMATURE_HANDOFF_REJECTED', p_actor, v_case.revision, 'REJECTED',
        jsonb_build_object('reason', 'Checklist acknowledgements, staff verifications, and non-empty evidence_ref/summary incomplete')
      ) RETURNING record_id INTO v_rec_id;
      RETURN QUERY SELECT 'HANDOFF_GATES_INCOMPLETE'::TEXT, p_case_id, v_case.revision, v_case.state, v_rec_id;
      RETURN;
    END IF;
  END IF;

  -- Verify receipt notification ONLY inside the transaction AFTER revision & transition guards pass
  IF p_receipt_notification_id IS NOT NULL THEN
    IF length(trim(coalesce(p_receipt_evidence_ref, ''))) = 0 THEN
      RETURN QUERY SELECT 'INVALID_RECEIPT_EVIDENCE'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
      RETURN;
    END IF;
    SELECT * INTO v_notif FROM notifications WHERE notification_id = p_receipt_notification_id AND case_id = p_case_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'RECEIPT_NOTIFICATION_NOT_FOUND'::TEXT, p_case_id, v_case.revision, v_case.state, NULL::UUID;
      RETURN;
    END IF;
    UPDATE notifications
    SET delivery_state = 'DELIVERED_VERIFIED',
        evidence_reference = p_receipt_evidence_ref,
        updated_at = now()
    WHERE notification_id = p_receipt_notification_id;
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
         WHEN p_receipt_notification_id IS NOT NULL THEN 'RECEIPT_AND_CHECKLIST_UPDATE'
         ELSE 'CHECKLIST_UPDATE'
    END,
    p_actor,
    v_new_revision,
    'SUCCESS',
    jsonb_strip_nulls(jsonb_build_object(
      'from_state', v_case.state,
      'to_state', v_new_state,
      'reason', p_reason,
      'checklist_patch', p_checklist_patch,
      'receipt_notification_id', p_receipt_notification_id,
      'receipt_evidence_ref', p_receipt_evidence_ref
    )),
    p_earlier_record_id
  )
  RETURNING record_id INTO v_rec_id;

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    INSERT INTO case_update_idempotency (idempotency_key, case_id, out_status, out_revision, out_state, out_record_id)
    VALUES (p_idempotency_key, p_case_id, 'UPDATED', v_new_revision, v_new_state, v_rec_id)
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN QUERY SELECT 'UPDATED'::TEXT, p_case_id, v_new_revision, v_new_state, v_rec_id;
END;
$$;

-- 3. Update onboarding_claim_notification: prevent duplicate active/pending invitations while permitting retry after FAILED_PRE_SEND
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

  -- Block any automatic resend if prior attempt is DELIVERY_UNKNOWN
  SELECT count(*) INTO v_unknown_cnt
  FROM notifications
  WHERE case_id = p_case_id AND pending_step = p_pending_step AND delivery_state = 'DELIVERY_UNKNOWN';
  IF v_unknown_cnt > 0 THEN
    RETURN QUERY SELECT 'BLOCKED_DELIVERY_UNKNOWN'::TEXT, NULL::UUID, NULL::TEXT, 'DELIVERY_UNKNOWN'::TEXT;
    RETURN;
  END IF;

  -- For invitations, block if an active/sent invitation already exists; allow next sequence only if prior failed pre-send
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

-- 4. SECURITY DEFINER procedure to record notification dispatch outcome (SENT / FAILED_PRE_SEND / DELIVERY_UNKNOWN)
CREATE OR REPLACE FUNCTION onboarding_record_notification_outcome(
  p_notification_id UUID,
  p_case_id TEXT,
  p_delivery_state TEXT,
  p_provider_response JSONB,
  p_actor TEXT,
  p_revision INTEGER,
  p_next_due_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
  record_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_notif RECORD;
  v_op TEXT;
  v_res TEXT;
  v_rec_id UUID;
BEGIN
  IF p_delivery_state NOT IN ('SENT', 'FAILED_PRE_SEND', 'DELIVERY_UNKNOWN') THEN
    RAISE EXCEPTION 'Invalid delivery_state transition: %', p_delivery_state USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_notif FROM notifications WHERE notification_id = p_notification_id AND case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Notification % not found for case %', p_notification_id, p_case_id USING ERRCODE = 'P0002';
  END IF;

  UPDATE notifications
  SET delivery_state = p_delivery_state,
      provider_response = p_provider_response,
      updated_at = now()
  WHERE notification_id = p_notification_id;

  IF p_delivery_state = 'SENT' AND p_next_due_at IS NOT NULL THEN
    UPDATE cases
    SET due_at = p_next_due_at,
        updated_at = now()
    WHERE case_id = p_case_id;
  END IF;

  IF p_delivery_state = 'DELIVERY_UNKNOWN' THEN
    v_op := 'DELIVERY_UNKNOWN_FLAGGED';
    v_res := 'DELIVERY_UNKNOWN';
  ELSIF p_delivery_state = 'SENT' THEN
    v_op := CASE WHEN v_notif.purpose = 'INVITATION' THEN 'INVITATION_SENT' ELSE 'REMINDER_SENT' END;
    v_res := 'SUCCESS';
  ELSE
    v_op := CASE WHEN v_notif.purpose = 'INVITATION' THEN 'INVITATION_PRE_SEND_FAILED' ELSE 'REMINDER_PRE_SEND_FAILED' END;
    v_res := 'FAILED_SAFE';
  END IF;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id, v_op, p_actor, p_revision, v_res,
    jsonb_build_object('notification_id', p_notification_id, 'purpose', v_notif.purpose, 'sequence', v_notif.sequence, 'provider', p_provider_response)
  )
  RETURNING case_evidence.record_id INTO v_rec_id;

  RETURN QUERY SELECT v_rec_id;
END;
$$;

-- 5. SECURITY DEFINER procedure to append restricted non-state-mutating audit records (AI guidance / allowlist rejection)
CREATE OR REPLACE FUNCTION onboarding_append_evidence(
  p_case_id TEXT,
  p_operation TEXT,
  p_actor TEXT,
  p_revision INTEGER,
  p_result TEXT,
  p_details JSONB
)
RETURNS TABLE (
  record_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rec_id UUID;
BEGIN
  IF p_operation NOT IN ('AI_GUIDANCE', 'RECIPIENT_REJECTED') THEN
    RAISE EXCEPTION 'Disallowed direct audit operation: %', p_operation USING ERRCODE = '42501';
  END IF;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (p_case_id, p_operation, p_actor, p_revision, p_result, coalesce(p_details, '{}'::jsonb))
  RETURNING case_evidence.record_id INTO v_rec_id;

  RETURN QUERY SELECT v_rec_id;
END;
$$;

-- 6. SECURITY DEFINER procedure for staff reconciliation of DELIVERY_UNKNOWN notifications
CREATE OR REPLACE FUNCTION onboarding_reconcile_notification(
  p_notification_id UUID,
  p_case_id TEXT,
  p_resolution TEXT,
  p_evidence_ref TEXT,
  p_actor TEXT,
  p_reason TEXT
)
RETURNS TABLE (
  out_status TEXT,
  out_notification_id UUID,
  out_delivery_state TEXT,
  out_record_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_case RECORD;
  v_notif RECORD;
  v_rec_id UUID;
BEGIN
  IF p_resolution NOT IN ('DELIVERED_VERIFIED', 'FAILED_PRE_SEND') THEN
    RETURN QUERY SELECT 'INVALID_RESOLUTION'::TEXT, p_notification_id, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  SELECT * INTO v_case FROM cases WHERE case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'CASE_NOT_FOUND'::TEXT, p_notification_id, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  SELECT * INTO v_notif FROM notifications WHERE notification_id = p_notification_id AND case_id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOTIFICATION_NOT_FOUND'::TEXT, p_notification_id, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_notif.delivery_state <> 'DELIVERY_UNKNOWN' THEN
    RETURN QUERY SELECT 'NOT_DELIVERY_UNKNOWN'::TEXT, p_notification_id, v_notif.delivery_state, NULL::UUID;
    RETURN;
  END IF;

  UPDATE notifications
  SET delivery_state = p_resolution,
      evidence_reference = coalesce(nullif(trim(p_evidence_ref), ''), evidence_reference),
      updated_at = now()
  WHERE notification_id = p_notification_id;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id,
    'NOTIFICATION_RECONCILED',
    p_actor,
    v_case.revision,
    'SUCCESS',
    jsonb_strip_nulls(jsonb_build_object(
      'notification_id', p_notification_id,
      'previous_state', 'DELIVERY_UNKNOWN',
      'new_state', p_resolution,
      'evidence_ref', p_evidence_ref,
      'reason', p_reason
    ))
  )
  RETURNING record_id INTO v_rec_id;

  RETURN QUERY SELECT 'RECONCILED'::TEXT, p_notification_id, p_resolution, v_rec_id;
END;
$$;

-- 7. Strict least-privilege: revoke ALL direct INSERT/UPDATE/DELETE from onboarding_app;
--    all writes must go through audited SECURITY DEFINER stored procedures.
REVOKE INSERT, UPDATE, DELETE ON cases, notifications, case_evidence, case_update_idempotency FROM onboarding_app;
GRANT SELECT ON cases, notifications, case_evidence, case_update_idempotency, app_settings, schema_migrations TO onboarding_app;
GRANT EXECUTE ON FUNCTION
  onboarding_create_case,
  onboarding_update_case,
  onboarding_claim_notification,
  onboarding_record_notification_outcome,
  onboarding_append_evidence,
  onboarding_reconcile_notification
TO onboarding_app;

INSERT INTO schema_migrations (version) VALUES ('005_state_machine_and_hardening.sql') ON CONFLICT DO NOTHING;
