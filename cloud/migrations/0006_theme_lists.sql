-- Lists of color themes: one public list, and one for each team and
-- organization. A listing never points at a shared page: a page always shows
-- its newest version, and a list shows only the version that was checked.

-- The text of a theme, named by the SHA-256 of its bytes and never changed.
CREATE TABLE theme_copies (
  hash TEXT PRIMARY KEY CHECK (length(hash) = 64),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 65536),
  created_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE theme_listings (
  id TEXT PRIMARY KEY,
  -- 'public', or the owner id of a team or an organization.
  list_id TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES persons (id),
  -- The version people see. Null until a team's first version is approved.
  live_hash TEXT REFERENCES theme_copies (hash),
  live_colors TEXT,
  name TEXT NOT NULL DEFAULT '',
  light INTEGER NOT NULL DEFAULT 0 CHECK (light IN (0, 1)),
  dark INTEGER NOT NULL DEFAULT 0 CHECK (dark IN (0, 1)),
  card TEXT,
  -- When it was first listed. A new version keeps its place.
  listed_at TEXT,
  -- The version that waits for an admin, and what the list will show of it.
  pending_hash TEXT REFERENCES theme_copies (hash),
  pending TEXT,
  pending_at TEXT,
  rejected_reason TEXT,
  withdrawn_at TEXT,
  removed_at TEXT,
  removed_reason TEXT,
  -- Kept by the triggers below, never by the Worker.
  org_blocked INTEGER NOT NULL DEFAULT 0 CHECK (org_blocked IN (0, 1)),
  shown INTEGER NOT NULL DEFAULT 0 CHECK (shown IN (0, 1)),
  -- People who added it: now, at the last daily count, and at the one before.
  adds INTEGER NOT NULL DEFAULT 0,
  counted INTEGER NOT NULL DEFAULT 0,
  counted_before INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((live_hash IS NULL) = (live_colors IS NULL) AND (live_hash IS NULL) = (listed_at IS NULL) AND (live_hash IS NULL) = (card IS NULL)),
  CHECK ((pending_hash IS NULL) = (pending IS NULL) AND (pending_hash IS NULL) = (pending_at IS NULL))
) WITHOUT ROWID;

-- The same colors are listed once. A removed theme keeps its place here, so it
-- cannot come back as a new listing.
CREATE UNIQUE INDEX theme_listings_one_of_a_kind ON theme_listings (list_id, live_colors)
  WHERE live_colors IS NOT NULL AND withdrawn_at IS NULL;
CREATE INDEX theme_listings_author ON theme_listings (author_id, created_at DESC);
CREATE INDEX theme_listings_waiting ON theme_listings (list_id, pending_at, id) WHERE pending_hash IS NOT NULL;

-- One index for each order a list is read in, so a page reads as many rows as it shows.
CREATE INDEX theme_listings_new ON theme_listings (list_id, listed_at DESC, id DESC) WHERE shown = 1;
CREATE INDEX theme_listings_new_light ON theme_listings (list_id, listed_at DESC, id DESC) WHERE shown = 1 AND light = 1;
CREATE INDEX theme_listings_new_dark ON theme_listings (list_id, listed_at DESC, id DESC) WHERE shown = 1 AND dark = 1;
CREATE INDEX theme_listings_added ON theme_listings (list_id, counted DESC, id DESC) WHERE shown = 1;
CREATE INDEX theme_listings_added_light ON theme_listings (list_id, counted DESC, id DESC) WHERE shown = 1 AND light = 1;
CREATE INDEX theme_listings_added_dark ON theme_listings (list_id, counted DESC, id DESC) WHERE shown = 1 AND dark = 1;
CREATE INDEX theme_listings_before ON theme_listings (list_id, counted_before DESC, id DESC) WHERE shown = 1;
CREATE INDEX theme_listings_before_light ON theme_listings (list_id, counted_before DESC, id DESC) WHERE shown = 1 AND light = 1;
CREATE INDEX theme_listings_before_dark ON theme_listings (list_id, counted_before DESC, id DESC) WHERE shown = 1 AND dark = 1;

-- A listed name from each of its words on, so a search finds "storm" in
-- "Tokyo Night Storm" by reading only what matches.
CREATE TABLE theme_names (
  listing_id TEXT NOT NULL REFERENCES theme_listings (id) ON DELETE CASCADE,
  phrase TEXT NOT NULL,
  list_id TEXT NOT NULL,
  light INTEGER NOT NULL,
  dark INTEGER NOT NULL,
  shown INTEGER NOT NULL,
  PRIMARY KEY (listing_id, phrase)
) WITHOUT ROWID;
CREATE INDEX theme_names_all ON theme_names (list_id, phrase, listing_id) WHERE shown = 1;
CREATE INDEX theme_names_light ON theme_names (list_id, phrase, listing_id) WHERE shown = 1 AND light = 1;
CREATE INDEX theme_names_dark ON theme_names (list_id, phrase, listing_id) WHERE shown = 1 AND dark = 1;

