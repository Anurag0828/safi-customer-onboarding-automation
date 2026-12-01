-- 004_app_settings.sql
-- Stores non-secret runtime configuration mappings (such as Listmonk transactional template IDs).

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT ON app_settings TO onboarding_app;
