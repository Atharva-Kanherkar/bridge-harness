/**
 * The "Needs attention" findings (#1439) in an organization's telemetry
 * store: what the rules read, and the rows they leave. Plain functions over
 * the object's SQL, as for budgets and insights, so `OrgTelemetry` only adds
 * what needs the network and the clock.
 *
 * One row per rule and target. A run moves `last_seen` on every row it still
 * sees and resolves the others, so what an open one says is still true.
 */

import { dayOfMs } from "./budgets";
import { iso, toHex } from "./bytes";
import {
  BLOCKED_HOURS,
  LOOKBACK_DAYS,
  SPEND_BASELINE_DAYS,
  type BlockFact,
  type Candidate,
  type Detector,
  type Facts,
  type FindingSettings,
  type HarnessSeen,
  type LimitFact,
  type PersonSeen,
  type SessionCost,
  type Severity,
  type SpendDay,
  type ToolFact,
} from "./detectors";
import type { TelemetryLevel } from "./policy";
import { addDays } from "./seat-cost";

export const FINDING_STATUSES = ["open", "acknowledged", "resolved"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_SCHEMA = [
  // Findings (#1439). `person_id` is set only when the finding is about a person; the others hold counts.
  `CREATE TABLE IF NOT EXISTS findings (
    finding_id TEXT PRIMARY KEY,
    detector TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    person_id TEXT,
    harness TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
    evidence TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
    acknowledged_by TEXT,
    acknowledged_at TEXT,
    alerted_at TEXT
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS findings_target ON findings (detector, scope_kind, scope_id, harness)",
  "CREATE INDEX IF NOT EXISTS findings_person ON findings (person_id)",
];

export type FindingRow = {
  finding_id: string;
  detector: Detector;
  scope_kind: Candidate["scope_kind"];
  scope_id: string;
  person_id: string | null;
  harness: string;
  severity: Severity;
  evidence: string;
  first_seen: string;
  last_seen: string;
  status: FindingStatus;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  alerted_at: string | null;
};

/** A finding as the store hands it to the Worker, with its evidence parsed. */
export type FindingRecord = Omit<FindingRow, "evidence" | "alerted_at"> & {
  evidence: Candidate["evidence"];
  /** Whether the last run still saw it. */
  firing: boolean;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * Rules whose finding outlives the run that stops seeing it: a spend jump is
 * about one day, and a sign-in is still broken when its failure is too old to
 * read, until a turn works. Either is over after this long unseen.
 */
const LINGERING: readonly Detector[] = ["login_expired", "spend_jump"];
const LINGER_MS = 7 * DAY_MS;
/** Not seen for this long, then seen again: someone who acknowledged it has not acknowledged this. */
const QUIET_MS = DAY_MS;
/** At most one alert per finding in this long. */
const ALERT_EVERY_MS = DAY_MS;
/** A resolved finding is forgotten, and a sent alert of one before it. */
const FORGET_AFTER_MS = 90 * DAY_MS;
const FORGET_ALERT_AFTER_MS = 30 * DAY_MS;
/** A turn that fails halfway writes its usage just after the failure: it did not work. */
const FAILED_TURN_MS = 5_000;
/** Sessions named on a spend jump. */
const TOP_SESSIONS = 5;
/** Findings a list returns at most. */
export const FINDINGS_LISTED = 200;

// ---------------------------------------------------------------------- facts

/** The failures a run asks about: those that stop someone until something changes. */
const BLOCKING = ["auth", "capacity", "server_error", "connection"];

function blocksOf(sql: SqlStorage, nowMs: number): BlockFact[] {
  const now = iso(nowMs);
  const failures = sql
    .exec<{ person_id: string; harness: string; reason: string; at: string; session_id: string | null }>(
      // With MAX, SQLite takes the other columns from the row that holds it.
      `SELECT person_id, harness, json_extract(failure, '$.reason') AS reason, MAX(at) AS at, session_id
       FROM events
       WHERE kind = 'turn.failed' AND at > ? AND at <= ? AND harness IS NOT NULL AND failure IS NOT NULL
         AND json_extract(failure, '$.reason') IN (SELECT value FROM json_each(?))
       GROUP BY person_id, harness, reason`,
      iso(nowMs - BLOCKED_HOURS * HOUR_MS),
      now,
      JSON.stringify(BLOCKING),
    )
    .toArray();
  if (failures.length === 0) return [];
  const worked = new Map(
    sql
      .exec<{ person_id: string; harness: string; at: string }>(
        `SELECT person_id, harness, MAX(at) AS at FROM events
         WHERE kind = 'turn.usage' AND at > ? AND at <= ? AND harness IS NOT NULL
           AND person_id IN (SELECT value FROM json_each(?)) AND json_extract(tokens, '$.output') > 0
         GROUP BY person_id, harness`,
        iso(nowMs - BLOCKED_HOURS * HOUR_MS),
        now,
        JSON.stringify([...new Set(failures.map((row) => row.person_id))]),
      )
      .toArray()
      .map((row) => [`${row.person_id}\u0000${row.harness}`, Date.parse(row.at)]),
  );
  return failures.map((row) => {
    const lastWorked = worked.get(`${row.person_id}\u0000${row.harness}`) ?? 0;
    if (lastWorked > Date.parse(row.at) + FAILED_TURN_MS) return { ...row, first_at: row.at, times: 0, worked_since: true };
    // The failures since it last worked: earlier ones are another, finished story.
    const run = sql
      .exec<{ first_at: string; times: number }>(
        `SELECT MIN(at) AS first_at, COUNT(*) AS times FROM events
         WHERE kind = 'turn.failed' AND person_id = ? AND harness = ? AND json_extract(failure, '$.reason') = ? AND at > ? AND at <= ?`,
        row.person_id,
        row.harness,
        row.reason,
        iso(Math.max(nowMs - BLOCKED_HOURS * HOUR_MS, lastWorked - FAILED_TURN_MS)),
        now,
      )
      .one();
    return { ...row, ...run, worked_since: false };
  });
}

/** Days of the last 7 with a limit: a 5-hour window that ran out, and, with `failures`, a turn that failed on one. */
function limitsOf(sql: SqlStorage, nowMs: number, failures: boolean): LimitFact[] {
  const today = dayOfMs(nowMs);
  const from = addDays(today, -6);
  const rows = sql
    .exec<{ person_id: string; harness: string; day: string }>(
      "SELECT DISTINCT person_id, harness, day FROM quota_cap_hits WHERE day BETWEEN ? AND ? AND harness <> ''",
      from,
      today,
    )
    .toArray();
  if (failures) {
    rows.push(
      ...sql
        .exec<{ person_id: string; harness: string; day: string }>(
          `SELECT DISTINCT person_id, harness, substr(at, 1, 10) AS day FROM events
           WHERE kind = 'turn.failed' AND at >= ? AND at <= ? AND harness IS NOT NULL
             AND json_extract(failure, '$.reason') IN ('usage_limit', 'rate_limit')`,
          `${from}T00:00:00.000Z`,
          iso(nowMs),
        )
        .toArray(),
    );
  }
  const limits = new Map<string, LimitFact>();
  for (const row of rows) {
    const key = `${row.person_id}\u0000${row.harness}`;
    const limit = limits.get(key) ?? { person_id: row.person_id, harness: row.harness, days: [] };
    limit.days.push(row.day);
    limits.set(key, limit);
  }
  return [...limits.values()];
}

/** Daily spend of everyone whose today or yesterday reached the floor; nobody else can have a jump. */
function spendOf(sql: SqlStorage, nowMs: number, floor: number): SpendDay[] {
  const today = dayOfMs(nowMs);
  const yesterday = addDays(today, -1);
  return sql
    .exec<SpendDay>(
      `SELECT person_id, day, TOTAL(cost_microusd) AS microusd,
         TOTAL(CASE WHEN billing_mode = 'api_key' THEN cost_microusd END) AS api_key_microusd
       FROM rollup_daily
       WHERE day BETWEEN ? AND ? AND person_id IN (
         SELECT person_id FROM rollup_daily WHERE day BETWEEN ? AND ? GROUP BY person_id, day HAVING TOTAL(cost_microusd) >= ?
       )
       GROUP BY person_id, day`,
      addDays(yesterday, -SPEND_BASELINE_DAYS),
      today,
      yesterday,
      today,
      floor,
    )
    .toArray();
}

function toolsOf(sql: SqlStorage, nowMs: number): ToolFact[] {
  const today = dayOfMs(nowMs);
  return sql
    .exec<ToolFact>(
      `SELECT server, person_id, SUM(outcomes) AS outcomes, SUM(failures) AS failures
       FROM rollup_tool_daily WHERE day BETWEEN ? AND ? AND kind = 'mcp' AND server <> ''
       GROUP BY server, person_id`,
      addDays(today, -1),
      today,
    )
    .toArray();
}

/** Each harness's last day, and how many of `managed` used it in the week up to it. `other` is no one harness. */
function harnessesOf(sql: SqlStorage, nowMs: number, managed: ReadonlySet<string>): HarnessSeen[] {
  const today = dayOfMs(nowMs);
  const people = JSON.stringify([...managed]);
  return sql
    .exec<HarnessSeen>(
      `WITH seen AS (
         SELECT harness, MAX(day) AS last_day FROM rollup_daily
         WHERE day BETWEEN ? AND ? AND harness NOT IN ('', 'other')
           AND person_id IN (SELECT value FROM json_each(?)) GROUP BY harness
       )
       SELECT seen.harness AS harness, seen.last_day AS last_day, COUNT(DISTINCT daily.person_id) AS people
       FROM seen JOIN rollup_daily daily
         ON daily.harness = seen.harness AND daily.day BETWEEN date(seen.last_day, '-6 days') AND seen.last_day
           AND daily.person_id IN (SELECT value FROM json_each(?))
       GROUP BY seen.harness, seen.last_day`,
      addDays(today, -LOOKBACK_DAYS),
      today,
      people,
      people,
    )
    .toArray();
}

/** Each person's last day, and how many of the 14 days up to it they were active on. */
function peopleOf(sql: SqlStorage, nowMs: number): PersonSeen[] {
  const today = dayOfMs(nowMs);
  return sql
    .exec<PersonSeen>(
      `WITH seen AS (
         SELECT person_id, MAX(day) AS last_day FROM rollup_daily WHERE day BETWEEN ? AND ? GROUP BY person_id
       )
       SELECT seen.person_id AS person_id, seen.last_day AS last_day, COUNT(DISTINCT daily.day) AS active_days
       FROM seen JOIN rollup_daily daily
         ON daily.person_id = seen.person_id AND daily.day BETWEEN date(seen.last_day, '-13 days') AND seen.last_day
       GROUP BY seen.person_id, seen.last_day`,
      addDays(today, -LOOKBACK_DAYS),
      today,
    )
    .toArray();
}

/**
 * What the rules read at `nowMs`, about people the organization manages now:
 * someone who left is no one's to look after. Failed turns and tools are read
 * only from Activity, whatever the store still holds from before.
 */
export function gatherFacts(sql: SqlStorage, nowMs: number, settings: FindingSettings, level: TelemetryLevel, managed: ReadonlySet<string>): Facts {
  const activity = level >= 2;
  const here = <T extends { person_id: string }>(rows: T[]): T[] => rows.filter((row) => managed.has(row.person_id));
  return {
    nowMs,
    blocks: activity ? here(blocksOf(sql, nowMs)) : [],
    limits: here(limitsOf(sql, nowMs, activity)),
    spend: here(spendOf(sql, nowMs, settings.spend_floor_microusd)),
    tools: activity ? here(toolsOf(sql, nowMs)) : [],
    harnesses: harnessesOf(sql, nowMs, managed),
    people: here(peopleOf(sql, nowMs)),
  };
}

/** The sessions that used the most on a person's day, for a spend jump. */
export function topSessions(sql: SqlStorage, personId: string, day: string): SessionCost[] {
  return sql
    .exec<SessionCost>(
      `SELECT session_id, SUM(COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd'))) AS microusd
       FROM events
       WHERE kind = 'turn.usage' AND at BETWEEN ? AND ? AND person_id = ? AND session_id IS NOT NULL
       GROUP BY session_id HAVING microusd > 0 ORDER BY microusd DESC, session_id LIMIT ?`,
      `${day}T00:00:00.000Z`,
      `${day}T23:59:59.999Z`,
      personId,
      TOP_SESSIONS,
    )
    .toArray();
}

// ------------------------------------------------------------------- findings

export const findingRecord = ({ evidence, alerted_at: _alerted, ...row }: FindingRow, lastRun: string | undefined): FindingRecord => ({
  ...row,
  evidence: JSON.parse(evidence) as Candidate["evidence"],
  firing: row.status !== "resolved" && row.last_seen === lastRun,
});

/**
 * Write what a run found, in its caller's transaction: a new row for a new
 * target, `last_seen` and the evidence for one still there. One that is back
 * after a quiet day opens as new; sooner it is the same trouble, and stays
 * acknowledged if it was. What this run no longer sees is resolved, except
 * what lingers. Returns the rows this run opened.
 */
export function applyFindings(
  sql: SqlStorage,
  candidates: Candidate[],
  active: readonly Detector[],
  managed: ReadonlySet<string>,
  nowMs: number,
): FindingRow[] {
  const now = iso(nowMs);
  const opened: string[] = [];
  const seen: string[] = [];
  for (const item of candidates) {
    const evidence = item.detector === "spend_jump" ? { ...item.evidence, sessions: topSessions(sql, item.scope_id, item.evidence.day) } : item.evidence;
    const row = sql
      .exec<FindingRow>(
        "SELECT * FROM findings WHERE detector = ? AND scope_kind = ? AND scope_id = ? AND harness = ?",
        item.detector,
        item.scope_kind,
        item.scope_id,
        item.harness,
      )
      .toArray()[0];
    if (row === undefined) {
      const id = `fnd_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
      sql.exec(
        `INSERT INTO findings (finding_id, detector, scope_kind, scope_id, person_id, harness, severity, evidence, first_seen, last_seen, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        id,
        item.detector,
        item.scope_kind,
        item.scope_id,
        item.person_id,
        item.harness,
        item.severity,
        JSON.stringify(evidence),
        now,
        now,
      );
      opened.push(id);
      seen.push(id);
      continue;
    }
    seen.push(row.finding_id);
    const quiet = nowMs - Date.parse(row.last_seen) > QUIET_MS;
    if (quiet && row.status !== "open") {
      sql.exec(
        "UPDATE findings SET status = 'open', first_seen = ?, acknowledged_by = NULL, acknowledged_at = NULL WHERE finding_id = ?",
        now,
        row.finding_id,
      );
      opened.push(row.finding_id);
    } else if (row.status === "resolved") {
      const status = row.acknowledged_at === null ? "open" : "acknowledged";
      sql.exec("UPDATE findings SET status = ? WHERE finding_id = ?", status, row.finding_id);
      if (status === "open") opened.push(row.finding_id);
    }
    sql.exec("UPDATE findings SET severity = ?, evidence = ?, last_seen = ? WHERE finding_id = ?", item.severity, JSON.stringify(evidence), now, row.finding_id);
  }
  sql.exec(
    `UPDATE findings SET status = 'resolved'
     WHERE status <> 'resolved' AND finding_id NOT IN (SELECT value FROM json_each(?)) AND (
       last_seen < ? OR detector NOT IN (SELECT value FROM json_each(?))
       OR (person_id IS NOT NULL AND person_id NOT IN (SELECT value FROM json_each(?)))
       OR finding_id IN (SELECT value FROM json_each(?))
     )`,
    JSON.stringify(seen),
    iso(nowMs - LINGER_MS),
    JSON.stringify(active.filter((detector) => LINGERING.includes(detector))),
    JSON.stringify([...managed]),
    JSON.stringify(signedInAgain(sql, nowMs)),
  );
  // A sent alert names a person: it goes well before the finding that says whose it is.
  sql.exec(
    "DELETE FROM insight_deliveries WHERE status <> 'pending' AND created_at < ? AND insight_id IN (SELECT finding_id FROM findings)",
    iso(nowMs - FORGET_ALERT_AFTER_MS),
  );
  sql.exec("DELETE FROM findings WHERE status = 'resolved' AND last_seen < ?", iso(nowMs - FORGET_AFTER_MS));
  if (opened.length === 0) return [];
  return sql.exec<FindingRow>("SELECT * FROM findings WHERE finding_id IN (SELECT value FROM json_each(?)) ORDER BY rowid", JSON.stringify(opened)).toArray();
}

/** Broken sign-ins that work again: the person wrote something on that harness after the failure. */
function signedInAgain(sql: SqlStorage, nowMs: number): string[] {
  const broken = sql
    .exec<{ finding_id: string; person_id: string; harness: string; failed_at: string }>(
      `SELECT finding_id, person_id, harness, json_extract(evidence, '$.failed_at') AS failed_at
       FROM findings WHERE detector = 'login_expired' AND status <> 'resolved'`,
    )
    .toArray();
  return broken
    .filter(
      (row) =>
        sql
          .exec(
            `SELECT 1 FROM events WHERE kind = 'turn.usage' AND person_id = ? AND harness = ? AND at > ? AND at <= ?
               AND json_extract(tokens, '$.output') > 0 LIMIT 1`,
            row.person_id,
            row.harness,
            iso(Date.parse(row.failed_at) + FAILED_TURN_MS),
            iso(nowMs),
          )
          .toArray().length > 0,
    )
    .map((row) => row.finding_id);
}

/** The opened findings to alert on now, marked as alerted: rules that alert, at most once a day each. */
export function claimAlerts(sql: SqlStorage, opened: FindingRow[], settings: FindingSettings, nowMs: number): FindingRow[] {
  const due = opened.filter(
    (row) => settings.alerts.includes(row.detector) && (row.alerted_at === null || nowMs - Date.parse(row.alerted_at) >= ALERT_EVERY_MS),
  );
  for (const row of due) sql.exec("UPDATE findings SET alerted_at = ? WHERE finding_id = ?", iso(nowMs), row.finding_id);
  return due;
}

export interface FindingFilter {
  /** Everyone's and the organization's own when null, else only findings about these people. */
  people: string[] | null;
  detectors: readonly Detector[];
  openOnly: boolean;
}

/** Findings a reader may see: firing first, the most severe first, then the newest. */
export function listFindings(sql: SqlStorage, filter: FindingFilter, lastRun: string | undefined): FindingRecord[] {
  const people = filter.people === null ? null : JSON.stringify(filter.people);
  return sql
    .exec<FindingRow>(
      `SELECT * FROM findings
       WHERE (? IS NULL OR person_id IN (SELECT value FROM json_each(?)))
         AND detector IN (SELECT value FROM json_each(?)) AND (? = 0 OR status = 'open')
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END,
         CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
         (last_seen = COALESCE(?, '')) DESC, first_seen DESC, finding_id
       LIMIT ?`,
      people,
      people,
      JSON.stringify(filter.detectors),
      filter.openOnly ? 1 : 0,
      lastRun ?? null,
      FINDINGS_LISTED,
    )
    .toArray()
    .map((row) => findingRecord(row, lastRun));
}

/**
 * A person's deletion (#1436), before their findings go: alerts about them
 * that wait are dropped, and no sent one still names them.
 */
export function forgetFindingAlerts(sql: SqlStorage, personId: string): void {
  sql.exec("DELETE FROM insight_deliveries WHERE insight_id IN (SELECT finding_id FROM findings WHERE person_id = ?)", personId);
}
