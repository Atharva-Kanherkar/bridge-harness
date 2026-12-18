/**
 * Playbooks (Team Dashboard 16): shared rules and recommendations an admin
 * writes by hand, a team member proposes, or (later) an agent drafts, kept in
 * the organization's telemetry store. A playbook is a candidate until an
 * admin of its target publishes, dismisses or the author withdraws it; once
 * published it is active until retired. Publishing a rule writes a
 * `taste_rule` record on the target owner (`playbook-routes.ts`); this file
 * only keeps the queue.
 */

export const PLAYBOOK_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS playbooks (
    playbook_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    target_owner_id TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    rule_kind TEXT,
    path_globs TEXT NOT NULL,
    required INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    primary_metric TEXT,
    harness TEXT,
    model TEXT,
    evidence TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    author_person_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    comment TEXT,
    published_at TEXT,
    published_record_id TEXT,
    retired_at TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS playbooks_status ON playbooks (status, created_at)",
  "CREATE INDEX IF NOT EXISTS playbooks_author ON playbooks (author_person_id, status)",
  "CREATE INDEX IF NOT EXISTS playbooks_target ON playbooks (target_owner_id, status)",
  // One open playbook per kind, target and text: a second is a duplicate.
  `CREATE UNIQUE INDEX IF NOT EXISTS playbooks_open_hash ON playbooks (content_hash)
    WHERE status IN ('candidate', 'active', 'flagged')`,
  // The before and after card of each live playbook, as the daily job last
  // computed it, and why the job flagged it (#1440 P6).
  `CREATE TABLE IF NOT EXISTS playbook_results (
    playbook_id TEXT PRIMARY KEY,
    computed_at TEXT NOT NULL,
    result TEXT NOT NULL,
    flag_reason TEXT
  )`,
  // What one admin fetched for a model to draft a playbook from (#1440 P1):
  // the digest, which id each label stands for, and the strings in it that
  // came from devices or people. Used once, kept 24 hours.
  `CREATE TABLE IF NOT EXISTS playbook_contexts (
    context_id TEXT PRIMARY KEY,
    target_owner_id TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    digest TEXT NOT NULL,
    labels TEXT NOT NULL,
    untrusted TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    level INTEGER NOT NULL DEFAULT 0,
    scope TEXT,
    tools TEXT NOT NULL DEFAULT '[]'
  )`,
];

/** Read from telemetry: they go when it is erased. */
export const PLAYBOOK_TELEMETRY_TABLES = ["playbook_contexts"] as const;

export const PLAYBOOK_KINDS = ["rule", "mcp_setup", "model_default"] as const;
export type PlaybookKind = (typeof PLAYBOOK_KINDS)[number];
export const PLAYBOOK_SOURCES = ["manual", "member", "agent"] as const;
export type PlaybookSource = (typeof PLAYBOOK_SOURCES)[number];
export const PLAYBOOK_STATUSES = ["candidate", "active", "flagged", "dismissed", "withdrawn", "retired"] as const;
export type PlaybookStatus = (typeof PLAYBOOK_STATUSES)[number];
export const OPEN_PLAYBOOK_STATUSES: readonly PlaybookStatus[] = ["candidate"];
export const LIVE_PLAYBOOK_STATUSES: readonly PlaybookStatus[] = ["active", "flagged"];
export const RULE_KINDS = ["code_prefer", "review_prefer", "review_avoid"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export const METRIC_KINDS = ["tool_failure_rate", "turn_failure_rate", "denial_rate", "cost_per_session"] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];

/** The number a playbook is meant to move, fixed when it is published. */
export type PrimaryMetric = { kind: "tool_failure_rate"; tool: string } | { kind: Exclude<MetricKind, "tool_failure_rate"> };

/**
 * A session a playbook points to. An agent's draft (#1440 P2) keeps a
 * snapshot of what each label it cited stood for, findings included.
 */
export interface Evidence {
  kind: "session" | "finding";
  id: string;
  label?: string;
  text?: string;
}

/** Open candidates one person may have at once. */
export const MAX_OPEN_PROPOSALS = 5;
/** Closed playbooks a list returns, newest first. */
export const CLOSED_LISTED = 200;

export type PlaybookRow = {
  playbook_id: string;
  kind: PlaybookKind;
  source: PlaybookSource;
  status: PlaybookStatus;
  target_owner_id: string;
  target_kind: "team" | "org";
  title: string;
  text: string;
  rule_kind: RuleKind | null;
  path_globs: string;
  required: number;
  reason: string | null;
  primary_metric: string | null;
  harness: string | null;
  model: string | null;
  evidence: string;
  content_hash: string;
  author_person_id: string;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
  published_at: string | null;
  published_record_id: string | null;
  retired_at: string | null;
  replaces_suggested: string | null;
};

export const PLAYBOOK_COLUMNS =
  "playbook_id, kind, source, status, target_owner_id, target_kind, title, text, rule_kind, path_globs, required, reason, primary_metric, harness, model, evidence, content_hash, author_person_id, created_at, updated_at, decided_by, decided_at, comment, published_at, published_record_id, retired_at, replaces_suggested";

/** A playbook as the API answers it. */
export interface Playbook {
  playbook_id: string;
  kind: PlaybookKind;
  source: PlaybookSource;
  status: PlaybookStatus;
  target_owner_id: string;
  target_kind: "team" | "org";
  title: string;
  text: string;
  rule_kind: RuleKind | null;
  path_globs: string[];
  required: boolean;
  reason: string | null;
  primary_metric: PrimaryMetric | null;
  harness: string | null;
  model: string | null;
  evidence: Evidence[];
  author_person_id: string;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
  published_at: string | null;
  published_record_id: string | null;
  retired_at: string | null;
  /** The live playbook an agent's draft suggests it replaces (#1440 P2). */
  replaces_suggested: string | null;
}

