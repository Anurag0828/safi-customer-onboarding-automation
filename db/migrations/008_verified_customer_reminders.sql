BEGIN;

-- Serialize the final eligibility check with case updates and other workers.
ALTER FUNCTION onboarding_claim_notification(text,text,text,text,integer,integer,text)
  RENAME TO onboarding_claim_notification_v7;
REVOKE ALL ON FUNCTION onboarding_claim_notification_v7(text,text,text,text,integer,integer,text)
  FROM PUBLIC, onboarding_app;

CREATE FUNCTION onboarding_claim_notification(
  p_key text, p_case text, p_purpose text, p_step text, p_seq integer,
  p_template integer, p_actor text, p_cooldown integer DEFAULT 86400,
  p_limit integer DEFAULT 3, p_replay boolean DEFAULT false
) RETURNS TABLE(out_status text, out_notification_id uuid, out_recipient text, out_existing_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c cases%ROWTYPE;
  prior notifications%ROWTYPE;
  blocked text;
  active_count integer;
  in_flight boolean;
  last_send timestamptz;
BEGIN
  IF p_purpose = 'REMINDER' THEN
    SELECT * INTO c FROM cases WHERE case_id = p_case FOR UPDATE;
    SELECT * INTO prior FROM notifications WHERE notification_key = p_key
      AND case_id = p_case AND purpose = 'REMINDER' AND pending_step = p_step;
    IF FOUND THEN
      RETURN QUERY SELECT 'ALREADY_CLAIMED'::text, prior.notification_id, NULL::text, prior.delivery_state;
      RETURN;
    END IF;
    SELECT count(*), bool_or(delivery_state IN ('CLAIMED','DELIVERY_UNKNOWN')), max(updated_at)
      INTO active_count, in_flight, last_send FROM notifications
      WHERE case_id = p_case AND purpose = 'REMINDER' AND pending_step = p_step
        AND delivery_state IN ('CLAIMED','DELIVERY_UNKNOWN','SENT','DELIVERED_VERIFIED');
    blocked := CASE
      WHEN p_replay THEN 'UNKNOWN_REPLAY_KEY'
      WHEN c.case_id IS NULL THEN 'CASE_NOT_FOUND'
      WHEN c.state <> 'AWAITING_CUSTOMER' OR c.pending_step IS DISTINCT FROM p_step THEN 'SUPPRESSED_STATE'
      WHEN c.opt_out_flag OR NOT c.authorized_contact_flag THEN 'SUPPRESSED_OPT_OUT'
      WHEN NOT EXISTS (SELECT FROM notifications WHERE case_id = p_case AND purpose = 'INVITATION'
        AND delivery_state = 'DELIVERED_VERIFIED' AND nullif(trim(evidence_reference),'') IS NOT NULL)
        THEN 'INVITATION_RECEIPT_REQUIRED'
      WHEN active_count >= least(3, p_limit) THEN 'SUPPRESSED_OVER_LIMIT'
      WHEN in_flight THEN 'BLOCKED_PENDING_DELIVERY'
      WHEN c.due_at IS NULL OR c.due_at > clock_timestamp() THEN 'SUPPRESSED_NOT_DUE'
      WHEN last_send + make_interval(secs => greatest(p_cooldown,1)) > clock_timestamp() THEN 'SUPPRESSED_COOLDOWN'
      WHEN p_seq <> active_count + 1 OR p_key IS DISTINCT FROM concat(p_case, ':', p_step, ':REMINDER:', p_seq)
        THEN 'INVALID_REMINDER_KEY'
    END;
    IF blocked IS NOT NULL THEN
      RETURN QUERY SELECT blocked, NULL::uuid, NULL::text, NULL::text;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM onboarding_claim_notification_v7(p_key,p_case,p_purpose,p_step,p_seq,p_template,p_actor);
END;
$$;
REVOKE ALL ON FUNCTION onboarding_claim_notification(text,text,text,text,integer,integer,text,integer,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onboarding_claim_notification(text,text,text,text,integer,integer,text,integer,integer,boolean) TO onboarding_app;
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
  IF NEW.state = 'SUSPENDED' AND OLD.state = 'AWAITING_CUSTOMER' THEN
    -- State is the dispatch gate. Keep the due time so a resumed case retains its schedule.
    NEW.due_at := OLD.due_at;
  ELSIF NEW.state IN ('IN_PROGRESS', 'AWAITING_SAFI') AND NEW.state <> OLD.state THEN
    NEW.due_at := NULL;
  END IF;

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
      OR NEW.next_action IS DISTINCT FROM OLD.next_action
      OR (NEW.state = 'AWAITING_CUSTOMER' AND NEW.due_at > now() AND NEW.due_at IS DISTINCT FROM OLD.due_at);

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

COMMIT;
