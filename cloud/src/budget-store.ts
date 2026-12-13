/**
 * Budgets (#1434) in an organization's telemetry store: the tables, billed
 * spend over the store's rollups and seat ledger, and the rows a budget keeps.
 * Plain functions over the object's SQL so `OrgTelemetry` only adds what needs
 * the network (the directory, secrets, delivery).
 */

import {
  channelView,
  forecastOf,
  monthEnd,
  monthOf,
  monthStart,
  percentOf,
  tomorrowInMonth,
  type BudgetTarget,
  type ChannelKind,
  type ChannelView,
  type Spend,
  type StoredChannel,
} from "./budgets";
import { addDays, seatCostIn, type Seat } from "./seat-cost";

export const BUDGET_SCHEMA = [
  // Monthly budgets on billed spend (#1434). Archived, never deleted. At most
  // one active budget per target. Channels hold Slack and webhook URLs and
  // signing secrets sealed under the org's secrets key, never in the clear.
  `CREATE TABLE IF NOT EXISTS budgets (
    budget_id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('org', 'team', 'person')),
    target_id TEXT NOT NULL,
    month_microusd INTEGER NOT NULL CHECK (month_microusd > 0),
    thresholds TEXT NOT NULL,
    channels TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    last_failure_at TEXT,
    last_failure_channel TEXT,
    last_failure_error TEXT
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS budgets_target ON budgets (target_kind, target_id) WHERE archived_at IS NULL",
  // A threshold fires once per budget per month: this row is that once.
  `CREATE TABLE IF NOT EXISTS budget_alerts (
    budget_id TEXT NOT NULL,
    month TEXT NOT NULL,
    threshold INTEGER NOT NULL,
    fired_at TEXT NOT NULL,
    spent_microusd INTEGER NOT NULL,
    unpriced_turns INTEGER NOT NULL,
    PRIMARY KEY (budget_id, month, threshold)
  )`,
  // One per channel per alert. `next_at` is epoch ms; a claimed delivery has
  // it moved before it is sent, so two runs never send it twice.
  `CREATE TABLE IF NOT EXISTS budget_deliveries (
    delivery_id TEXT PRIMARY KEY,
    budget_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    month TEXT NOT NULL,
    threshold INTEGER NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'dropped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    last_error TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS budget_deliveries_due ON budget_deliveries (status, next_at)",
];

/** A `budgets` row as SQL returns it. */
export type BudgetRow = {
  budget_id: string;
  target_kind: BudgetTarget;
  target_id: string;
  month_microusd: number;
  thresholds: string;
  channels: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  last_failure_at: string | null;
  last_failure_channel: string | null;
  last_failure_error: string | null;
};

export interface BudgetFailure {
  at: string;
  channel_id: string;
  kind: ChannelKind | null;
  error: string;
}

/** A budget as responses show it: channels masked. */
export interface BudgetRecord {
  budget_id: string;
  target_kind: BudgetTarget;
  target_id: string;
  month_microusd: number;
  thresholds: number[];
  channels: ChannelView[];
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  last_failure: BudgetFailure | null;
}

/** A budget with where it stands this month. */
export interface BudgetStatus extends BudgetRecord {
  month: string;
  spent: Spend;
  percent: number;
  forecast_microusd: number;
  /** Thresholds reached this month, each recorded once. */
  fired: number[];
  /** Thresholds in `fired` whose current crossing has an alert delivered on some channel. */
  sent: number[];
  /** Cumulative billed spend at the end of each day from the 1st to today. */
  days: { day: string; total_microusd: number }[];
}

export type ChannelInput =
  | { kind: "email"; people: string[] }
  | { kind: "slack"; url: string }
  | { kind: "webhook"; url: string }
  | { channel_id: string };

export const storedChannels = (row: Pick<BudgetRow, "channels">): StoredChannel[] => JSON.parse(row.channels) as StoredChannel[];
export const thresholdsOf = (row: Pick<BudgetRow, "thresholds">): number[] => JSON.parse(row.thresholds) as number[];

export function recordOf(row: BudgetRow): BudgetRecord {
  const channels = storedChannels(row);
  const failed = channels.find((channel) => channel.channel_id === row.last_failure_channel);
  return {
    budget_id: row.budget_id,
    target_kind: row.target_kind,
    target_id: row.target_id,
    month_microusd: row.month_microusd,
    thresholds: thresholdsOf(row),
    channels: channels.map(channelView),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
    last_failure:
      row.last_failure_at && row.last_failure_channel && row.last_failure_error
        ? { at: row.last_failure_at, channel_id: row.last_failure_channel, kind: failed?.kind ?? null, error: row.last_failure_error }
        : null,
  };
}

export const budgetRow = (sql: SqlStorage, budgetId: string): BudgetRow | null =>
  sql.exec<BudgetRow>("SELECT * FROM budgets WHERE budget_id = ?", budgetId).toArray()[0] ?? null;

export const activeBudgets = (sql: SqlStorage): BudgetRow[] =>
  sql.exec<BudgetRow>("SELECT * FROM budgets WHERE archived_at IS NULL ORDER BY created_at, budget_id").toArray();

const PEOPLE = "(? IS NULL OR person_id IN (SELECT value FROM json_each(?)))";
const peopleBinds = (people: string[] | null) => {
  const list = people === null ? null : JSON.stringify(people);
  return [list, list] as const;
};
/** Each turn's reported cost, else its estimate, added up per turn (`rollup_daily.cost_microusd`). */
const API_KEY_COST = "CASE WHEN billing_mode = 'api_key' THEN cost_microusd END";

/** The target people's seats open on any day from `from` to `to`. */
function seatsIn(sql: SqlStorage, people: string[] | null, from: string, to: string): Seat[] {
  return sql
    .exec<Seat>(
      `SELECT * FROM seats WHERE started_on <= ? AND (ended_on IS NULL OR ended_on > ?) AND ${PEOPLE}`,
      to,
      from,
      ...peopleBinds(people),
    )
    .toArray();
}

/** `api_key` cost per day from `from` to `to`. */
function apiKeyDays(sql: SqlStorage, people: string[] | null, from: string, to: string): Map<string, number> {
  const rows = sql
    .exec<{ day: string; cost: number }>(
      `SELECT day, TOTAL(${API_KEY_COST}) AS cost FROM rollup_daily WHERE day >= ? AND day <= ? AND ${PEOPLE} GROUP BY day`,
      from,
      to,
      ...peopleBinds(people),
    )
    .toArray();
  return new Map(rows.map((row) => [row.day, Math.round(row.cost)]));
}

/** Billed spend this month to `today`: `api_key` cost plus prorated seats. Nothing else ever counts. */
export function billedSpendOf(sql: SqlStorage, people: string[] | null, today: string): Spend {
  const start = monthStart(today);
  const row = sql
    .exec<{ cost: number; unpriced: number }>(
      `SELECT TOTAL(${API_KEY_COST}) AS cost, TOTAL(CASE WHEN billing_mode = 'api_key' THEN unpriced_turns END) AS unpriced
       FROM rollup_daily WHERE day >= ? AND day <= ? AND ${PEOPLE}`,
      start,
      today,
      ...peopleBinds(people),
    )
    .toArray()[0];
  const apiKey = Math.round(row?.cost ?? 0);
  const seats = seatsIn(sql, people, start, today).reduce((sum, seat) => sum + seatCostIn(seat, start, today, today), 0);
  return { api_key_microusd: apiKey, seats_microusd: seats, total_microusd: apiKey + seats, unpriced_turns: Math.round(row?.unpriced ?? 0) };
}

/** Where a budget stands on `today`, for the people it covers. */
export function statusOf(sql: SqlStorage, row: BudgetRow, people: string[] | null, today: string): BudgetStatus {
  const start = monthStart(today);
  const month = monthOf(today);
  const spent = billedSpendOf(sql, people, today);
  const lastWeek = apiKeyDays(sql, people, addDays(today, -6), today);
  const apiKeyLast7 = [...lastWeek.values()].reduce((sum, cost) => sum + cost, 0);
  const tomorrow = tomorrowInMonth(today);
  const end = monthEnd(today);
  const seats = seatsIn(sql, people, start, end);
  const seatsRest =
    tomorrow === null
      ? 0
      : seats
          .filter((seat) => seat.started_on <= today && (seat.ended_on === null || seat.ended_on > today))
          .reduce((sum, seat) => sum + seatCostIn(seat, tomorrow, end, end), 0);
  const daily = apiKeyDays(sql, people, start, today);
  const days: BudgetStatus["days"] = [];
  let apiKey = 0;
  for (let day = start; day <= today; day = addDays(day, 1)) {
    apiKey += daily.get(day) ?? 0;
    const seatCost = seats.reduce((sum, seat) => sum + seatCostIn(seat, start, day, today), 0);
    days.push({ day, total_microusd: apiKey + seatCost });
  }
  const fired = sql
    .exec<{ threshold: number }>("SELECT threshold FROM budget_alerts WHERE budget_id = ? AND month = ? ORDER BY threshold", row.budget_id, month)
    .toArray()
    .map((alert) => alert.threshold);
  // A delivery counts for the crossing that stands: one queued before its
  // threshold was reset and fired again belongs to the old crossing.
  const sent = sql
    .exec<{ threshold: number }>(
      `SELECT DISTINCT d.threshold FROM budget_deliveries d
       JOIN budget_alerts a ON a.budget_id = d.budget_id AND a.month = d.month AND a.threshold = d.threshold
       WHERE d.budget_id = ? AND d.month = ? AND d.status = 'delivered' AND d.created_at >= a.fired_at
       ORDER BY d.threshold`,
      row.budget_id,
      month,
    )
    .toArray()
    .map((delivery) => delivery.threshold);
  return {
    ...recordOf(row),
    month,
    spent,
    percent: percentOf(spent.total_microusd, row.month_microusd),
    forecast_microusd: forecastOf(spent.total_microusd, apiKeyLast7, seatsRest, today),
    fired,
    sent,
    days,
  };
}

/** Thresholds fired this month, as a set. */
export const firedIn = (sql: SqlStorage, budgetId: string, month: string): Set<number> =>
  new Set(
    sql
      .exec<{ threshold: number }>("SELECT threshold FROM budget_alerts WHERE budget_id = ? AND month = ?", budgetId, month)
      .toArray()
      .map((row) => row.threshold),
  );

/** A `budget_deliveries` row. */
export type DeliveryRow = {
  delivery_id: string;
  budget_id: string;
  channel_id: string;
  kind: ChannelKind;
  month: string;
  threshold: number;
  payload: string;
  status: "pending" | "delivered" | "failed" | "dropped";
  attempts: number;
  next_at: number;
  created_at: string;
  delivered_at: string | null;
  last_error: string | null;
};