/** What a new playbook holds, checked by the route. */
export interface PlaybookInput {
  kind: PlaybookKind;
  source: PlaybookSource;
  target_owner_id: string;
  target_kind: "team" | "org";
  title: string;
  text: string;
  rule_kind: RuleKind | null;
  path_globs: string[];
  required: boolean;
  reason: string | null;
  primary_metric: PrimaryMetric | null;
  harness: string | null;
  model: string | null;
  evidence: Evidence[];
  author_person_id: string;
  replaces_suggested?: string | null;
}

/** What a publisher may change before publishing. */
export interface PlaybookEdits {
  title?: string;
  text?: string;
  rule_kind?: RuleKind;
  path_globs?: string[];
  required?: boolean;
  primary_metric?: PrimaryMetric | null;
}

export type PlaybookRefusal = "not_found" | "playbook_closed" | "playbook_duplicate" | "too_many_proposals" | "playbook_busy";

/** How long a publish holds its candidate while it writes the rule record. */
export const PUBLISH_HOLD_MS = 2 * 60 * 1000;

/** The kv key a publish in progress holds a candidate under. */
export const publishHoldKey = (playbookId: string) => `playbook_publishing:${playbookId}`;

/**
 * What a member sees of a live playbook that reaches them: the rule as it
 * reaches their agent, never the evidence, reason or people behind it.
 */
export type ReachingPlaybook = Pick<
  Playbook,
  "playbook_id" | "kind" | "status" | "target_owner_id" | "target_kind" | "title" | "text" | "rule_kind" | "path_globs" | "required" | "harness" | "model" | "created_at" | "published_at"
>;

export function reachingView(playbook: Playbook): ReachingPlaybook {
  const { playbook_id, kind, status, target_owner_id, target_kind, title, text, rule_kind, path_globs, required, harness, model, created_at, published_at } = playbook;
  return { playbook_id, kind, status, target_owner_id, target_kind, title, text, rule_kind, path_globs, required, harness, model, created_at, published_at };
}

export const newPlaybookId = () => `pbk_${crypto.randomUUID().replaceAll("-", "")}`;

export function playbookOf(row: PlaybookRow): Playbook {
  return {
    ...row,
    path_globs: JSON.parse(row.path_globs) as string[],
    required: row.required !== 0,
    primary_metric: row.primary_metric === null ? null : (JSON.parse(row.primary_metric) as PrimaryMetric),
    evidence: JSON.parse(row.evidence) as Evidence[],
  };
}

export function playbookRow(sql: SqlStorage, playbookId: string): PlaybookRow | null {
  return sql.exec<PlaybookRow>(`SELECT ${PLAYBOOK_COLUMNS} FROM playbooks WHERE playbook_id = ?`, playbookId).toArray()[0] ?? null;
}

/**
 * Text as two playbooks are compared: case, spacing and trailing punctuation
 * do not make a second one new.
 */
export function normalizedText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!\s]+$/, "")
    .trim();
}

/** The duplicate key: kind, target and normalized text. */
export async function contentHash(kind: PlaybookKind, targetOwnerId: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${kind}\u0000${targetOwnerId}\u0000${normalizedText(text)}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The open or live playbook with this hash, if any. */
export function duplicateOf(sql: SqlStorage, hash: string, except: string | null = null): string | null {
  return (
    sql
      .exec<{ playbook_id: string }>(
        "SELECT playbook_id FROM playbooks WHERE content_hash = ? AND status IN ('candidate', 'active', 'flagged') AND playbook_id <> ?",
        hash,
        except ?? "",
      )
      .toArray()[0]?.playbook_id ?? null
  );
}

export function openProposalsOf(sql: SqlStorage, personId: string): number {
  return sql
    .exec<{ open: number }>("SELECT COUNT(*) AS open FROM playbooks WHERE author_person_id = ? AND source = 'member' AND status = 'candidate'", personId)
    .one().open;
}

/** Insert a new playbook as a candidate, or active when `publishedRecordId` is given. */
export function insertPlaybook(sql: SqlStorage, id: string, input: PlaybookInput, hash: string, at: string): void {
  sql.exec(
    `INSERT INTO playbooks (${PLAYBOOK_COLUMNS})
     VALUES (?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
    id,
    input.kind,
    input.source,
    input.target_owner_id,
    input.target_kind,
    input.title,
    input.text,
    input.rule_kind,
    JSON.stringify(input.path_globs),
    input.required ? 1 : 0,
    input.reason,
    input.primary_metric === null ? null : JSON.stringify(input.primary_metric),
    input.harness,
    input.model,
    JSON.stringify(input.evidence),
    hash,
    input.author_person_id,
    at,
    at,
    input.replaces_suggested ?? null,
  );
}

/** A candidate with the publisher's edits applied, as it will be published. */
export function withEdits(row: PlaybookRow, edits: PlaybookEdits): PlaybookRow {
  return {
    ...row,
    title: edits.title ?? row.title,
    text: edits.text ?? row.text,
    rule_kind: row.kind === "rule" ? (edits.rule_kind ?? row.rule_kind) : null,
    path_globs: edits.path_globs === undefined ? row.path_globs : JSON.stringify(edits.path_globs),
    required: row.kind === "rule" && (edits.required ?? row.required !== 0) ? 1 : 0,
    primary_metric: edits.primary_metric === undefined ? row.primary_metric : edits.primary_metric === null ? null : JSON.stringify(edits.primary_metric),
  };
}
