-- 006_allow_sent_mailbox_verification.sql
-- Permits staff operators to confirm real mailbox delivery (DELIVERED_VERIFIED) on SENT
-- notifications via onboarding_reconcile_notification, while keeping FAILED_PRE_SEND
-- restricted strictly to DELIVERY_UNKNOWN recovery.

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

  IF p_resolution = 'FAILED_PRE_SEND' THEN
    IF v_notif.delivery_state <> 'DELIVERY_UNKNOWN' THEN
      RETURN QUERY SELECT 'NOT_DELIVERY_UNKNOWN'::TEXT, p_notification_id, v_notif.delivery_state, NULL::UUID;
      RETURN;
    END IF;
  ELSE
    -- p_resolution = 'DELIVERED_VERIFIED'
    IF v_notif.delivery_state NOT IN ('SENT', 'DELIVERY_UNKNOWN') THEN
      RETURN QUERY SELECT 'INVALID_DELIVERY_STATE'::TEXT, p_notification_id, v_notif.delivery_state, NULL::UUID;
      RETURN;
    END IF;
    IF length(trim(coalesce(p_evidence_ref, ''))) = 0 THEN
      RETURN QUERY SELECT 'INVALID_RECEIPT_EVIDENCE'::TEXT, p_notification_id, v_notif.delivery_state, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  UPDATE notifications
  SET delivery_state = p_resolution,
      evidence_reference = coalesce(nullif(trim(p_evidence_ref), ''), evidence_reference),
      updated_at = now()
  WHERE notification_id = p_notification_id;

  INSERT INTO case_evidence (case_id, operation, actor, revision, result, details)
  VALUES (
    p_case_id,
    CASE WHEN v_notif.delivery_state = 'SENT' AND p_resolution = 'DELIVERED_VERIFIED'
         THEN 'DELIVERY_RECEIPT_VERIFIED'
         ELSE 'NOTIFICATION_RECONCILED'
    END,
    p_actor,
    v_case.revision,
    'SUCCESS',
    jsonb_strip_nulls(jsonb_build_object(
      'notification_id', p_notification_id,
      'previous_state', v_notif.delivery_state,
      'new_state', p_resolution,
      'evidence_ref', p_evidence_ref,
      'reason', p_reason
    ))
  )
  RETURNING record_id INTO v_rec_id;

  RETURN QUERY SELECT 'RECONCILED'::TEXT, p_notification_id, p_resolution, v_rec_id;
END;
$$;

GRANT EXECUTE ON FUNCTION onboarding_reconcile_notification TO onboarding_app;

INSERT INTO schema_migrations (version) VALUES ('006_allow_sent_mailbox_verification.sql') ON CONFLICT DO NOTHING;
