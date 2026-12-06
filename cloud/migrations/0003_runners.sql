-- Bridge Cloud Factory runners, migration 3.
--
-- Self-hosted runners an organization runs in its own network (a VPC, a
-- microVM host). Like Buildkite agents and GitHub Actions self-hosted
-- runners, a runner only ever calls out: it registers once with a token an
-- org admin minted, then polls for jobs, holds each under a lease it renews,
-- and reports the result. Every row is keyed by org_id, and every query
-- filters on it. Tokens and runner secrets are stored as SHA-256 hashes.

CREATE TABLE factory_runner_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- Single use: set once, with the runner it registered.
  used_at TEXT,
  runner_id TEXT
);

CREATE TABLE factory_runners (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  name TEXT NOT NULL,
  labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels)),
  -- Sandbox providers it offers: container, vpcRunner, cloudMicrovm.
  providers TEXT NOT NULL CHECK (json_valid(providers)),
  -- Where its harnesses' model credentials come from: api_key, cloud_provider, subscription.
  credential_sources TEXT NOT NULL CHECK (json_valid(credential_sources)),
  secret_hash TEXT NOT NULL UNIQUE,
  registered_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX factory_runners_org ON factory_runners (org_id, registered_at);

CREATE TABLE factory_jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  -- The person whose desktop queued it.
  person_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  sandbox TEXT NOT NULL CHECK (sandbox IN ('container', 'vpcRunner', 'cloudMicrovm')),
  labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels)),
  spec TEXT NOT NULL CHECK (json_valid(spec)),
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'completed', 'failed')),
  runner_id TEXT,
  -- Bumped on every claim; renew and complete must carry the current one.
  lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_expires_at TEXT,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  sandbox_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (owner_id, task_id, attempt)
);

CREATE INDEX factory_jobs_queue ON factory_jobs (org_id, state, created_at);
CREATE INDEX factory_jobs_leases ON factory_jobs (lease_expires_at) WHERE state = 'leased';
CREATE INDEX factory_jobs_runner ON factory_jobs (runner_id) WHERE state = 'leased';
