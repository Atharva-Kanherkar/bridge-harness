-- Team Dashboard 18: ingest keys for OpenTelemetry from CI and machines
-- without Bridge.
--
-- An org owner or admin creates a key; its token `bik1.<id>.<secret>` is shown
-- once and only the SHA-256 of the secret is kept. `identity`, when set, puts
-- every event the key sends on one service row (`svc:<id>`) instead of a
-- person. `repo` is the repository an event names when it names none.
-- `claude_billing` is how the people behind the key pay for Claude Code,
-- which its telemetry does not say: `subscription` (a Claude plan), `api_key`
-- or `unknown`. `accepted_events` and `unmatched_events` count what the key's
-- requests stored and what they could not attribute to anyone.
CREATE TABLE ingest_keys (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id),
  label TEXT NOT NULL,
  identity TEXT,
  repo TEXT,
  claude_billing TEXT NOT NULL DEFAULT 'unknown' CHECK (claude_billing IN ('subscription', 'api_key', 'unknown')),
  secret_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  revoked_by TEXT,
  accepted_events INTEGER NOT NULL DEFAULT 0,
  unmatched_events INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX ingest_keys_org ON ingest_keys (org_id, created_at);
