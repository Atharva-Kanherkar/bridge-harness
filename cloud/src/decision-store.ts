/**
 * The plan decision queue's tables and reads (#1435), in the organization's
 * telemetry store. The rules are pure (`decision-rules.ts`); this file reads
 * what they need from the rollups and keeps their proposals and the members'
 * requests in one queue that a person decides.
 */

import { addDays } from "./seat-cost";
import { PEAK_WEEKS, WINDOW_DAYS, type DecisionSettings, type RuleSeat, type SeatFacts, type SkipReason } from "./decision-rules";

export const DECISION_SCHEMA = [
  // One row per proposal or request. Decided rows stay: they are the history and the cooldown.
  `CREATE TABLE IF NOT EXISTS decisions (
    decision_id TEXT PRIMARY KEY,
    seat_id TEXT,
    person_id TEXT,
    harness TEXT,
    kind TEXT NOT NULL,
    evidence TEXT NOT NULL,
    reason_text TEXT NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    plan TEXT,
    plan_label TEXT,
    monthly_microusd INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    comment TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS decisions_status ON decisions (status, created_at)",
  "CREATE INDEX IF NOT EXISTS decisions_person ON decisions (person_id, harness, status)",
  // At most one open request per person and harness.
  `CREATE UNIQUE INDEX IF NOT EXISTS decisions_open_request ON decisions (person_id, harness)
    WHERE source = 'request' AND status IN ('pending', 'held')`,
];

export const DECISION_KINDS = ["upgrade", "downgrade", "cancel", "budget_warning", "new_seat", "change"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export const REQUEST_KINDS = ["new_seat", "change", "cancel"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];
export type DecisionStatus = "pending" | "held" | "approved" | "dismissed" | "withdrawn" | "expired";
export const OPEN_STATUSES: readonly DecisionStatus[] = ["pending", "held"];

export type DecisionRow = {
  decision_id: string;
  seat_id: string | null;
  person_id: string | null;
  harness: string | null;
  kind: DecisionKind;
  evidence: string;
  reason_text: string;
  status: DecisionStatus;
  source: "rule" | "request";
  plan: string | null;
  plan_label: string | null;
  monthly_microusd: number | null;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
};

export type DecisionRecord = Omit<DecisionRow, "evidence"> & { evidence: Record<string, unknown> };

export const DECISION_COLUMNS =
  "decision_id, seat_id, person_id, harness, kind, evidence, reason_text, status, source, plan, plan_label, monthly_microusd, created_at, updated_at, decided_by, decided_at, comment";

/** The organization's latest price on a plan: the default when a decision opens a seat on it. */
export const latestPrice = (sql: SqlStorage, harness: string, plan: string): number | null =>
  sql
    .exec<{ monthly_microusd: number }>(
      "SELECT monthly_microusd FROM seats WHERE harness = ? AND plan = ? ORDER BY created_at DESC, seat_id DESC LIMIT 1",
      harness,
      plan,
    )
    .toArray()[0]?.monthly_microusd ?? null;

export const recordOfDecision = (row: DecisionRow): DecisionRecord => ({ ...row, evidence: JSON.parse(row.evidence) as Record<string, unknown> });

export function decisionRow(sql: SqlStorage, decisionId: string): DecisionRow | null {
  return sql.exec<DecisionRow>(`SELECT ${DECISION_COLUMNS} FROM decisions WHERE decision_id = ?`, decisionId).toArray()[0] ?? null;
}

export const newDecisionId = () => `dec_${crypto.randomUUID().replaceAll("-", "")}`;

/** A seat the run skipped, and why. */
export interface SkippedSeat {
  seat_id: string;
  person_id: string;
  harness: string;
  reason: SkipReason;
}

/** One proposal of a run, and what the run does with it. */
export interface ProposedItem {
  kind: DecisionKind;
  seat_id: string | null;
  person_id: string | null;
  harness: string | null;
  plan: string | null;
  monthly_microusd: number | null;
  reason_text: string;
  action: "create" | "update";
}

/** What a run proposed, skipped and changed. Skips are listed, not hidden. */
export interface RunReport {
  at: string;
  today: string;
  dry_run: boolean;
  seats: number;
  proposed: ProposedItem[];
  created: number;
  updated: number;
  expired: number;
  skipped_counts: Record<SkipReason, number>;
  /** The first `SKIPPED_LISTED` skips; `skipped_counts` has them all. */
  skipped: SkippedSeat[];
}

export const SKIPPED_LISTED = 500;

/** The latest day anyone sent anything for each harness: usage, a plan reading. */
export function harnessLastDays(sql: SqlStorage): Map<string, string> {
  const latest = new Map<string, string>();
  const rows = sql
    .exec<{ harness: string; day: string | null }>(
      `SELECT harness, MAX(day) AS day FROM (
         SELECT harness, MAX(day) AS day FROM rollup_daily GROUP BY harness
         UNION ALL SELECT harness, MAX(day) AS day FROM rollup_quota_daily GROUP BY harness
         UNION ALL SELECT harness, MAX(substr(at, 1, 10)) AS day FROM quota_latest GROUP BY harness
       ) GROUP BY harness`,
    )
    .toArray();
  for (const row of rows) if (row.day !== null) latest.set(row.harness, row.day);
  return latest;
}

/** What the rules need about one seat's person and harness as of `today`. */
export function factsFor(sql: SqlStorage, seat: RuleSeat, today: string, seen: boolean, harnessLastDay: string | null): SeatFacts {
  const from30 = addDays(today, -(WINDOW_DAYS - 1));
  const fromPrev = addDays(today, -(2 * WINDOW_DAYS - 1));
  const toPrev = addDays(today, -WINDOW_DAYS);
  const peakIn = (from: string, to: string) =>
    sql
      .exec<{ peak: number | null }>(
        `SELECT MAX(peak) AS peak FROM rollup_quota_daily WHERE person_id = ? AND harness = ? AND "window" = '7d' AND day BETWEEN ? AND ?`,
        seat.person_id,
        seat.harness,
        from,
        to,
      )
      .one().peak;
  const usageIn = (from: string, to: string) =>
    sql
      .exec<{ days: number; sessions: number | null }>(
        `SELECT COUNT(DISTINCT CASE WHEN sessions > 0 OR turns > 0 THEN day END) AS days, SUM(sessions) AS sessions
         FROM rollup_daily WHERE person_id = ? AND harness = ? AND day BETWEEN ? AND ?`,
        seat.person_id,
        seat.harness,
        from,
        to,
      )
      .one();
  const weekly: (number | null)[] = [];
  for (let week = 0; week < PEAK_WEEKS; week += 1) weekly.push(peakIn(addDays(today, -(7 * week + 6)), addDays(today, -7 * week)));
  const recent = usageIn(from30, today);
  const before = usageIn(fromPrev, toPrev);
  const capHits = sql
    .exec<{ hits: number }>(
      "SELECT COUNT(DISTINCT slot) AS hits FROM quota_cap_hits WHERE person_id = ? AND harness = ? AND day BETWEEN ? AND ?",
      seat.person_id,
      seat.harness,
      from30,
      today,
    )
    .one().hits;
  const decided = sql
    .exec<{ day: string | null }>(
      `SELECT MAX(substr(decided_at, 1, 10)) AS day FROM decisions
       WHERE person_id = ? AND harness = ? AND status IN ('approved', 'dismissed')`,
      seat.person_id,
      seat.harness,
    )
    .one().day;
  return {
    seen,
    harness_last_day: harnessLastDay,
    weekly_peaks: weekly,
    peak_30d: peakIn(from30, today),
    peak_prev_30d: peakIn(fromPrev, toPrev),
    cap_hits_30d: capHits,
    // No telemetry event records a rate-limit error yet (#1435): unknown, never zero.
    rate_limit_days_30d: null,
    active_days_30d: recent.days,
    active_days_prev_30d: before.days,
    sessions_30d: recent.sessions ?? 0,
    last_decided_on: decided,
  };
}

/** The settings as stored, over the defaults, so a setting added later has its default. */
export const storedSettings = (stored: Partial<DecisionSettings> | undefined, defaults: DecisionSettings): DecisionSettings => ({ ...defaults, ...stored });
