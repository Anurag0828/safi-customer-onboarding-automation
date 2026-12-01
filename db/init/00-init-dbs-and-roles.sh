#!/usr/bin/env bash
set -euo pipefail

# Idempotent initialization of separate PostgreSQL roles and databases
# for n8n, Listmonk, and onboarding (SOW 038 v1.1 Section 4).

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres \
  -v admin_user="${POSTGRES_USER:-postgres}" \
  -v onboarding_db="${ONBOARDING_DB:-onboarding}" \
  -v onboarding_user="${ONBOARDING_DB_USER:-onboarding_app}" \
  -v onboarding_pass="${ONBOARDING_DB_PASSWORD}" \
  -v n8n_db="${N8N_DB:-n8n}" \
  -v n8n_user="${N8N_DB_USER:-n8n_role}" \
  -v n8n_pass="${N8N_DB_PASSWORD}" \
  -v listmonk_db="${LISTMONK_DB:-listmonk}" \
  -v listmonk_user="${LISTMONK_DB_USER:-listmonk_role}" \
  -v listmonk_pass="${LISTMONK_DB_PASSWORD}" <<'EOSQL'
SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'onboarding_user', :'onboarding_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'onboarding_user')\gexec

SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'onboarding_user', :'onboarding_pass')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'onboarding_user')\gexec

SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'n8n_user', :'n8n_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'n8n_user')\gexec

SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'n8n_user', :'n8n_pass')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'n8n_user')\gexec

SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'listmonk_user', :'listmonk_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'listmonk_user')\gexec

SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'listmonk_user', :'listmonk_pass')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'listmonk_user')\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'onboarding_db', :'admin_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'onboarding_db')\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'n8n_db', :'n8n_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'n8n_db')\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'listmonk_db', :'listmonk_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'listmonk_db')\gexec
EOSQL
