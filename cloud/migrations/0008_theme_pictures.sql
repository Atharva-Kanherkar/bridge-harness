-- Pictures of people's own on the list of a team or an organization. The bytes
-- are in R2, under a key no other upload gets. The public list has none.
CREATE TABLE theme_pictures (
  -- The owner id of the team or organization.
  list_id TEXT NOT NULL,
  -- What a theme calls it: `assets/<name>.<jpg|png|webp>`, the start of its SHA-256.
  name TEXT NOT NULL CHECK (length(name) = 16),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND substr(sha256, 1, 16) = name),
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  r2_key TEXT NOT NULL UNIQUE,
  person_id TEXT NOT NULL REFERENCES persons (id),
  created_at TEXT NOT NULL,
  -- When it was sent, or a theme with it last was. One that no theme uses goes a day after that.
  sent_at TEXT NOT NULL,
  PRIMARY KEY (list_id, name)
) WITHOUT ROWID;
CREATE INDEX theme_pictures_person ON theme_pictures (person_id);

-- How many pictures a person sent on a day, counted before any of them is stored.
CREATE TABLE theme_picture_days (
  person_id TEXT NOT NULL REFERENCES persons (id),
  day TEXT NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (person_id, day),
  CONSTRAINT theme_picture_day_limit CHECK (used <= 20)
) WITHOUT ROWID;

-- The pictures a list still needs: those of what it shows, may show again, or waits to decide about.
CREATE VIEW theme_pictures_used AS
  SELECT l.list_id, substr(json_extract(l.card, '$.picture.id'), 8, 16) AS name FROM theme_listings l
  WHERE l.withdrawn_at IS NULL AND json_extract(l.card, '$.picture.id') LIKE 'assets/%'
    AND l.list_id IN (SELECT id FROM owners WHERE deleted_at IS NULL)
  UNION
  SELECT l.list_id, substr(json_extract(json_extract(l.pending, '$.card'), '$.picture.id'), 8, 16) FROM theme_listings l
  WHERE l.withdrawn_at IS NULL AND json_extract(json_extract(l.pending, '$.card'), '$.picture.id') LIKE 'assets/%'
    AND l.list_id IN (SELECT id FROM owners WHERE deleted_at IS NULL);

-- The text of a theme with CSS is up to 192 KB, and SQLite changes a CHECK only
-- with the table. Listings point at it, so the rows are put back into a table of
-- the same name before the foreign keys are looked at, at the end.
PRAGMA defer_foreign_keys = true;
CREATE TABLE theme_copies_kept AS SELECT hash, body, created_at FROM theme_copies;
DROP TABLE theme_copies;
CREATE TABLE theme_copies (
  hash TEXT PRIMARY KEY CHECK (length(hash) = 64),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 196608),
  created_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO theme_copies (hash, body, created_at) SELECT hash, body, created_at FROM theme_copies_kept;
DROP TABLE theme_copies_kept;
