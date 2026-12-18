ALTER TABLE organizations ADD COLUMN policy_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE persons ADD COLUMN authz_epoch INTEGER NOT NULL DEFAULT 1;

CREATE TABLE cloud_pages (
  page_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners (id),
  org_id TEXT REFERENCES organizations (id),
  created_by TEXT NOT NULL REFERENCES persons (id),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX cloud_pages_owner ON cloud_pages (owner_id) WHERE deleted_at IS NULL;

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES cloud_pages (page_id),
  owner_id TEXT NOT NULL REFERENCES owners (id),
  org_id TEXT REFERENCES organizations (id),
  published_title TEXT NOT NULL DEFAULT '',
  published_summary TEXT NOT NULL DEFAULT '',
  current_version TEXT,
  current_version_room_seq INTEGER NOT NULL DEFAULT 0,
  pinned_version TEXT,
  og_image_hash TEXT,
  share_latest INTEGER NOT NULL DEFAULT 0 CHECK (share_latest IN (0, 1)),
  allow_viewer_history INTEGER NOT NULL DEFAULT 0 CHECK (allow_viewer_history IN (0, 1)),
  allow_viewer_shared_storage INTEGER NOT NULL DEFAULT 0 CHECK (allow_viewer_shared_storage IN (0, 1)),
  public_link_role TEXT CHECK (public_link_role IS NULL OR public_link_role IN ('viewer')),
  public_token_hash TEXT,
  public_token_ciphertext TEXT,
  public_token_created_at TEXT,
  grant_epoch INTEGER NOT NULL DEFAULT 1,
  takedown_at TEXT,
  takedown_by TEXT REFERENCES persons (id),
  takedown_reason TEXT,
  last_published_at TEXT,
  created_by TEXT NOT NULL REFERENCES persons (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  CHECK (
    (public_link_role IS NULL AND public_token_hash IS NULL AND public_token_ciphertext IS NULL) OR
    (public_link_role IS NOT NULL AND public_token_hash IS NOT NULL AND public_token_ciphertext IS NOT NULL)
  )
);
CREATE UNIQUE INDEX artifacts_one_live_per_page ON artifacts (page_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX artifacts_public_token ON artifacts (public_token_hash)
  WHERE public_token_hash IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifacts_owner_updated ON artifacts (owner_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX artifacts_org_updated ON artifacts (org_id, updated_at DESC, id DESC)
  WHERE org_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifacts_org_public ON artifacts (org_id)
  WHERE org_id IS NOT NULL AND public_link_role IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifacts_deleted ON artifacts (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX artifacts_retention ON artifacts (org_id, last_published_at) WHERE deleted_at IS NULL;

CREATE TABLE artifact_grants (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('person', 'team', 'organization')),
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  granted_by TEXT NOT NULL REFERENCES persons (id),
  granted_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, principal_kind, principal_id)
);
CREATE INDEX artifact_grants_principal ON artifact_grants (principal_kind, principal_id, artifact_id);

CREATE TABLE artifact_email_invites (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  email_lower TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES persons (id),
  expires_at TEXT NOT NULL,
  accepted_by TEXT REFERENCES persons (id),
  accepted_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX artifact_email_invites_open
  ON artifact_email_invites (artifact_id, email_lower)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX artifact_email_invites_email
  ON artifact_email_invites (email_lower)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE artifact_access_requests (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  requester_person_id TEXT NOT NULL REFERENCES persons (id),
  requested_role TEXT NOT NULL CHECK (requested_role IN ('viewer', 'commenter', 'editor')),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
  decided_by TEXT REFERENCES persons (id),
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX artifact_access_requests_pending
  ON artifact_access_requests (artifact_id, requester_person_id)
  WHERE status = 'pending';

CREATE TABLE owner_assets (
  owner_id TEXT NOT NULL REFERENCES owners (id),
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed')),
  uploaded_by TEXT NOT NULL REFERENCES persons (id),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, sha256)
);
CREATE INDEX owner_assets_pending_exp ON owner_assets (expires_at) WHERE status = 'pending';

CREATE TABLE artifact_assets (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners (id),
  ref_count INTEGER NOT NULL DEFAULT 1 CHECK (ref_count > 0),
  PRIMARY KEY (artifact_id, sha256)
);
CREATE INDEX artifact_assets_owner_sha ON artifact_assets (owner_id, sha256);

CREATE TABLE owner_quotas (
  owner_id TEXT PRIMARY KEY REFERENCES owners (id),
  max_artifacts INTEGER,
  max_total_bytes INTEGER,
  max_versions_per_artifact INTEGER,
  max_asset_bytes INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE owner_usage (
  owner_id TEXT PRIMARY KEY REFERENCES owners (id),
  artifact_count INTEGER NOT NULL DEFAULT 0 CHECK (artifact_count >= 0),
  asset_bytes INTEGER NOT NULL DEFAULT 0 CHECK (asset_bytes >= 0),
  bundle_bytes INTEGER NOT NULL DEFAULT 0 CHECK (bundle_bytes >= 0),
  snapshot_bytes INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_bytes >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE r2_gc_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  r2_key TEXT NOT NULL UNIQUE,
  owner_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('snapshot', 'version', 'og', 'asset')),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  not_before_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX r2_gc_queue_due ON r2_gc_queue (not_before_at, id);

CREATE TABLE artifact_reports (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  org_id TEXT REFERENCES organizations (id),
  reason TEXT NOT NULL CHECK (reason IN ('phishing', 'malware', 'harassment', 'copyright', 'pii', 'other')),
  detail TEXT NOT NULL DEFAULT '',
  reporter_ip_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'dismissed', 'actioned')),
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX artifact_reports_org_status ON artifact_reports (org_id, status, created_at DESC);
CREATE INDEX artifact_reports_dedupe ON artifact_reports (artifact_id, reporter_ip_hash, created_at DESC);
