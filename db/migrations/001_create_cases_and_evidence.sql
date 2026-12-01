-- 001_create_cases_and_evidence.sql
-- Idempotent core schema for onboarding cases and append-only evidence.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cases (
  case_id TEXT PRIMARY KEY CHECK (case_id ~ '^local-case-[a-zA-Z0-9-]+$'),
  idempotency_key TEXT UNIQUE NOT NULL,
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  template_digest TEXT NOT NULL,
  contact_reference TEXT NOT NULL,
  business_name TEXT NOT NULL,
  authorized_contact_flag BOOLEAN NOT NULL CHECK (authorized_contact_flag = true),
  opt_out_flag BOOLEAN NOT NULL DEFAULT false,
  selected_needs JSONB NOT NULL,
  checklist JSONB NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN (
      'NEW',
      'INVITED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER',
      'AWAITING_SAFI',
      'READY_FOR_TECHNICAL_HANDOFF',
      'SUSPENDED',
      'CANCELLED'
    )
  ),
  suspended_from_state TEXT NULL CHECK (
    suspended_from_state IS NULL OR suspended_from_state IN (
      'NEW',
      'INVITED',
      'IN_PROGRESS',
      'AWAITING_CUSTOMER',
      'AWAITING_SAFI'
    )
  ),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  next_action TEXT NOT NULL,
  pending_step TEXT NOT NULL,
  due_at TIMESTAMPTZ NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS case_evidence (
  record_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id TEXT NOT NULL REFERENCES cases(case_id) ON DELETE RESTRICT,
  operation TEXT NOT NULL,
  actor TEXT NOT NULL,
  revision INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('SUCCESS', 'REJECTED', 'DELIVERY_UNKNOWN', 'FAILED_SAFE', 'SUPPRESSED')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  earlier_record_id UUID NULL REFERENCES case_evidence(record_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cases_state_due ON cases(state, due_at);
CREATE INDEX IF NOT EXISTS idx_evidence_case_id ON case_evidence(case_id, created_at);
