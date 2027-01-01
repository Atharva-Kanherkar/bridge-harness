/**
 * Org insights (#1437) in an organization's telemetry store: the tables and
 * the rows they keep. Plain functions over the object's SQL, as for budgets,
 * so `OrgTelemetry` only adds what needs the network (secrets, delivery).
 *
 * A context is what one person fetched for a model to read: its digest and
 * which person each `Person N` label stands for. It is kept 24 hours and used
 * once. An insight is a checked report, at most one per scope and period.
 */

import { channelView, type ChannelView, type StoredChannel } from "./budgets";
import { labelsIn, reportStrings, type InsightReport } from "./insights";
import type { DayRange } from "./org-telemetry";

export const INSIGHT_SCHEMA = [
  // What a model was given (#1437): the digest and the label map. Single use.
  `CREATE TABLE IF NOT EXISTS insight_contexts (
    context_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    period_from TEXT NOT NULL,
    period_to TEXT NOT NULL,
    digest TEXT NOT NULL,
    labels TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  // Checked reports. A newer one for the same scope and period replaces it.
  `CREATE TABLE IF NOT EXISTS insights (
    insight_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    period_from TEXT NOT NULL,
    period_to TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    report TEXT NOT NULL,
    labels TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS insights_scope_period ON insights (scope, period_from, period_to)",
  "CREATE INDEX IF NOT EXISTS insights_newest ON insights (period_to DESC, created_at DESC, insight_id)",
  // One per digest channel per org insight, sent and retried as budget alerts are.
  `CREATE TABLE IF NOT EXISTS insight_deliveries (
    delivery_id TEXT PRIMARY KEY,
    insight_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'dropped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    last_error TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS insight_deliveries_due ON insight_deliveries (status, next_at)",
];

/** The tables an erase empties. */
export const INSIGHT_TABLES = ["insight_contexts", "insights", "insight_deliveries"] as const;

export type InsightContextRow = {
  context_id: string;
  scope: string;
  period_from: string;
  period_to: string;
  digest: string;
  labels: string;
  created_by: string;
  created_at: string;
  expires_at: number;
};

export type InsightRow = {
  insight_id: string;
  scope: string;
  period_from: string;
  period_to: string;
  harness: string;
  model: string;
  report: string;
  labels: string;
  created_by: string;
  created_at: string;
};

export type InsightDeliveryRow = {
  delivery_id: string;
  insight_id: string;
  channel_id: string;
  kind: string;
  payload: string;
  status: "pending" | "delivered" | "failed" | "dropped";
  attempts: number;
  next_at: number;
  created_at: string;
  delivered_at: string | null;
  last_error: string | null;
};

/** An insight as the store hands it to the Worker: `labels` maps each label to a person id. */
export interface InsightRecord {
  insight_id: string;
  scope: string;
  period: DayRange;
  harness: string;
  model: string;
  report: InsightReport;
  labels: Record<string, string>;
  created_by: string;
  created_at: string;
}

export const insightRecord = (row: InsightRow): InsightRecord => ({
  insight_id: row.insight_id,
  scope: row.scope,
  period: { from: row.period_from, to: row.period_to },
  harness: row.harness,
  model: row.model,
  report: JSON.parse(row.report) as InsightReport,
  labels: JSON.parse(row.labels) as Record<string, string>,
  created_by: row.created_by,
  created_at: row.created_at,
});

/** The digest channels as kept: Slack and webhook URLs sealed. */
export interface InsightSettings {
  channels: StoredChannel[];
  /** The last delivery that failed, so the console can say so. */
  last_failure: { at: string; channel_id: string; kind: string; error: string } | null;
}

export const NO_INSIGHT_SETTINGS: InsightSettings = { channels: [], last_failure: null };

export interface InsightSettingsView {
  channels: ChannelView[];
  last_failure: InsightSettings["last_failure"];
}

export const insightSettingsView = (settings: InsightSettings): InsightSettingsView => ({
  channels: settings.channels.map(channelView),
  last_failure: settings.last_failure,
});

/** Why a post was refused, before anything is stored. */
export type InsightRefusal = "context_not_found";

/**
 * Insights in scope for one reader: every one, or only these scope keys.
 * `unnamed` are scopes the reader gets only the reports of that mention no
 * person: a member may read shared totals, never what someone else did.
 */
export type InsightFilter = { all: true } | { all: false; scopes: string[]; unnamed: string[] };

/** Whether a report mentions anyone, by the `Person N` labels that are all it can know people by. */
export const mentionsPeople = (report: InsightReport): boolean => reportStrings(report).some((text) => labelsIn(text).length > 0);

/** Whether `filter` lets its reader have this insight. */
export const mayReadInsight = (filter: InsightFilter, insight: Pick<InsightRecord, "scope" | "report">): boolean =>
  filter.all || filter.scopes.includes(insight.scope) || (filter.unnamed.includes(insight.scope) && !mentionsPeople(insight.report));

/** Remove `personId` from a label map, keeping every other entry. */
export function withoutPerson(labels: Record<string, string>, personId: string): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([, id]) => id !== personId));
}
