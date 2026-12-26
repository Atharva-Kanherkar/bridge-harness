// What retention, a person's deletion and an erase remove from an org store
// (#1436), as SQL over its tables. The store's methods run these inside its
// own transactions; nothing here awaits.

const DAY_MS = 86_400_000;

/**
 * Events one retention batch removes, and batches one alarm runs before it
 * lets the next alarm go on. Mutable for tests.
 */
export const RETENTION = { batch: 500, batchesPerRun: 10 };
/** The hour, UTC, the daily retention run is set for. */
const RETENTION_HOUR_UTC = 3;

/** The next 03:00 UTC strictly after `nowMs`. */
export function nextRetentionAt(nowMs: number): number {
  const day = new Date(nowMs);
  const today = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), RETENTION_HOUR_UTC);
  return today > nowMs ? today : today + DAY_MS;
}

/** The first moment kept: events before it have outlived `days`. */
export const retentionCutoff = (nowMs: number, days: number) => new Date(nowMs - days * DAY_MS).toISOString();

/**
 * Tables whose rows each belong to one person, besides `events`. A person's
 * deletion removes their rows from every one; a test checks that every table
 * with a `person_id` is here or is a business record (seats, decisions).
 */
export const PERSON_TABLES = [
  "rollup_daily",
  "rollup_hourly",
  "rollup_hourly_presence",
  "rollup_account_daily",
  "rollup_tool_daily",
  "rollup_outcome_daily",
  "rollup_quota_daily",
  "rollup_team_person_daily",
  "quota_latest",
  "quota_account_latest",
  "quota_cap_hits",
  "sessions",
  "findings",
] as const;

/** Every table an erase empties. Seats, budgets and decisions are records, not telemetry, and stay. */
export const TELEMETRY_TABLES = ["events", "events_fts", "events_fts_ids", "rollup_team_daily", ...PERSON_TABLES] as const;

/**
 * The per-person tables a person's own deletion empties: content and what was
 * found about them, not the totals budgets and seats rest on.
 */
export const CONTENT_TABLES = ["sessions", "findings"] as const;

/** Team keys one statement binds, so no bound JSON grows past what the store takes. */
const TEAM_KEYS_PER_STATEMENT = 500;

/** The key columns `rollup_team_daily` and `rollup_team_person_daily` share. */
const TEAM_KEYS = ["day", "team_id", "harness", "model", "repo", "billing_mode"] as const;

/**
 * Delete these events and their `events_fts` rows, and clear `has_text` on
 * each of their sessions left with no text. A search row is found through
 * `events_fts_ids`; until every older row is mapped (`ftsMapped` false), a
 * prompt with no map row is found by a scan. Returns the events deleted.
 */
export function deleteEvents(sql: SqlStorage, eventIds: string[], ftsMapped: boolean): number {
  if (eventIds.length === 0) return 0;
  const ids = JSON.stringify(eventIds);
  if (!ftsMapped) {
    const unmapped = sql
      .exec<{ event_id: string }>(
        `SELECT event_id FROM events WHERE event_id IN (SELECT value FROM json_each(?)) AND kind = 'prompt'
           AND event_id NOT IN (SELECT event_id FROM events_fts_ids)`,
        ids,
      )
      .toArray()
      .map((row) => row.event_id);
    if (unmapped.length > 0) sql.exec("DELETE FROM events_fts WHERE event_id IN (SELECT value FROM json_each(?))", JSON.stringify(unmapped));
  }
  const sessions = sql
    .exec<{ person_id: string; session_id: string }>(
      "SELECT DISTINCT person_id, session_id FROM events WHERE event_id IN (SELECT value FROM json_each(?)) AND session_id IS NOT NULL",
      ids,
    )
    .toArray()
    .map((row) => [row.person_id, row.session_id]);
  sql.exec(
    "DELETE FROM events_fts WHERE rowid IN (SELECT fts_rowid FROM events_fts_ids WHERE event_id IN (SELECT value FROM json_each(?)))",
    ids,
  );
  sql.exec("DELETE FROM events_fts_ids WHERE event_id IN (SELECT value FROM json_each(?))", ids);
  const deleted = sql.exec("DELETE FROM events WHERE event_id IN (SELECT value FROM json_each(?))", ids).rowsWritten;
  if (sessions.length > 0) {
    sql.exec(
      `UPDATE sessions SET has_text = 0
       WHERE has_text = 1
         AND (person_id, session_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM events e WHERE e.person_id = sessions.person_id AND e.session_id = sessions.session_id
             AND (COALESCE(e.text_inline, '') <> '' OR e.text_ref IS NOT NULL)
         )`,
      JSON.stringify(sessions),
    );
  }
  return deleted;
}

/**
 * Remove one person's rows from every per-person table, then set each team
 * day they touched to the sum of the people left in it, or delete it when no
 * one is. `rollup_team_daily` always equals that sum, so the team totals drop
 * by exactly the person's share. Returns the rows deleted.
 */
export function deletePersonRows(sql: SqlStorage, personId: string): number {
  const keyList = TEAM_KEYS.join(", ");
  const touchedKeys = sql
    .exec<Record<(typeof TEAM_KEYS)[number], string>>(`SELECT DISTINCT ${keyList} FROM rollup_team_person_daily WHERE person_id = ?`, personId)
    .toArray()
    .map((row) => TEAM_KEYS.map((key) => row[key]));
  let deleted = 0;
  for (const table of PERSON_TABLES) deleted += sql.exec(`DELETE FROM ${table} WHERE person_id = ?`, personId).rowsWritten;
  const measures = sql
    .exec<{ name: string }>("PRAGMA table_info(rollup_team_daily)")
    .toArray()
    .map((column) => column.name)
    .filter((name) => !(TEAM_KEYS as readonly string[]).includes(name));
  const inTouched = `(${keyList}) IN (SELECT ${TEAM_KEYS.map((_, at) => `json_extract(value, '$[${at}]')`).join(", ")} FROM json_each(?))`;
  const match = TEAM_KEYS.map((key) => `rollup_team_daily.${key} = remaining.${key}`).join(" AND ");
  // As ingest sums them: NULL while no row knows the figure, else an integer. TOTAL() never overflows as SUM() can.
  const sums = measures.map((column) => `CASE WHEN COUNT(${column}) = 0 THEN NULL ELSE CAST(TOTAL(${column}) AS INTEGER) END AS ${column}`).join(", ");
  for (let start = 0; start < touchedKeys.length; start += TEAM_KEYS_PER_STATEMENT) {
    const touched = JSON.stringify(touchedKeys.slice(start, start + TEAM_KEYS_PER_STATEMENT));
    sql.exec(
      `UPDATE rollup_team_daily SET ${measures.map((column) => `${column} = remaining.${column}`).join(", ")}
       FROM (SELECT ${keyList}, ${sums} FROM rollup_team_person_daily WHERE ${inTouched} GROUP BY ${keyList}) AS remaining
       WHERE ${match}`,
      touched,
    );
    sql.exec(
      `DELETE FROM rollup_team_daily WHERE ${inTouched}
         AND NOT EXISTS (SELECT 1 FROM rollup_team_person_daily tp WHERE ${TEAM_KEYS.map((key) => `tp.${key} = rollup_team_daily.${key}`).join(" AND ")})`,
      touched,
    );
  }
  return deleted;
}
