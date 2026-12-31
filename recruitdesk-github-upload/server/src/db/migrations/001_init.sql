-- RecruitDesk PostgreSQL Schema (v1)
-- Enforces non-negative wallet balances, dual webhook idempotency, and atomic export metering.

CREATE TABLE IF NOT EXISTS orgs (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'recruiter')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_org_members_user_id ON org_members(user_id);

CREATE TABLE IF NOT EXISTS wallets (
  org_id UUID PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  balance_paise BIGINT NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('topup', 'export_debit', 'refund', 'manual_adjustment')),
  delta_paise BIGINT NOT NULL,
  balance_after_paise BIGINT NOT NULL,
  ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_org_created ON wallet_ledger(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_events (
  id UUID PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  provider_payment_id TEXT,
  event_type TEXT NOT NULL,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  pack_id TEXT,
  amount_paise BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processed', 'ignored', 'failed')),
  raw_payload JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider_payment_id, event_type)
);

CREATE TABLE IF NOT EXISTS resume_runs (
  run_id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  resume_hash TEXT NOT NULL,
  jd_hash TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  index_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  jd_demands_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  patches_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  token_usage JSONB NOT NULL DEFAULT '{"steps":[]}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_resume_runs_cache
  ON resume_runs(org_id, resume_hash, jd_hash, pipeline_version);

CREATE TABLE IF NOT EXISTS export_ledger (
  export_id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  run_id UUID REFERENCES resume_runs(run_id) ON DELETE SET NULL,
  format TEXT NOT NULL CHECK (format IN ('pdf', 'docx', 'html', 'txt')),
  cost_paise INTEGER NOT NULL CHECK (cost_paise > 0),
  status TEXT NOT NULL CHECK (status IN ('committed', 'refunded')),
  content_sha256 TEXT,
  artifact_content_type TEXT,
  artifact_filename TEXT,
  artifact_bytes BYTEA,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_export_ledger_org_created ON export_ledger(org_id, created_at DESC);
