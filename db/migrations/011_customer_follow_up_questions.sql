BEGIN;

-- The portal preview and the dispatch workflow use the same approved wording.
CREATE FUNCTION onboarding_customer_questions()
RETURNS TABLE(question_order integer, item_key text, question text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    (1, 'owner_funded_aws', 'Will your business own and pay for its AWS account?'),
    (2, 'billing_budget', 'Will your team manage AWS billing and budget alerts?'),
    (3, 'delegated_iam', 'If SAFI needs access, can your team grant the agreed AWS permissions through delegated IAM?'),
    (4, 'service_needs', 'Which services would you like SAFI to help you with?');
$$;

CREATE FUNCTION onboarding_missing_customer_questions(p_checklist jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(q.question ORDER BY q.question_order), '[]'::jsonb)
  FROM onboarding_customer_questions() AS q
  WHERE (p_checklist->q.item_key->'acknowledged') IS DISTINCT FROM 'true'::jsonb
    OR COALESCE(p_checklist->q.item_key->>'evidence_ref', '') !~ '[^[:space:]]';
$$;

CREATE FUNCTION onboarding_claim_customer_reminder(
  p_key text, p_case text, p_step text, p_seq integer, p_template integer,
  p_actor text, p_cooldown integer, p_limit integer, p_replay boolean
)
RETURNS TABLE(
  out_status text, out_notification_id uuid, out_recipient text, out_existing_state text,
  out_questions jsonb, out_revision integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c cases%ROWTYPE;
  questions jsonb;
BEGIN
  SELECT * INTO c FROM cases WHERE case_id = p_case FOR UPDATE;
  questions := onboarding_missing_customer_questions(c.checklist);

  IF NOT p_replay AND c.state = 'AWAITING_CUSTOMER' AND c.pending_step = p_step
     AND jsonb_array_length(questions) = 0 THEN
    RETURN QUERY SELECT 'SUPPRESSED_NO_MISSING_DETAILS'::text, NULL::uuid, NULL::text, NULL::text,
                        questions, c.revision;
    RETURN;
  END IF;

  RETURN QUERY
    SELECT n.out_status, n.out_notification_id, n.out_recipient, n.out_existing_state,
           questions, c.revision
    FROM onboarding_claim_notification(p_key, p_case, 'REMINDER', p_step,
                                       p_seq, p_template, p_actor, p_cooldown, p_limit, p_replay) AS n;
END;
$$;

REVOKE ALL ON FUNCTION onboarding_customer_questions() FROM PUBLIC;
REVOKE ALL ON FUNCTION onboarding_missing_customer_questions(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION onboarding_claim_customer_reminder(text,text,text,integer,integer,text,integer,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onboarding_customer_questions() TO onboarding_app;
GRANT EXECUTE ON FUNCTION onboarding_missing_customer_questions(jsonb) TO onboarding_app;
GRANT EXECUTE ON FUNCTION onboarding_claim_customer_reminder(text,text,text,integer,integer,text,integer,integer,boolean) TO onboarding_app;

COMMIT;
