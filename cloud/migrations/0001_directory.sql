-- Bridge Cloud directory, migration 1.
--
-- Every column the tenancy model needs ships here, including the ones only
-- organization mode uses, so organizations and teams never need a migration.
-- Data is owned by an owner (a person, a team or an organization), never by
-- a person directly. Records live in one Durable Object per owner, not here.
-- Timestamps are ISO-8601 UTC strings from Date.prototype.toISOString().

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workos_organization_id TEXT UNIQUE,
  region TEXT,
  policy TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy)),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE organization_domains (
  org_id TEXT NOT NULL REFERENCES organizations (id),
  domain TEXT NOT NULL,
  verified_at TEXT,
  PRIMARY KEY (org_id, domain)
);

-- A verified domain belongs to one organization.
CREATE UNIQUE INDEX organization_domains_verified
  ON organization_domains (domain) WHERE verified_at IS NOT NULL;

-- id is the WorkOS user id (the token's sub). email, name and avatar_url are
-- display hints from the client and never decide access.
CREATE TABLE persons (
  id TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  avatar_url TEXT,
  managed_org_id TEXT REFERENCES organizations (id),
  created_at TEXT NOT NULL
);

CREATE TABLE owners (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'team', 'org')),
  name TEXT NOT NULL,
  org_id TEXT REFERENCES organizations (id),
  parent_owner_id TEXT REFERENCES owners (id),
  directory_group_id TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  -- org_id is null only for a personal owner outside any organization.
  CHECK (kind = 'person' OR org_id IS NOT NULL),
  -- Only a team sits inside another owner.
  CHECK (parent_owner_id IS NULL OR kind = 'team')
);

CREATE INDEX owners_org ON owners (org_id);

-- One live org owner per organization.
CREATE UNIQUE INDEX owners_one_org_owner
  ON owners (org_id) WHERE kind = 'org' AND deleted_at IS NULL;

-- A directory group maps to at most one live team in its organization.
CREATE UNIQUE INDEX owners_directory_group
  ON owners (org_id, directory_group_id)
  WHERE directory_group_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE memberships (
  owner_id TEXT NOT NULL REFERENCES owners (id),
  person_id TEXT NOT NULL REFERENCES persons (id),
  role TEXT NOT NULL CHECK (role IN ('org_owner', 'org_admin', 'team_admin', 'member')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'directory')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, person_id)
);

CREATE INDEX memberships_person ON memberships (person_id);

-- session_id is the WorkOS session (the token's sid) that last used the
-- device. Revoking a device ends that session here: a token from it is refused
-- whatever device id it sends next.
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES persons (id),
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  session_id TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX devices_person ON devices (person_id);
CREATE INDEX devices_session ON devices (session_id);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES organizations (id),
  actor_person_id TEXT,
  actor_device_id TEXT,
  action TEXT NOT NULL,
  target_kind TEXT,
  target_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  at TEXT NOT NULL
);

CREATE INDEX audit_events_org_at ON audit_events (org_id, at);

-- Insert only: an audit trail that can be edited is not an audit trail.
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is insert only');
END;

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is insert only');
END;
