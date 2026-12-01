-- 002_create_notifications.sql
-- Transactional notification claiming and delivery state tracking.

CREATE TABLE IF NOT EXISTS notifications (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_key TEXT UNIQUE NOT NULL,
  case_id TEXT NOT NULL REFERENCES cases(case_id) ON DELETE RESTRICT,
  purpose TEXT NOT NULL CHECK (purpose IN ('INVITATION', 'REMINDER', 'HANDOFF_NOTICE')),
  pending_step TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  recipient_reference TEXT NOT NULL,
  template_id INTEGER NOT NULL,
  delivery_state TEXT NOT NULL CHECK (
    delivery_state IN (
      'CLAIMED',
      'SENT',
      'DELIVERED_VERIFIED',
      'DELIVERY_UNKNOWN',
      'FAILED_PRE_SEND',
      'SUPPRESSED'
    )
  ),
  provider_response JSONB NULL,
  evidence_reference TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_case_step
  ON notifications(case_id, pending_step, purpose, created_at);