-- Who added a theme, once each. Only the count is ever read.
CREATE TABLE theme_adds (
  listing_id TEXT NOT NULL REFERENCES theme_listings (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES persons (id),
  added_at TEXT NOT NULL,
  PRIMARY KEY (listing_id, person_id)
) WITHOUT ROWID;
CREATE TRIGGER theme_adds_count AFTER INSERT ON theme_adds
BEGIN
  UPDATE theme_listings SET adds = adds + 1 WHERE id = NEW.listing_id;
END;

-- The day of `counted`, and the day of `counted_before`.
CREATE TABLE theme_count_days (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  day TEXT NOT NULL,
  day_before TEXT NOT NULL
);
INSERT INTO theme_count_days (one, day, day_before) VALUES (1, '', '');

CREATE TABLE theme_submissions (
  person_id TEXT NOT NULL REFERENCES persons (id),
  day TEXT NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (person_id, day),
  CONSTRAINT theme_day_limit CHECK (used <= 5)
) WITHOUT ROWID;

CREATE TABLE theme_reports (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES theme_listings (id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES persons (id),
  reason TEXT NOT NULL CHECK (reason IN ('stolen', 'offensive', 'misleading', 'other')),
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (listing_id, reporter_id)
);
CREATE INDEX theme_reports_open ON theme_reports (created_at, id) WHERE status = 'open';

-- The organizations that let what they govern leave by a public link: the
-- same reading of a stored policy as `linkCounts(publicPolicy(...))`.
CREATE VIEW theme_open_orgs AS
  SELECT org.id FROM organizations org
  WHERE coalesce(json_extract(org.policy, '$.artifacts'), CASE WHEN json_type(org.policy, '$.artifacts') IS NULL THEN 'on' END) = 'on'
    AND json_type(org.policy, '$.artifact_audiences') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(org.policy, '$.artifact_audiences') a WHERE a.value = 'public_link')
    AND NOT EXISTS (SELECT 1 FROM json_each(org.policy, '$.artifact_audiences') a
                    WHERE a.type != 'text' OR a.value NOT IN ('people', 'team', 'organization', 'public_link'));

CREATE INDEX persons_managed_org ON persons (managed_org_id) WHERE managed_org_id IS NOT NULL;

-- Whether a listing is shown follows from its state in the same transaction
-- that changes the state, whichever code changes it.
CREATE TRIGGER theme_listings_state AFTER UPDATE OF live_hash, withdrawn_at, removed_at, org_blocked ON theme_listings
BEGIN
  UPDATE theme_listings SET shown = (NEW.live_hash IS NOT NULL AND NEW.withdrawn_at IS NULL AND NEW.removed_at IS NULL AND NEW.org_blocked = 0)
    WHERE id = NEW.id;
  UPDATE theme_names SET shown = (NEW.live_hash IS NOT NULL AND NEW.withdrawn_at IS NULL AND NEW.removed_at IS NULL AND NEW.org_blocked = 0)
    WHERE listing_id = NEW.id;
END;

CREATE TRIGGER theme_listings_insert AFTER INSERT ON theme_listings
BEGIN
  UPDATE theme_listings SET org_blocked = NEW.list_id = 'public' AND EXISTS (
    SELECT 1 FROM persons p WHERE p.id = NEW.author_id AND p.managed_org_id IS NOT NULL AND p.managed_org_id NOT IN (SELECT id FROM theme_open_orgs))
    WHERE id = NEW.id;
END;

CREATE TRIGGER theme_listings_policy AFTER UPDATE OF policy ON organizations WHEN NEW.policy IS NOT OLD.policy
BEGIN
  UPDATE theme_listings SET org_blocked = NEW.id NOT IN (SELECT id FROM theme_open_orgs)
    WHERE list_id = 'public' AND author_id IN (SELECT id FROM persons WHERE managed_org_id = NEW.id);
END;

CREATE TRIGGER theme_listings_managed AFTER UPDATE OF managed_org_id ON persons WHEN NEW.managed_org_id IS NOT OLD.managed_org_id
BEGIN
  UPDATE theme_listings SET org_blocked = NEW.managed_org_id IS NOT NULL AND NEW.managed_org_id NOT IN (SELECT id FROM theme_open_orgs)
    WHERE list_id = 'public' AND author_id = NEW.id;
END;
