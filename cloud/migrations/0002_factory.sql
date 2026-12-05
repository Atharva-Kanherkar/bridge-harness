-- Bridge Cloud Factory coordinator, migration 2.
--
-- The team control plane: run summaries and decision cards a desktop syncs
-- for an owner, so the people in it can answer, snooze and escalate cards
-- from one inbox. Kept in D1 rather than the owner's Durable Object because
-- answering joins memberships (roles, CODEOWNERS teams) and the cron sweeps
-- cards across every owner. Every row is keyed by owner_id, and every query
-- filters on it.

CREATE TABLE factory_runs (
  owner_id TEXT NOT NULL REFERENCES owners (id),
  id TEXT NOT NULL,
  -- The person whose desktop runs it; only they may sync it again.
  person_id TEXT NOT NULL,
  title TEXT NOT NULL,
  stage TEXT NOT NULL,
  overlay TEXT NOT NULL,
  spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, id)
);

CREATE TABLE factory_decisions (
  owner_id TEXT NOT NULL REFERENCES owners (id),
  id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT,
  task_title TEXT,
  repo_id TEXT,
  kind TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL CHECK (json_valid(options)),
  required_role TEXT,
  required_approvers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_approvers)),
  codeowners TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(codeowners)),
  snooze_until TEXT,
  snoozed_by TEXT,
  escalated_at TEXT,
  answer TEXT,
  answered_by TEXT,
  answered_at TEXT,
  -- 1 while an answer given here has not yet reached the run's desktop.
  undelivered INTEGER NOT NULL DEFAULT 0 CHECK (undelivered IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, id)
);

CREATE INDEX factory_decisions_open ON factory_decisions (owner_id, answered_at, created_at);
CREATE INDEX factory_decisions_snoozed ON factory_decisions (snooze_until) WHERE answered_at IS NULL;
CREATE INDEX factory_decisions_waiting ON factory_decisions (created_at) WHERE answered_at IS NULL AND escalated_at IS NULL;
