import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { parsePolicy } from "./directory";
import { publicPolicy, type TelemetryLevel } from "./policy";
import { CONTENT_TABLES, deleteEvents, deletePersonRows, nextRetentionAt, RETENTION, retentionCutoff, TELEMETRY_TABLES } from "./telemetry-lifecycle";
import { newWrappedKey, openBody, sealBody, unwrapKey, wrappingKeyBytes, type WrappedKey } from "./telemetry-content";
import {
  activeBudgets,
  BUDGET_SCHEMA,
  budgetRow,
  firedIn,
  billedSpendOf,
  recordOf,
  statusOf,
  storedChannels,
  thresholdsOf,
  type BudgetRecord,
  type BudgetRow,
  type BudgetStatus,
  type ChannelInput,
  type DeliveryRow,
} from "./budget-store";
import {
  alertMessage,
  backoffMs,
  DELIVERY_ATTEMPTS,
  DELIVERY_TIMEOUT_MS,
  dayOfMs,
  monthOf,
  newChannelId,
  newlyCrossed,
  newSigningSecret,
  nextHour,
  percentOf,
  signatureHeader,
  slackText,
  urlHint,
  type AlertFacts,
  type StoredChannel,
} from "./budgets";
import { fromBase64, iso, toBase64, toHex } from "./bytes";
import { bindings, checkSelect, QUERY_LIMITS, queryCell, queryCellBytes, QueryRefused, wrappedQuery, type CheckedQuery, type QueryAnswer, type QueryCell, type QueryProblem, type ViewScope } from "./telemetry-query";
import { insightMessage, judgeReport, type InsightReport, type Verdict } from "./insights";
import {
  INSIGHT_SCHEMA,
  INSIGHT_TABLES,
  insightRecord,
  insightSettingsView,
  mayReadInsight,
  NO_INSIGHT_SETTINGS,
  withoutPerson,
  type InsightContextRow,
  type InsightDeliveryRow,
  type InsightFilter,
  type InsightRecord,
  type InsightRefusal,
  type InsightRow,
  type InsightSettings,
  type InsightSettingsView,
} from "./insight-store";
import { teamSubtree } from "./telemetry-access";
import { activeDetectors, DEFAULT_FINDING_SETTINGS, detect, LOOKBACK_DAYS, mergeFindingSettings, type FindingSettings } from "./detectors";
import { describeFinding, digestText, type FindingText } from "./detectors/describe";
import {
  applyFindings,
  claimAlerts,
  FINDING_SCHEMA,
  findingRecord,
  forgetFindingAlerts,
  gatherFacts,
  listFindings,
  type FindingFilter,
  type FindingRecord,
  type FindingRow,
} from "./finding-store";
import { addDays } from "./seat-cost";
import { outcomesOf, type OutcomeCounts, type OutcomeLink, type OutcomeSession } from "./outcomes";
import { seatRoi, type RoiAnswer } from "./seat-roi";
import { isSeatHarness, OTHER_PLAN, suggestedPlan } from "./plans";
import {
  budgetWarningOf,
  DEFAULT_DECISION_SETTINGS,
  judgeSeat,
  mergeSettings,
  WINDOW_DAYS,
  nextLocalRun,
  type DecisionSettings,
  type SkipReason,
} from "./decision-rules";
import {
  DECISION_COLUMNS,
  DECISION_SCHEMA,
  decisionRow,
  factsFor,
  harnessLastDays,
  latestPrice,
  newDecisionId,
  recordOfDecision,
  SKIPPED_LISTED,
  storedSettings,
  type DecisionRecord,
  type DecisionRow,
  type ProposedItem,
  type RequestKind,
  type RunReport,
  type SkippedSeat,
} from "./decision-store";
import {
  duplicateOf,
  insertPlaybook,
  MAX_OPEN_PROPOSALS,
  CLOSED_LISTED as CLOSED_PLAYBOOKS_LISTED,
  openProposalsOf,
  PLAYBOOK_COLUMNS,
  PLAYBOOK_SCHEMA,
  PLAYBOOK_TELEMETRY_TABLES,
  playbookOf,
  publishHoldKey,
  PUBLISH_HOLD_MS,
  reachingView,
  type ReachingPlaybook,
  playbookRow,
  withEdits,
  type Playbook,
  type PlaybookEdits,
  type PlaybookInput,
  type PlaybookRefusal,
  type PlaybookRow,
  type PlaybookStatus,
} from "./playbook-store";
import { PLAYBOOK_CONTEXT_LIMITS, type ContextLabel, type PlaybookRaw, type PlaybookTelemetry } from "./playbook-context";

const PLAYBOOK_FIGURES_TTL_MS = PLAYBOOK_CONTEXT_LIMITS.figuresTtlMs;
const PLAYBOOK_FIGURES_MAX = PLAYBOOK_CONTEXT_LIMITS.figuresMax;
/** The contexts a person fetched, or whose figures may include them: every organization-wide one and every one that listed them. */
const CONTEXTS_OF_PERSON = `DELETE FROM playbook_contexts WHERE created_by = ?1 OR scope IS NULL
  OR EXISTS (SELECT 1 FROM json_each(playbook_contexts.scope) WHERE value = ?1)`;
import { judgeProposal, type PlaybookProposal, type ProposalVerdict } from "./playbook-proposal";
import {
  afterDaysFor,
  bytesOf,
  CONFLICT_OVERLAP,
  CONTEXT_BUDGET_TOKENS,
  flagReasonOf,
  MAX_MEASURED,
  measure,
  MEASURE_WINDOW_DAYS,
  overlap,
  shortfall,
  TEAM_HEADING,
  TEAM_RULES_MAX_BYTES,
  teamLine,
  tokensOf,
  type GroupStats,
  type MeasureResult,
  type WindowStats,
} from "./playbook-measure";
import {
  flagOf,
  seatCostIn,
  type DetectedSeat,
  type Seat,
  type SeatChange,
  type SeatCost,
  type SeatCursor,
  type SeatInput,
  type SeatRow,
  type SeatSummary,
} from "./seat-cost";

/**
 * One organization's agent telemetry: one SQLite-backed Durable Object per
 * organization, addressed by the organization id (#1426). A query, a nightly
 * job or an agent working on one object cannot reach another organization's
 * data, and deleting an organization's telemetry is deleting one object and
 * one R2 prefix.
 *
 * It trusts its caller. The Worker verifies the token, finds the person's
 * managing organization, works out the level and filters every event to it
 * (`telemetry-ingest.ts`) before anything reaches a stub.
 */

export const EVENT_KINDS = [
  "session.started",
  "session.ended",
  "turn.usage",
  "quota.reading",
  "presence.minute",
  "tool.completed",
  "approval.decided",
  "pr.linked",
  "turn.failed",
  "prompt",
  "reply",
  "tool.io",
  "rule.delivered",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const TOKEN_FIELDS = ["uncached_input", "cache_read", "cache_write", "output", "reasoning"] as const;
export type TokenField = (typeof TOKEN_FIELDS)[number];
export type Tokens = Partial<Record<TokenField, number>>;

export interface Cost {
  reported_microusd?: number;
  estimated_microusd?: number;
  price_source?: string;
}

export interface Quota {
  window?: "5h" | "7d" | "7d_model";
  used_percent?: number;
  resets_at?: string;
  plan?: string;
}

export interface ToolUse {
  name?: string;
  kind?: "builtin" | "mcp" | "skill" | "subagent";
  mcp_server?: string;
  success?: boolean;
  duration_ms?: number;
  error_class?: string;
}

export interface Approval {
  decision?: "allow" | "deny" | "auto";
  tool?: string;
}

import type { FailureReason } from "./failure-reasons";
export { FAILURE_REASONS, type FailureReason } from "./failure-reasons";

export interface TurnFailure {
  reason: FailureReason;
}

/** A team or organization rule a chat's packet carried (playbooks, #1440): ids only. */
export interface DeliveredRule {
  owner_id: string;
  record_id: string;
}

/** The most rules one `rule.delivered` event carries. */
export const MAX_DELIVERED_RULES = 32;

export interface PullRequest {
  repo?: string;
  number?: number;
  state?: string;
  /** Distinct findings of the Bridge reviews that finished on it; absent when none did. */
  findings?: number;
}

export interface Account {
  id?: string;
  label?: string;
  email?: string;
}

/**
 * One event of contract v1 (#1424), already validated and filtered to the
 * level. A field the source did not report is absent. `at` is ISO 8601 UTC
 * with milliseconds, as `Date.prototype.toISOString` writes it.
 */
export interface TelemetryEvent {
  event_id: string;
  kind: EventKind;
  at: string;
  session_id?: string;
  turn_id?: string;
  origin?: "bridge" | "import" | "otlp";
  harness?: string;
  harness_version?: string;
  account?: Account;
  model?: string;
  serving_model?: string;
  billing_mode?: "subscription" | "api_key" | "local" | "unknown";
  repo?: string;
  tokens?: Tokens;
  cost?: Cost;
  quota?: Quota;
  tool?: ToolUse;
  approval?: Approval;
  pr?: PullRequest;
  failure?: TurnFailure;
  rules?: DeliveredRule[];
  text?: string;
}

/** Who sent a batch, decided by the Worker from the token and the directory. */
export interface IngestSource {
  orgId: string;
  personId: string;
  deviceId: string;
  /** The person's teams in the organization and the teams those sit in, at ingest time. */
  teamIds: string[];
  level: TelemetryLevel;
}

export interface IngestResult {
  accepted: number;
  duplicates: number;
}

/** The store had more waiting than it could take in time: nothing was stored, try after `retry_after_s`. */
export interface IngestBusy {
  busy: true;
  retry_after_s: number;
}

/**
 * Answers from a store asked about an organization it does not belong to.
 * The Worker addresses each store by its organization id, so this is a bug,
 * never a person's doing; it stores and reads nothing.
 */
/** What `ingestMany` stored, batch by batch, and the busy answer that stopped it, if one did. */
export interface IngestManyResult {
  accepted: number[];
  busy: IngestBusy | null;
}

export interface OtherOrganization {
  refused: "another_organization";
}

const otherOrganization: OtherOrganization = { refused: "another_organization" };

/** One open seat's ROI row (Team Dashboard 17): the seat, its verdict and what its use was worth. */
export interface SeatRoiRow extends RoiAnswer {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  started_on: string;
  /** The person's `subscription` turn cost on the harness in the window, at list API prices; null when none was priced. */
  api_equivalent_microusd: number | null;
  /** What the seat cost over the window, prorated by day. */
  seat_cost_microusd: number;
}

/** Days in UTC, inclusive, as `YYYY-MM-DD`. */
export interface DayRange {
  from: string;
  to: string;
}

/** Sums over the rollups. A count is 0 when nothing happened; a sum nobody reported is null. */
export interface Totals {
  sessions: number;
  turns: number;
  tokens: Record<TokenField, number | null>;
  cost: { reported_microusd: number | null; estimated_microusd: number | null };
  unpriced_turns: number;
  active_minutes: number;
}

export interface Overview {
  totals: Totals;
  by_day: (Totals & { day: string })[];
  by_harness: (Totals & { harness: string | null })[];
  by_billing_mode: (Totals & { billing_mode: string | null })[];
  people_reporting: number;
}

/** The figures the Overview ranks and draws by (#1429). Billed and API-equivalent are never added together. */
export const BOARD_METRICS = ["sessions", "tokens", "billed", "api_equivalent"] as const;
export type BoardMetric = (typeof BOARD_METRICS)[number];

export interface Figures {
  sessions: number;
  /** Every token kind added up; null when no turn reported tokens. */
  tokens: number | null;
  /** API-key turns: the provider's reported cost, else the list-price estimate. 0 with no API-key turns. */
  billed_microusd: number;
  /** Subscription turns at list price: what they would cost on an API key. Not billed. Null when none was priced. */
  api_equivalent_microusd: number | null;
}

export interface HeatCell {
  /** Monday is 0, in the zone asked for. */
  weekday: number;
  hour: number;
  sessions: number;
  active_minutes: number;
  tokens: number | null;
  /** The three people with the most of each, for callers who may see names. */
  top?: Record<"sessions" | "active_minutes" | "tokens", { person_id: string; value: number }[]>;
}

/**
 * Cost two ways (#1540). `bridge_microusd` is turns Bridge ran;
 * `all_microusd` adds agents run outside Bridge (Claude Code or Codex in a
 * terminal, read from their transcripts at list price), which are
 * `outside_microusd` over `outside_turns`. Each is a turn's reported cost,
 * else Bridge's estimate; null when no turn in it was priced.
 */
export interface Ledgers {
  bridge_microusd: number | null;
  all_microusd: number | null;
  outside_microusd: number | null;
  outside_turns: number;
}

export interface Board extends Overview {
  kpis: Figures & { active_people: number; unpriced_turns: number; ledgers: Ledgers };
  trend: (Figures & { day: string; harness: string | null })[];
  heatmap: { tz: string; cells: HeatCell[] };
  /** Null for callers who may not see names. */
  pressure: {
    people: { person_id: string; harness: string | null; peak_7d: number | null; five_hour_hits: number }[];
    /** Harnesses with usage in the range that never sent a plan reading. */
    not_measured: (string | null)[];
  } | null;
  top: {
    people: Record<BoardMetric, { person_id: string; value: number }[]>;
    teams: Record<BoardMetric, { team_id: string; value: number }[]>;
    repositories: Record<BoardMetric, { repo: string | null; value: number }[]>;
    models: Record<BoardMetric, { model: string | null; value: number }[]>;
  } | null;
  /** Of the people asked about: who sent anything in the 14 days up to `to`, and who ever did. */
  reporting: { recent: string[]; ever: string[] } | null;
}

export interface BoardFilter {
  /** Whom to add up; null is everyone. */
  people: string[] | null;
  /** Teams the top list may name; null is every team. */
  teams: string[] | null;
  harness: string | null;
  /** An IANA zone the Worker checked. */
  tz: string;
  /** Whether the caller may see who: top people, pressure, the heatmap's names. */
  names: boolean;
  /** People to check for reporting; null asks nothing. */
  coverage: string[] | null;
}

export interface PersonView {
  /** Whether this person ever sent anything here, in any range. */
  known: boolean;
  totals: Totals;
  by_day: (Totals & { day: string })[];
  by_harness: (Totals & { harness: string | null })[];
  by_account: (Totals & {
    harness: string | null;
    account_id: string | null;
    account_label: string | null;
    account_email: string | null;
  })[];
  quota: {
    harness: string | null;
    account_id: string | null;
    account_label: string | null;
    account_email: string | null;
    window: string;
    used_percent: number | null;
    resets_at: string | null;
    plan: string | null;
    at: string;
  }[];
  kpis: PersonFigures & { unpriced_turns: number; active_days: number; ledgers: Ledgers };
  trend: (PersonFigures & { day: string; harness: string | null })[];
  models: { model: string | null; harness: string | null; turns: number; tokens: number | null; billed_microusd: number | null; api_equivalent_microusd: number | null }[];
  tools: ToolRow[];
  pressure: HarnessPressure[];
}

/** One harness on a person's row of the People list (#1430). Billed and API-equivalent are never added. */
export interface RosterHarness {
  harness: string | null;
  /** Sessions that called a model. */
  sessions: number;
  turns: number;
  tokens: number | null;
  /** API-key turns: reported cost, else estimated. Null when none was priced. */
  billed_microusd: number | null;
  /** Subscription turns at list price, not billed. Null when none was priced. */
  api_equivalent_microusd: number | null;
  api_key_turns: number;
  subscription_turns: number;
  /** The highest 7-day reading in the range; null with no 7-day reading. */
  peak_7d: number | null;
  /** 5-hour windows that reached 100%; null with no 5-hour reading. */
  five_hour_hits: number | null;
}

export interface RosterRow {
  person_id: string;
  /** Days with at least one turn. */
  active_days: number;
  /** Sessions that called a model. */
  sessions: number;
  turns: number;
  top_model: string | null;
  /** Anything stored in the 14 days up to `to`. */
  recent: boolean;
  /** A session that called a model in those 14 days. */
  recent_session: boolean;
  /** Anything ever stored. */
  ever: boolean;
  by_harness: RosterHarness[];
}

/** What the person page adds to `PersonView` (#1430). */
export interface PersonFigures {
  /** Sessions that called a model. */
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  active_minutes: number;
}

export interface ToolRow {
  kind: string | null;
  server: string | null;
  name: string | null;
  calls: number;
  failures: number;
  /** Calls that said whether they succeeded. */
  outcomes: number;
  /** Mean over the calls that sent a duration; null with none. */
  mean_duration_ms: number | null;
}

export interface HarnessPressure {
  harness: string | null;
  /** Whether any reading with a value arrived in the range. */
  measured: boolean;
  daily: { day: string; peak_7d: number | null; peak_5h: number | null }[];
  /** Weeks start on Monday. */
  weekly: { week: string; peak_7d: number | null }[];
  five_hour_hits: number | null;
  hit_days: { day: string; hits: number }[];
}

export interface SessionView {
  person_id: string;
  session_id: string;
  harness: string | null;
  repo: string | null;
  started_at: string;
  ended_at: string | null;
  turns: number;
  tokens_total: number | null;
  estimated_microusd: number | null;
  tool_calls: number;
  tool_failures: number;
  denials: number;
  has_text: boolean;
  /** From start to end; null until the session ends. */
  duration_ms: number | null;
  /** An agent run outside Bridge (Claude Code or Codex in a terminal), read from its transcript (#1540). */
  outside: boolean;
}

/** One page of a list, and the key of its last row when there is more. */
export interface Paged<Row, Key> {
  rows: Row[];
  next: Key | null;
}

/** How the sessions list is ordered, always largest first. */
export const SESSION_SORTS = ["started", "cost", "duration"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];

/** A session list's position: its sort, the last row's sort value, person and session. */
export type SessionKey = [sort: SessionSort, value: string | number, personId: string, sessionId: string];

/** What the sessions list keeps. `null` leaves a filter out. */
export interface SessionFilter {
  /** Whom the caller may see; `null` is everyone. */
  people: string[] | null;
  personId?: string | null;
  harness?: string | null;
  repo?: string | null;
  /** Sessions that called a model. */
  calledModel?: boolean;
  /** Only sessions with text, of these people; `null` is anyone's. */
  withText?: string[] | null | undefined;
  sort?: SessionSort;
}

/** One event of a session's timeline, without its text. A field the event did not carry is absent. */
export interface TimelineEvent {
  event_id: string;
  kind: EventKind;
  at: string;
  turn_id?: string;
  model?: string;
  serving_model?: string;
  billing_mode?: TelemetryEvent["billing_mode"];
  tokens?: Tokens;
  cost?: Cost;
  tool?: ToolUse;
  approval?: Approval;
  pr?: PullRequest;
  failure?: TurnFailure;
  rules?: DeliveredRule[];
  has_text: boolean;
}

export type TimelineKey = [at: string, eventId: string];

/** A prompt that matched a search; `snippet` marks matches between U+0002 and U+0003. */
export type PromptHit = {
  event_id: string;
  session_id: string | null;
  person_id: string;
  at: string;
  snippet: string;
};

/**
 * Which team work counts for (#1433). `recorded`: the teams in the event's
 * `team_ids`, as ingest captured them. `current`: the teams the person is in
 * today, whenever the work happened.
 */
export const ATTRIBUTIONS = ["recorded", "current"] as const;
export type Attribution = (typeof ATTRIBUTIONS)[number];

/** A team to add up, and the people in its subtree today (what `current` counts). */
export interface TeamAsk {
  team_id: string;
  people: string[];
}

/** One team's usage in a range. Billed and API-equivalent are never added together. */
export interface TeamFigures {
  team_id: string;
  /** Distinct people with usage counted for the team. */
  people: number;
  /** Of them, people who started a session. */
  active_people: number;
  sessions: number;
  turns: number;
  unpriced_turns: number;
  tokens: number | null;
  /** API-key turns: reported cost, else estimated. Null when none was priced. */
  billed_microusd: number | null;
  /** Subscription turns at list price, not billed. Null when none was priced. */
  api_equivalent_microusd: number | null;
  harnesses: { harness: string | null; sessions: number; turns: number; tokens: number | null }[];
  /** Of the people counted, those at plan pressure in the range. */
  pressure: number;
}

/** One person's share of a team's usage, with their plan readings in the range. */
export interface TeamMemberFigures {
  person_id: string;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  active_days: number;
  /** The highest 7-day reading in the range; null with none. */
  peak_7d: number | null;
  /** 5-hour windows that reached 100%; null with no 5-hour reading. */
  five_hour_hits: number | null;
}

/** Usage figures for a repository's or team's top list. */
export interface RepoFigures {
  repo: string;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
}

export interface TeamDetail {
  trend: (Figures & { day: string; harness: string | null })[];
  /** The ten repositories with the most tokens. Work with no repository is left out. */
  repositories: RepoFigures[];
  /** Everyone the team counts, and everyone in `also`, one row each. */
  members: TeamMemberFigures[];
}

/** One repository's row (#1433). The Activity figures are there only when asked for. */
export interface RepositoryRow {
  repo: string;
  people: number;
  sessions: number;
  turns: number;
  unpriced_turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  /** The harness and model with the most tokens there, then turns, then name; null when none was named. */
  top_harness: string | null;
  top_model: string | null;
  /** Tool calls and failures in sessions started in the range there. */
  tool_calls?: number;
  tool_failures?: number;
  /** Distinct pull requests linked in the range whose repository it is. */
  prs?: number;
}

export interface RepositoryDetail {
  row: RepositoryRow | null;
  harnesses: (Omit<RepoFigures, "repo"> & { harness: string | null })[];
  trend: (Figures & { day: string; harness: string | null })[];
  people: (Omit<RepoFigures, "repo"> & { person_id: string })[];
}

/** A 7-day plan reading at or above this, or a 5-hour window at 100%, is plan pressure. */
export const PRESSURE_PEAK = 90;

/** U+0002 and U+0003 mark a match in a snippet, so they never stay in indexed text. */
export const MATCH_OPEN = "\u0002";
export const MATCH_CLOSE = "\u0003";

/** Text longer than this many UTF-8 bytes goes to R2; shorter stays in the row. */
export const INLINE_TEXT_BYTES = 2048;
/** R2 writes in flight at once for one batch. */
const R2_PUTS_AT_ONCE = 8;
/**
 * Events waiting for the ingest queue past which a new batch is turned away
 * with `503 telemetry_busy` instead of waiting past the Mac's 30 s timeout
 * (#1541). At the roughly 1,200 events a second one store takes, this is
 * under 10 s of queue. Mutable for tests.
 */
export const INGEST_QUEUE = { maxWaitingEvents: 10_000 };
/** How long a turned-away batch waits: a second per thousand events queued, 5 to 60 s. */
const retryAfterSeconds = (waiting: number) => Math.min(60, Math.max(5, Math.ceil(waiting / 1000)));

const COUNTERS = ["sessions", "turns", "unpriced_turns", "active_minutes"] as const;
/** Sums that stay NULL (unknown) until some event reports them: never a made-up 0. */
const SUMS = [...TOKEN_FIELDS, "reported_microusd", "estimated_microusd"] as const;
const MEASURES = `
    sessions INTEGER NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0,
    uncached_input INTEGER,
    cache_read INTEGER,
    cache_write INTEGER,
    output INTEGER,
    reasoning INTEGER,
    reported_microusd INTEGER,
    estimated_microusd INTEGER,
    unpriced_turns INTEGER NOT NULL DEFAULT 0,
    active_minutes INTEGER NOT NULL DEFAULT 0`;

/**
 * Exported so a test can pin it. Additive only: a column or table is added,
 * never changed. In rollup keys a value the event did not carry is `''`.
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    at TEXT NOT NULL,
    person_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    team_ids TEXT NOT NULL,
    session_id TEXT,
    turn_id TEXT,
    origin TEXT,
    harness TEXT,
    harness_version TEXT,
    model TEXT,
    serving_model TEXT,
    billing_mode TEXT,
    repo TEXT,
    tokens TEXT,
    cost TEXT,
    quota TEXT,
    tool TEXT,
    approval TEXT,
    pr TEXT,
    text_inline TEXT,
    text_ref TEXT,
    level INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS events_at ON events (at)",
  "CREATE INDEX IF NOT EXISTS events_session ON events (person_id, session_id)",
  `CREATE TABLE IF NOT EXISTS rollup_daily (
    day TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    repo TEXT NOT NULL,
    billing_mode TEXT NOT NULL,${MEASURES},
    PRIMARY KEY (day, person_id, harness, model, repo, billing_mode)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_team_daily (
    day TEXT NOT NULL,
    team_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    repo TEXT NOT NULL,
    billing_mode TEXT NOT NULL,${MEASURES},
    PRIMARY KEY (day, team_id, harness, model, repo, billing_mode)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_hourly_presence (
    hour TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    minutes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, person_id, harness)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_latest (
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    "window" TEXT NOT NULL,
    used_percent REAL,
    resets_at TEXT,
    plan TEXT,
    at TEXT NOT NULL,
    event_id TEXT NOT NULL,
    PRIMARY KEY (person_id, harness, "window")
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    person_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    harness TEXT,
    repo TEXT,
    started_at TEXT,
    first_at TEXT NOT NULL,
    ended_at TEXT,
    turns INTEGER NOT NULL DEFAULT 0,
    tokens_total INTEGER,
    estimated_microusd INTEGER,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    tool_failures INTEGER NOT NULL DEFAULT 0,
    denials INTEGER NOT NULL DEFAULT 0,
    has_text INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (person_id, session_id)
  )`,
  "CREATE INDEX IF NOT EXISTS sessions_started ON sessions (COALESCE(started_at, first_at))",
  // Sessions, turns and tokens by UTC hour, for the Overview's weekday by hour map (#1429).
  `CREATE TABLE IF NOT EXISTS rollup_hourly (
    hour TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    sessions INTEGER NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER,
    PRIMARY KEY (hour, person_id, harness)
  )`,
  "CREATE INDEX IF NOT EXISTS events_kind_at ON events (kind, at)",
  `CREATE TABLE IF NOT EXISTS rollup_account_daily (
    day TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    account_id TEXT NOT NULL,
    account_email TEXT NOT NULL,
    account_label TEXT NOT NULL,${MEASURES},
    PRIMARY KEY (day, person_id, harness, account_id, account_email)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_account_latest (
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    account_id TEXT NOT NULL,
    "window" TEXT NOT NULL,
    account_label TEXT NOT NULL,
    account_email TEXT NOT NULL,
    used_percent REAL,
    resets_at TEXT,
    plan TEXT,
    at TEXT NOT NULL,
    event_id TEXT NOT NULL,
    PRIMARY KEY (person_id, harness, account_id, "window")
  )`,
  // Tool calls by day, for the person page (#1430). `kind`, `server` and `name` are '' when not sent.
  `CREATE TABLE IF NOT EXISTS rollup_tool_daily (
    day TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    kind TEXT NOT NULL,
    server TEXT NOT NULL,
    name TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    outcomes INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    timed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, person_id, harness, kind, server, name)
  )`,
  "CREATE INDEX IF NOT EXISTS rollup_tool_daily_person ON rollup_tool_daily (person_id, day)",
  // Failed turns and decided approvals by day (#1440): a playbook's before
  // window outlives the events it was counted from, so its rate is read here.
  `CREATE TABLE IF NOT EXISTS rollup_outcome_daily (
    day TEXT NOT NULL,
    person_id TEXT NOT NULL,
    turn_failures INTEGER NOT NULL DEFAULT 0,
    approvals INTEGER NOT NULL DEFAULT 0,
    denials INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, person_id)
  )`,
  // Plan readings by day: the highest used_percent per window, readings with a value only.
  `CREATE TABLE IF NOT EXISTS rollup_quota_daily (
    day TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    "window" TEXT NOT NULL,
    readings INTEGER NOT NULL DEFAULT 0,
    peak REAL NOT NULL,
    PRIMARY KEY (day, person_id, harness, "window")
  )`,
  "CREATE INDEX IF NOT EXISTS rollup_quota_daily_person ON rollup_quota_daily (person_id, day)",
  // 5-hour windows that reached 100%, by their reset time (else the reading's hour), per day seen.
  `CREATE TABLE IF NOT EXISTS quota_cap_hits (
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    slot TEXT NOT NULL,
    day TEXT NOT NULL,
    PRIMARY KEY (person_id, harness, slot, day)
  )`,
  // The seat ledger (#1431): paid agent seats, ended and never deleted. A seat
  // is open on the days started_on <= day < ended_on.
  `CREATE TABLE IF NOT EXISTS seats (
    seat_id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    plan TEXT NOT NULL,
    plan_label TEXT,
    monthly_microusd INTEGER NOT NULL CHECK (monthly_microusd >= 0),
    billing_source TEXT NOT NULL,
    payment_ref TEXT,
    started_on TEXT NOT NULL,
    ended_on TEXT CHECK (ended_on IS NULL OR ended_on >= started_on),
    approved_by TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // At most one open seat per person and harness.
  "CREATE UNIQUE INDEX IF NOT EXISTS seats_open ON seats (person_id, harness) WHERE ended_on IS NULL",
  "CREATE INDEX IF NOT EXISTS seats_started ON seats (started_on)",
  // The latest day a person used a harness, for a seat's flags.
  "CREATE INDEX IF NOT EXISTS rollup_daily_person ON rollup_daily (person_id, harness, day)",
  // One session's events in time order, for its timeline (#1432).
  "CREATE INDEX IF NOT EXISTS events_session_at ON events (person_id, session_id, at, event_id)",
  // Prompt text, for search at Prompts (#1432). Joined to `events` by id, never by rowid, which VACUUM may renumber.
  // It holds long prompts in the clear too, so deleting the R2 data key (#1436) does not make them unreadable:
  // anything that erases or expires prompt text must delete its `events_fts` rows in the same step.
  "CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(body, event_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')",
  // Each search row's FTS rowid by event id (#1436): `event_id` is UNINDEXED, so a delete by id would scan every
  // prompt. FTS5 keeps its rowids, so this map stays right. Rows from before it are mapped from the alarm.
  "CREATE TABLE IF NOT EXISTS events_fts_ids (event_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL) WITHOUT ROWID",
  // The bodies an erase's sweep must keep: those a live event points to.
  "CREATE INDEX IF NOT EXISTS events_text_ref ON events (text_ref) WHERE text_ref IS NOT NULL",
  // Usage by team and person (#1433): the teams in each event's team_ids, as ingest recorded them, so a team can
  // count people, list members and keep last month when someone moves.
  `CREATE TABLE IF NOT EXISTS rollup_team_person_daily (
    day TEXT NOT NULL,
    team_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    repo TEXT NOT NULL,
    billing_mode TEXT NOT NULL,${MEASURES},
    PRIMARY KEY (day, team_id, person_id, harness, model, repo, billing_mode)
  )`,
  "CREATE INDEX IF NOT EXISTS rollup_team_person_daily_team ON rollup_team_person_daily (team_id, day)",
  ...BUDGET_SCHEMA,
  ...DECISION_SCHEMA,
  ...INSIGHT_SCHEMA,
  ...FINDING_SCHEMA,
  ...PLAYBOOK_SCHEMA,
];

/**
 * A read's filter on whom the caller may see: everyone when its two binds are
 * null, else only the ids in the JSON list, so a team of any size is one bind.
 */
const PERSON_IN = "(? IS NULL OR person_id IN (SELECT value FROM json_each(?)))";
const personBinds = (ids: string[] | null): [string | null, string | null] => {
  const list = ids === null ? null : JSON.stringify(ids);
  return [list, list];
};

/** The organization this object belongs to, set by its first call. */
const ORG_KEY = "org_id";
/** The organization's data key for bodies in R2, wrapped by the Worker secret. */
const DATA_KEY = "content_key";
/**
 * The organization's key for budget channel URLs and signing secrets (#1434),
 * wrapped by the same Worker secret but apart from the content key, so
 * shredding content (#1436) never breaks alerts.
 */
const SECRETS_KEY = "secrets_key";
const channelLabel = (channelId: string, part: "url" | "secret") => `budget-channel:${channelId}:${part}`;

/** What an alert's deliveries carry: the facts at the moment it fired. */
export interface DeliveryFacts extends AlertFacts {
  budget_id: string;
  target_id: string;
}

/** A webhook's JSON body. Billed spend only. */
export const webhookBody = (facts: DeliveryFacts) => ({
  type: "budget.threshold_crossed",
  budget: {
    budget_id: facts.budget_id,
    target_kind: facts.target_kind,
    target_id: facts.target_id,
    target_name: facts.target_name,
    month_microusd: facts.month_microusd,
  },
  month: facts.month,
  threshold: facts.threshold,
  percent: Math.floor(facts.percent),
  spent: {
    api_key_microusd: facts.spent.api_key_microusd,
    seats_microusd: facts.spent.seats_microusd,
    total_microusd: facts.spent.total_microusd,
  },
  unpriced_turns: facts.spent.unpriced_turns,
});

/** Cloudflare Email Service's `send_email` binding, as far as alerts use it. */
export interface EmailSender {
  send(message: { to: string; from: { email: string; name: string }; subject: string; text: string }): Promise<unknown>;
}

export type BudgetRefusal = "budget_exists" | "not_found" | "unknown_channel" | "secrets_unavailable";
/** A new or changed budget is first checked within this long. */
const FIRST_CHECK_MS = 60_000;
/** Closed requests My usage lists, newest first; open ones are always listed. */
const CLOSED_REQUESTS_LISTED = 50;
/** When a new or changed budget must be checked by (epoch ms), until a budget run starts. */
const BUDGET_CHECK_KEY = "budget_check_at";
/** The org digest's channels and its last failed delivery (#1437). */
const INSIGHT_SETTINGS_KEY = "insight_settings";
/** What one digest delivery sends: its message, and a webhook's body under its event name, `insight.generated` when none. */
interface DigestPayload {
  event?: "finding.opened";
  message: { subject: string; text: string };
  webhook: unknown;
}
/** The "Needs attention" settings, the next hourly run (epoch ms) and when the last one ran (#1439). */
const FINDING_SETTINGS_KEY = "finding_settings";
const FINDINGS_NEXT_KEY = "findings_next_at";
const FINDINGS_LAST_RUN_KEY = "findings_last_run";
/** An insights list page's keyset: period end, made at, id. */
export type InsightCursor = [string, string, string];
/** The plan decision queue's settings, its next nightly run (epoch ms) and its last applied run (#1435). */
const DECISION_SETTINGS_KEY = "decision_settings";
const DECISIONS_NEXT_KEY = "decisions_next_at";
/** When the daily playbook measurement (#1440) runs next; absent with nothing live. */
const PLAYBOOKS_NEXT_KEY = "playbooks_next_at";
const DAY_MS = 86_400_000;
/** The daily measurement runs at 04:00 UTC, after the day's last events are in. */
const nextMeasureAt = (nowMs: number) => {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS + 4 * 3_600_000;
  return today > nowMs ? today : today + DAY_MS;
};
type PlaybookMetricRow = PlaybookInput["primary_metric"];

/** What a reviewer weighs before publishing a playbook (#1440). */
export interface PlaybookReview {
  reach: { sessions: number; people: number; days: number };
  context: { tokens: number; live_tokens: number; budget: number };
  /**
   * The desktop's team section without this rule: its heading and the live
   * rules' lines, in UTF-8 bytes, against its cap. Adding this rule's line
   * and newline past `budget` means a rule is left out of every chat.
   */
  section: { bytes: number; budget: number; owner_name: string | null };
  conflicts: { playbook_id: string; title: string; target_owner_id: string; overlap: number }[];
}
const DECISIONS_LAST_RUN_KEY = "decisions_last_run";
/**
 * Audit rows the store writes itself that D1 has not taken yet, and when the
 * alarm next tries them (epoch ms). The nightly run's rows keep their first
 * prefix; every other kind (#1436) uses its own, so a build from before it,
 * which reads only the first and sends every row as `decision.run`, never
 * sends one of them.
 */
const NIGHTLY_AUDIT_PREFIX = "nightly_audit:";
const STORE_AUDIT_PREFIX = "store_audit:";
const STORE_AUDIT_RETRY_KEY = "nightly_audit_retry_at";
/** How long a refused store audit row waits before the alarm tries again. */
const STORE_AUDIT_RETRY_MS = 30_000;

/** An audit row the store wrote, kept here until D1 takes it. Rows from before #1436 carry no action: `decision.run`. */
interface StoreAudit {
  id: string;
  org_id: string;
  action?: "decision.run" | "telemetry.retention_run" | "telemetry.person_deleted" | "telemetry.erased" | "playbook.flag";
  detail: string;
  at: string;
  /** Who asked, for a deletion someone asked for; none for the store's own jobs. */
  actor_person_id?: string;
  actor_device_id?: string;
}

/** Who asked the store for a deletion, for its audit row. */
export interface Actor {
  personId: string;
  deviceId: string;
}

/** The next retention run (epoch ms) and the run under way, kept across its batches (#1436). */
const RETENTION_NEXT_KEY = "retention_next_at";
const RETENTION_RUN_KEY = "retention_run";
/** How soon a run with more to delete, or one R2 refused, goes on. */
const RETENTION_AGAIN_MS = 60_000;
const RETENTION_RETRY_MS = 10 * 60_000;

/**
 * An erase's sweep of the organization's R2 prefix, page by page, and when the
 * alarm next goes on with it (epoch ms). An object no live event refers to is
 * deleted; one written since the erase is kept.
 */
const CONTENT_SWEEP_KEY = "content_sweep";
interface ContentSweep {
  /** The last key swept; a listing goes on after it, so a retried page is listed again. */
  after?: string;
  next_at: number;
}
/** R2 list pages an erase sweeps before it answers, and each alarm after. */
const SWEEP_PAGES = 5;

/** An event as an export gives it: the row as recorded, objects parsed, never its R2 key or an account email (#1436). */
export interface ExportedEvent {
  event_id: string;
  kind: EventKind;
  at: string;
  person_id: string;
  device_id: string;
  team_ids: string[];
  session_id: string | null;
  turn_id: string | null;
  origin: string | null;
  harness: string | null;
  harness_version: string | null;
  model: string | null;
  serving_model: string | null;
  billing_mode: string | null;
  repo: string | null;
  tokens: unknown;
  cost: unknown;
  quota: unknown;
  tool: unknown;
  approval: unknown;
  pr: unknown;
  failure: unknown;
  rules: unknown;
  level: number;
  /** With text asked for: the event's text, or null when its body no longer opens. */
  text?: string | null;
  text_unavailable?: true;
}

/** A stored JSON column, parsed. */
const parsedColumn = (value: string | null): unknown => (value === null ? null : JSON.parse(value));

/** Where an events export page ends, for the next. */
export interface EventCursor {
  at: string;
  event_id: string;
}

/** The columns of a daily rollups export, in order: the key, then every measure. */
export const ROLLUP_EXPORT_COLUMNS = ["day", "person_id", "harness", "model", "repo", "billing_mode", ...COUNTERS, ...SUMS, "cost_microusd"] as const;
const ROLLUP_KEY_COLUMNS = ROLLUP_EXPORT_COLUMNS.slice(0, 6);

/**
 * How much of a person's telemetry a deletion removes: `content`, their own
 * call, is their events, bodies, search rows and sessions, keeping the
 * totals budgets and seats rest on; `all`, an org owner's, is everything,
 * with their seats, decisions and budgets moved to a tombstone id.
 */
export type DeletionScope = "content" | "all";

/** What deleting one person's telemetry removed so far, and the id that stands in for them on records that stay. */
export interface PersonDeletion {
  events: number;
  bodies: number;
  rollup_rows: number;
  tombstone: string | null;
  scope: DeletionScope;
  /** More events are left; the alarm deletes them, and the audit row is written when it finishes. */
  pending: boolean;
}

/** A person's deletion under way, kept across calls and alarms until its last batch (#1436). */
const PERSON_DELETE_PREFIX = "person_delete:";
interface PersonDeleteJob {
  person_id: string;
  scope: DeletionScope;
  by_self: boolean;
  actor: Actor;
  audit_id: string;
  tombstone: string | null;
  events: number;
  bodies: number;
  rollup_rows: number;
  next_at: number;
}
/** Batches one call or alarm deletes, and how soon the alarm goes on with the rest. Mutable for tests. */
export const PERSON_DELETE = { batchesPerCall: 10, againMs: 2_000 };

/** The audit row of a finished deletion, queued with its last batch. */
const personDeletionAuditOf = (orgId: string, job: PersonDeleteJob, nowMs: number): StoreAudit => ({
  id: job.audit_id,
  org_id: orgId,
  action: "telemetry.person_deleted",
  detail: JSON.stringify({ person_id: job.person_id, scope: job.scope, events: job.events, bodies: job.bodies, by_self: job.by_self }),
  at: iso(nowMs),
  actor_person_id: job.actor.personId,
  actor_device_id: job.actor.deviceId,
});

/** Who erased, or why the store erased itself. */
export type EraseCause = { actor: Actor } | { organization_deleted: true };

/** Limits of one export (#1436): rows per export and per page, and text bytes per page. Mutable for tests. */
export const EXPORT_LIMITS = {
  maxEvents: 200_000,
  maxEventsWithText: 100_000,
  maxRollups: 400_000,
  eventPage: 1_000,
  textPage: 250,
  rollupPage: 2_000,
  pageTextBytes: 4 * 1024 * 1024,
};
/** R2 bodies an export page opens at once. */
const EXPORT_READS_AT_ONCE = 25;

/** A retention run: set for `due`, removing events before `cutoff`, with what it removed so far. */
interface RetentionRun {
  due: number;
  retention_days: number;
  cutoff: string;
  events: number;
  bodies: number;
}

/** The audit row of a finished retention run. Its id comes from `due`, so a retried alarm writes it once. */
const retentionAuditOf = (orgId: string, run: RetentionRun, nowMs: number): StoreAudit => ({
  id: `aud_retention_${orgId}_${run.due}`,
  org_id: orgId,
  action: "telemetry.retention_run",
  detail: JSON.stringify({ retention_days: run.retention_days, cutoff: run.cutoff, events: run.events, bodies: run.bodies }),
  at: iso(nowMs),
});

/** The audit row of the nightly run set for `due`: no actor, the counts it applied. Its id comes from `due`, so it is written once. */
const nightlyAuditOf = (orgId: string, due: number, report: RunReport): StoreAudit => ({
  id: `aud_nightly_${orgId}_${due}`,
  org_id: orgId,
  detail: JSON.stringify({
    nightly: true,
    scheduled_at: iso(due),
    created: report.created,
    updated: report.updated,
    expired: report.expired,
    skipped: report.skipped_counts,
  }),
  at: report.at,
});

/** Why the store refused a decision or a request. */
export type DecisionRefusal = "not_found" | "decision_closed" | "seat_ended" | "seat_open" | "before_start" | "decision_pending";

/** What approving writes: a successor plan for a change, a whole seat for a new one. */
export type DecisionApproval =
  | { kind: "change"; on: string; change: SeatChange }
  | { kind: "end"; on: string }
  | { kind: "open"; seat: SeatInput }
  | { kind: "acknowledge" };

/** What approving a decision of each kind writes. */
export const approvalKindOf = (kind: DecisionRow["kind"]): DecisionApproval["kind"] =>
  kind === "cancel" ? "end" : kind === "new_seat" ? "open" : kind === "budget_warning" ? "acknowledge" : "change";

/** A decision as the queue shows it, with the seat it is about as it is now. */
export type DecisionView = DecisionRecord & { seat: Seat | null };

const textBytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Prompt text as it is indexed: without the two characters that mark a match in a snippet. */
const indexable = (text: string) => text.replaceAll(MATCH_OPEN, "").replaceAll(MATCH_CLOSE, "");

/** Index one prompt for search, and map its FTS rowid to its event id. */
function indexPrompt(sql: SqlStorage, eventId: string, body: string): void {
  // An explicit rowid: after an FTS5 insert, last_insert_rowid() may name a shadow table's row.
  const rowid = lastFtsRowid(sql) + 1;
  sql.exec("INSERT INTO events_fts (rowid, body, event_id) VALUES (?, ?, ?)", rowid, body, eventId);
  sql.exec("INSERT OR REPLACE INTO events_fts_ids (event_id, fts_rowid) VALUES (?, ?)", eventId, rowid);
}

/** The highest FTS rowid, 0 when there is none. FTS5 answers rowid order from its index. */
function lastFtsRowid(sql: SqlStorage): number {
  return sql.exec<{ rowid: number }>("SELECT rowid FROM events_fts ORDER BY rowid DESC LIMIT 1").toArray()[0]?.rowid ?? 0;
}

/** Whether prompts stored before `events_fts` existed have been indexed. */
const PROMPTS_INDEXED = "prompt_fts_v1";
/** The last long prompt the backfill has read from R2, by event id; absent before it starts. */
const PROMPTS_BACKFILL_AFTER = "prompt_fts_after";

/**
 * How many long prompts one search reads from R2 to index earlier prompts:
 * enough to finish a typical organization in a few searches, few enough to
 * stay inside one request's subrequest and time budget. Mutable for tests.
 */
export const PROMPT_BACKFILL = { longPerCall: 200 };
/** Set once every search row from before `events_fts_ids` is mapped; until then the last FTS rowid mapped. */
const FTS_IDS_DONE = "fts_ids_v1";
const FTS_IDS_AFTER = "fts_ids_after";
/** Search rows one step maps, and steps a start or an alarm takes. Mutable for tests. */
export const FTS_IDS = { perStep: 2000, steps: 10 };

/**
 * A promise with its resolve and reject, for a write other batches may wait
 * on. A failure nobody waits for is not an unhandled rejection: the batch
 * that settles it throws it itself.
 */
function settleable(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  const handles: { resolve: () => void; reject: (error: unknown) => void } = { resolve: () => undefined, reject: () => undefined };
  const promise = new Promise<void>((resolve, reject) => {
    handles.resolve = resolve;
    handles.reject = reject;
  });
  promise.catch(() => undefined);
  return { promise, ...handles };
}

/** Text long enough to live in R2 rather than in its row. */
const isLong = (event: TelemetryEvent): boolean => event.text !== undefined && textBytes(event.text) > INLINE_TEXT_BYTES;

/** Where a long body lives: one prefix per organization, then month, then event. */
export const contentObjectKey = (orgId: string, event: Pick<TelemetryEvent, "event_id" | "at">) =>
  `org/${orgId}/${event.at.slice(0, 7)}/${event.event_id}`;

type Measures = Record<(typeof COUNTERS)[number], number> & Record<(typeof SUMS)[number], number | null>;

/** What one event adds to the rollups; null for a kind that adds nothing. */
function measuresOf(event: TelemetryEvent): Measures | null {
  const turn = event.kind === "turn.usage";
  if (!turn && event.kind !== "session.started" && event.kind !== "presence.minute") return null;
  const priced = event.cost?.reported_microusd !== undefined || event.cost?.estimated_microusd !== undefined;
  return {
    sessions: event.kind === "session.started" ? 1 : 0,
    turns: turn ? 1 : 0,
    uncached_input: turn ? (event.tokens?.uncached_input ?? null) : null,
    cache_read: turn ? (event.tokens?.cache_read ?? null) : null,
    cache_write: turn ? (event.tokens?.cache_write ?? null) : null,
    output: turn ? (event.tokens?.output ?? null) : null,
    reasoning: turn ? (event.tokens?.reasoning ?? null) : null,
    reported_microusd: turn ? (event.cost?.reported_microusd ?? null) : null,
    estimated_microusd: turn ? (event.cost?.estimated_microusd ?? null) : null,
    unpriced_turns: turn && !priced ? 1 : 0,
    active_minutes: event.kind === "presence.minute" ? 1 : 0,
  };
}

/** A sum column after adding a value: unknown plus unknown stays unknown. */
const addSum = (column: string) =>
  `${column} = CASE WHEN excluded.${column} IS NULL THEN ${column} ELSE COALESCE(${column}, 0) + excluded.${column} END`;

function rollupUpsert(table: string, keys: readonly string[], extra: readonly string[] = []): string {
  const columns = [...keys, ...COUNTERS, ...SUMS, ...extra];
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
    ON CONFLICT (${keys.join(", ")}) DO UPDATE SET
    ${[...COUNTERS.map((column) => `${column} = ${column} + excluded.${column}`), ...[...SUMS, ...extra].map(addSum)].join(",\n    ")}`;
}

/**
 * A turn's billed cost: what the harness reported, else Bridge's estimate.
 * Summed per turn into `rollup_daily.cost_microusd`, so turns priced
 * differently add up; summing each column first would drop one kind.
 */
/** Agents run outside Bridge: read from a transcript on the Mac (#1540), or sent over OpenTelemetry (Team Dashboard 18). */
const isOutside = (event: TelemetryEvent) => event.origin === "import" || event.origin === "otlp";

const turnCost = (event: TelemetryEvent): number | null =>
  event.kind === "turn.usage" ? (event.cost?.reported_microusd ?? event.cost?.estimated_microusd ?? null) : null;

const DAILY_UPSERT = rollupUpsert(
  "rollup_daily",
  ["day", "person_id", "harness", "model", "repo", "billing_mode"],
  ["cost_microusd", "outside_turns", "outside_microusd"],
);
const TEAM_UPSERT = rollupUpsert("rollup_team_daily", ["day", "team_id", "harness", "model", "repo", "billing_mode"]);
const TEAM_PERSON_UPSERT = rollupUpsert("rollup_team_person_daily", ["day", "team_id", "person_id", "harness", "model", "repo", "billing_mode"]);
const ACCOUNT_DAILY_COLUMNS = ["day", "person_id", "harness", "account_id", "account_email", "account_label", ...COUNTERS, ...SUMS];
const ACCOUNT_DAILY_UPSERT = `INSERT INTO rollup_account_daily (${ACCOUNT_DAILY_COLUMNS.join(", ")}) VALUES (${ACCOUNT_DAILY_COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT (day, person_id, harness, account_id, account_email) DO UPDATE SET
    account_label = CASE WHEN excluded.account_label <> '' THEN excluded.account_label ELSE rollup_account_daily.account_label END,
    ${[...COUNTERS.map((column) => `${column} = ${column} + excluded.${column}`), ...SUMS.map(addSum)].join(",\n    ")}`;

const SESSION_UPSERT = `INSERT INTO sessions (person_id, session_id, harness, repo, started_at, first_at, ended_at,
    turns, tokens_total, estimated_microusd, tool_calls, tool_failures, denials, has_text, outside)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (person_id, session_id) DO UPDATE SET
    harness = COALESCE(harness, excluded.harness),
    repo = COALESCE(repo, excluded.repo),
    started_at = CASE WHEN excluded.started_at IS NOT NULL AND (started_at IS NULL OR excluded.started_at < started_at)
      THEN excluded.started_at ELSE started_at END,
    first_at = MIN(first_at, excluded.first_at),
    ended_at = CASE WHEN excluded.ended_at IS NOT NULL AND (ended_at IS NULL OR excluded.ended_at > ended_at)
      THEN excluded.ended_at ELSE ended_at END,
    turns = turns + excluded.turns,
    ${addSum("tokens_total")},
    ${addSum("estimated_microusd")},
    tool_calls = tool_calls + excluded.tool_calls,
    tool_failures = tool_failures + excluded.tool_failures,
    denials = denials + excluded.denials,
    has_text = MAX(has_text, excluded.has_text),
    outside = MAX(outside, excluded.outside)`;

const QUOTA_UPSERT = `INSERT INTO quota_latest (person_id, harness, "window", used_percent, resets_at, plan, at, event_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (person_id, harness, "window") DO UPDATE SET
    used_percent = excluded.used_percent,
    resets_at = excluded.resets_at,
    plan = excluded.plan,
    at = excluded.at,
    event_id = excluded.event_id
  WHERE excluded.at > quota_latest.at OR (excluded.at = quota_latest.at AND excluded.event_id > quota_latest.event_id)`;

const QUOTA_ACCOUNT_UPSERT = `INSERT INTO quota_account_latest (person_id, harness, account_id, "window", account_label, account_email, used_percent, resets_at, plan, at, event_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (person_id, harness, account_id, "window") DO UPDATE SET
    account_label = excluded.account_label,
    account_email = excluded.account_email,
    used_percent = excluded.used_percent,
    resets_at = excluded.resets_at,
    plan = excluded.plan,
    at = excluded.at,
    event_id = excluded.event_id
  WHERE excluded.at > quota_account_latest.at OR (excluded.at = quota_account_latest.at AND excluded.event_id > quota_account_latest.event_id)`;

const json = (value: object | undefined) => (value === undefined ? null : JSON.stringify(value));

/** The sum of the token fields a turn reported, or null when it reported none. */
function tokensTotal(tokens: Tokens | undefined): number | null {
  const values = TOKEN_FIELDS.map((field) => tokens?.[field]).filter((value) => value !== undefined);
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
}

/**
 * `TOTAL()` adds in floating point and never fails, where `SUM()` throws once
 * a sum passes 2^63 and would fail every read of the range. A column nobody
 * reported still reads as null.
 */
const SUMMED = [
  ...COUNTERS.map((column) => `TOTAL(${column}) AS ${column}`),
  ...SUMS.map((column) => `CASE WHEN COUNT(${column}) = 0 THEN NULL ELSE TOTAL(${column}) END AS ${column}`),
].join(", ");

type SummedRow = Record<(typeof COUNTERS)[number] | (typeof SUMS)[number], number | null>;

const orNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

function totalsOf(row: Partial<SummedRow> | undefined): Totals {
  return {
    sessions: orNull(row?.sessions) ?? 0,
    turns: orNull(row?.turns) ?? 0,
    tokens: {
      uncached_input: orNull(row?.uncached_input),
      cache_read: orNull(row?.cache_read),
      cache_write: orNull(row?.cache_write),
      output: orNull(row?.output),
      reasoning: orNull(row?.reasoning),
    },
    cost: { reported_microusd: orNull(row?.reported_microusd), estimated_microusd: orNull(row?.estimated_microusd) },
    unpriced_turns: orNull(row?.unpriced_turns) ?? 0,
    active_minutes: orNull(row?.active_minutes) ?? 0,
  };
}

/** A rollup key stored as `''` because the event did not carry it. */
const keyOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const SESSION_STARTED = "COALESCE(started_at, first_at)";

/** A session's key across people: two people's sessions may share an id. */
const sessionKey = (person: string, session: string) => `${person}\u0000${session}`;

type SessionRow = Omit<SessionView, "has_text" | "started_at" | "outside"> & { started: string; has_text: number; outside: number };

/** Milliseconds from start to end, never below 0; null until the session ends. */
const SESSION_DURATION = `CASE WHEN ended_at IS NULL THEN NULL
  ELSE MAX(0, CAST(ROUND((julianday(ended_at) - julianday(${SESSION_STARTED})) * 86400000) AS INTEGER)) END`;

/** Each sort's value, largest first; an unknown cost or an open session is -1, so it sorts last. */
const SESSION_SORT_VALUE: Record<SessionSort, string> = {
  started: SESSION_STARTED,
  cost: "COALESCE(estimated_microusd, -1)",
  duration: `COALESCE(${SESSION_DURATION}, -1)`,
};

function sessionView(row: SessionRow): SessionView {
  return {
    person_id: row.person_id,
    session_id: row.session_id,
    harness: row.harness,
    repo: row.repo,
    started_at: row.started,
    ended_at: row.ended_at,
    turns: row.turns,
    tokens_total: row.tokens_total,
    estimated_microusd: row.estimated_microusd,
    tool_calls: row.tool_calls,
    tool_failures: row.tool_failures,
    denials: row.denials,
    has_text: row.has_text === 1,
    duration_ms: row.duration_ms,
    outside: row.outside === 1,
  };
}

const SESSION_COLUMNS = `person_id, session_id, harness, repo, ${SESSION_STARTED} AS started, ended_at, turns,
  tokens_total, estimated_microusd, tool_calls, tool_failures, denials, has_text, ${SESSION_DURATION} AS duration_ms, outside`;

/** One bind pair: every harness when null, else that one. */
const HARNESS_IS = "(? IS NULL OR harness = ?)";
const harnessBinds = (harness: string | null): [string | null, string | null] => [harness, harness];

const TOKENS_ROW = TOKEN_FIELDS.map((field) => `COALESCE(${field}, 0)`).join(" + ");
const TOKENS_KNOWN = TOKEN_FIELDS.map((field) => `${field} IS NOT NULL`).join(" OR ");
const SUBSCRIPTION_COST = "CASE WHEN billing_mode = 'subscription' THEN COALESCE(estimated_microusd, reported_microusd) END";
/** `Figures` over rollup rows. */
const FIGURES = `TOTAL(sessions) AS f_sessions,
  CASE WHEN SUM(${TOKENS_KNOWN}) > 0 THEN TOTAL(${TOKENS_ROW}) END AS f_tokens,
  TOTAL(CASE WHEN billing_mode = 'api_key' THEN COALESCE(reported_microusd, estimated_microusd) END) AS f_billed,
  CASE WHEN COUNT(${SUBSCRIPTION_COST}) > 0 THEN TOTAL(${SUBSCRIPTION_COST}) END AS f_api_equivalent`;

type FiguresRow = { f_sessions: number; f_tokens: number | null; f_billed: number; f_api_equivalent: number | null };

/**
 * The two cost ledgers over `rollup_daily` rows (#1540): every turn's cost
 * (reported, else estimated), and the part from agents run outside Bridge.
 */
const LEDGERS = `CASE WHEN COUNT(cost_microusd) > 0 THEN TOTAL(cost_microusd) END AS l_all,
  CASE WHEN COUNT(outside_microusd) > 0 THEN TOTAL(outside_microusd) END AS l_outside,
  TOTAL(outside_turns) AS l_outside_turns`;

type LedgersRow = { l_all: number | null; l_outside: number | null; l_outside_turns: number };

const ledgersOf = (row: Partial<LedgersRow> | undefined): Ledgers => {
  const all = orNull(row?.l_all);
  const outside = orNull(row?.l_outside);
  return {
    bridge_microusd: all === null ? null : all - (outside ?? 0),
    all_microusd: all,
    outside_microusd: outside,
    outside_turns: orNull(row?.l_outside_turns) ?? 0,
  };
};

const figuresOf = (row: Partial<FiguresRow> | undefined): Figures => ({
  sessions: orNull(row?.f_sessions) ?? 0,
  tokens: orNull(row?.f_tokens),
  billed_microusd: orNull(row?.f_billed) ?? 0,
  api_equivalent_microusd: orNull(row?.f_api_equivalent),
});

const API_KEY_COST = "CASE WHEN billing_mode = 'api_key' THEN COALESCE(reported_microusd, estimated_microusd) END";
/** Spend and usage over rollup rows for the People list and person page: a cost nobody priced stays null. */
const SPEND = `TOTAL(turns) AS s_turns,
  CASE WHEN SUM(${TOKENS_KNOWN}) > 0 THEN TOTAL(${TOKENS_ROW}) END AS s_tokens,
  CASE WHEN COUNT(${API_KEY_COST}) > 0 THEN TOTAL(${API_KEY_COST}) END AS s_billed,
  CASE WHEN COUNT(${SUBSCRIPTION_COST}) > 0 THEN TOTAL(${SUBSCRIPTION_COST}) END AS s_api_equivalent,
  TOTAL(CASE WHEN billing_mode = 'api_key' THEN turns END) AS s_api_key_turns,
  TOTAL(CASE WHEN billing_mode = 'subscription' THEN turns END) AS s_subscription_turns,
  TOTAL(active_minutes) AS s_active_minutes`;

type SpendRow = {
  s_turns: number;
  s_tokens: number | null;
  s_billed: number | null;
  s_api_equivalent: number | null;
  s_api_key_turns: number;
  s_subscription_turns: number;
  s_active_minutes: number;
};

const spendOf = (row: Partial<SpendRow> | undefined) => ({
  turns: orNull(row?.s_turns) ?? 0,
  tokens: orNull(row?.s_tokens),
  billed_microusd: orNull(row?.s_billed),
  api_equivalent_microusd: orNull(row?.s_api_equivalent),
  api_key_turns: orNull(row?.s_api_key_turns) ?? 0,
  subscription_turns: orNull(row?.s_subscription_turns) ?? 0,
  active_minutes: orNull(row?.s_active_minutes) ?? 0,
});

const ROLLUP_COLUMNS = [...COUNTERS, ...SUMS];

/**
 * The rows a team read adds up, as a CTE named `src` with a `team_id` column.
 * `recorded` reads the team rollup; `current` puts today's members onto
 * `rollup_daily`. Its binds come first in the query.
 */
function teamSource(range: DayRange, attribution: Attribution, teams: TeamAsk[]): { cte: string; binds: unknown[] } {
  if (attribution === "recorded") {
    return {
      cte: `src AS (
        SELECT team_id, day, person_id, harness, model, repo, billing_mode, ${ROLLUP_COLUMNS.join(", ")}
        FROM rollup_team_person_daily
        WHERE day BETWEEN ? AND ? AND team_id IN (SELECT value FROM json_each(?)))`,
      binds: [range.from, range.to, JSON.stringify(teams.map((team) => team.team_id))],
    };
  }
  const pairs = teams.flatMap((team) => [...new Set(team.people)].map((person) => [team.team_id, person]));
  return {
    cte: `members AS (
        SELECT json_extract(value, '$[0]') AS team_id, json_extract(value, '$[1]') AS person_id FROM json_each(?)),
      src AS (
        SELECT members.team_id AS team_id, r.day, r.person_id, r.harness, r.model, r.repo, r.billing_mode,
          ${ROLLUP_COLUMNS.map((column) => `r.${column}`).join(", ")}
        FROM rollup_daily r JOIN members ON members.person_id = r.person_id
        WHERE r.day BETWEEN ? AND ?)`,
    binds: [JSON.stringify(pairs), range.from, range.to],
  };
}

/** Everyone in a range as one team with an empty id, for the organization line. */
const everyoneSource = (range: DayRange) => ({
  cte: `src AS (
    SELECT '' AS team_id, day, person_id, harness, model, repo, billing_mode, ${ROLLUP_COLUMNS.join(", ")}
    FROM rollup_daily WHERE day BETWEEN ? AND ?)`,
  binds: [range.from, range.to] as unknown[],
});

/** People at plan pressure on a day in the range, as a CTE named `hot`. Four binds: from, to, from, to. */
const HOT = `hot AS (
  SELECT person_id FROM rollup_quota_daily WHERE day BETWEEN ? AND ? AND "window" = '7d' AND peak >= ${PRESSURE_PEAK}
  UNION
  SELECT person_id FROM quota_cap_hits WHERE day BETWEEN ? AND ?)`;

const tokensKey = (value: number | null) => value ?? -1;

/** A team with nothing in the range. */
const emptyTeam = (teamId: string): TeamFigures => ({
  team_id: teamId,
  people: 0,
  active_people: 0,
  sessions: 0,
  turns: 0,
  unpriced_turns: 0,
  tokens: null,
  billed_microusd: null,
  api_equivalent_microusd: null,
  harnesses: [],
  pressure: 0,
});

/** The 14 days up to `to`, inclusive: the window a status is read over. */
export const RECENT_DAYS = 14;
const recentFromOf = (to: string) =>
  new Date(Date.parse(`${to}T00:00:00.000Z`) - (RECENT_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);

/** The Monday that starts the week of a `YYYY-MM-DD` day. */
const weekOf = (day: string) => {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  const weekday = (new Date(ms).getUTCDay() + 6) % 7;
  return new Date(ms - weekday * 86_400_000).toISOString().slice(0, 10);
};

/** Sort strings ascending with null placed last regardless of locale collation. */
export const compareNullable = (left: string | null, right: string | null): number =>
  left === right ? 0 : left === null ? 1 : right === null ? -1 : left.localeCompare(right);

const metricOf = (figures: Figures, metric: BoardMetric): number =>
  metric === "sessions"
    ? figures.sessions
    : metric === "tokens"
      ? (figures.tokens ?? 0)
      : metric === "billed"
        ? figures.billed_microusd
        : (figures.api_equivalent_microusd ?? 0);

/** The ten largest by each metric, ties by key; nothing that adds up to 0. */
function ranked<Row extends Figures>(rows: Row[], key: (row: Row) => string | null) {
  const by = (metric: BoardMetric) =>
    rows
      .map((row) => ({ key: key(row), value: metricOf(row, metric) }))
      .filter((row) => row.value > 0)
      .toSorted((a, b) => b.value - a.value || (a.key ?? "").localeCompare(b.key ?? ""))
      .slice(0, 10);
  return Object.fromEntries(BOARD_METRICS.map((metric) => [metric, by(metric)])) as Record<
    BoardMetric,
    { key: string | null; value: number }[]
  >;
}

const relabel = <Name extends string, Key>(lists: Record<BoardMetric, { key: Key; value: number }[]>, name: Name) =>
  Object.fromEntries(
    BOARD_METRICS.map((metric) => [metric, lists[metric].map((row) => ({ [name]: row.key, value: row.value }))]),
  ) as Record<BoardMetric, ({ [K in Name]: Key } & { value: number })[]>;

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** A heatmap cell's three largest people for one of sessions, minutes, tokens. */
const topOf = (by: Map<string, [number, number, number]>, index: 0 | 1 | 2) =>
  [...by]
    .map(([person_id, values]) => ({ person_id, value: values[index] }))
    .filter((row) => row.value > 0)
    .toSorted((a, b) => b.value - a.value || a.person_id.localeCompare(b.person_id))
    .slice(0, 3);

/** Where a UTC hour (`YYYY-MM-DDTHH`) falls in a zone: weekday (Monday 0) and hour, by the hour's first minute. */
export function zoneSlot(tz: string): (hour: string) => { weekday: number; hour: number } {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hourCycle: "h23" });
  const seen = new Map<string, { weekday: number; hour: number }>();
  return (hour) => {
    const known = seen.get(hour);
    if (known) return known;
    const parts = format.formatToParts(new Date(`${hour}:00:00.000Z`));
    const slot = {
      weekday: WEEKDAYS.indexOf(parts.find((part) => part.type === "weekday")?.value ?? ""),
      hour: Number(parts.find((part) => part.type === "hour")?.value ?? 0) % 24,
    };
    seen.set(hour, slot);
    return slot;
  };
}

const HOURLY_UPSERT = `INSERT INTO rollup_hourly (hour, person_id, harness, sessions, turns, tokens) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (hour, person_id, harness) DO UPDATE SET
    sessions = sessions + excluded.sessions,
    turns = turns + excluded.turns,
    ${addSum("tokens")}`;

const TOOL_UPSERT = `INSERT INTO rollup_tool_daily (day, person_id, harness, kind, server, name, calls, failures, outcomes, duration_ms, timed)
  VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  ON CONFLICT (day, person_id, harness, kind, server, name) DO UPDATE SET
    calls = calls + 1,
    failures = failures + excluded.failures,
    outcomes = outcomes + excluded.outcomes,
    duration_ms = duration_ms + excluded.duration_ms,
    timed = timed + excluded.timed`;

const QUOTA_DAILY_UPSERT = `INSERT INTO rollup_quota_daily (day, person_id, harness, "window", readings, peak) VALUES (?, ?, ?, ?, 1, ?)
  ON CONFLICT (day, person_id, harness, "window") DO UPDATE SET readings = readings + 1, peak = MAX(peak, excluded.peak)`;

const CAP_HIT_INSERT = "INSERT OR IGNORE INTO quota_cap_hits (person_id, harness, slot, day) VALUES (?, ?, ?, ?)";

/** Whether the tool and plan-reading rollups hold every event stored before they existed. */
/** A seat's stored columns, in order. */
const SEAT_FIELDS = [
  "seat_id",
  "person_id",
  "harness",
  "plan",
  "plan_label",
  "monthly_microusd",
  "billing_source",
  "payment_ref",
  "started_on",
  "ended_on",
  "approved_by",
  "note",
  "created_at",
  "updated_at",
] as const satisfies readonly (keyof Seat)[];
const SEAT_COLUMNS = SEAT_FIELDS.join(", ");

/** Why the store refused to end or change a seat. */
export type SeatRefusal = "not_found" | "seat_ended" | "before_start";

const PEOPLE_ROLLUPS_FILLED = "people_rollups_v1";

/** Whether `rollup_hourly` holds every event stored before it existed. */
const HOURLY_FILLED = "rollup_hourly_filled";
/** Whether `events` has account columns and account rollups hold earlier events. */
const ACCOUNTS_MIGRATED = "account_rollups_v1";
/** A sum over the turns of a group of events: null when no turn carried the value. */
const turnSum = (value: string) => `SUM(CASE WHEN kind = 'turn.usage' THEN ${value} END)`;
/** Whether `rollup_team_person_daily` holds every event stored before it existed. */
const TEAM_PEOPLE_FILLED = "team_person_rollups_v1";
/** Deliveries one budget run sends at most; the rest wait for the next. */
const DELIVERIES_PER_RUN = 50;
/** The last month, `YYYY-MM`, the budget job evaluated. */
const BUDGET_MONTH = "budget_month";
/** Whether `rollup_daily` has `cost_microusd` filled for every event stored before it existed. */
const COST_FILLED = "rollup_cost_v1";
/** Whether `rollup_daily.outside_*` and `sessions.outside` are filled for every event stored before they existed (#1540). */
const OUTSIDE_FILLED = "rollup_outside_v1";
/** Set once `events.failure` is there (#1439). */
const FAILURE_COLUMN = "events_failure_v1";
/** Set once `events.rules` is there (#1440). */
const RULES_COLUMN = "events_rules_v1";
/** Whether `rollup_outcome_daily` holds every failed turn and decided approval stored before it existed (#1440). */
const OUTCOMES_FILLED = "rollup_outcome_v1";
const OUTCOME_UPSERT = `INSERT INTO rollup_outcome_daily (day, person_id, turn_failures, approvals, denials) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (day, person_id) DO UPDATE SET turn_failures = turn_failures + excluded.turn_failures,
    approvals = approvals + excluded.approvals, denials = denials + excluded.denials`;
const REPLACES_COLUMN = "playbooks_replaces_v1";
/** Set once `playbook_contexts` has `level`, `scope` and `tools` (#1595 review); contexts from before are dropped. */
const CONTEXT_SCOPE_COLUMNS = "playbook_contexts_scope_v1";

const EVENT_TOKENS = `CASE WHEN ${TOKEN_FIELDS.map((field) => `json_extract(tokens, '$.${field}') IS NULL`).join(" AND ")}
  THEN NULL ELSE ${TOKEN_FIELDS.map((field) => `COALESCE(json_extract(tokens, '$.${field}'), 0)`).join(" + ")} END`;

export class OrgTelemetry extends DurableObject<Env> {
  /** Ingests insert one at a time, so the duplicate check and insert act as one step. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Events of ingests between arriving and leaving the queue. */
  private waitingEvents = 0;
  /**
   * Long bodies being written to R2 before their batch reaches the queue, by
   * object key. A content sweep leaves these alone, and a second batch with
   * the same event waits for the first write instead of writing again.
   */
  private bodies = new Map<string, Promise<void>>();
  /** The unwrapped data key, with the stored wrapped key it came from, so a deleted or replaced key is never served. */
  private dataKey: { wrapped: string; key: CryptoKey } | null = null;
  /**
   * The telemetry half of a playbook context, by target and first day, for
   * PLAYBOOK_FIGURES_TTL_MS. It scans raw events, so a burst of context fetches
   * would otherwise hold this object once per fetch. Every deletion clears it.
   */
  private playbookFigures = new Map<string, { at: number; scope: string[] | null; telemetry: PlaybookTelemetry }>();
  private channelKey: CryptoKey | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    this.fillHourly();
    this.migrateAccounts();
    this.fillPeopleRollups();
    this.fillTeamPeople();
    this.fillRollupCost();
    this.fillOutside();
    this.addFailureColumn();
    this.addRulesColumn();
    this.fillOutcomes();
    this.addReplacesColumn();
    this.addContextScope();
    this.mapFtsRows();
    void ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      await this.ensureNightly(now);
      await this.ensureRetention(now);
      await this.ensureFindings(now);
      await this.ensurePlaybookMeasure(now);
      if (this.ctx.storage.kv.get<number>(FTS_IDS_DONE) === undefined) await this.scheduleJobs(now);
    });
  }

  /**
   * Add `rollup_daily.cost_microusd` and fill it once from the events of a
   * store that predates it, each turn's reported cost else its estimate. A row
   * whose events are gone keeps the old figure, its reported sum else its
   * estimated sum. One transaction, so a restart starts again.
   */
  private fillRollupCost(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(COST_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(rollup_daily)").toArray().map((row) => row.name));
      if (!existing.has("cost_microusd")) sql.exec("ALTER TABLE rollup_daily ADD COLUMN cost_microusd INTEGER");
      sql.exec(
        `UPDATE rollup_daily SET cost_microusd = turn_cost.cost
         FROM (
           SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness, COALESCE(model, '') AS model,
             COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode,
             SUM(COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd'))) AS cost
           FROM events WHERE kind = 'turn.usage' GROUP BY 1, 2, 3, 4, 5, 6
         ) AS turn_cost
         WHERE rollup_daily.day = turn_cost.day AND rollup_daily.person_id = turn_cost.person_id
           AND rollup_daily.harness = turn_cost.harness AND rollup_daily.model = turn_cost.model
           AND rollup_daily.repo = turn_cost.repo AND rollup_daily.billing_mode = turn_cost.billing_mode`,
      );
      sql.exec("UPDATE rollup_daily SET cost_microusd = COALESCE(reported_microusd, estimated_microusd) WHERE cost_microusd IS NULL");
      kv.put(COST_FILLED, 1);
    });
  }

  /**
   * Add `rollup_daily.outside_turns` and `outside_microusd`, and
   * `sessions.outside`, and fill them once from the events of a store that
   * predates them: turns from agents run outside Bridge (`origin` `import`),
   * their cost (reported, else estimated), and the sessions they belong to
   * (#1540). One transaction, so a restart starts again.
   */
  private fillOutside(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(OUTSIDE_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const columns = (table: string) =>
        new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((row) => row.name));
      const daily = columns("rollup_daily");
      if (!daily.has("outside_turns")) sql.exec("ALTER TABLE rollup_daily ADD COLUMN outside_turns INTEGER NOT NULL DEFAULT 0");
      if (!daily.has("outside_microusd")) sql.exec("ALTER TABLE rollup_daily ADD COLUMN outside_microusd INTEGER");
      if (!columns("sessions").has("outside")) sql.exec("ALTER TABLE sessions ADD COLUMN outside INTEGER NOT NULL DEFAULT 0");
      sql.exec(
        `UPDATE rollup_daily SET outside_turns = outside.turns, outside_microusd = outside.cost
         FROM (
           SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness, COALESCE(model, '') AS model,
             COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode, COUNT(*) AS turns,
             SUM(COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd'))) AS cost
           FROM events WHERE kind = 'turn.usage' AND origin IN ('import', 'otlp') GROUP BY 1, 2, 3, 4, 5, 6
         ) AS outside
         WHERE rollup_daily.day = outside.day AND rollup_daily.person_id = outside.person_id
           AND rollup_daily.harness = outside.harness AND rollup_daily.model = outside.model
           AND rollup_daily.repo = outside.repo AND rollup_daily.billing_mode = outside.billing_mode`,
      );
      sql.exec(
        `UPDATE sessions SET outside = 1 WHERE EXISTS (
           SELECT 1 FROM events WHERE events.person_id = sessions.person_id AND events.session_id = sessions.session_id
             AND events.origin IN ('import', 'otlp'))`,
      );
      kv.put(OUTSIDE_FILLED, 1);
    });
  }

  /** Add `events.failure` (#1439) to a store that predates it. No event before it has one. */
  private addFailureColumn(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(FAILURE_COLUMN) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(events)").toArray().map((row) => row.name));
      if (!existing.has("failure")) sql.exec("ALTER TABLE events ADD COLUMN failure TEXT");
      kv.put(FAILURE_COLUMN, 1);
    });
  }

  /** Fill `rollup_outcome_daily` once from the events of a store that predates it. One transaction. */
  private fillOutcomes(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(OUTCOMES_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM rollup_outcome_daily");
      sql.exec(
        `INSERT INTO rollup_outcome_daily (day, person_id, turn_failures, approvals, denials)
         SELECT substr(at, 1, 10), person_id, SUM(kind = 'turn.failed'), SUM(kind = 'approval.decided'),
           SUM(kind = 'approval.decided' AND json_extract(approval, '$.decision') = 'deny')
         FROM events WHERE kind = 'turn.failed' OR (kind = 'approval.decided' AND approval IS NOT NULL) GROUP BY 1, 2`,
      );
      kv.put(OUTCOMES_FILLED, 1);
    });
  }

  /** Add `events.rules` (#1440), the team rules a `rule.delivered` names, to a store that predates it. */
  private addRulesColumn(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(RULES_COLUMN) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(events)").toArray().map((row) => row.name));
      if (!existing.has("rules")) sql.exec("ALTER TABLE events ADD COLUMN rules TEXT");
      kv.put(RULES_COLUMN, 1);
    });
  }

  /** Add `playbooks.replaces_suggested` (#1440 P2) to a store that predates it. */
  /**
   * Give `playbook_contexts` the level and people it was built for and the
   * tools it listed. A context from before cannot be checked against today's
   * permissions, so it goes: contexts live a day and are fetched again.
   */
  private addContextScope(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(CONTEXT_SCOPE_COLUMNS) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(playbook_contexts)").toArray().map((row) => row.name));
      if (!existing.has("level")) {
        sql.exec("DELETE FROM playbook_contexts");
        sql.exec("ALTER TABLE playbook_contexts ADD COLUMN level INTEGER NOT NULL DEFAULT 0");
        sql.exec("ALTER TABLE playbook_contexts ADD COLUMN scope TEXT");
        sql.exec("ALTER TABLE playbook_contexts ADD COLUMN tools TEXT NOT NULL DEFAULT '[]'");
      }
      kv.put(CONTEXT_SCOPE_COLUMNS, 1);
    });
  }

  private addReplacesColumn(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(REPLACES_COLUMN) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(playbooks)").toArray().map((row) => row.name));
      if (!existing.has("replaces_suggested")) sql.exec("ALTER TABLE playbooks ADD COLUMN replaces_suggested TEXT");
      kv.put(REPLACES_COLUMN, 1);
    });
  }

  /**
   * A store from before `rollup_team_person_daily` (#1433) adds up its events
   * into it once, by the teams each event recorded. One transaction, so a
   * restart halfway through starts again from empty.
   */
  private fillTeamPeople(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(TEAM_PEOPLE_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM rollup_team_person_daily");
      sql.exec(
        `INSERT INTO rollup_team_person_daily (day, team_id, person_id, harness, model, repo, billing_mode, ${[...COUNTERS, ...SUMS].join(", ")})
         SELECT substr(at, 1, 10), team.value, person_id, COALESCE(harness, ''), COALESCE(model, ''), COALESCE(repo, ''),
           COALESCE(billing_mode, ''),
           SUM(kind = 'session.started'),
           SUM(kind = 'turn.usage'),
           SUM(kind = 'turn.usage' AND json_extract(cost, '$.reported_microusd') IS NULL AND json_extract(cost, '$.estimated_microusd') IS NULL),
           SUM(kind = 'presence.minute'),
           ${TOKEN_FIELDS.map((field) => turnSum(`json_extract(tokens, '$.${field}')`)).join(", ")},
           ${turnSum("json_extract(cost, '$.reported_microusd')")},
           ${turnSum("json_extract(cost, '$.estimated_microusd')")}
         FROM events, json_each(events.team_ids) AS team
         WHERE kind IN ('session.started', 'turn.usage', 'presence.minute')
         GROUP BY 1, 2, 3, 4, 5, 6, 7`,
      );
      kv.put(TEAM_PEOPLE_FILLED, 1);
    });
  }

  /**
   * A store from before the tool and plan-reading rollups (#1430) adds up its
   * events into them once, in one transaction.
   */
  private fillPeopleRollups(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(PEOPLE_ROLLUPS_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM rollup_tool_daily");
      sql.exec("DELETE FROM rollup_quota_daily");
      sql.exec("DELETE FROM quota_cap_hits");
      sql.exec(
        `INSERT INTO rollup_tool_daily (day, person_id, harness, kind, server, name, calls, failures, outcomes, duration_ms, timed)
         SELECT substr(at, 1, 10), person_id, COALESCE(harness, ''),
           COALESCE(json_extract(tool, '$.kind'), ''), COALESCE(json_extract(tool, '$.mcp_server'), ''),
           COALESCE(json_extract(tool, '$.name'), ''),
           COUNT(*),
           SUM(CASE WHEN json_extract(tool, '$.success') = 0 THEN 1 ELSE 0 END),
           SUM(CASE WHEN json_extract(tool, '$.success') IS NOT NULL THEN 1 ELSE 0 END),
           TOTAL(json_extract(tool, '$.duration_ms')),
           COUNT(json_extract(tool, '$.duration_ms'))
         FROM events WHERE kind = 'tool.completed' AND tool IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6`,
      );
      sql.exec(
        `INSERT INTO rollup_quota_daily (day, person_id, harness, "window", readings, peak)
         SELECT substr(at, 1, 10), person_id, COALESCE(harness, ''), json_extract(quota, '$.window'),
           COUNT(*), MAX(json_extract(quota, '$.used_percent'))
         FROM events
         WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') IS NOT NULL AND json_extract(quota, '$.window') <> ''
           AND json_extract(quota, '$.used_percent') IS NOT NULL
         GROUP BY 1, 2, 3, 4`,
      );
      sql.exec(
        `INSERT OR IGNORE INTO quota_cap_hits (person_id, harness, slot, day)
         SELECT person_id, COALESCE(harness, ''), COALESCE(json_extract(quota, '$.resets_at'), substr(at, 1, 13)), substr(at, 1, 10)
         FROM events
         WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') = '5h' AND json_extract(quota, '$.used_percent') >= 100`,
      );
      kv.put(PEOPLE_ROLLUPS_FILLED, 1);
    });
  }

  /**
   * A store from before `rollup_hourly` adds up its events into it once. One
   * transaction, so a restart halfway through starts again from empty.
   */
  private fillHourly(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(HOURLY_FILLED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM rollup_hourly");
      sql.exec(
        `INSERT INTO rollup_hourly (hour, person_id, harness, sessions, turns, tokens)
         SELECT substr(at, 1, 13), person_id, COALESCE(harness, ''), SUM(kind = 'session.started'), SUM(kind = 'turn.usage'),
           SUM(CASE WHEN kind = 'turn.usage' THEN ${EVENT_TOKENS} END)
         FROM events WHERE kind IN ('session.started', 'turn.usage') GROUP BY 1, 2, 3`,
      );
      kv.put(HOURLY_FILLED, 1);
    });
  }

  /** Add optional account columns to `events` and backfill per-account rollups once. */
  private migrateAccounts(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(ACCOUNTS_MIGRATED) !== undefined) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = new Set(sql.exec<{ name: string }>("PRAGMA table_info(events)").toArray().map((row) => row.name));
      for (const column of ["account_id", "account_label", "account_email"] as const) {
        if (!existing.has(column)) sql.exec(`ALTER TABLE events ADD COLUMN ${column} TEXT`);
      }
      sql.exec("DELETE FROM rollup_account_daily");
      const tokenSums = TOKEN_FIELDS.map(
        (field) =>
          `CASE WHEN COUNT(CASE WHEN kind = 'turn.usage' THEN json_extract(tokens, '$.${field}') END) = 0
             THEN NULL ELSE SUM(CASE WHEN kind = 'turn.usage' THEN json_extract(tokens, '$.${field}') END) END AS ${field}`,
      ).join(", ");
      const [reportedSum, estimatedSum] = (["reported_microusd", "estimated_microusd"] as const).map(
        (field) =>
          `CASE WHEN COUNT(CASE WHEN kind = 'turn.usage' THEN json_extract(cost, '$.${field}') END) = 0
             THEN NULL ELSE SUM(CASE WHEN kind = 'turn.usage' THEN json_extract(cost, '$.${field}') END) END AS ${field}`,
      );
      sql.exec(
        `INSERT INTO rollup_account_daily (${ACCOUNT_DAILY_COLUMNS.join(", ")})
         SELECT
           day, person_id, harness, account_id, account_email,
           CASE WHEN latest_label IS NULL THEN '' ELSE substr(latest_label, instr(latest_label, char(31)) + 1) END,
           ${COUNTERS.join(", ")}, ${SUMS.join(", ")}
         FROM (
           SELECT
             substr(at, 1, 10) AS day,
             person_id,
             COALESCE(harness, '') AS harness,
             COALESCE(account_id, '') AS account_id,
             LOWER(COALESCE(account_email, '')) AS account_email,
             MAX(CASE WHEN account_label IS NOT NULL AND account_label <> '' THEN at || char(31) || account_label END) AS latest_label,
             SUM(kind = 'session.started') AS sessions,
             SUM(kind = 'turn.usage') AS turns,
             ${tokenSums},
             ${reportedSum},
             ${estimatedSum},
             SUM(kind = 'turn.usage' AND json_extract(cost, '$.reported_microusd') IS NULL AND json_extract(cost, '$.estimated_microusd') IS NULL) AS unpriced_turns,
             SUM(kind = 'presence.minute') AS active_minutes
           FROM events
           WHERE kind IN ('session.started', 'turn.usage', 'presence.minute')
           GROUP BY 1, 2, 3, 4, 5
         )`,
      );
      sql.exec("DELETE FROM quota_account_latest");
      const readings = sql
        .exec<{
          person_id: string;
          harness: string;
          account_id: string;
          window: string;
          account_label: string;
          account_email: string;
          used_percent: number | null;
          resets_at: string | null;
          plan: string | null;
          at: string;
          event_id: string;
        }>(
          `SELECT person_id, COALESCE(harness, '') AS harness, COALESCE(account_id, '') AS account_id,
             json_extract(quota, '$.window') AS "window",
             COALESCE(account_label, '') AS account_label,
             LOWER(COALESCE(account_email, '')) AS account_email,
             json_extract(quota, '$.used_percent') AS used_percent,
             json_extract(quota, '$.resets_at') AS resets_at,
             json_extract(quota, '$.plan') AS plan,
             at, event_id
           FROM events
           WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') IS NOT NULL`,
        )
        .toArray();
      for (const row of readings) {
        sql.exec(
          QUOTA_ACCOUNT_UPSERT,
          row.person_id,
          row.harness,
          row.account_id,
          row.window,
          row.account_label,
          row.account_email,
          row.used_percent,
          row.resets_at,
          row.plan,
          row.at,
          row.event_id,
        );
      }
      kv.put(ACCOUNTS_MIGRATED, 1);
    });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The first caller names the organization; every later call must name the same one. */
  private claim(orgId: string): boolean {
    const kv = this.ctx.storage.kv;
    const owner = kv.get<string>(ORG_KEY);
    if (owner === undefined) kv.put(ORG_KEY, orgId);
    return owner === undefined || owner === orgId;
  }

  /**
   * The organization's stored data key, or null when there is none (never
   * made, or deleted to shred every body), the secret is unset, or the secret
   * does not unwrap it. Never makes or stores a key.
   */
  private async storedContentKey(orgId: string): Promise<CryptoKey | null> {
    const kv = this.ctx.storage.kv;
    const stored = kv.get<WrappedKey>(DATA_KEY);
    if (!stored) return null;
    const wrapped = JSON.stringify(stored);
    if (this.dataKey?.wrapped === wrapped) return this.dataKey.key;
    const wrapping = wrappingKeyBytes(this.env.TELEMETRY_CONTENT_KEY);
    if (!wrapping) return null;
    let key: CryptoKey;
    try {
      key = await unwrapKey(wrapping, orgId, stored);
    } catch {
      return null;
    }
    // An erase may have deleted the key, or a new one replaced it, while this one unwrapped: never bring it back.
    const now = kv.get<WrappedKey>(DATA_KEY);
    if (!now || JSON.stringify(now) !== wrapped) return null;
    this.dataKey = { wrapped, key };
    return key;
  }

  /** The organization's data key, made on first write. Throws when the secret is missing or wrong. */
  private async contentKey(orgId: string): Promise<CryptoKey> {
    const wrapping = wrappingKeyBytes(this.env.TELEMETRY_CONTENT_KEY);
    if (!wrapping) throw new Error("telemetry_content_unavailable");
    const kv = this.ctx.storage.kv;
    if (kv.get<WrappedKey>(DATA_KEY) === undefined) {
      const made = await newWrappedKey(wrapping, orgId);
      // Two first uses can both make one; the first stored wins.
      if (kv.get<WrappedKey>(DATA_KEY) === undefined) kv.put(DATA_KEY, made);
    }
    const key = await this.storedContentKey(orgId);
    if (!key) throw new Error("telemetry_content_unavailable");
    return key;
  }

  private stored(eventId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM events WHERE event_id = ?", eventId).toArray().length > 0;
  }

  /**
   * Store a batch. An event id already stored is a duplicate whatever its body
   * and changes nothing. Rollups move in the same transaction as the rows
   * they come from, so they always equal a recount of `events`.
   *
   * Long bodies go to R2 before the batch joins the queue, so one batch's R2
   * writes never hold up another's insert (#1541). In the queue, a fresh long
   * body that was not written first, or was sealed with a data key an erase
   * has since replaced, is written there, as before. When more events wait
   * than the queue can take in time, the batch is turned away untouched.
   */
  async ingest(source: IngestSource, events: TelemetryEvent[]): Promise<IngestResult | IngestBusy | OtherOrganization> {
    const result = await this.store([{ source, events }]);
    if (!Array.isArray(result)) return result;
    const accepted = result[0] ?? 0;
    return { accepted, duplicates: events.length - accepted };
  }

  /**
   * `ingest` for several people's batches in one call, so a request that
   * names many people costs the store one call per chunk, not one per
   * person. The call is one batch to the queue: it waits for room for all
   * its events, takes one turn and one transaction, and is turned away whole
   * when busy, with nothing stored.
   */
  async ingestMany(batches: { source: IngestSource; events: TelemetryEvent[] }[]): Promise<IngestManyResult | OtherOrganization> {
    const result = await this.store(batches);
    if ("refused" in result) return result;
    if ("busy" in result) return { accepted: [], busy: result };
    return { accepted: result, busy: null };
  }

  /** What `ingest` and `ingestMany` share: the events each batch stored, in order. */
  private async store(batches: { source: IngestSource; events: TelemetryEvent[] }[]): Promise<number[] | IngestBusy | OtherOrganization> {
    for (const { source } of batches) if (!this.claim(source.orgId)) return otherOrganization;
    const orgId = batches[0]?.source.orgId;
    if (orgId === undefined) return [];
    const events = batches.flatMap((batch) => batch.events);
    if (this.waitingEvents > 0 && this.waitingEvents + events.length > INGEST_QUEUE.maxWaitingEvents) {
      return { busy: true, retry_after_s: retryAfterSeconds(this.waitingEvents) };
    }
    this.waitingEvents += events.length;
    const owned: string[] = [];
    try {
      const staged = await this.stageBodies(orgId, events, owned);
      return await this.serial(async () => {
        const seen = new Set<string>();
        const work = batches.map(({ source, events: mine }) => ({
          from: { ...source, teamIds: [...new Set(source.teamIds)].toSorted() },
          fresh: mine.filter((event) => {
            if (seen.has(event.event_id)) return false;
            seen.add(event.event_id);
            return !this.stored(event.event_id);
          }),
        }));
        const keyChanged = staged.sealedWith !== null && this.sealingKeyNow() !== staged.sealedWith;
        const refs = new Map(keyChanged ? [] : staged.refs);
        const unwritten = work.flatMap(({ fresh }) =>
          fresh.flatMap((event) => (isLong(event) && !refs.has(event.event_id) ? [{ event, text: event.text as string }] : [])),
        );
        if (unwritten.length > 0) {
          const dataKey = await this.contentKey(orgId);
          await this.putBodies(orgId, dataKey, unwritten, refs);
        }
        const accepted = work.map(() => 0);
        this.ctx.storage.transactionSync(() => {
          work.forEach(({ from, fresh }, index) => {
            for (const event of fresh) {
              if (this.insert(from, event, refs.get(event.event_id) ?? null)) {
                accepted[index] = (accepted[index] ?? 0) + 1;
                this.rollUp(from, event);
              }
            }
          });
        });
        if (accepted.some((stored) => stored > 0)) {
          await this.ensureRetention(Date.now());
          await this.ensureFindings(Date.now());
        }
        return accepted;
      });
    } finally {
      this.waitingEvents -= events.length;
      for (const key of owned) this.bodies.delete(key);
    }
  }

  /** The stored wrapped data key, as text, or null when there is none. */
  private sealingKeyNow(): string | null {
    const stored = this.ctx.storage.kv.get<WrappedKey>(DATA_KEY);
    return stored === undefined ? null : JSON.stringify(stored);
  }

  /**
   * Write the batch's long bodies not yet stored to R2, outside the queue.
   * A body another batch is already writing is waited for, not written
   * twice. `owned` collects the keys this batch registered in `bodies`, for
   * the caller to release once its rows are in.
   */
  private async stageBodies(
    orgId: string,
    events: TelemetryEvent[],
    owned: string[],
  ): Promise<{ sealedWith: string | null; refs: Map<string, string> }> {
    const refs = new Map<string, string>();
    const seen = new Set<string>();
    const long = events.filter((event) => {
      if (seen.has(event.event_id)) return false;
      seen.add(event.event_id);
      return isLong(event) && !this.stored(event.event_id);
    });
    if (long.length === 0) return { sealedWith: null, refs };
    const dataKey = await this.contentKey(orgId);
    const sealedWith = this.sealingKeyNow();
    const waits: Promise<void>[] = [];
    const mine: { event: TelemetryEvent; text: string; key: string; done: () => void; failed: (error: unknown) => void }[] = [];
    for (const event of long) {
      const key = contentObjectKey(orgId, event);
      refs.set(event.event_id, key);
      const writing = this.bodies.get(key);
      if (writing) {
        waits.push(writing);
        continue;
      }
      const written = settleable();
      this.bodies.set(key, written.promise);
      owned.push(key);
      mine.push({ event, text: event.text as string, key, done: written.resolve, failed: written.reject });
    }
    try {
      for (let start = 0; start < mine.length; start += R2_PUTS_AT_ONCE) {
        await Promise.all(
          mine.slice(start, start + R2_PUTS_AT_ONCE).map(async (item) => {
            await this.env.TELEMETRY_CONTENT.put(item.key, await sealBody(dataKey, item.key, item.text));
            item.done();
          }),
        );
      }
    } catch (error) {
      for (const item of mine) item.failed(error);
      throw error;
    }
    await Promise.all(waits);
    return { sealedWith, refs };
  }

  /** Write bodies to R2, a few at a time, and note each one's key in `refs`. */
  private async putBodies(
    orgId: string,
    dataKey: CryptoKey,
    long: { event: TelemetryEvent; text: string }[],
    refs: Map<string, string>,
  ): Promise<void> {
    for (let start = 0; start < long.length; start += R2_PUTS_AT_ONCE) {
      await Promise.all(
        long.slice(start, start + R2_PUTS_AT_ONCE).map(async ({ event, text }) => {
          const key = contentObjectKey(orgId, event);
          await this.env.TELEMETRY_CONTENT.put(key, await sealBody(dataKey, key, text));
          refs.set(event.event_id, key);
        }),
      );
    }
  }

  private insert(source: IngestSource, event: TelemetryEvent, textRef: string | null): boolean {
    const cursor = this.ctx.storage.sql.exec(
      `INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, turn_id, origin,
         harness, harness_version, account_id, account_label, account_email, model, serving_model, billing_mode, repo, tokens, cost, quota, tool,
         approval, pr, failure, rules, text_inline, text_ref, level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
      event.event_id,
      event.kind,
      event.at,
      source.personId,
      source.deviceId,
      JSON.stringify(source.teamIds),
      event.session_id ?? null,
      event.turn_id ?? null,
      event.origin ?? null,
      event.harness ?? null,
      event.harness_version ?? null,
      event.account?.id ?? null,
      event.account?.label ?? null,
      event.account?.email?.toLowerCase() ?? null,
      event.model ?? null,
      event.serving_model ?? null,
      event.billing_mode ?? null,
      event.repo ?? null,
      json(event.tokens),
      json(event.cost),
      json(event.quota),
      json(event.tool),
      json(event.approval),
      json(event.pr),
      json(event.failure),
      json(event.rules),
      textRef === null ? (event.text ?? null) : null,
      textRef,
      source.level,
    );
    return cursor.rowsWritten > 0;
  }

  private rollUp(source: IngestSource, event: TelemetryEvent): void {
    const sql = this.ctx.storage.sql;
    const harness = event.harness ?? "";
    const accountId = event.account?.id ?? "";
    const accountLabel = event.account?.label ?? "";
    const accountEmail = event.account?.email?.toLowerCase() ?? "";
    const measures = measuresOf(event);
    if (measures) {
      const values = [...COUNTERS.map((column) => measures[column]), ...SUMS.map((column) => measures[column])];
      const dims = [event.harness ?? "", event.model ?? "", event.repo ?? "", event.billing_mode ?? ""];
      const day = event.at.slice(0, 10);
      // A turn from an agent run outside Bridge also counts in the outside ledger (#1540).
      const outside = event.kind === "turn.usage" && isOutside(event);
      sql.exec(DAILY_UPSERT, day, source.personId, ...dims, ...values, turnCost(event), outside ? 1 : 0, outside ? turnCost(event) : null);
      sql.exec(ACCOUNT_DAILY_UPSERT, day, source.personId, harness, accountId, accountEmail, accountLabel, ...values);
      for (const teamId of source.teamIds) {
        sql.exec(TEAM_UPSERT, day, teamId, ...dims, ...values);
        sql.exec(TEAM_PERSON_UPSERT, day, teamId, source.personId, ...dims, ...values);
      }
    }
    if (event.kind === "turn.failed") sql.exec(OUTCOME_UPSERT, event.at.slice(0, 10), source.personId, 1, 0, 0);
    // The level filter removes `approval` where activity is not allowed.
    if (event.kind === "approval.decided" && event.approval !== undefined) {
      sql.exec(OUTCOME_UPSERT, event.at.slice(0, 10), source.personId, 0, 1, event.approval.decision === "deny" ? 1 : 0);
    }
    if (event.kind === "session.started" || event.kind === "turn.usage") {
      const turn = event.kind === "turn.usage";
      sql.exec(HOURLY_UPSERT, event.at.slice(0, 13), source.personId, harness, turn ? 0 : 1, turn ? 1 : 0, turn ? tokensTotal(event.tokens) : null);
    }
    if (event.kind === "presence.minute") {
      sql.exec(
        `INSERT INTO rollup_hourly_presence (hour, person_id, harness, minutes) VALUES (?, ?, ?, 1)
         ON CONFLICT (hour, person_id, harness) DO UPDATE SET minutes = minutes + 1`,
        event.at.slice(0, 13),
        source.personId,
        harness,
      );
    }
    if (event.kind === "quota.reading" && event.quota?.window) {
      sql.exec(
        QUOTA_UPSERT,
        source.personId,
        harness,
        event.quota.window,
        event.quota.used_percent ?? null,
        event.quota.resets_at ?? null,
        event.quota.plan ?? null,
        event.at,
        event.event_id,
      );
      sql.exec(
        QUOTA_ACCOUNT_UPSERT,
        source.personId,
        harness,
        accountId,
        event.quota.window,
        accountLabel,
        accountEmail,
        event.quota.used_percent ?? null,
        event.quota.resets_at ?? null,
        event.quota.plan ?? null,
        event.at,
        event.event_id,
      );
    }
    if (event.kind === "quota.reading" && event.quota?.window && event.quota.used_percent !== undefined) {
      const day = event.at.slice(0, 10);
      sql.exec(QUOTA_DAILY_UPSERT, day, source.personId, harness, event.quota.window, event.quota.used_percent);
      if (event.quota.window === "5h" && event.quota.used_percent >= 100) {
        sql.exec(CAP_HIT_INSERT, source.personId, harness, event.quota.resets_at ?? event.at.slice(0, 13), day);
      }
    }
    // The level filter removes `tool` where tool activity is not allowed.
    if (event.kind === "tool.completed" && event.tool !== undefined) {
      const tool = event.tool;
      sql.exec(
        TOOL_UPSERT,
        event.at.slice(0, 10),
        source.personId,
        harness,
        tool.kind ?? "",
        tool.mcp_server ?? "",
        tool.name ?? "",
        tool.success === false ? 1 : 0,
        tool.success === undefined ? 0 : 1,
        tool.duration_ms ?? 0,
        tool.duration_ms === undefined ? 0 : 1,
      );
    }
    if (event.session_id !== undefined) {
      const turn = event.kind === "turn.usage";
      sql.exec(
        SESSION_UPSERT,
        source.personId,
        event.session_id,
        event.harness ?? null,
        event.repo ?? null,
        event.kind === "session.started" ? event.at : null,
        event.at,
        event.kind === "session.ended" ? event.at : null,
        turn ? 1 : 0,
        turn ? tokensTotal(event.tokens) : null,
        turn ? (event.cost?.estimated_microusd ?? null) : null,
        // The level filter removes `tool` where tool activity is not allowed.
        event.kind === "tool.completed" && event.tool !== undefined ? 1 : 0,
        event.kind === "tool.completed" && event.tool?.success === false ? 1 : 0,
        event.kind === "approval.decided" && event.approval?.decision === "deny" ? 1 : 0,
        event.text !== undefined && event.text.length > 0 ? 1 : 0,
        isOutside(event) ? 1 : 0,
      );
    }
    // The level filter removes `text` where prompts are not allowed.
    if (event.kind === "prompt" && event.text !== undefined && event.text.length > 0) {
      indexPrompt(sql, event.event_id, indexable(event.text));
    }
  }

  /**
   * An event's text, decrypted when it lives in R2; null when there is none or
   * the body is missing or does not open. Routes read text through
   * `eventText`, which ties it to a session, and audit every read (#1424 rule 7).
   */
  async readText(orgId: string, eventId: string): Promise<string | null> {
    if (!this.claim(orgId)) return null;
    const row = this.ctx.storage.sql
      .exec<{ text_inline: string | null; text_ref: string | null }>(
        "SELECT text_inline, text_ref FROM events WHERE event_id = ?",
        eventId,
      )
      .toArray()[0];
    return row ? this.textOf(orgId, row) : null;
  }

  /** A stored text, inline or opened from R2; null when it is missing or does not open. */
  private async textOf(orgId: string, row: { text_inline: string | null; text_ref: string | null }): Promise<string | null> {
    if (row.text_ref === null) return row.text_inline;
    try {
      const object = await this.env.TELEMETRY_CONTENT.get(row.text_ref);
      if (!object) return null;
      const key = await this.storedContentKey(orgId);
      if (!key) return null;
      return openBody(key, row.text_ref, new Uint8Array(await object.arrayBuffer()));
    } catch {
      return null;
    }
  }

  /**
   * The text of one event of one person's session, for a read the Worker has
   * already allowed and will audit (#1432). Null when the event is not that
   * session's, holds no text, or its body does not open.
   */
  async eventText(
    orgId: string,
    personId: string,
    sessionId: string,
    eventId: string,
  ): Promise<{ kind: EventKind; text: string } | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = this.ctx.storage.sql
      .exec<{ kind: EventKind; text_inline: string | null; text_ref: string | null }>(
        "SELECT kind, text_inline, text_ref FROM events WHERE event_id = ? AND person_id = ? AND session_id = ?",
        eventId,
        personId,
        sessionId,
      )
      .toArray()[0];
    if (!row) return null;
    const text = await this.textOf(orgId, row);
    return text === null || text === "" ? null : { kind: row.kind, text };
  }

  // Reads. Aggregates only (#1424 rule 9): no method returns a range of
  // events, only one session's timeline a page at a time, and text only one
  // event at a time for a read the Worker audits. Every list is a page. Each takes whom the caller may see (#1428) and
  // applies it in its query: `null` is everyone, a list only those ids.

  private summed<Row>(query: string, ...binds: unknown[]): (Row & SummedRow)[] {
    return this.ctx.storage.sql.exec<Row & SummedRow>(query, ...binds).toArray();
  }

  async overview(orgId: string, range: DayRange, people: string[] | null = null): Promise<Overview | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.overviewOf(range, people, null);
  }

  private overviewOf(range: DayRange, people: string[] | null, harness: string | null): Overview {
    const within = `FROM rollup_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND ${HARNESS_IS}`;
    const binds = [range.from, range.to, ...personBinds(people), ...harnessBinds(harness)];
    const total = this.summed(`SELECT ${SUMMED} ${within}`, ...binds)[0];
    const reporting = this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(DISTINCT person_id) AS n ${within}`, ...binds).one();
    return {
      totals: totalsOf(total),
      by_day: this.summed<{ day: string }>(`SELECT day, ${SUMMED} ${within} GROUP BY day ORDER BY day`, ...binds).map((row) => ({
        day: row.day,
        ...totalsOf(row),
      })),
      by_harness: this.summed<{ harness: string }>(`SELECT harness, ${SUMMED} ${within} GROUP BY harness ORDER BY harness`, ...binds).map(
        (row) => ({ harness: keyOrNull(row.harness), ...totalsOf(row) }),
      ),
      by_billing_mode: this.summed<{ billing_mode: string }>(
        `SELECT billing_mode, ${SUMMED} ${within} GROUP BY billing_mode ORDER BY billing_mode`,
        ...binds,
      ).map((row) => ({ billing_mode: keyOrNull(row.billing_mode), ...totalsOf(row) })),
      people_reporting: reporting.n,
    };
  }

  /**
   * Everything the Overview screen draws (#1429), under one filter. The
   * Worker decides `people`, `teams` and `names` from the caller's access.
   */
  async board(orgId: string, range: DayRange, filter: BoardFilter): Promise<Board | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const who = personBinds(filter.people);
    const which = harnessBinds(filter.harness);
    const within = `FROM rollup_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND ${HARNESS_IS}`;
    const binds = [range.from, range.to, ...who, ...which];
    const overview = this.overviewOf(range, filter.people, filter.harness);

    const head = sql
      .exec<FiguresRow & LedgersRow & { active_people: number }>(
        `SELECT COUNT(DISTINCT CASE WHEN sessions > 0 THEN person_id END) AS active_people, ${FIGURES}, ${LEDGERS} ${within}`,
        ...binds,
      )
      .one();
    const trend = sql
      .exec<FiguresRow & { day: string; harness: string }>(
        `SELECT day, harness, ${FIGURES} ${within} GROUP BY day, harness ORDER BY day, harness`,
        ...binds,
      )
      .toArray()
      .map((row) => ({ day: row.day, harness: keyOrNull(row.harness), ...figuresOf(row) }));

    const heatmap = this.heatmap(range, filter);
    const pressure = filter.names ? this.pressure(range, filter) : null;

    let top: Board["top"] = null;
    if (filter.names) {
      const grouped = (column: string) =>
        sql
          .exec<FiguresRow & { key: string }>(`SELECT ${column} AS key, ${FIGURES} ${within} GROUP BY ${column}`, ...binds)
          .toArray()
          .map((row) => ({ key: row.key, ...figuresOf(row) }));
      const teams = sql
        .exec<FiguresRow & { key: string }>(
          `SELECT team_id AS key, ${FIGURES} FROM rollup_team_daily
           WHERE day BETWEEN ? AND ? AND (? IS NULL OR team_id IN (SELECT value FROM json_each(?))) AND ${HARNESS_IS}
           GROUP BY team_id`,
          range.from,
          range.to,
          ...personBinds(filter.teams),
          ...which,
        )
        .toArray()
        .map((row) => ({ key: row.key, ...figuresOf(row) }));
      top = {
        people: relabel(ranked(grouped("person_id"), (row) => row.key), "person_id") as Record<
          BoardMetric,
          { person_id: string; value: number }[]
        >,
        teams: relabel(ranked(teams, (row) => row.key), "team_id") as Record<BoardMetric, { team_id: string; value: number }[]>,
        repositories: relabel(ranked(grouped("repo"), (row) => keyOrNull(row.key)), "repo"),
        models: relabel(ranked(grouped("model"), (row) => keyOrNull(row.key)), "model"),
      };
    }

    let reporting: Board["reporting"] = null;
    if (filter.coverage !== null) {
      const asked = JSON.stringify(filter.coverage);
      const recentFrom = new Date(Date.parse(`${range.to}T00:00:00.000Z`) - 13 * 86_400_000).toISOString().slice(0, 10);
      const ids = (query: string, ...extra: unknown[]) =>
        sql
          .exec<{ person_id: string }>(query, asked, ...extra)
          .toArray()
          .map((row) => row.person_id);
      reporting = {
        recent: ids(
          `SELECT DISTINCT person_id FROM rollup_daily
           WHERE person_id IN (SELECT value FROM json_each(?)) AND day BETWEEN ? AND ? ORDER BY person_id`,
          recentFrom,
          range.to,
        ),
        ever: ids(
          `SELECT DISTINCT person_id FROM rollup_daily WHERE person_id IN (SELECT value FROM json_each(?)) ORDER BY person_id`,
        ),
      };
    }

    return {
      ...overview,
      kpis: {
        active_people: orNull(head.active_people) ?? 0,
        ...figuresOf(head),
        unpriced_turns: overview.totals.unpriced_turns,
        ledgers: ledgersOf(head),
      },
      trend,
      heatmap,
      pressure,
      top,
      reporting,
    };
  }

  /** Sessions, active minutes and tokens by weekday and hour in `filter.tz`, for the UTC days of the range. */
  private heatmap(range: DayRange, filter: BoardFilter): Board["heatmap"] {
    const sql = this.ctx.storage.sql;
    const slot = zoneSlot(filter.tz);
    const binds = [`${range.from}T00`, `${range.to}T23`, ...personBinds(filter.people), ...harnessBinds(filter.harness)];
    const where = `WHERE hour BETWEEN ? AND ? AND ${PERSON_IN} AND ${HARNESS_IS} GROUP BY hour, person_id`;
    type Cell = { sessions: number; active_minutes: number; tokens: number | null; by: Map<string, [number, number, number]> };
    const cells = new Map<number, Cell>();
    const add = (hour: string, personId: string, sessions: number, minutes: number, tokens: number | null) => {
      const at = slot(hour);
      const index = at.weekday * 24 + at.hour;
      const cell = cells.get(index) ?? { sessions: 0, active_minutes: 0, tokens: null, by: new Map() };
      cell.sessions += sessions;
      cell.active_minutes += minutes;
      if (tokens !== null) cell.tokens = (cell.tokens ?? 0) + tokens;
      if (filter.names) {
        const person = cell.by.get(personId) ?? [0, 0, 0];
        person[0] += sessions;
        person[1] += minutes;
        person[2] += tokens ?? 0;
        cell.by.set(personId, person);
      }
      cells.set(index, cell);
    };
    for (const row of sql
      .exec<{ hour: string; person_id: string; sessions: number; tokens: number | null }>(
        `SELECT hour, person_id, TOTAL(sessions) AS sessions, CASE WHEN COUNT(tokens) > 0 THEN TOTAL(tokens) END AS tokens
         FROM rollup_hourly ${where}`,
        ...binds,
      )
      .toArray()) {
      add(row.hour, row.person_id, row.sessions, 0, orNull(row.tokens));
    }
    for (const row of sql
      .exec<{ hour: string; person_id: string; minutes: number }>(
        `SELECT hour, person_id, TOTAL(minutes) AS minutes FROM rollup_hourly_presence ${where}`,
        ...binds,
      )
      .toArray()) {
      add(row.hour, row.person_id, 0, row.minutes, null);
    }
    return {
      tz: filter.tz,
      cells: [...cells]
        .toSorted(([a], [b]) => a - b)
        .map(([index, cell]) => ({
          weekday: Math.floor(index / 24),
          hour: index % 24,
          sessions: cell.sessions,
          active_minutes: cell.active_minutes,
          tokens: cell.tokens,
          ...(filter.names
            ? { top: { sessions: topOf(cell.by, 0), active_minutes: topOf(cell.by, 1), tokens: topOf(cell.by, 2) } }
            : {}),
        })),
    };
  }

  /** Plan readings in the range: 7-day peaks of 90% or more and 5-hour windows that ran out. */
  private pressure(range: DayRange, filter: BoardFilter): NonNullable<Board["pressure"]> {
    const sql = this.ctx.storage.sql;
    const who = personBinds(filter.people);
    const which = harnessBinds(filter.harness);
    const rows = sql
      .exec<{ person_id: string; harness: string | null; win: string | null; used: number | null; resets: string | null; at: string }>(
        `SELECT person_id, harness, json_extract(quota, '$.window') AS win, json_extract(quota, '$.used_percent') AS used,
           json_extract(quota, '$.resets_at') AS resets, at
         FROM events WHERE kind = 'quota.reading' AND at BETWEEN ? AND ? AND ${PERSON_IN} AND ${HARNESS_IS}`,
        `${range.from}T00:00:00.000Z`,
        `${range.to}T23:59:59.999Z`,
        ...who,
        ...which,
      )
      .toArray();
    const seen = new Map<string, { person_id: string; harness: string | null; peak_7d: number | null; hits: Set<string> }>();
    for (const row of rows) {
      const key = JSON.stringify([row.person_id, row.harness]);
      const entry = seen.get(key) ?? { person_id: row.person_id, harness: row.harness, peak_7d: null, hits: new Set<string>() };
      const used = orNull(row.used);
      if (row.win === "7d" && used !== null) entry.peak_7d = Math.max(entry.peak_7d ?? 0, used);
      if (row.win === "5h" && used !== null && used >= 100) entry.hits.add(row.resets ?? row.at.slice(0, 13));
      seen.set(key, entry);
    }
    const people = [...seen.values()]
      .filter((entry) => (entry.peak_7d ?? 0) >= 90 || entry.hits.size > 0)
      .map((entry) => ({ person_id: entry.person_id, harness: entry.harness, peak_7d: entry.peak_7d, five_hour_hits: entry.hits.size }))
      .toSorted(
        (a, b) =>
          (b.peak_7d ?? 0) - (a.peak_7d ?? 0) ||
          b.five_hour_hits - a.five_hour_hits ||
          a.person_id.localeCompare(b.person_id) ||
          (a.harness ?? "").localeCompare(b.harness ?? ""),
      );
    const not_measured = sql
      .exec<{ harness: string }>(
        `SELECT DISTINCT harness FROM rollup_daily
         WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND ${HARNESS_IS} AND (turns > 0 OR sessions > 0)
           AND harness NOT IN (SELECT harness FROM quota_latest WHERE ${PERSON_IN} AND used_percent IS NOT NULL)
         ORDER BY harness`,
        range.from,
        range.to,
        ...who,
        ...which,
        ...who,
      )
      .toArray()
      .map((row) => keyOrNull(row.harness));
    return { people, not_measured };
  }

  /** People with data in the range, by id: a list, never a ranking. */
  async people(
    orgId: string,
    range: DayRange,
    after: string | null,
    limit: number,
    people: string[] | null = null,
  ): Promise<Paged<Totals & { person_id: string }, string> | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const rows = this.summed<{ person_id: string }>(
      `SELECT person_id, ${SUMMED} FROM rollup_daily
       WHERE day BETWEEN ? AND ? AND person_id > ? AND ${PERSON_IN}
       GROUP BY person_id ORDER BY person_id LIMIT ?`,
      range.from,
      range.to,
      after ?? "",
      ...personBinds(people),
      limit + 1,
    );
    const page = rows.slice(0, limit).map((row) => ({ person_id: row.person_id, ...totalsOf(row) }));
    return { rows: page, next: rows.length > limit ? (page.at(-1)?.person_id ?? null) : null };
  }

  /**
   * The People list (#1430): every person with usage or plan readings in the
   * range among `people` (null is everyone), and everyone in `also` whether
   * or not they sent anything, each with what decides their status. Sessions
   * that never called a model are not counted.
   */
  async roster(orgId: string, range: DayRange, people: string[] | null, also: string[]): Promise<RosterRow[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const who = personBinds(people);
    const days = [range.from, range.to, ...who];
    const recentFrom = recentFromOf(range.to);
    const rows = new Map<string, RosterRow>();
    const rowOf = (personId: string) => {
      let row = rows.get(personId);
      if (!row) {
        row = {
          person_id: personId,
          active_days: 0,
          sessions: 0,
          turns: 0,
          top_model: null,
          recent: false,
          recent_session: false,
          ever: false,
          by_harness: [],
        };
        rows.set(personId, row);
      }
      return row;
    };
    const harnessOf = (personId: string, harness: string) => {
      const row = rowOf(personId);
      const name = keyOrNull(harness);
      let entry = row.by_harness.find((item) => item.harness === name);
      if (!entry) {
        entry = {
          harness: name,
          sessions: 0,
          turns: 0,
          tokens: null,
          billed_microusd: null,
          api_equivalent_microusd: null,
          api_key_turns: 0,
          subscription_turns: 0,
          peak_7d: null,
          five_hour_hits: null,
        };
        row.by_harness.push(entry);
      }
      return entry;
    };

    for (const row of sql
      .exec<SpendRow & { person_id: string; harness: string }>(
        `SELECT person_id, harness, ${SPEND} FROM rollup_daily
         WHERE day BETWEEN ? AND ? AND ${PERSON_IN} GROUP BY person_id, harness`,
        ...days,
      )
      .toArray()) {
      const spend = spendOf(row);
      const entry = harnessOf(row.person_id, row.harness);
      Object.assign(entry, {
        turns: spend.turns,
        tokens: spend.tokens,
        billed_microusd: spend.billed_microusd,
        api_equivalent_microusd: spend.api_equivalent_microusd,
        api_key_turns: spend.api_key_turns,
        subscription_turns: spend.subscription_turns,
      });
      rowOf(row.person_id).turns += spend.turns;
    }
    for (const row of sql
      .exec<{ person_id: string; harness: string; n: number }>(
        `SELECT person_id, COALESCE(harness, '') AS harness, COUNT(*) AS n FROM sessions
         WHERE ${SESSION_STARTED} BETWEEN ? AND ? AND turns > 0 AND ${PERSON_IN} GROUP BY 1, 2`,
        `${range.from}T00:00:00.000Z`,
        `${range.to}T23:59:59.999Z`,
        ...who,
      )
      .toArray()) {
      harnessOf(row.person_id, row.harness).sessions = row.n;
      rowOf(row.person_id).sessions += row.n;
    }
    for (const row of sql
      .exec<{ person_id: string; n: number }>(
        `SELECT person_id, COUNT(DISTINCT day) AS n FROM rollup_daily
         WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND turns > 0 GROUP BY person_id`,
        ...days,
      )
      .toArray()) {
      rowOf(row.person_id).active_days = row.n;
    }
    const best = new Map<string, { model: string; tokens: number; turns: number }>();
    for (const row of sql
      .exec<{ person_id: string; model: string; tokens: number; turns: number }>(
        `SELECT person_id, model, TOTAL(${TOKENS_ROW}) AS tokens, TOTAL(turns) AS turns FROM rollup_daily
         WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND turns > 0 AND model <> '' GROUP BY person_id, model`,
        ...days,
      )
      .toArray()) {
      const held = best.get(row.person_id);
      const better =
        !held ||
        row.tokens > held.tokens ||
        (row.tokens === held.tokens && (row.turns > held.turns || (row.turns === held.turns && row.model < held.model)));
      if (better) best.set(row.person_id, { model: row.model, tokens: row.tokens, turns: row.turns });
    }
    for (const [personId, model] of best) rowOf(personId).top_model = model.model;

    for (const row of sql
      .exec<{ person_id: string; harness: string; peak_7d: number | null; five_hour: number }>(
        `SELECT person_id, harness, MAX(CASE WHEN "window" = '7d' THEN peak END) AS peak_7d, SUM("window" = '5h') AS five_hour
         FROM rollup_quota_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN} GROUP BY person_id, harness`,
        ...days,
      )
      .toArray()) {
      const entry = harnessOf(row.person_id, row.harness);
      entry.peak_7d = orNull(row.peak_7d);
      if (row.five_hour > 0) entry.five_hour_hits = 0;
    }
    for (const row of sql
      .exec<{ person_id: string; harness: string; hits: number }>(
        `SELECT person_id, harness, COUNT(DISTINCT slot) AS hits FROM quota_cap_hits
         WHERE day BETWEEN ? AND ? AND ${PERSON_IN} GROUP BY person_id, harness`,
        ...days,
      )
      .toArray()) {
      harnessOf(row.person_id, row.harness).five_hour_hits = row.hits;
    }

    const allowed = people === null ? null : new Set(people);
    const asked = also.filter((id) => allowed === null || allowed.has(id));
    for (const id of asked) rowOf(id);
    for (const row of rows.values()) {
      if (row.by_harness.length > 0) row.ever = true;
      row.by_harness.sort((a, b) => compareNullable(a.harness, b.harness));
    }
    for (const row of sql
      .exec<{ person_id: string; called: number }>(
        `SELECT person_id, MAX(called) AS called FROM (
           SELECT person_id, turns > 0 AS called FROM rollup_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN}
           UNION ALL
           SELECT person_id, 0 AS called FROM rollup_quota_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN}
           UNION ALL
           SELECT person_id, 0 AS called FROM rollup_tool_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN}
         ) GROUP BY person_id`,
        recentFrom,
        range.to,
        ...who,
        recentFrom,
        range.to,
        ...who,
        recentFrom,
        range.to,
        ...who,
      )
      .toArray()) {
      const listed = rows.get(row.person_id);
      if (listed) {
        listed.recent = true;
        listed.ever = true;
        if (row.called === 1) listed.recent_session = true;
      }
    }
    const unknown = [...rows.values()].filter((row) => !row.ever).map((row) => row.person_id);
    if (unknown.length > 0) {
      for (const row of sql
        .exec<{ person_id: string }>(
          `SELECT value AS person_id FROM json_each(?)
           WHERE EXISTS (SELECT 1 FROM events WHERE events.person_id = json_each.value)
              OR EXISTS (SELECT 1 FROM rollup_daily WHERE rollup_daily.person_id = json_each.value)
              OR EXISTS (SELECT 1 FROM rollup_quota_daily WHERE rollup_quota_daily.person_id = json_each.value)
              OR EXISTS (SELECT 1 FROM rollup_tool_daily WHERE rollup_tool_daily.person_id = json_each.value)`,
          JSON.stringify(unknown),
        )
        .toArray()) {
        const listed = rows.get(row.person_id);
        if (listed) listed.ever = true;
      }
    }
    return [...rows.values()].toSorted((a, b) => a.person_id.localeCompare(b.person_id));
  }

  async person(orgId: string, range: DayRange, personId: string): Promise<PersonView | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const within = "FROM rollup_daily WHERE person_id = ? AND day BETWEEN ? AND ?";
    const known =
      sql.exec("SELECT 1 FROM events WHERE person_id = ? LIMIT 1", personId).toArray().length > 0 ||
      sql.exec("SELECT 1 FROM rollup_daily WHERE person_id = ? LIMIT 1", personId).toArray().length > 0 ||
      sql.exec("SELECT 1 FROM rollup_quota_daily WHERE person_id = ? LIMIT 1", personId).toArray().length > 0 ||
      sql.exec("SELECT 1 FROM rollup_tool_daily WHERE person_id = ? LIMIT 1", personId).toArray().length > 0;
    const page = this.personPage(range, personId);
    return {
      ...page,
      known,
      totals: totalsOf(this.summed(`SELECT ${SUMMED} ${within}`, personId, range.from, range.to)[0]),
      by_day: this.summed<{ day: string }>(
        `SELECT day, ${SUMMED} ${within} GROUP BY day ORDER BY day`,
        personId,
        range.from,
        range.to,
      ).map((row) => ({ day: row.day, ...totalsOf(row) })),
      by_harness: this.summed<{ harness: string }>(
        `SELECT harness, ${SUMMED} ${within} GROUP BY harness ORDER BY harness`,
        personId,
        range.from,
        range.to,
      ).map((row) => ({ harness: keyOrNull(row.harness), ...totalsOf(row) })),
      by_account: this.summed<{ harness: string; account_id: string; account_email: string; latest_label: string | null }>(
        `SELECT harness, account_id, account_email,
           MAX(CASE WHEN account_label <> '' THEN day || char(31) || account_label END) AS latest_label,
           ${SUMMED}
         FROM rollup_account_daily
         WHERE person_id = ? AND day BETWEEN ? AND ?
         GROUP BY harness, account_id, account_email
         ORDER BY harness, account_id, account_email`,
        personId,
        range.from,
        range.to,
      ).map((row) => ({
        harness: keyOrNull(row.harness),
        account_id: keyOrNull(row.account_id),
        account_label: row.latest_label ? keyOrNull(row.latest_label.slice(11)) : null,
        account_email: keyOrNull(row.account_email),
        ...totalsOf(row),
      })),
      quota: sql
        .exec<{
          harness: string;
          account_id: string;
          account_label: string;
          account_email: string;
          window: string;
          used_percent: number | null;
          resets_at: string | null;
          plan: string | null;
          at: string;
        }>(
          `SELECT q.harness, q.account_id, q.account_label, q.account_email, q."window", q.used_percent, q.resets_at, q.plan, q.at
           FROM quota_account_latest q
           WHERE q.person_id = ?
             AND NOT (
               q.account_id = ''
               AND EXISTS (
                 SELECT 1 FROM quota_account_latest d
                 WHERE d.person_id = q.person_id
                   AND d.harness = q.harness
                   AND d."window" = q."window"
                   AND d.account_id = 'default'
                   AND (d.at > q.at OR (d.at = q.at AND d.event_id > q.event_id))
               )
             )
           ORDER BY q.harness, q.account_id, q."window"`,
          personId,
        )
        .toArray()
        .map((row) => ({
          ...row,
          harness: keyOrNull(row.harness),
          account_id: keyOrNull(row.account_id),
          account_label: keyOrNull(row.account_label),
          account_email: keyOrNull(row.account_email),
        })),
    };
  }

  /** The person page's sections (#1430), from rollups only: a person's turn count does not change the cost. */
  private personPage(range: DayRange, personId: string): Pick<PersonView, "kpis" | "trend" | "models" | "tools" | "pressure"> {
    const sql = this.ctx.storage.sql;
    const binds = [personId, range.from, range.to];
    const within = "FROM rollup_daily WHERE person_id = ? AND day BETWEEN ? AND ?";
    const started = [personId, `${range.from}T00:00:00.000Z`, `${range.to}T23:59:59.999Z`];
    const sessionsWhere = `FROM sessions WHERE person_id = ? AND ${SESSION_STARTED} BETWEEN ? AND ? AND turns > 0`;

    const head = sql
      .exec<SpendRow & LedgersRow & { unpriced: number; active_days: number }>(
        `SELECT ${SPEND}, ${LEDGERS}, TOTAL(unpriced_turns) AS unpriced, COUNT(DISTINCT CASE WHEN turns > 0 THEN day END) AS active_days ${within}`,
        ...binds,
      )
      .one();
    const sessions = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n ${sessionsWhere}`, ...started).one().n;
    const { api_key_turns: _a, subscription_turns: _s, ...headSpend } = spendOf(head);

    const trend = new Map<string, PersonFigures & { day: string; harness: string | null }>();
    const point = (day: string, harness: string) => {
      const key = `${day}\u0000${harness}`;
      let row = trend.get(key);
      if (!row) {
        row = {
          day,
          harness: keyOrNull(harness),
          sessions: 0,
          turns: 0,
          tokens: null,
          billed_microusd: null,
          api_equivalent_microusd: null,
          active_minutes: 0,
        };
        trend.set(key, row);
      }
      return row;
    };
    for (const row of sql
      .exec<SpendRow & { day: string; harness: string }>(`SELECT day, harness, ${SPEND} ${within} GROUP BY day, harness`, ...binds)
      .toArray()) {
      const { api_key_turns: _k, subscription_turns: _t, ...spend } = spendOf(row);
      Object.assign(point(row.day, row.harness), spend);
    }
    for (const row of sql
      .exec<{ day: string; harness: string; n: number }>(
        `SELECT substr(${SESSION_STARTED}, 1, 10) AS day, COALESCE(harness, '') AS harness, COUNT(*) AS n ${sessionsWhere} GROUP BY 1, 2`,
        ...started,
      )
      .toArray()) {
      point(row.day, row.harness).sessions = row.n;
    }

    const models = sql
      .exec<SpendRow & { model: string; harness: string }>(
        `SELECT model, harness, ${SPEND} ${within} AND turns > 0 GROUP BY model, harness`,
        ...binds,
      )
      .toArray()
      .map((row) => {
        const spend = spendOf(row);
        return {
          model: keyOrNull(row.model),
          harness: keyOrNull(row.harness),
          turns: spend.turns,
          tokens: spend.tokens,
          billed_microusd: spend.billed_microusd,
          api_equivalent_microusd: spend.api_equivalent_microusd,
        };
      })
      .toSorted(
        (a, b) =>
          (b.tokens ?? 0) - (a.tokens ?? 0) ||
          b.turns - a.turns ||
          compareNullable(a.model, b.model) ||
          compareNullable(a.harness, b.harness),
      );

    const tools = sql
      .exec<{ kind: string; server: string; name: string; calls: number; failures: number; outcomes: number; duration_ms: number; timed: number }>(
        `SELECT kind, server, name, TOTAL(calls) AS calls, TOTAL(failures) AS failures, TOTAL(outcomes) AS outcomes,
           TOTAL(duration_ms) AS duration_ms, TOTAL(timed) AS timed
         FROM rollup_tool_daily WHERE person_id = ? AND day BETWEEN ? AND ? GROUP BY kind, server, name`,
        ...binds,
      )
      .toArray()
      .map((row) => ({
        kind: keyOrNull(row.kind),
        server: keyOrNull(row.server),
        name: keyOrNull(row.name),
        calls: row.calls,
        failures: row.failures,
        outcomes: row.outcomes,
        mean_duration_ms: row.timed > 0 ? row.duration_ms / row.timed : null,
      }))
      .toSorted((a, b) => b.calls - a.calls || (a.name ?? "").localeCompare(b.name ?? "") || compareNullable(a.kind, b.kind) || compareNullable(a.server, b.server));

    const pressure = new Map<string, HarnessPressure>();
    const pressureOf = (harness: string) => {
      let entry = pressure.get(harness);
      if (!entry) {
        entry = { harness: keyOrNull(harness), measured: false, daily: [], weekly: [], five_hour_hits: null, hit_days: [] };
        pressure.set(harness, entry);
      }
      return entry;
    };
    const days = new Map<string, Map<string, { peak_7d: number | null; peak_5h: number | null }>>();
    for (const row of sql
      .exec<{ day: string; harness: string; window: string; peak: number }>(
        `SELECT day, harness, "window", peak FROM rollup_quota_daily WHERE person_id = ? AND day BETWEEN ? AND ? ORDER BY day`,
        ...binds,
      )
      .toArray()) {
      const entry = pressureOf(row.harness);
      entry.measured = true;
      if (row.window === "5h") entry.five_hour_hits = 0;
      if (row.window !== "7d" && row.window !== "5h") continue;
      const byDay = days.get(row.harness) ?? new Map();
      const day = byDay.get(row.day) ?? { peak_7d: null, peak_5h: null };
      if (row.window === "7d") day.peak_7d = row.peak;
      else day.peak_5h = row.peak;
      byDay.set(row.day, day);
      days.set(row.harness, byDay);
    }
    for (const [harness, byDay] of days) {
      const entry = pressureOf(harness);
      entry.daily = [...byDay].map(([day, peaks]) => ({ day, ...peaks }));
      const weeks = new Map<string, number | null>();
      for (const row of entry.daily) {
        const week = weekOf(row.day);
        const held = weeks.get(week) ?? null;
        weeks.set(week, row.peak_7d === null ? held : Math.max(held ?? 0, row.peak_7d));
      }
      entry.weekly = [...weeks].map(([week, peak_7d]) => ({ week, peak_7d }));
    }
    for (const row of sql
      .exec<{ harness: string; total: number }>(
        `SELECT harness, COUNT(DISTINCT slot) AS total FROM quota_cap_hits WHERE person_id = ? AND day BETWEEN ? AND ? GROUP BY harness`,
        ...binds,
      )
      .toArray()) {
      pressureOf(row.harness).five_hour_hits = row.total;
    }
    for (const row of sql
      .exec<{ harness: string; day: string; hits: number }>(
        `SELECT harness, day, COUNT(*) AS hits FROM (
           SELECT harness, slot, MIN(day) AS day FROM quota_cap_hits
           WHERE person_id = ? AND day BETWEEN ? AND ?
           GROUP BY harness, slot
         ) GROUP BY harness, day ORDER BY day`,
        ...binds,
      )
      .toArray()) {
      pressureOf(row.harness).hit_days.push({ day: row.day, hits: row.hits });
    }
    // A harness used in the range with no reading is listed, not measured.
    for (const row of sql
      .exec<{ harness: string }>(`SELECT DISTINCT harness ${within} AND (turns > 0 OR sessions > 0)`, ...binds)
      .toArray()) {
      pressureOf(row.harness);
    }

    return {
      kpis: {
        ...headSpend,
        sessions,
        unpriced_turns: orNull(head.unpriced) ?? 0,
        active_days: orNull(head.active_days) ?? 0,
        ledgers: ledgersOf(head),
      },
      trend: [...trend.values()].toSorted((a, b) => a.day.localeCompare(b.day) || (a.harness ?? "").localeCompare(b.harness ?? "")),
      models,
      tools,
      pressure: [...pressure.values()].toSorted((a, b) => compareNullable(a.harness, b.harness)),
    };
  }

  /** Sessions started in the range, largest first by the filter's sort (newest by default). */
  async sessions(
    orgId: string,
    range: DayRange,
    filter: SessionFilter,
    after: SessionKey | null,
    limit: number,
  ): Promise<Paged<SessionView, SessionKey> | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sort = filter.sort ?? "started";
    const value = SESSION_SORT_VALUE[sort];
    // Every stored time is `toISOString` with milliseconds, so the day's last one is .999.
    const binds: unknown[] = [`${range.from}T00:00:00.000Z`, `${range.to}T23:59:59.999Z`, ...personBinds(filter.people)];
    let where = `${SESSION_STARTED} BETWEEN ? AND ? AND ${PERSON_IN}`;
    if (filter.calledModel) where += " AND turns > 0";
    if (filter.personId != null) {
      where += " AND person_id = ?";
      binds.push(filter.personId);
    }
    if (filter.harness != null) {
      where += " AND harness = ?";
      binds.push(filter.harness);
    }
    if (filter.repo != null) {
      where += " AND repo = ? COLLATE NOCASE";
      binds.push(filter.repo);
    }
    if (filter.withText !== undefined) {
      where += ` AND has_text = 1 AND ${PERSON_IN}`;
      binds.push(...personBinds(filter.withText));
    }
    if (after) {
      where += ` AND (${value} < ? OR (${value} = ? AND (person_id, session_id) > (?, ?)))`;
      binds.push(after[1], after[1], after[2], after[3]);
    }
    const rows = this.ctx.storage.sql
      .exec<SessionRow & { sort_value: string | number }>(
        `SELECT ${SESSION_COLUMNS}, ${value} AS sort_value FROM sessions WHERE ${where}
         ORDER BY sort_value DESC, person_id, session_id LIMIT ?`,
        ...binds,
        limit + 1,
      )
      .toArray();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      rows: rows.slice(0, limit).map(sessionView),
      next: last ? [sort, last.sort_value, last.person_id, last.session_id] : null,
    };
  }

  /**
   * One person's session, event by event in time order, a page at a time
   * (#1432). Only the kinds asked for, and never text: a text row says only
   * whether it has some.
   */
  async timeline(
    orgId: string,
    personId: string,
    sessionId: string,
    kinds: readonly EventKind[],
    after: TimelineKey | null,
    limit: number,
  ): Promise<Paged<TimelineEvent, TimelineKey> | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const binds: unknown[] = [personId, sessionId, JSON.stringify(kinds)];
    let where = "person_id = ? AND session_id = ? AND kind IN (SELECT value FROM json_each(?))";
    if (after) {
      where += " AND (at > ? OR (at = ? AND event_id > ?))";
      binds.push(after[0], after[0], after[1]);
    }
    const rows = this.ctx.storage.sql
      .exec<{
        event_id: string;
        kind: EventKind;
        at: string;
        turn_id: string | null;
        model: string | null;
        serving_model: string | null;
        billing_mode: string | null;
        tokens: string | null;
        cost: string | null;
        tool: string | null;
        approval: string | null;
        pr: string | null;
        failure: string | null;
        rules: string | null;
        has_text: number;
      }>(
        `SELECT event_id, kind, at, turn_id, model, serving_model, billing_mode, tokens, cost, tool, approval, pr, failure, rules,
           (COALESCE(text_inline, '') <> '' OR text_ref IS NOT NULL) AS has_text
         FROM events WHERE ${where} ORDER BY at, event_id LIMIT ?`,
        ...binds,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit).map((row) => {
      const event: TimelineEvent = { event_id: row.event_id, kind: row.kind, at: row.at, has_text: row.has_text === 1 };
      for (const field of ["turn_id", "model", "serving_model", "billing_mode"] as const) {
        const value = row[field];
        if (value !== null) Object.assign(event, { [field]: value });
      }
      for (const field of ["tokens", "cost", "tool", "approval", "pr", "failure", "rules"] as const) {
        const value = row[field];
        if (value !== null) Object.assign(event, { [field]: JSON.parse(value) as unknown });
      }
      return event;
    });
    const last = page.at(-1);
    return { rows: page, next: rows.length > limit && last ? [last.at, last.event_id] : null };
  }

  /**
   * Prompts whose text matches `match`, an FTS5 query the Worker built from
   * quoted words, among `people`, newest first (#1432). `total` counts every
   * match, not only this page.
   */
  async searchPrompts(
    orgId: string,
    match: string,
    range: DayRange,
    people: string[] | null,
    after: TimelineKey | null,
    limit: number,
  ): Promise<{ total: number; page: Paged<PromptHit, TimelineKey> } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    await this.indexEarlierPrompts(orgId);
    const sql = this.ctx.storage.sql;
    const from = `FROM events_fts JOIN events e ON e.event_id = events_fts.event_id
      WHERE events_fts MATCH ? AND e.kind = 'prompt' AND e.at BETWEEN ? AND ?
        AND (? IS NULL OR e.person_id IN (SELECT value FROM json_each(?)))`;
    const binds = [match, `${range.from}T00:00:00.000Z`, `${range.to}T23:59:59.999Z`, ...personBinds(people)];
    const total = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, ...binds).one().n;
    const keyset = after ? " AND (e.at < ? OR (e.at = ? AND e.event_id > ?))" : "";
    const rows = sql
      .exec<PromptHit>(
        `SELECT e.event_id AS event_id, e.session_id AS session_id, e.person_id AS person_id, e.at AS at,
           snippet(events_fts, 0, char(2), char(3), '…', 24) AS snippet
         ${from}${keyset} ORDER BY e.at DESC, e.event_id LIMIT ?`,
        ...binds,
        ...(after ? [after[0], after[0], after[1]] : []),
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { total, page: { rows: page, next: rows.length > limit && last ? [last.at, last.event_id] : null } };
  }

  /**
   * Index prompts stored before `events_fts` existed: inline ones from their
   * row on the first search, long ones from R2 at most
   * `PROMPT_BACKFILL.longPerCall` per search, in event id order from a saved
   * cursor. One request never reads an unbounded number of R2 bodies or holds
   * the ingest queue for long, and a body that fails to open never blocks the
   * rest. Runs in the ingest queue, so a batch arriving meanwhile is indexed
   * by its own ingest and never twice.
   */
  private async indexEarlierPrompts(orgId: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (kv.get(PROMPTS_INDEXED) !== undefined) return;
    await this.serial(async () => {
      if (kv.get(PROMPTS_INDEXED) !== undefined) return;
      const sql = this.ctx.storage.sql;
      const missing = "kind = 'prompt' AND event_id NOT IN (SELECT event_id FROM events_fts)";
      let after = kv.get<string>(PROMPTS_BACKFILL_AFTER);
      if (after === undefined) {
        const before = lastFtsRowid(sql);
        sql.exec(
          `INSERT INTO events_fts (body, event_id)
           SELECT replace(replace(text_inline, char(2), ''), char(3), ''), event_id FROM events
           WHERE ${missing} AND text_ref IS NULL AND COALESCE(text_inline, '') <> ''`,
        );
        sql.exec("INSERT OR REPLACE INTO events_fts_ids (event_id, fts_rowid) SELECT event_id, rowid FROM events_fts WHERE rowid > ?", before);
        after = "";
        kv.put(PROMPTS_BACKFILL_AFTER, after);
      }
      const budget = PROMPT_BACKFILL.longPerCall;
      const long = sql
        .exec<{ event_id: string; text_ref: string }>(
          `SELECT event_id, text_ref FROM events WHERE ${missing} AND text_ref IS NOT NULL AND event_id > ?
           ORDER BY event_id LIMIT ?`,
          after,
          budget,
        )
        .toArray();
      for (let start = 0; start < long.length; start += R2_PUTS_AT_ONCE) {
        const chunk = long.slice(start, start + R2_PUTS_AT_ONCE);
        const texts = await Promise.all(
          chunk.map(async (row) => ({
            id: row.event_id,
            text: await this.textOf(orgId, { text_inline: null, text_ref: row.text_ref }),
          })),
        );
        for (const { id, text } of texts) {
          if (text) indexPrompt(sql, id, indexable(text));
        }
        const last = chunk.at(-1);
        if (last) kv.put(PROMPTS_BACKFILL_AFTER, last.event_id);
      }
      if (long.length < budget) {
        kv.put(PROMPTS_INDEXED, 1);
        kv.delete(PROMPTS_BACKFILL_AFTER);
      }
    });
  }

  /** One session. Without a person, an id two people hold is no answer at all. */
  async session(
    orgId: string,
    sessionId: string,
    personId: string | null,
    people: string[] | null = null,
  ): Promise<SessionView | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const rows = this.ctx.storage.sql
      .exec<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM sessions
         WHERE session_id = ? AND ${PERSON_IN}${personId === null ? "" : " AND person_id = ?"} LIMIT 2`,
        sessionId,
        ...personBinds(people),
        ...(personId === null ? [] : [personId]),
      )
      .toArray();
    return rows.length === 1 && rows[0] ? sessionView(rows[0]) : null;
  }

  /** Teams with data in the range, by id. A team counts everyone in it or in a team inside it. */
  async teams(
    orgId: string,
    range: DayRange,
    after: string | null,
    limit: number,
    teams: string[] | null = null,
  ): Promise<Paged<Totals & { team_id: string }, string> | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const rows = this.summed<{ team_id: string }>(
      `SELECT team_id, ${SUMMED} FROM rollup_team_daily
       WHERE day BETWEEN ? AND ? AND team_id > ? AND (? IS NULL OR team_id IN (SELECT value FROM json_each(?)))
       GROUP BY team_id ORDER BY team_id LIMIT ?`,
      range.from,
      range.to,
      after ?? "",
      ...personBinds(teams),
      limit + 1,
    );
    const page = rows.slice(0, limit).map((row) => ({ team_id: row.team_id, ...totalsOf(row) }));
    return { rows: page, next: rows.length > limit ? (page.at(-1)?.team_id ?? null) : null };
  }

  /** Repositories with data in the range, by name; work with no repository first, as null. */
  async repositories(
    orgId: string,
    range: DayRange,
    after: string | null,
    limit: number,
    people: string[] | null = null,
  ): Promise<Paged<Totals & { repo: string | null }, string> | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const rows = this.summed<{ repo: string }>(
      `SELECT repo, ${SUMMED} FROM rollup_daily
       WHERE day BETWEEN ? AND ? AND (? IS NULL OR repo > ?) AND ${PERSON_IN}
       GROUP BY repo ORDER BY repo LIMIT ?`,
      range.from,
      range.to,
      after,
      after,
      ...personBinds(people),
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      rows: page.map((row) => ({ repo: keyOrNull(row.repo), ...totalsOf(row) })),
      next: rows.length > limit && last ? last.repo : null,
    };
  }

  // ------------------------------------------------- team rollups (#1433)

  /** Figures per team over a `src` CTE, in no particular order. */
  private teamFiguresOver(source: { cte: string; binds: unknown[] }, range: DayRange): Map<string, TeamFigures> {
    const sql = this.ctx.storage.sql;
    const out = new Map<string, TeamFigures>();
    for (const row of sql
      .exec<SpendRow & { team_id: string; people: number; active_people: number; sessions: number; unpriced: number }>(
        `WITH ${source.cte}
         SELECT team_id, COUNT(DISTINCT person_id) AS people,
           COUNT(DISTINCT CASE WHEN sessions > 0 THEN person_id END) AS active_people,
           TOTAL(sessions) AS sessions, TOTAL(unpriced_turns) AS unpriced, ${SPEND}
         FROM src GROUP BY team_id`,
        ...source.binds,
      )
      .toArray()) {
      const spend = spendOf(row);
      out.set(row.team_id, {
        team_id: row.team_id,
        people: row.people,
        active_people: row.active_people,
        sessions: orNull(row.sessions) ?? 0,
        turns: spend.turns,
        unpriced_turns: orNull(row.unpriced) ?? 0,
        tokens: spend.tokens,
        billed_microusd: spend.billed_microusd,
        api_equivalent_microusd: spend.api_equivalent_microusd,
        harnesses: [],
        pressure: 0,
      });
    }
    for (const row of sql
      .exec<{ team_id: string; harness: string; sessions: number; turns: number; tokens: number | null }>(
        `WITH ${source.cte}
         SELECT team_id, harness, TOTAL(sessions) AS sessions, TOTAL(turns) AS turns,
           CASE WHEN SUM(${TOKENS_KNOWN}) > 0 THEN TOTAL(${TOKENS_ROW}) END AS tokens
         FROM src GROUP BY team_id, harness ORDER BY team_id, harness`,
        ...source.binds,
      )
      .toArray()) {
      out.get(row.team_id)?.harnesses.push({
        harness: keyOrNull(row.harness),
        sessions: row.sessions,
        turns: row.turns,
        tokens: orNull(row.tokens),
      });
    }
    for (const row of sql
      .exec<{ team_id: string; n: number }>(
        `WITH ${source.cte}, ${HOT}
         SELECT team_id, COUNT(DISTINCT person_id) AS n FROM src WHERE person_id IN (SELECT person_id FROM hot) GROUP BY team_id`,
        ...source.binds,
        range.from,
        range.to,
        range.from,
        range.to,
      )
      .toArray()) {
      const figures = out.get(row.team_id);
      if (figures) figures.pressure = row.n;
    }
    for (const figures of out.values()) figures.harnesses.sort((a, b) => compareNullable(a.harness, b.harness));
    return out;
  }

  /** Who among `people` sent usage, a plan reading or a tool call in the 14 days up to `to`. */
  private reportingOf(to: string, people: string[]): string[] {
    if (people.length === 0) return [];
    const asked = JSON.stringify(people);
    const from = recentFromOf(to);
    return this.ctx.storage.sql
      .exec<{ person_id: string }>(
        `SELECT person_id FROM rollup_daily WHERE day BETWEEN ? AND ? AND person_id IN (SELECT value FROM json_each(?))
         UNION SELECT person_id FROM rollup_quota_daily WHERE day BETWEEN ? AND ? AND person_id IN (SELECT value FROM json_each(?))
         UNION SELECT person_id FROM rollup_tool_daily WHERE day BETWEEN ? AND ? AND person_id IN (SELECT value FROM json_each(?))
         ORDER BY person_id`,
        from,
        to,
        asked,
        from,
        to,
        asked,
        from,
        to,
        asked,
      )
      .toArray()
      .map((row) => row.person_id);
  }

  /**
   * The teams table (#1433): one row per team asked for, in that order, zeros
   * for a team with nothing in the range. With `organization`, the whole
   * organization once as well. `reporting` says who among `reporting` sent
   * anything in the 14 days up to `range.to`.
   */
  async teamUsage(
    orgId: string,
    range: DayRange,
    input: { attribution: Attribution; teams: TeamAsk[]; organization: boolean; reporting: string[] },
  ): Promise<{ rows: TeamFigures[]; organization: TeamFigures | null; reporting: string[] } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const found = input.teams.length === 0 ? new Map<string, TeamFigures>() : this.teamFiguresOver(teamSource(range, input.attribution, input.teams), range);
    const organization = input.organization ? (this.teamFiguresOver(everyoneSource(range), range).get("") ?? emptyTeam("")) : null;
    return {
      rows: input.teams.map((team) => found.get(team.team_id) ?? emptyTeam(team.team_id)),
      organization,
      reporting: this.reportingOf(range.to, [...new Set(input.reporting)]),
    };
  }

  /**
   * One team's page (#1433): its daily trend, top repositories and a row per
   * person it counts, plus a row for each person in `also` with nothing
   * counted, so today's members with no usage are listed too.
   */
  async teamDetail(
    orgId: string,
    range: DayRange,
    input: { attribution: Attribution; team: TeamAsk; also: string[] },
  ): Promise<TeamDetail | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const source = teamSource(range, input.attribution, [input.team]);
    const trend = sql
      .exec<FiguresRow & { day: string; harness: string }>(
        `WITH ${source.cte} SELECT day, harness, ${FIGURES} FROM src GROUP BY day, harness ORDER BY day, harness`,
        ...source.binds,
      )
      .toArray()
      .map((row) => ({ day: row.day, harness: keyOrNull(row.harness), ...figuresOf(row) }));
    const repositories = sql
      .exec<SpendRow & { repo: string; sessions: number }>(
        `WITH ${source.cte} SELECT repo, TOTAL(sessions) AS sessions, ${SPEND} FROM src WHERE repo <> '' GROUP BY repo`,
        ...source.binds,
      )
      .toArray()
      .map((row) => {
        const spend = spendOf(row);
        return {
          repo: row.repo,
          sessions: orNull(row.sessions) ?? 0,
          turns: spend.turns,
          tokens: spend.tokens,
          billed_microusd: spend.billed_microusd,
          api_equivalent_microusd: spend.api_equivalent_microusd,
        };
      })
      .toSorted((a, b) => tokensKey(b.tokens) - tokensKey(a.tokens) || b.sessions - a.sessions || a.repo.localeCompare(b.repo))
      .slice(0, 10);

    const members = new Map<string, TeamMemberFigures>();
    const memberOf = (personId: string) => {
      let row = members.get(personId);
      if (!row) {
        row = {
          person_id: personId,
          sessions: 0,
          turns: 0,
          tokens: null,
          billed_microusd: null,
          api_equivalent_microusd: null,
          active_days: 0,
          peak_7d: null,
          five_hour_hits: null,
        };
        members.set(personId, row);
      }
      return row;
    };
    for (const row of sql
      .exec<SpendRow & { person_id: string; sessions: number; active_days: number }>(
        `WITH ${source.cte}
         SELECT person_id, TOTAL(sessions) AS sessions, COUNT(DISTINCT CASE WHEN turns > 0 THEN day END) AS active_days, ${SPEND}
         FROM src GROUP BY person_id`,
        ...source.binds,
      )
      .toArray()) {
      const spend = spendOf(row);
      Object.assign(memberOf(row.person_id), {
        sessions: orNull(row.sessions) ?? 0,
        turns: spend.turns,
        tokens: spend.tokens,
        billed_microusd: spend.billed_microusd,
        api_equivalent_microusd: spend.api_equivalent_microusd,
        active_days: row.active_days,
      });
    }
    for (const id of input.also) memberOf(id);
    const listed = JSON.stringify([...members.keys()]);
    for (const row of sql
      .exec<{ person_id: string; peak_7d: number | null; five_hour: number }>(
        `SELECT person_id, MAX(CASE WHEN "window" = '7d' THEN peak END) AS peak_7d, SUM("window" = '5h') AS five_hour
         FROM rollup_quota_daily WHERE day BETWEEN ? AND ? AND person_id IN (SELECT value FROM json_each(?)) GROUP BY person_id`,
        range.from,
        range.to,
        listed,
      )
      .toArray()) {
      const entry = memberOf(row.person_id);
      entry.peak_7d = orNull(row.peak_7d);
      if (row.five_hour > 0) entry.five_hour_hits = 0;
    }
    for (const row of sql
      .exec<{ person_id: string; hits: number }>(
        `SELECT person_id, COUNT(DISTINCT harness || char(0) || slot) AS hits FROM quota_cap_hits
         WHERE day BETWEEN ? AND ? AND person_id IN (SELECT value FROM json_each(?)) GROUP BY person_id`,
        range.from,
        range.to,
        listed,
      )
      .toArray()) {
      memberOf(row.person_id).five_hour_hits = row.hits;
    }
    return { trend, repositories, members: [...members.values()].toSorted((a, b) => a.person_id.localeCompare(b.person_id)) };
  }

  /**
   * Repository rows among `people` (null is everyone) in the range, one per
   * repository with usage, or only `repo`. Work with no repository is left out.
   */
  private repositoryRows(range: DayRange, people: string[] | null, activity: boolean, repo: string | null): RepositoryRow[] {
    const sql = this.ctx.storage.sql;
    const who = personBinds(people);
    const where = `FROM rollup_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND repo <> '' AND (? IS NULL OR repo = ?)`;
    const binds = [range.from, range.to, ...who, repo, repo];
    const rows = new Map<string, RepositoryRow>();
    for (const row of sql
      .exec<SpendRow & { repo: string; people: number; sessions: number; unpriced: number }>(
        `SELECT repo, COUNT(DISTINCT person_id) AS people, TOTAL(sessions) AS sessions, TOTAL(unpriced_turns) AS unpriced, ${SPEND}
         ${where} GROUP BY repo`,
        ...binds,
      )
      .toArray()) {
      const spend = spendOf(row);
      rows.set(row.repo, {
        repo: row.repo,
        people: row.people,
        sessions: orNull(row.sessions) ?? 0,
        turns: spend.turns,
        unpriced_turns: orNull(row.unpriced) ?? 0,
        tokens: spend.tokens,
        billed_microusd: spend.billed_microusd,
        api_equivalent_microusd: spend.api_equivalent_microusd,
        top_harness: null,
        top_model: null,
      });
    }
    for (const column of ["harness", "model"] as const) {
      const best = new Map<string, { name: string; tokens: number; turns: number }>();
      for (const row of sql
        .exec<{ repo: string; name: string; tokens: number; turns: number }>(
          `SELECT repo, ${column} AS name, TOTAL(${TOKENS_ROW}) AS tokens, TOTAL(turns) AS turns ${where} AND ${column} <> ''
           GROUP BY repo, ${column}`,
          ...binds,
        )
        .toArray()) {
        const held = best.get(row.repo);
        const better =
          !held ||
          row.tokens > held.tokens ||
          (row.tokens === held.tokens && (row.turns > held.turns || (row.turns === held.turns && row.name < held.name)));
        if (better) best.set(row.repo, { name: row.name, tokens: row.tokens, turns: row.turns });
      }
      for (const [name, held] of best) {
        const row = rows.get(name);
        if (row) row[column === "harness" ? "top_harness" : "top_model"] = held.name;
      }
    }
    if (activity) {
      for (const row of rows.values()) Object.assign(row, { tool_calls: 0, tool_failures: 0, prs: 0 });
      for (const row of sql
        .exec<{ repo: string; calls: number; failures: number }>(
          `SELECT repo, TOTAL(tool_calls) AS calls, TOTAL(tool_failures) AS failures FROM sessions
           WHERE ${SESSION_STARTED} BETWEEN ? AND ? AND ${PERSON_IN} AND repo IS NOT NULL AND (? IS NULL OR repo = ?)
           GROUP BY repo`,
          `${range.from}T00:00:00.000Z`,
          `${range.to}T23:59:59.999Z`,
          ...who,
          repo,
          repo,
        )
        .toArray()) {
        const held = rows.get(row.repo);
        if (held) Object.assign(held, { tool_calls: row.calls, tool_failures: row.failures });
      }
      for (const row of sql
        .exec<{ repo: string; prs: number }>(
          `SELECT COALESCE(json_extract(pr, '$.repo'), repo) AS repo, COUNT(DISTINCT json_extract(pr, '$.number')) AS prs
           FROM events
           WHERE kind = 'pr.linked' AND at BETWEEN ? AND ? AND ${PERSON_IN} AND json_extract(pr, '$.number') IS NOT NULL
           GROUP BY 1`,
          `${range.from}T00:00:00.000Z`,
          `${range.to}T23:59:59.999Z`,
          ...who,
        )
        .toArray()) {
        const held = row.repo === null ? undefined : rows.get(row.repo);
        if (held) held.prs = row.prs;
      }
    }
    return [...rows.values()];
  }

  /**
   * Outcomes (Team Dashboard 17): the pull requests `people` first linked in the range, what became of them and
   * what the linked sessions cost. Every link of those pull requests up to the range's end is read, so one first
   * linked before the range is left out by `outcomesOf`.
   */
  async pullRequestOutcomes(orgId: string, range: DayRange, people: string[] | null): Promise<OutcomeCounts | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const fromAt = `${range.from}T00:00:00.000Z`;
    const toAt = `${range.to}T23:59:59.999Z`;
    const rows = sql
      .exec<{ repo: string; number: number; at: string; state: string | null; findings: number | null; person_id: string; session_id: string | null; harness: string | null; team_ids: string }>(
        `WITH linked AS (
           SELECT COALESCE(json_extract(pr, '$.repo'), repo) AS repo, json_extract(pr, '$.number') AS number, at,
             json_extract(pr, '$.state') AS state, json_extract(pr, '$.findings') AS findings, person_id, session_id, harness, team_ids
           FROM events
           WHERE kind = 'pr.linked' AND at <= ? AND ${PERSON_IN} AND json_extract(pr, '$.number') IS NOT NULL
         )
         SELECT * FROM linked
         WHERE repo IS NOT NULL
           AND lower(repo) || '#' || number IN (SELECT lower(repo) || '#' || number FROM linked WHERE repo IS NOT NULL AND at >= ?)`,
        toAt,
        ...personBinds(people),
        fromAt,
      )
      .toArray();
    const links: OutcomeLink[] = rows.map((row) => ({
      repo: row.repo,
      number: row.number,
      at: row.at,
      state: row.state,
      findings: row.findings,
      session: row.session_id === null ? null : sessionKey(row.person_id, row.session_id),
      harness: row.harness,
      team_ids: JSON.parse(row.team_ids) as string[],
    }));
    const pairs = [...new Set(rows.flatMap((row) => (row.session_id === null ? [] : [JSON.stringify([row.person_id, row.session_id])])))].map(
      (pair) => JSON.parse(pair) as [string, string],
    );
    const sessions = new Map<string, OutcomeSession>();
    for (let start = 0; start < pairs.length; start += 500) {
      const chunk = JSON.stringify(pairs.slice(start, start + 500));
      for (const row of sql
        .exec<{ person_id: string; session_id: string; started_at: string | null }>(
          `SELECT person_id, session_id, ${SESSION_STARTED} AS started_at FROM sessions
           WHERE (person_id, session_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
          chunk,
        )
        .toArray()) {
        sessions.set(sessionKey(row.person_id, row.session_id), { started_at: row.started_at, billed_microusd: null, api_equivalent_microusd: null });
      }
      for (const row of sql
        .exec<{ person_id: string; session_id: string; billed: number | null; api_equivalent: number | null }>(
          `SELECT person_id, session_id,
             SUM(CASE WHEN billing_mode = 'api_key' THEN COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd')) END) AS billed,
             SUM(CASE WHEN billing_mode = 'subscription' THEN COALESCE(json_extract(cost, '$.estimated_microusd'), json_extract(cost, '$.reported_microusd')) END) AS api_equivalent
           FROM events
           WHERE kind = 'turn.usage' AND (person_id, session_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
           GROUP BY person_id, session_id`,
          chunk,
        )
        .toArray()) {
        const key = sessionKey(row.person_id, row.session_id);
        const held = sessions.get(key) ?? { started_at: null, billed_microusd: null, api_equivalent_microusd: null };
        sessions.set(key, { ...held, billed_microusd: row.billed, api_equivalent_microusd: row.api_equivalent });
      }
    }
    return outcomesOf(links, sessions, Date.parse(fromAt), Date.parse(toAt) + 1);
  }

  /** The repositories table (#1433): every repository with usage in the range among `people`. */
  async repositoryUsage(
    orgId: string,
    range: DayRange,
    people: string[] | null,
    activity: boolean,
  ): Promise<RepositoryRow[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.repositoryRows(range, people, activity, null);
  }

  /** One repository's page (#1433): its row, harnesses, trend and a row per person with usage there. */
  async repositoryDetail(
    orgId: string,
    range: DayRange,
    repo: string,
    people: string[] | null,
    activity: boolean,
  ): Promise<RepositoryDetail | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const where = `FROM rollup_daily WHERE day BETWEEN ? AND ? AND ${PERSON_IN} AND repo = ?`;
    const binds = [range.from, range.to, ...personBinds(people), repo];
    const figures = (row: SpendRow & { sessions: number }) => {
      const spend = spendOf(row);
      return {
        sessions: orNull(row.sessions) ?? 0,
        turns: spend.turns,
        tokens: spend.tokens,
        billed_microusd: spend.billed_microusd,
        api_equivalent_microusd: spend.api_equivalent_microusd,
      };
    };
    return {
      row: this.repositoryRows(range, people, activity, repo)[0] ?? null,
      harnesses: sql
        .exec<SpendRow & { harness: string; sessions: number }>(
          `SELECT harness, TOTAL(sessions) AS sessions, ${SPEND} ${where} GROUP BY harness ORDER BY harness`,
          ...binds,
        )
        .toArray()
        .map((row) => ({ harness: keyOrNull(row.harness), ...figures(row) })),
      trend: sql
        .exec<FiguresRow & { day: string; harness: string }>(
          `SELECT day, harness, ${FIGURES} ${where} GROUP BY day, harness ORDER BY day, harness`,
          ...binds,
        )
        .toArray()
        .map((row) => ({ day: row.day, harness: keyOrNull(row.harness), ...figuresOf(row) })),
      people: sql
        .exec<SpendRow & { person_id: string; sessions: number }>(
          `SELECT person_id, TOTAL(sessions) AS sessions, ${SPEND} ${where} GROUP BY person_id ORDER BY person_id`,
          ...binds,
        )
        .toArray()
        .map((row) => ({ person_id: row.person_id, ...figures(row) })),
    };
  }

  // ------------------------------------------------------------- seats (#1431)

  private storedSeat(seatId: string): Seat | null {
    return this.ctx.storage.sql.exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE seat_id = ?`, seatId).toArray()[0] ?? null;
  }

  /** One seat, ended or not, or null. */
  async seat(orgId: string, seatId: string): Promise<Seat | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.storedSeat(seatId);
  }

  /** Open (person_id, harness) pairs currently stored. */
  private openSeatKeys(): Set<string> {
    const rows = this.ctx.storage.sql
      .exec<{ person_id: string; harness: string }>("SELECT person_id, harness FROM seats WHERE ended_on IS NULL")
      .toArray();
    return new Set(rows.map((row) => `${row.person_id}\u0000${row.harness}`));
  }

  /** The inputs a person's open seat for that harness already refuses, by index. */
  private seatClashesOf(inputs: Pick<SeatInput, "person_id" | "harness">[]): number[] {
    if (inputs.length === 0) return [];
    const open = this.openSeatKeys();
    return inputs.flatMap((input, index) => (open.has(`${input.person_id}\u0000${input.harness}`) ? [index] : []));
  }

  private insertSeat(input: SeatInput, now: string): Seat {
    const seat: Seat = {
      seat_id: `seat_${crypto.randomUUID().replaceAll("-", "")}`,
      person_id: input.person_id,
      harness: input.harness,
      plan: input.plan,
      plan_label: input.plan_label,
      monthly_microusd: input.monthly_microusd,
      billing_source: input.billing_source,
      payment_ref: input.payment_ref,
      started_on: input.started_on,
      ended_on: null,
      approved_by: input.approved_by,
      note: input.note,
      created_at: now,
      updated_at: now,
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO seats (${SEAT_COLUMNS}) VALUES (${SEAT_FIELDS.map(() => "?").join(", ")})`,
      ...SEAT_FIELDS.map((field) => seat[field]),
    );
    return seat;
  }

  /** Latest day each (person_id, harness) had usage or any plan reading, keyed by person_id + NUL + harness. */
  private lastSeenMap(seats: Pick<Seat, "person_id" | "harness">[]): Map<string, string> {
    const latest = new Map<string, string>();
    if (seats.length === 0) return latest;
    const seenPairs = new Map<string, [string, string]>();
    const people = new Set<string>();
    for (const seat of seats) {
      const key = `${seat.person_id}\u0000${seat.harness}`;
      if (!seenPairs.has(key)) seenPairs.set(key, [seat.person_id, seat.harness]);
      people.add(seat.person_id);
    }
    const bump = (personId: string, harness: string, day: string | null) => {
      if (day === null) return;
      const key = `${personId}\u0000${harness}`;
      const prev = latest.get(key);
      if (prev === undefined || day > prev) latest.set(key, day);
    };
    const sql = this.ctx.storage.sql;
    for (const row of sql
      .exec<{ person_id: string; harness: string; day: string | null }>(
        `SELECT json_extract(k.value, '$[0]') AS person_id, json_extract(k.value, '$[1]') AS harness,
           (SELECT MAX(d.day) FROM rollup_daily d WHERE d.person_id = json_extract(k.value, '$[0]') AND d.harness = json_extract(k.value, '$[1]')) AS day
         FROM json_each(?) k`,
        JSON.stringify([...seenPairs.values()]),
      )
      .toArray()) {
      bump(row.person_id, row.harness, row.day);
    }
    const peopleJson = JSON.stringify([...people]);
    for (const row of sql
      .exec<{ person_id: string; harness: string; day: string }>(
        `SELECT person_id, harness, MAX(day) AS day FROM rollup_quota_daily
         WHERE person_id IN (SELECT value FROM json_each(?)) GROUP BY person_id, harness`,
        peopleJson,
      )
      .toArray()) {
      bump(row.person_id, row.harness, row.day);
    }
    for (const row of sql
      .exec<{ person_id: string; harness: string; day: string }>(
        `SELECT person_id, harness, MAX(substr(at, 1, 10)) AS day FROM quota_latest
         WHERE person_id IN (SELECT value FROM json_each(?)) GROUP BY person_id, harness`,
        peopleJson,
      )
      .toArray()) {
      bump(row.person_id, row.harness, row.day);
    }
    return latest;
  }

  /**
   * One page of the ledger, newest start first, and a summary of every open
   * seat: how many, their monthly sum, and how many are stale or unconfirmed.
   */
  async seatList(
    orgId: string,
    status: "open" | "ended" | "all",
    cursor: SeatCursor | null,
    limit: number,
    today: string,
  ): Promise<{ rows: SeatRow[]; next: SeatCursor | null; summary: SeatSummary } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const where = status === "open" ? "ended_on IS NULL" : status === "ended" ? "ended_on IS NOT NULL" : "1 = 1";
    const rows = cursor
      ? sql
          .exec<Seat>(
            `SELECT ${SEAT_COLUMNS} FROM seats
             WHERE ${where}
               AND (started_on < ? OR (started_on = ? AND created_at < ?) OR (started_on = ? AND created_at = ? AND seat_id > ?))
             ORDER BY started_on DESC, created_at DESC, seat_id ASC LIMIT ?`,
            cursor[0],
            cursor[0],
            cursor[1],
            cursor[0],
            cursor[1],
            cursor[2],
            limit + 1,
          )
          .toArray()
      : sql
          .exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE ${where} ORDER BY started_on DESC, created_at DESC, seat_id ASC LIMIT ?`, limit + 1)
          .toArray();
    const slice = rows.slice(0, limit);
    const open = sql.exec<Pick<Seat, "person_id" | "harness" | "monthly_microusd">>("SELECT person_id, harness, monthly_microusd FROM seats WHERE ended_on IS NULL").toArray();
    const seen = this.lastSeenMap([...slice, ...open]);
    const page: SeatRow[] = slice.map((seat) => {
      const lastSeen = seen.get(`${seat.person_id}\u0000${seat.harness}`) ?? null;
      return { ...seat, last_seen: lastSeen, flag: seat.ended_on === null ? flagOf(lastSeen, today) : null };
    });
    const summary: SeatSummary = { open: 0, monthly_microusd: 0, stale: 0, unconfirmed: 0 };
    for (const seat of open) {
      const flag = flagOf(seen.get(`${seat.person_id}\u0000${seat.harness}`) ?? null, today);
      summary.open += 1;
      summary.monthly_microusd += seat.monthly_microusd;
      if (flag === "stale") summary.stale += 1;
      if (flag === "unconfirmed") summary.unconfirmed += 1;
    }
    const last = slice.at(-1);
    return { rows: page, next: rows.length > limit && last ? [last.started_on, last.created_at, last.seat_id] : null, summary };
  }

  /** Which of `inputs` an open seat already refuses, by index. Writes nothing. */
  async seatClashes(orgId: string, inputs: Pick<SeatInput, "person_id" | "harness">[]): Promise<number[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.seatClashesOf(inputs);
  }

  /**
   * Open every seat in `inputs`, in one transaction, or none: `clashes` lists
   * the inputs refused by an open seat or an earlier entry in `inputs`.
   */
  async openSeats(orgId: string, inputs: SeatInput[], now: string): Promise<{ seats: Seat[] } | { clashes: number[] } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const opened = this.ctx.storage.transactionSync(() => {
      const seen = this.openSeatKeys();
      const clashes: number[] = [];
      for (const [index, input] of inputs.entries()) {
        const key = `${input.person_id}\u0000${input.harness}`;
        if (seen.has(key)) clashes.push(index);
        else seen.add(key);
      }
      if (clashes.length > 0) return { clashes };
      return { seats: inputs.map((input) => this.insertSeat(input, now)) };
    });
    if ("seats" in opened) await this.scheduleNightly(Date.parse(now), false);
    return opened;
  }

  /** End an open seat: `endedOn` is its first day without it. */
  async endSeat(
    orgId: string,
    seatId: string,
    endedOn: string,
    now: string,
  ): Promise<{ seat: Seat } | SeatRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.ctx.storage.transactionSync(() => {
      const seat = this.storedSeat(seatId);
      if (!seat) return "not_found";
      if (seat.ended_on !== null) return "seat_ended";
      if (endedOn < seat.started_on) return "before_start";
      this.ctx.storage.sql.exec("UPDATE seats SET ended_on = ?, updated_at = ? WHERE seat_id = ?", endedOn, now, seatId);
      return { seat: { ...seat, ended_on: endedOn, updated_at: now } };
    });
  }

  /**
   * A new plan, price or payer: end the open seat on `on` and open its
   * successor from `on`, in one transaction. A failure in either half changes
   * nothing.
   */
  async changeSeat(
    orgId: string,
    seatId: string,
    on: string,
    change: SeatChange,
    now: string,
  ): Promise<{ ended: Seat; seat: Seat } | SeatRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.ctx.storage.transactionSync(() => {
      const seat = this.storedSeat(seatId);
      if (!seat) return "not_found";
      if (seat.ended_on !== null) return "seat_ended";
      if (on < seat.started_on) return "before_start";
      this.ctx.storage.sql.exec("UPDATE seats SET ended_on = ?, updated_at = ? WHERE seat_id = ?", on, now, seatId);
      const next = this.insertSeat({ person_id: seat.person_id, harness: seat.harness, started_on: on, ...change }, now);
      return { ended: { ...seat, ended_on: on, updated_at: now }, seat: next };
    });
  }

  /**
   * People among `people` whose latest plan reading for a harness names a
   * plan, and who have no open seat for it, with the plan it suggests and the
   * price of the organization's latest seat on that plan.
   */
  async detectedSeats(orgId: string, people: string[]): Promise<DetectedSeat[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    if (people.length === 0) return [];
    const sql = this.ctx.storage.sql;
    const readings = sql
      .exec<{ person_id: string; harness: string; plan: string; at: string }>(
        `SELECT person_id, harness, plan, at FROM (
           SELECT q.person_id, q.harness, q.plan, q.at,
             ROW_NUMBER() OVER (PARTITION BY q.person_id, q.harness ORDER BY q.at DESC, q.event_id DESC) AS rn
           FROM quota_latest q
           WHERE q.harness != '' AND q.plan IS NOT NULL AND TRIM(q.plan) != ''
             AND q.person_id IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (SELECT 1 FROM seats s WHERE s.person_id = q.person_id AND s.harness = q.harness AND s.ended_on IS NULL)
         ) WHERE rn = 1 ORDER BY person_id, harness`,
        JSON.stringify(people),
      )
      .toArray()
      .filter((reading) => isSeatHarness(reading.harness));
    const prices = new Map<string, number | null>();
    return readings.map((reading) => {
      const suggested = suggestedPlan(reading.harness, reading.plan);
      const priceKey = `${reading.harness}\u0000${suggested.plan}\u0000${suggested.plan_label ?? ""}`;
      if (!prices.has(priceKey)) {
        const price = sql
          .exec<{ monthly_microusd: number }>(
            `SELECT monthly_microusd FROM seats WHERE harness = ? AND plan = ? AND COALESCE(plan_label, '') = ?
             ORDER BY created_at DESC, seat_id DESC LIMIT 1`,
            reading.harness,
            suggested.plan,
            suggested.plan_label ?? "",
          )
          .toArray()[0];
        prices.set(priceKey, price?.monthly_microusd ?? null);
      }
      return {
        person_id: reading.person_id,
        harness: reading.harness,
        reading_plan: reading.plan,
        read_at: reading.at,
        plan: suggested.plan,
        plan_label: suggested.plan_label,
        monthly_microusd: prices.get(priceKey) ?? null,
      };
    });
  }

  /**
   * Seat ROI (Team Dashboard 17): each open seat's verdict over the rules' window ending `today`, from the same
   * facts and settings as the nightly decision run, with what the seat's use would have cost at list API prices.
   */
  async seatRoi(orgId: string, today: string): Promise<SeatRoiRow[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const settings = this.decisionSettingsNow();
    const seats = sql.exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE ended_on IS NULL ORDER BY person_id, harness, seat_id`).toArray();
    const seen = this.lastSeenMap(seats);
    const harnessLast = harnessLastDays(sql);
    const from = addDays(today, -(WINDOW_DAYS - 1));
    return seats.map((seat) => {
      const facts = factsFor(sql, seat, today, seen.has(`${seat.person_id}\u0000${seat.harness}`), harnessLast.get(seat.harness) ?? null);
      const first = sql
        .exec<{ day: string | null }>(
          `SELECT MIN(day) AS day FROM (
             SELECT MIN(day) AS day FROM rollup_daily WHERE person_id = ?1 AND harness = ?2
             UNION ALL SELECT MIN(day) AS day FROM rollup_quota_daily WHERE person_id = ?1 AND harness = ?2
             UNION ALL SELECT MIN(substr(at, 1, 10)) AS day FROM quota_latest WHERE person_id = ?1 AND harness = ?2
           )`,
          seat.person_id,
          seat.harness,
        )
        .one().day;
      const apiEquivalent = sql
        .exec<{ cost: number | null }>(
          `SELECT SUM(${SUBSCRIPTION_COST}) AS cost FROM rollup_daily WHERE person_id = ? AND harness = ? AND day BETWEEN ? AND ?`,
          seat.person_id,
          seat.harness,
          from,
          today,
        )
        .one().cost;
      const seatCost = seatCostIn(seat, from, today, today);
      const answer = seatRoi({
        seat,
        facts,
        first_seen_day: first,
        settings,
        today,
        price_of: (plan) => latestPrice(sql, seat.harness, plan),
        api_equivalent_microusd: apiEquivalent,
        seat_cost_microusd: seatCost,
      });
      return {
        seat_id: seat.seat_id,
        person_id: seat.person_id,
        harness: seat.harness,
        plan: seat.plan,
        plan_label: seat.plan_label,
        monthly_microusd: seat.monthly_microusd,
        started_on: seat.started_on,
        ...answer,
        api_equivalent_microusd: apiEquivalent,
        seat_cost_microusd: seatCost,
      };
    });
  }

  /** What seats cost over the range, prorated by day (`seatCostIn`), in total, per harness and per person. */
  async seatCost(orgId: string, range: DayRange, today: string): Promise<SeatCost | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const seats = this.ctx.storage.sql
      .exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE started_on <= ? AND (ended_on IS NULL OR ended_on > ?)`, range.to, range.from)
      .toArray();
    const byPerson = new Map<string, { person_id: string; harness: string; microusd: number }>();
    const byHarness = new Map<string, number>();
    let total = 0;
    for (const seat of seats) {
      const cost = seatCostIn(seat, range.from, range.to, today);
      if (cost === 0) continue;
      const key = `${seat.person_id}\u0000${seat.harness}`;
      const entry = byPerson.get(key) ?? { person_id: seat.person_id, harness: seat.harness, microusd: 0 };
      entry.microusd += cost;
      byPerson.set(key, entry);
      byHarness.set(seat.harness, (byHarness.get(seat.harness) ?? 0) + cost);
      total += cost;
    }
    return {
      from: range.from,
      to: range.to,
      total_microusd: total,
      by_harness: [...byHarness].map(([harness, microusd]) => ({ harness, microusd })).toSorted((a, b) => a.harness.localeCompare(b.harness)),
      by_person: [...byPerson.values()].toSorted((a, b) => a.person_id.localeCompare(b.person_id) || a.harness.localeCompare(b.harness)),
    };
  }

  // ----------------------------------------------------------- budgets (#1434)

  /**
   * The key for channel URLs and secrets, made on first use when `make`.
   * Null when the Worker secret is unset or does not unwrap the stored key.
   */
  private async secretsKey(orgId: string, make: boolean): Promise<CryptoKey | null> {
    if (this.channelKey) return this.channelKey;
    const wrapping = wrappingKeyBytes(this.env.TELEMETRY_CONTENT_KEY);
    if (!wrapping) return null;
    const kv = this.ctx.storage.kv;
    const label = `secrets:${orgId}`;
    if (make && kv.get<WrappedKey>(SECRETS_KEY) === undefined) {
      const made = await newWrappedKey(wrapping, label);
      if (kv.get<WrappedKey>(SECRETS_KEY) === undefined) kv.put(SECRETS_KEY, made);
    }
    const stored = kv.get<WrappedKey>(SECRETS_KEY);
    if (!stored) return null;
    try {
      this.channelKey = await unwrapKey(wrapping, label, stored);
    } catch {
      return null;
    }
    return this.channelKey;
  }

  private async openSealed(key: CryptoKey, label: string, sealed: string): Promise<string | null> {
    const bytes = fromBase64(sealed);
    return bytes ? openBody(key, label, bytes) : null;
  }

  /** The stored channels for `inputs`: new ones sealed, `{channel_id}` kept from `kept`. */
  private async channelsFrom(
    orgId: string,
    inputs: ChannelInput[],
    kept: StoredChannel[],
  ): Promise<{ channels: StoredChannel[]; secrets: { channel_id: string; secret: string }[] } | "unknown_channel" | "secrets_unavailable"> {
    const channels: StoredChannel[] = [];
    const secrets: { channel_id: string; secret: string }[] = [];
    let key: CryptoKey | null | undefined;
    for (const input of inputs) {
      if ("channel_id" in input) {
        const found = kept.find((channel) => channel.channel_id === input.channel_id);
        if (!found || channels.some((channel) => channel.channel_id === found.channel_id)) return "unknown_channel";
        channels.push(found);
        continue;
      }
      const channelId = newChannelId();
      if (input.kind === "email") {
        channels.push({ channel_id: channelId, kind: "email", people: input.people });
        continue;
      }
      key ??= await this.secretsKey(orgId, true);
      if (!key) return "secrets_unavailable";
      const urlSealed = toBase64(await sealBody(key, channelLabel(channelId, "url"), input.url));
      if (input.kind === "slack") {
        channels.push({ channel_id: channelId, kind: "slack", url_sealed: urlSealed, hint: urlHint(input.url) });
      } else {
        const secret = newSigningSecret();
        const secretSealed = toBase64(await sealBody(key, channelLabel(channelId, "secret"), secret));
        channels.push({ channel_id: channelId, kind: "webhook", url_sealed: urlSealed, secret_sealed: secretSealed, hint: urlHint(input.url) });
        secrets.push({ channel_id: channelId, secret });
      }
    }
    return { channels, secrets };
  }

  /** Whose spend a budget counts: everyone, the team's subtree today, or one person. */
  private async budgetPeople(orgId: string, row: Pick<BudgetRow, "target_kind" | "target_id">): Promise<string[] | null> {
    if (row.target_kind === "org") return null;
    if (row.target_kind === "person") return [row.target_id];
    return (await teamSubtree(this.env.DB, orgId, row.target_id))?.people ?? [];
  }

  /** The name an alert uses for a budget's target, from the directory. */
  private async targetName(orgId: string, row: Pick<BudgetRow, "target_kind" | "target_id">): Promise<string> {
    const db = this.env.DB;
    if (row.target_kind === "org") {
      return (await db.prepare("SELECT name FROM organizations WHERE id = ?1").bind(orgId).first<{ name: string }>())?.name ?? "Your organization";
    }
    if (row.target_kind === "team") {
      const team = await db.prepare("SELECT name FROM owners WHERE id = ?1 AND org_id = ?2 AND kind = 'team'").bind(row.target_id, orgId).first<{ name: string }>();
      return team?.name ?? "A team";
    }
    const person = await db.prepare("SELECT COALESCE(name, email) AS name FROM persons WHERE id = ?1").bind(row.target_id).first<{ name: string | null }>();
    return person?.name ?? "A person";
  }

  /** Keep `at` as the budget check deadline unless one sooner is kept. */
  private keepBudgetCheck(at: number): void {
    const kv = this.ctx.storage.kv;
    const kept = kv.get<number>(BUDGET_CHECK_KEY);
    if (kept === undefined || kept > at) kv.put(BUDGET_CHECK_KEY, at);
  }

  /**
   * Check every budget by `at`, unless a check is due sooner. The deadline is
   * kept until a budget run starts, so a run already going, which sets the
   * next hour when it ends, or a later reschedule (a seat, the decision
   * settings) never moves the alarm past it.
   */
  private async checkBudgetsBy(at: number): Promise<void> {
    this.keepBudgetCheck(at);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** Whether any store-written audit row is still waiting to reach D1. */
  private hasPendingAudits(): boolean {
    const kv = this.ctx.storage.kv;
    return (
      [...kv.list({ prefix: NIGHTLY_AUDIT_PREFIX, limit: 1 })].length > 0 ||
      [...kv.list({ prefix: STORE_AUDIT_PREFIX, limit: 1 })].length > 0
    );
  }

  /**
   * The next alarm: the earliest of the next hour while a budget is active, a
   * new or changed budget's check, the earliest delivery waiting and the
   * nightly decisions run. None: no alarm.
   */
  private async scheduleJobs(nowMs: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due: number[] = [];
    if (sql.exec("SELECT 1 FROM budgets WHERE archived_at IS NULL LIMIT 1").toArray().length > 0) due.push(nextHour(nowMs));
    const pending = sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM budget_deliveries WHERE status = 'pending'").one().at;
    if (pending !== null) due.push(pending);
    const digest = sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM insight_deliveries WHERE status = 'pending'").one().at;
    if (digest !== null) due.push(digest);
    const check = this.ctx.storage.kv.get<number>(BUDGET_CHECK_KEY);
    if (check !== undefined) due.push(check);
    const nightly = this.ctx.storage.kv.get<number>(DECISIONS_NEXT_KEY);
    if (nightly !== undefined) due.push(nightly);
    const auditRetry = this.ctx.storage.kv.get<number>(STORE_AUDIT_RETRY_KEY);
    if (auditRetry !== undefined) due.push(auditRetry);
    else if (this.hasPendingAudits()) due.push(nowMs + STORE_AUDIT_RETRY_MS);
    const retention = this.ctx.storage.kv.get<number>(RETENTION_NEXT_KEY);
    if (retention !== undefined) due.push(retention);
    const findings = this.ctx.storage.kv.get<number>(FINDINGS_NEXT_KEY);
    if (findings !== undefined) due.push(findings);
    const playbooks = this.ctx.storage.kv.get<number>(PLAYBOOKS_NEXT_KEY);
    if (playbooks !== undefined) due.push(playbooks);
    const sweep = this.ctx.storage.kv.get<ContentSweep>(CONTENT_SWEEP_KEY);
    if (sweep !== undefined) due.push(sweep.next_at);
    // An unused playbook context goes when it expires, not when the next one is saved.
    const context = sql.exec<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM playbook_contexts").one().at;
    if (context !== null) due.push(context);
    for (const [, job] of this.ctx.storage.kv.list<PersonDeleteJob>({ prefix: PERSON_DELETE_PREFIX })) due.push(job.next_at);
    if (this.ctx.storage.kv.get<number>(FTS_IDS_DONE) === undefined) due.push(nowMs + RETENTION_AGAIN_MS);
    if (due.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...due));
  }

  /** One budget, archived or not, or null. */
  async budget(orgId: string, budgetId: string): Promise<BudgetRecord | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = budgetRow(this.ctx.storage.sql, budgetId);
    return row ? recordOf(row) : null;
  }

  /** A new budget; the one-time signing secrets of its webhook channels. */
  async createBudget(
    orgId: string,
    input: { target_kind: BudgetRow["target_kind"]; target_id: string; month_microusd: number; thresholds: number[]; channels: ChannelInput[] },
    createdBy: string,
    nowMs: number,
  ): Promise<{ budget: BudgetRecord; signing_secrets: { channel_id: string; secret: string }[] } | BudgetRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sealed = await this.channelsFrom(orgId, input.channels, []);
    if (typeof sealed === "string") return sealed;
    const sql = this.ctx.storage.sql;
    const budgetId = `bud_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    const at = iso(nowMs);
    const made = this.ctx.storage.transactionSync(() => {
      const taken = sql
        .exec("SELECT 1 FROM budgets WHERE target_kind = ? AND target_id = ? AND archived_at IS NULL", input.target_kind, input.target_id)
        .toArray();
      if (taken.length > 0) return null;
      sql.exec(
        `INSERT INTO budgets (budget_id, target_kind, target_id, month_microusd, thresholds, channels, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        budgetId,
        input.target_kind,
        input.target_id,
        input.month_microusd,
        JSON.stringify(input.thresholds),
        JSON.stringify(sealed.channels),
        createdBy,
        at,
        at,
      );
      return budgetRow(sql, budgetId);
    });
    if (!made) return "budget_exists";
    await this.checkBudgetsBy(nowMs + FIRST_CHECK_MS);
    return { budget: recordOf(made), signing_secrets: sealed.secrets };
  }

  /**
   * Change a budget's amount, thresholds or channels. A new amount or new
   * thresholds forget this month's fired thresholds the spend no longer
   * reaches; a removed channel's waiting deliveries are dropped.
   */
  async updateBudget(
    orgId: string,
    budgetId: string,
    patch: { month_microusd?: number; thresholds?: number[]; channels?: ChannelInput[] },
    nowMs: number,
  ): Promise<{ budget: BudgetRecord; signing_secrets: { channel_id: string; secret: string }[] } | BudgetRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const row = budgetRow(sql, budgetId);
    if (!row || row.archived_at !== null) return "not_found";
    const sealed = patch.channels ? await this.channelsFrom(orgId, patch.channels, storedChannels(row)) : null;
    if (typeof sealed === "string") return sealed;
    const today = dayOfMs(nowMs);
    const amount = patch.month_microusd ?? row.month_microusd;
    const percent =
      patch.month_microusd !== undefined || patch.thresholds !== undefined
        ? percentOf(billedSpendOf(sql, await this.budgetPeople(orgId, row), today).total_microusd, amount)
        : null;
    const updated = this.ctx.storage.transactionSync(() => {
      const current = budgetRow(sql, budgetId);
      if (!current || current.archived_at !== null) return null;
      const channels = sealed ? sealed.channels : storedChannels(current);
      sql.exec(
        "UPDATE budgets SET month_microusd = ?, thresholds = ?, channels = ?, updated_at = ? WHERE budget_id = ?",
        amount,
        JSON.stringify(patch.thresholds ?? thresholdsOf(current)),
        JSON.stringify(channels),
        iso(nowMs),
        budgetId,
      );
      if (percent !== null) {
        sql.exec("DELETE FROM budget_alerts WHERE budget_id = ? AND month = ? AND threshold > ?", budgetId, monthOf(today), percent);
      }
      if (sealed) {
        const ids = JSON.stringify(channels.map((channel) => channel.channel_id));
        sql.exec(
          "UPDATE budget_deliveries SET status = 'dropped' WHERE budget_id = ? AND status = 'pending' AND channel_id NOT IN (SELECT value FROM json_each(?))",
          budgetId,
          ids,
        );
        sql.exec(
          `UPDATE budgets SET last_failure_at = NULL, last_failure_channel = NULL, last_failure_error = NULL
           WHERE budget_id = ? AND last_failure_channel NOT IN (SELECT value FROM json_each(?))`,
          budgetId,
          ids,
        );
      }
      return budgetRow(sql, budgetId);
    });
    if (!updated) return "not_found";
    await this.checkBudgetsBy(nowMs + FIRST_CHECK_MS);
    return { budget: recordOf(updated), signing_secrets: sealed?.secrets ?? [] };
  }

  /** Archive a budget and drop its waiting deliveries. */
  async archiveBudget(orgId: string, budgetId: string, nowMs: number): Promise<{ budget: BudgetRecord } | "not_found" | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const archived = this.ctx.storage.transactionSync(() => {
      const row = budgetRow(sql, budgetId);
      if (!row || row.archived_at !== null) return null;
      sql.exec("UPDATE budgets SET archived_at = ?, updated_at = ? WHERE budget_id = ?", iso(nowMs), iso(nowMs), budgetId);
      sql.exec("UPDATE budget_deliveries SET status = 'dropped' WHERE budget_id = ? AND status = 'pending'", budgetId);
      return budgetRow(sql, budgetId);
    });
    return archived ? { budget: recordOf(archived) } : "not_found";
  }

  /**
   * Active budgets the caller may read, with where each stands today. `org`
   * includes the org budget; `teams` and `people` limit team and person
   * budgets (null: all).
   */
  async budgetList(
    orgId: string,
    nowMs: number,
    scope: { org: boolean; teams: string[] | null; people: string[] | null },
  ): Promise<BudgetStatus[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const today = dayOfMs(nowMs);
    const visible = activeBudgets(sql).filter((row) =>
      row.target_kind === "org"
        ? scope.org
        : row.target_kind === "team"
          ? scope.teams === null || scope.teams.includes(row.target_id)
          : scope.people === null || scope.people.includes(row.target_id),
    );
    const out: BudgetStatus[] = [];
    for (const row of visible) out.push(statusOf(sql, row, await this.budgetPeople(orgId, row), today));
    return out;
  }

  /** Active budgets that cover `personId` today, most used first. */
  async coveringBudgets(
    orgId: string,
    personId: string,
    nowMs: number,
    show: { teams: boolean; org: boolean },
  ): Promise<BudgetStatus[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const today = dayOfMs(nowMs);
    const out: BudgetStatus[] = [];
    for (const row of activeBudgets(sql)) {
      if (row.target_kind === "person" && row.target_id !== personId) continue;
      if (row.target_kind === "team" && !show.teams) continue;
      if (row.target_kind === "org" && !show.org) continue;
      const people = await this.budgetPeople(orgId, row);
      if (people !== null && !people.includes(personId)) continue;
      out.push(statusOf(sql, row, people, today));
    }
    return out.toSorted((a, b) => b.percent - a.percent);
  }

  /**
   * The hourly budget job, for `alarm()` and for tests with a fake clock:
   * evaluate every active budget, send what is due, set the next alarm.
   */
  async runBudgets(orgId: string, nowMs: number): Promise<{ queued: number; sent: number; failed: number } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    // Taken before anything is read: a budget changed while this run reads
    // sets a fresh deadline, which the next alarm keeps. Put back on a throw.
    const kv = this.ctx.storage.kv;
    const check = kv.get<number>(BUDGET_CHECK_KEY);
    kv.delete(BUDGET_CHECK_KEY);
    let queued: number;
    try {
      queued = await this.evaluateBudgets(orgId, nowMs);
    } catch (error) {
      if (check !== undefined) this.keepBudgetCheck(check);
      throw error;
    }
    const { sent, failed } = await this.sendDeliveries(orgId, nowMs);
    await this.scheduleJobs(nowMs);
    return { queued, sent, failed };
  }

  override async alarm(): Promise<void> {
    const orgId = this.ctx.storage.kv.get<string>(ORG_KEY);
    if (orgId === undefined) return;
    const now = Date.now();
    this.mapFtsRows();
    this.ctx.storage.sql.exec("DELETE FROM playbook_contexts WHERE expires_at <= ?", now);
    await this.ensureNightly(now);
    await this.ensureRetention(now);
    await this.ensureFindings(now);
    await this.runNightly(orgId, now);
    try {
      await this.runRetention(orgId, now);
    } catch {
      // A failed run never stops the budget job; it tries again later.
      console.log(JSON.stringify({ event: "retention", code: "run_failed" }));
      this.ctx.storage.kv.put(RETENTION_NEXT_KEY, now + RETENTION_RETRY_MS);
    }
    await this.serial(() => this.runPersonDeletions(orgId, now));
    const sweep = this.ctx.storage.kv.get<ContentSweep>(CONTENT_SWEEP_KEY);
    if (sweep !== undefined && sweep.next_at <= now) await this.serial(() => this.sweepContent(orgId, now));
    await this.sendStoreAudits(now);
    const findings = this.ctx.storage.kv.get<number>(FINDINGS_NEXT_KEY);
    if (findings !== undefined && findings <= now) {
      try {
        await this.findNow(orgId, now);
      } catch {
        // A failed run never stops the budget job; the next hour tries again.
        console.log(JSON.stringify({ event: "findings", code: "run_failed" }));
        this.ctx.storage.kv.put(FINDINGS_NEXT_KEY, nextHour(now));
      }
    }
    await this.ensurePlaybookMeasure(now);
    const playbooks = this.ctx.storage.kv.get<number>(PLAYBOOKS_NEXT_KEY);
    if (playbooks !== undefined && playbooks <= now) {
      try {
        this.measurePlaybooks(orgId, now);
      } catch {
        // A failed run never stops the budget job; tomorrow's tries again.
        console.log(JSON.stringify({ event: "playbooks", code: "measure_failed" }));
      }
      if (this.livePlaybooks()) this.ctx.storage.kv.put(PLAYBOOKS_NEXT_KEY, nextMeasureAt(now));
      else this.ctx.storage.kv.delete(PLAYBOOKS_NEXT_KEY);
    }
    try {
      await this.sendInsightDeliveries(orgId, now);
    } catch {
      // A failed digest run never stops the budget job; its deliveries stay pending.
      console.log(JSON.stringify({ event: "insight_delivery", code: "run_failed" }));
    }
    try {
      await this.runBudgets(orgId, now);
    } finally {
      await this.scheduleJobs(now);
    }
  }

  /**
   * Record newly crossed thresholds and queue one delivery per channel for the
   * highest. The first run in a month, or the store's first run, judges the
   * month before first, through its last day, so spend in its final hour
   * still alerts, even on a budget made that hour; its thresholds are keyed
   * by that month, so a retry fires nothing twice. Returns deliveries queued.
   */
  private async evaluateBudgets(orgId: string, nowMs: number): Promise<number> {
    const kv = this.ctx.storage.kv;
    const month = monthOf(dayOfMs(nowMs));
    const last = kv.get<string>(BUDGET_MONTH);
    let queued = 0;
    if (last === undefined || last < month) queued += await this.evaluateBudgetsOn(orgId, dayOfMs(Date.parse(`${month}-01T00:00:00Z`) - 1), nowMs);
    queued += await this.evaluateBudgetsOn(orgId, dayOfMs(nowMs), nowMs);
    kv.put(BUDGET_MONTH, month);
    return queued;
  }

  /** Evaluate every active budget on `today`'s month, with spend from the 1st through `today`. Skips budgets made after `today`. */
  private async evaluateBudgetsOn(orgId: string, today: string, nowMs: number): Promise<number> {
    const sql = this.ctx.storage.sql;
    const month = monthOf(today);
    const at = iso(nowMs);
    let queued = 0;
    for (const row of activeBudgets(sql)) {
      if (row.created_at.slice(0, 10) > today) continue;
      const spent = billedSpendOf(sql, await this.budgetPeople(orgId, row), today);
      const percent = percentOf(spent.total_microusd, row.month_microusd);
      if (newlyCrossed(thresholdsOf(row), percent, firedIn(sql, row.budget_id, month)).length === 0) continue;
      const name = await this.targetName(orgId, row);
      queued += this.ctx.storage.transactionSync(() => {
        const current = budgetRow(sql, row.budget_id);
        // Changed while the directory was read: the next run sees it as it is.
        if (!current || current.archived_at !== null || current.month_microusd !== row.month_microusd) return 0;
        const crossed = newlyCrossed(thresholdsOf(current), percent, firedIn(sql, row.budget_id, month));
        const threshold = crossed.at(-1);
        if (threshold === undefined) return 0;
        for (const reached of crossed) {
          sql.exec(
            "INSERT INTO budget_alerts (budget_id, month, threshold, fired_at, spent_microusd, unpriced_turns) VALUES (?, ?, ?, ?, ?, ?)",
            row.budget_id,
            month,
            reached,
            at,
            spent.total_microusd,
            spent.unpriced_turns,
          );
        }
        const facts: DeliveryFacts = {
          budget_id: row.budget_id,
          target_kind: row.target_kind,
          target_id: row.target_id,
          target_name: name,
          month,
          threshold,
          percent,
          month_microusd: current.month_microusd,
          spent,
        };
        const channels = storedChannels(current);
        for (const channel of channels) {
          sql.exec(
            `INSERT INTO budget_deliveries (delivery_id, budget_id, channel_id, kind, month, threshold, payload, status, attempts, next_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
            `del_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`,
            row.budget_id,
            channel.channel_id,
            channel.kind,
            month,
            threshold,
            JSON.stringify(facts),
            nowMs,
            at,
          );
        }
        return channels.length;
      });
    }
    return queued;
  }

  /**
   * Send the deliveries due at `nowMs`, one at a time. Each is checked and
   * claimed (`attempts` + 1, `next_at` pushed out) just before it goes, so an
   * archive or a removed channel stops every one not yet sent, and another run
   * never sends it again. Its outcome is written only while that claim holds:
   * a failure never brings a dropped delivery back. One that went is delivered.
   */
  private async sendDeliveries(orgId: string, nowMs: number): Promise<{ sent: number; failed: number }> {
    const sql = this.ctx.storage.sql;
    let sent = 0;
    let failed = 0;
    for (let n = 0; n < DELIVERIES_PER_RUN; n += 1) {
      const claimed = this.ctx.storage.transactionSync(() => {
        for (;;) {
          const delivery = sql
            .exec<DeliveryRow>("SELECT * FROM budget_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY next_at, delivery_id LIMIT 1", nowMs)
            .toArray()[0];
          if (!delivery) return null;
          const budget = budgetRow(sql, delivery.budget_id);
          const channel = budget && budget.archived_at === null ? storedChannels(budget).find((item) => item.channel_id === delivery.channel_id) : undefined;
          if (!channel) {
            sql.exec("UPDATE budget_deliveries SET status = 'dropped' WHERE delivery_id = ?", delivery.delivery_id);
            continue;
          }
          const attempts = delivery.attempts + 1;
          sql.exec("UPDATE budget_deliveries SET attempts = ?, next_at = ? WHERE delivery_id = ?", attempts, nowMs + backoffMs(attempts), delivery.delivery_id);
          return { delivery: { ...delivery, attempts }, channel };
        }
      });
      if (!claimed) break;
      const { delivery, channel } = claimed;
      const error = await this.deliver(orgId, channel, JSON.parse(delivery.payload) as DeliveryFacts, nowMs);
      const at = iso(nowMs);
      if (error === null) {
        sent += 1;
        const done = sql.exec(
          "UPDATE budget_deliveries SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE delivery_id = ? AND attempts = ? AND (status = 'pending' OR (status = 'dropped' AND payload <> '{}'))",
          at,
          delivery.delivery_id,
          delivery.attempts,
        ).rowsWritten;
        if (done > 0) {
          sql.exec("UPDATE budgets SET last_failure_at = NULL, last_failure_channel = NULL, last_failure_error = NULL WHERE budget_id = ?", delivery.budget_id);
        }
      } else {
        failed += 1;
        const held = sql.exec(
          "UPDATE budget_deliveries SET status = ?, last_error = ? WHERE delivery_id = ? AND attempts = ? AND status = 'pending'",
          delivery.attempts >= DELIVERY_ATTEMPTS ? "failed" : "pending",
          error,
          delivery.delivery_id,
          delivery.attempts,
        ).rowsWritten;
        if (held > 0) {
          sql.exec(
            "UPDATE budgets SET last_failure_at = ?, last_failure_channel = ?, last_failure_error = ? WHERE budget_id = ?",
            at,
            delivery.channel_id,
            error,
            delivery.budget_id,
          );
        }
      }
    }
    return { sent, failed };
  }

  /** What alerts send email through and from, or null when email is not set up. */
  protected mailer(): { sender: EmailSender; from: string } | null {
    return this.env.EMAIL && this.env.BUDGET_EMAIL_FROM ? { sender: this.env.EMAIL, from: this.env.BUDGET_EMAIL_FROM } : null;
  }

  /** Send one alert on one channel: null when it went, else why not, in words an admin can act on. Never a URL. */
  private deliver(orgId: string, channel: StoredChannel, facts: DeliveryFacts, nowMs: number): Promise<string | null> {
    return this.sendOn(orgId, channel, alertMessage(facts), { event: "budget.threshold_crossed", body: webhookBody(facts) }, nowMs);
  }

  /**
   * Send a message on one channel: Slack gets its text, email its subject and
   * text, a webhook `webhook.body` signed, under `webhook.event`. Null when it
   * went, else why not, in words an admin can act on. Never a URL.
   */
  private async sendOn(
    orgId: string,
    channel: StoredChannel,
    message: { subject: string; text: string },
    webhook: { event: string; body: unknown },
    nowMs: number,
  ): Promise<string | null> {
    try {
      if (channel.kind === "email") return await this.sendEmail(orgId, channel.people, message);
      const key = await this.secretsKey(orgId, false);
      const url = key && (await this.openSealed(key, channelLabel(channel.channel_id, "url"), channel.url_sealed));
      if (!key || !url) return "This channel's address cannot be read. Remove it and add it again.";
      let response: Response;
      if (channel.kind === "slack") {
        response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: slackText(`${message.subject}\n${message.text}`) }),
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
      } else {
        const secret = await this.openSealed(key, channelLabel(channel.channel_id, "secret"), channel.secret_sealed);
        if (!secret) return "This channel's address cannot be read. Remove it and add it again.";
        const body = JSON.stringify(webhook.body);
        response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "bridge-event": webhook.event,
            "bridge-signature": await signatureHeader(secret, nowMs, body),
          },
          body,
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
      }
      await response.body?.cancel();
      if (response.ok) return null;
      return `${channel.kind === "slack" ? "Slack" : "The webhook"} answered ${response.status}.`;
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return `No answer in ${DELIVERY_TIMEOUT_MS / 1000} s.`;
      if (channel.kind === "email") return "The email could not be sent.";
      return `Could not reach ${channel.kind === "slack" ? "Slack" : "the webhook"}.`;
    }
  }

  /** Email the channel's people who are members now, one message each. */
  private async sendEmail(orgId: string, people: string[], message: { subject: string; text: string }): Promise<string | null> {
    const mailer = this.mailer();
    if (!mailer) return "Email is not set up.";
    const rows = await this.env.DB.prepare(
      `SELECT DISTINCT COALESCE(p.verified_email, p.email) AS email FROM persons p
       JOIN memberships m ON m.person_id = p.id
       JOIN owners o ON o.id = m.owner_id AND o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL
       WHERE p.id IN (SELECT value FROM json_each(?2))`,
    )
      .bind(orgId, JSON.stringify(people))
      .all<{ email: string | null }>();
    const to = [...new Set(rows.results.map((row) => row.email?.trim() ?? "").filter((email) => email !== ""))];
    if (to.length === 0) return "No one on this channel has an email address in the organization.";
    for (const address of to) await mailer.sender.send({ to: address, from: { email: mailer.from, name: "Bridge" }, subject: message.subject, text: message.text });
    return null;
  }

  // ------------------------------------------------------- org insights (#1437)

  private insightSettingsNow(): InsightSettings {
    return this.ctx.storage.kv.get<InsightSettings>(INSIGHT_SETTINGS_KEY) ?? NO_INSIGHT_SETTINGS;
  }

  /** Keep what one person fetched for a model to read, for 24 hours. Expired contexts go first. */
  async saveInsightContext(
    orgId: string,
    input: { scope: string; period: DayRange; digest: string; labels: Record<string, string>; created_by: string },
    nowMs: number,
    ttlMs: number,
  ): Promise<{ context_id: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const contextId = `ictx_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM insight_contexts WHERE expires_at <= ?", nowMs);
      sql.exec(
        `INSERT INTO insight_contexts (context_id, scope, period_from, period_to, digest, labels, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        contextId,
        input.scope,
        input.period.from,
        input.period.to,
        input.digest,
        JSON.stringify(input.labels),
        input.created_by,
        iso(nowMs),
        nowMs + ttlMs,
      );
    });
    return { context_id: contextId };
  }

  /** The scope of a context `personId` fetched and may still post for; null when there is none. */
  async insightContextScope(orgId: string, contextId: string, personId: string, nowMs: number): Promise<string | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = this.ctx.storage.sql
      .exec<{ scope: string }>("SELECT scope FROM insight_contexts WHERE context_id = ? AND created_by = ? AND expires_at > ?", contextId, personId, nowMs)
      .toArray()[0];
    return row?.scope ?? null;
  }

  /**
   * Check a report against the context its author fetched, then store it in
   * place of any report for the same scope and period. The context is used
   * up. An org report queues one delivery per digest channel. Nothing is
   * stored when the check fails.
   */
  async postInsight(
    orgId: string,
    input: { context_id: string; person_id: string; harness: string; model: string; report: InsightReport },
    nowMs: number,
  ): Promise<{ insight: InsightRecord; queued: number } | { unsupported: Verdict } | InsightRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const consoleUrl = this.env.ADMIN_ORIGIN ? `${this.env.ADMIN_ORIGIN.replace(/\/+$/, "")}/${orgId}/insights` : null;
    const outcome = this.ctx.storage.transactionSync((): { insight: InsightRecord; queued: number } | { unsupported: Verdict } | InsightRefusal => {
      const context = sql.exec<InsightContextRow>("SELECT * FROM insight_contexts WHERE context_id = ?", input.context_id).toArray()[0];
      if (!context || context.created_by !== input.person_id || context.expires_at <= nowMs) return "context_not_found";
      const labels = JSON.parse(context.labels) as Record<string, string>;
      const verdict = judgeReport(input.report, context.digest, Object.keys(labels));
      if (!verdict.ok) return { unsupported: verdict };
      const row: InsightRow = {
        insight_id: `ins_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`,
        scope: context.scope,
        period_from: context.period_from,
        period_to: context.period_to,
        harness: input.harness,
        model: input.model,
        report: JSON.stringify(input.report),
        labels: context.labels,
        created_by: input.person_id,
        created_at: iso(nowMs),
      };
      sql.exec("DELETE FROM insights WHERE scope = ? AND period_from = ? AND period_to = ?", row.scope, row.period_from, row.period_to);
      sql.exec(
        `INSERT INTO insights (insight_id, scope, period_from, period_to, harness, model, report, labels, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.insight_id,
        row.scope,
        row.period_from,
        row.period_to,
        row.harness,
        row.model,
        row.report,
        row.labels,
        row.created_by,
        row.created_at,
      );
      sql.exec("DELETE FROM insight_contexts WHERE context_id = ?", context.context_id);
      let queued = 0;
      if (row.scope === "org") {
        const period = { from: row.period_from, to: row.period_to };
        const payload = JSON.stringify({
          message: insightMessage(input.report, period, consoleUrl),
          webhook: {
            type: "insight.generated",
            insight_id: row.insight_id,
            scope: row.scope,
            period,
            headline: input.report.headline,
            summary: input.report.summary,
          },
        });
        for (const channel of this.insightSettingsNow().channels) {
          sql.exec(
            `INSERT INTO insight_deliveries (delivery_id, insight_id, channel_id, kind, payload, status, attempts, next_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
            `idl_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`,
            row.insight_id,
            channel.channel_id,
            channel.kind,
            payload,
            nowMs,
            row.created_at,
          );
          queued += 1;
        }
      }
      return { insight: insightRecord(row), queued };
    });
    if (typeof outcome !== "string" && "insight" in outcome && outcome.queued > 0) await this.scheduleJobs(nowMs);
    return outcome;
  }

  /** A page of insights the filter admits, newest period first. */
  async insightList(
    orgId: string,
    filter: InsightFilter,
    scope: string | null,
    after: InsightCursor | null,
    limit: number,
  ): Promise<{ insights: InsightRecord[]; next: InsightCursor | null } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const allowed = filter.all ? null : JSON.stringify([...filter.scopes, ...filter.unnamed]);
    const found = this.ctx.storage.sql.exec<InsightRow>(
      `SELECT * FROM insights
       WHERE (? IS NULL OR scope IN (SELECT value FROM json_each(?)))
         AND (? IS NULL OR scope = ?)
         AND (? IS NULL OR period_to < ? OR (period_to = ? AND (created_at < ? OR (created_at = ? AND insight_id > ?))))
       ORDER BY period_to DESC, created_at DESC, insight_id`,
      allowed,
      allowed,
      scope,
      scope,
      after === null ? null : 1,
      after?.[0] ?? null,
      after?.[0] ?? null,
      after?.[1] ?? null,
      after?.[1] ?? null,
      after?.[2] ?? null,
    );
    // Whether a report mentions anyone is in its words, so rows are read until the page is full.
    const rows: InsightRecord[] = [];
    for (const row of found) {
      const insight = insightRecord(row);
      if (!mayReadInsight(filter, insight)) continue;
      rows.push(insight);
      if (rows.length > limit) break;
    }
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { insights: page, next: rows.length > limit && last ? [last.period.to, last.created_at, last.insight_id] : null };
  }

  async insight(orgId: string, insightId: string): Promise<InsightRecord | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = this.ctx.storage.sql.exec<InsightRow>("SELECT * FROM insights WHERE insight_id = ?", insightId).toArray()[0];
    return row ? insightRecord(row) : null;
  }

  async insightSettings(orgId: string): Promise<InsightSettingsView | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return insightSettingsView(this.insightSettingsNow());
  }

  /**
   * Replace the digest channels. `{channel_id}` keeps a stored channel; a new
   * webhook's secret is returned once. Deliveries waiting on a removed
   * channel are dropped, and a failure on one is forgotten.
   */
  async updateInsightSettings(
    orgId: string,
    inputs: ChannelInput[],
  ): Promise<
    { settings: InsightSettingsView; signing_secrets: { channel_id: string; secret: string }[] } | "unknown_channel" | "secrets_unavailable" | OtherOrganization
  > {
    if (!this.claim(orgId)) return otherOrganization;
    const made = await this.channelsFrom(orgId, inputs, this.insightSettingsNow().channels);
    if (typeof made === "string") return made;
    const sql = this.ctx.storage.sql;
    const settings = this.ctx.storage.transactionSync(() => {
      // Read again: another change may have landed while channels were sealed.
      const current = this.insightSettingsNow();
      const kept = new Set(made.channels.map((channel) => channel.channel_id));
      const next: InsightSettings = {
        channels: made.channels,
        last_failure: current.last_failure && kept.has(current.last_failure.channel_id) ? current.last_failure : null,
      };
      this.ctx.storage.kv.put(INSIGHT_SETTINGS_KEY, next);
      sql.exec(
        "UPDATE insight_deliveries SET status = 'dropped' WHERE status = 'pending' AND channel_id NOT IN (SELECT value FROM json_each(?))",
        JSON.stringify([...kept]),
      );
      return next;
    });
    return { settings: insightSettingsView(settings), signing_secrets: made.secrets };
  }

  /** Send the org digest deliveries due at `nowMs`, for the alarm and for tests with a fake clock. */
  async runInsightDeliveries(orgId: string, nowMs: number): Promise<{ sent: number; failed: number } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const result = await this.sendInsightDeliveries(orgId, nowMs);
    await this.scheduleJobs(nowMs);
    return result;
  }

  /**
   * As `sendDeliveries`, for the org digest: each delivery is claimed just
   * before it goes, one whose channel was removed is dropped, a failure
   * waits as a budget alert's does and gives up after the same attempts.
   */
  private async sendInsightDeliveries(orgId: string, nowMs: number): Promise<{ sent: number; failed: number }> {
    const sql = this.ctx.storage.sql;
    let sent = 0;
    let failed = 0;
    for (let n = 0; n < DELIVERIES_PER_RUN; n += 1) {
      const claimed = this.ctx.storage.transactionSync(() => {
        for (;;) {
          const delivery = sql
            .exec<InsightDeliveryRow>(
              "SELECT * FROM insight_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY next_at, delivery_id LIMIT 1",
              nowMs,
            )
            .toArray()[0];
          if (!delivery) return null;
          const channel = this.insightSettingsNow().channels.find((item) => item.channel_id === delivery.channel_id);
          if (!channel) {
            sql.exec("UPDATE insight_deliveries SET status = 'dropped' WHERE delivery_id = ?", delivery.delivery_id);
            continue;
          }
          const attempts = delivery.attempts + 1;
          sql.exec("UPDATE insight_deliveries SET attempts = ?, next_at = ? WHERE delivery_id = ?", attempts, nowMs + backoffMs(attempts), delivery.delivery_id);
          return { delivery: { ...delivery, attempts }, channel };
        }
      });
      if (!claimed) break;
      const { delivery, channel } = claimed;
      const payload = JSON.parse(delivery.payload) as DigestPayload;
      const error = await this.sendOn(orgId, channel, payload.message, { event: payload.event ?? "insight.generated", body: payload.webhook }, nowMs);
      const at = iso(nowMs);
      if (error === null) {
        sent += 1;
        const kept = sql.exec(
          "UPDATE insight_deliveries SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE delivery_id = ? AND attempts = ? AND status = 'pending'",
          at,
          delivery.delivery_id,
          delivery.attempts,
        ).rowsWritten;
        // Only this channel's own failure is cleared, and only by a delivery
        // still its to settle (not one whose channel was removed meanwhile).
        const settings = this.insightSettingsNow();
        if (kept > 0 && settings.last_failure?.channel_id === delivery.channel_id) {
          this.ctx.storage.kv.put(INSIGHT_SETTINGS_KEY, { ...settings, last_failure: null } satisfies InsightSettings);
        }
      } else {
        failed += 1;
        const held = sql.exec(
          "UPDATE insight_deliveries SET status = ?, last_error = ? WHERE delivery_id = ? AND attempts = ? AND status = 'pending'",
          delivery.attempts >= DELIVERY_ATTEMPTS ? "failed" : "pending",
          error,
          delivery.delivery_id,
          delivery.attempts,
        ).rowsWritten;
        if (held > 0) {
          this.ctx.storage.kv.put(INSIGHT_SETTINGS_KEY, {
            ...this.insightSettingsNow(),
            last_failure: { at, channel_id: delivery.channel_id, kind: channel.kind, error },
          } satisfies InsightSettings);
        }
      }
    }
    return { sent, failed };
  }

  /**
   * A person's full deletion (#1436), for insights: their own reports go, and
   * every label that stood for them stands for no one, in kept reports and in
   * contexts not yet used. Contexts they fetched go; reports they generated
   * stay, credited to `tombstone`. They leave every digest email channel.
   * Returns the reports moved to the tombstone.
   */
  private forgetInsightPerson(personId: string, tombstone: string): number {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM insights WHERE scope = ?", `person:${personId}`);
    sql.exec("DELETE FROM insight_contexts WHERE scope = ? OR created_by = ?", `person:${personId}`, personId);
    const renamed = sql.exec("UPDATE insights SET created_by = ? WHERE created_by = ?", tombstone, personId).rowsWritten;
    for (const table of ["insights", "insight_contexts"] as const) {
      const key = table === "insights" ? "insight_id" : "context_id";
      for (const row of sql.exec<{ id: string; labels: string }>(`SELECT ${key} AS id, labels FROM ${table}`).toArray()) {
        const labels = JSON.parse(row.labels) as Record<string, string>;
        const kept = withoutPerson(labels, personId);
        if (Object.keys(kept).length !== Object.keys(labels).length) sql.exec(`UPDATE ${table} SET labels = ? WHERE ${key} = ?`, JSON.stringify(kept), row.id);
      }
    }
    const settings = this.insightSettingsNow();
    if (!settings.channels.some((channel) => channel.kind === "email" && channel.people.includes(personId))) return renamed;
    const channels: StoredChannel[] = [];
    for (const channel of settings.channels) {
      if (channel.kind !== "email") channels.push(channel);
      else if (channel.people.some((id) => id !== personId)) channels.push({ ...channel, people: channel.people.filter((id) => id !== personId) });
    }
    const kept = new Set(channels.map((channel) => channel.channel_id));
    this.ctx.storage.kv.put(INSIGHT_SETTINGS_KEY, {
      channels,
      last_failure: settings.last_failure && kept.has(settings.last_failure.channel_id) ? settings.last_failure : null,
    } satisfies InsightSettings);
    sql.exec(
      "UPDATE insight_deliveries SET status = 'dropped' WHERE status = 'pending' AND channel_id NOT IN (SELECT value FROM json_each(?))",
      JSON.stringify([...kept]),
    );
    return renamed;
  }

  // -------------------------------------------------- needs attention (#1439)

  private findingSettingsNow(): FindingSettings {
    return { ...DEFAULT_FINDING_SETTINGS, ...this.ctx.storage.kv.get<Partial<FindingSettings>>(FINDING_SETTINGS_KEY) };
  }

  async findingSettings(orgId: string): Promise<FindingSettings | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.findingSettingsNow();
  }

  /** Change some settings and check again, so the list an admin goes back to is by the new rules. */
  async updateFindingSettings(
    orgId: string,
    patch: Record<string, unknown>,
    nowMs: number,
  ): Promise<{ settings: FindingSettings } | { field: string; reason: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const merged = mergeFindingSettings(this.findingSettingsNow(), patch);
    if (!("settings" in merged)) return merged;
    this.ctx.storage.kv.put(FINDING_SETTINGS_KEY, merged.settings);
    try {
      await this.findNow(orgId, nowMs);
    } catch {
      // Saved all the same; the hourly run uses them.
      console.log(JSON.stringify({ event: "findings", code: "run_failed" }));
    }
    await this.scheduleJobs(nowMs);
    return merged;
  }

  /** Whether an hourly run could find or settle anything: recent telemetry, or a finding not resolved yet. */
  private findingsMatter(nowMs: number): boolean {
    const sql = this.ctx.storage.sql;
    return (
      sql.exec("SELECT 1 FROM rollup_daily WHERE day >= ? LIMIT 1", addDays(dayOfMs(nowMs), -LOOKBACK_DAYS)).toArray().length > 0 ||
      sql.exec("SELECT 1 FROM findings WHERE status <> 'resolved' LIMIT 1").toArray().length > 0
    );
  }

  /** A store with recent telemetry and no run set sets one at the next hour. */
  private async ensureFindings(nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (kv.get<number>(FINDINGS_NEXT_KEY) !== undefined || !this.findingsMatter(nowMs)) return;
    kv.put(FINDINGS_NEXT_KEY, nextHour(nowMs));
    await this.scheduleJobs(nowMs);
  }

  /** One run, for tests with a fake clock: what it opened. */
  async runFindings(orgId: string, nowMs: number): Promise<{ opened: number; alerts: number } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const run = await this.findNow(orgId, nowMs);
    await this.scheduleJobs(nowMs);
    return run;
  }

  /**
   * The hourly "Needs attention" run. The directory is read first; everything
   * after is one step with nothing awaited, so an ingest, a deletion or a
   * changed setting is either all in it or not at all.
   */
  private async findNow(orgId: string, nowMs: number): Promise<{ opened: number; alerts: number }> {
    const policy = await this.env.DB.prepare("SELECT policy FROM organizations WHERE id = ?1 AND deleted_at IS NULL").bind(orgId).first<{ policy: string }>();
    const { results } = await this.env.DB.prepare(
      `SELECT p.id, p.name FROM persons p
       JOIN owners o ON o.org_id = p.managed_org_id AND o.kind = 'org' AND o.deleted_at IS NULL
       JOIN memberships m ON m.owner_id = o.id AND m.person_id = p.id
       WHERE p.managed_org_id = ?1`,
    )
      .bind(orgId)
      .all<{ id: string; name: string | null }>();
    const level = policy === null ? 0 : publicPolicy(parsePolicy(policy.policy)).telemetry_level;
    const names = new Map(results.map((row) => [row.id, row.name]));
    const managed = new Set(names.keys());
    const sql = this.ctx.storage.sql;
    const kv = this.ctx.storage.kv;
    const settings = this.findingSettingsNow();
    return this.ctx.storage.transactionSync(() => {
      const found = level === 0 ? [] : detect(gatherFacts(sql, nowMs, settings, level, managed), settings, level);
      const opened = applyFindings(sql, found, activeDetectors(level, settings), managed, nowMs);
      const channels = this.insightSettingsNow().channels;
      const alerts = channels.length === 0 ? [] : claimAlerts(sql, opened, settings, nowMs);
      for (const row of alerts) this.queueFindingAlert(orgId, row, channels, row.person_id === null ? null : (names.get(row.person_id) ?? null), nowMs);
      kv.put(FINDINGS_LAST_RUN_KEY, iso(nowMs));
      if (this.findingsMatter(nowMs)) kv.put(FINDINGS_NEXT_KEY, nextHour(nowMs));
      else kv.delete(FINDINGS_NEXT_KEY);
      return { opened: opened.length, alerts: alerts.length };
    });
  }

  /** One alert on every digest channel, sent and retried as the digest is. */
  private queueFindingAlert(orgId: string, row: FindingRow, channels: StoredChannel[], name: string | null, nowMs: number): void {
    const finding = findingRecord(row, row.last_seen);
    const text: FindingText = describeFinding(finding, { name: name ?? "A person" }, nowMs);
    const consoleUrl = this.env.ADMIN_ORIGIN ? `${this.env.ADMIN_ORIGIN.replace(/\/+$/, "")}/${orgId}/overview` : null;
    const payload = JSON.stringify({
      event: "finding.opened",
      message: { subject: `Bridge needs attention: ${text.title}`, text: [text.title, "", text.detail, text.fix, ...(consoleUrl ? ["", consoleUrl] : [])].join("\n") },
      webhook: { type: "finding.opened", finding_id: row.finding_id, rule: row.detector, severity: row.severity, person_id: row.person_id, ...text },
    } satisfies DigestPayload);
    for (const channel of channels) {
      this.ctx.storage.sql.exec(
        `INSERT INTO insight_deliveries (delivery_id, insight_id, channel_id, kind, payload, status, attempts, next_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        `idl_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`,
        row.finding_id,
        channel.channel_id,
        channel.kind,
        payload,
        nowMs,
        iso(nowMs),
      );
    }
  }

  /** Findings for one reader, and when the last run was; null before the first. */
  async findings(orgId: string, filter: FindingFilter): Promise<{ findings: FindingRecord[]; last_run: string | null } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const lastRun = this.ctx.storage.kv.get<string>(FINDINGS_LAST_RUN_KEY);
    return { findings: listFindings(this.ctx.storage.sql, filter, lastRun), last_run: lastRun ?? null };
  }

  /** One finding, for a route to check who may change it. */
  async finding(orgId: string, findingId: string): Promise<FindingRecord | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = this.ctx.storage.sql.exec<FindingRow>("SELECT * FROM findings WHERE finding_id = ?", findingId).toArray()[0];
    return row ? findingRecord(row, this.ctx.storage.kv.get<string>(FINDINGS_LAST_RUN_KEY)) : null;
  }

  /** Acknowledge a finding, or open it again. A resolved one is over: `resolved`. */
  async setFindingStatus(
    orgId: string,
    findingId: string,
    status: "open" | "acknowledged",
    by: string,
    nowMs: number,
  ): Promise<{ finding: FindingRecord; changed: boolean } | "resolved" | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec<FindingRow>("SELECT * FROM findings WHERE finding_id = ?", findingId).toArray()[0];
      if (!row) return null;
      if (row.status === "resolved") return "resolved";
      const changed = row.status !== status;
      const acknowledged = status === "acknowledged";
      if (changed) {
        sql.exec(
          "UPDATE findings SET status = ?, acknowledged_by = ?, acknowledged_at = ? WHERE finding_id = ?",
          status,
          acknowledged ? by : null,
          acknowledged ? iso(nowMs) : null,
          findingId,
        );
      }
      const now = sql.exec<FindingRow>("SELECT * FROM findings WHERE finding_id = ?", findingId).one();
      return { finding: findingRecord(now, this.ctx.storage.kv.get<string>(FINDINGS_LAST_RUN_KEY)), changed };
    });
  }

  // --------------------------------------------------- plan decisions (#1435)

  private decisionSettingsNow(): DecisionSettings {
    return storedSettings(this.ctx.storage.kv.get<Partial<DecisionSettings>>(DECISION_SETTINGS_KEY), DEFAULT_DECISION_SETTINGS);
  }

  async decisionSettings(orgId: string): Promise<DecisionSettings | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.decisionSettingsNow();
  }

  /** Change some settings; a new time zone moves the next nightly run. */
  async updateDecisionSettings(
    orgId: string,
    patch: Record<string, unknown>,
    nowMs: number,
  ): Promise<{ settings: DecisionSettings } | { field: string; reason: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const merged = mergeSettings(this.decisionSettingsNow(), patch);
    if ("field" in merged) return merged;
    this.ctx.storage.kv.put(DECISION_SETTINGS_KEY, merged.settings);
    await this.scheduleNightly(nowMs, true);
    return merged;
  }

  /**
   * Set the next nightly run when there is something to judge: at the next
   * 04:00 in the organization's time zone. `again` moves a run already set
   * (the time zone changed); otherwise one already set stays.
   */
  private async scheduleNightly(nowMs: number, again: boolean): Promise<void> {
    const kv = this.ctx.storage.kv;
    const anySeat = this.ctx.storage.sql.exec("SELECT 1 FROM seats WHERE ended_on IS NULL LIMIT 1").toArray().length > 0;
    if (!anySeat) {
      kv.delete(DECISIONS_NEXT_KEY);
    } else if (again || kv.get<number>(DECISIONS_NEXT_KEY) === undefined) {
      kv.put(DECISIONS_NEXT_KEY, nextLocalRun(nowMs, this.decisionSettingsNow().time_zone));
    }
    await this.scheduleJobs(nowMs);
  }

  /**
   * A store with an open seat and no nightly run set schedules one: a store
   * from before the queue (#1435), with or without budgets. On start and in
   * the alarm.
   */
  private async ensureNightly(nowMs: number): Promise<void> {
    if (this.ctx.storage.kv.get<number>(DECISIONS_NEXT_KEY) !== undefined) return;
    if (this.ctx.storage.sql.exec("SELECT 1 FROM seats WHERE ended_on IS NULL LIMIT 1").toArray().length === 0) return;
    await this.scheduleNightly(nowMs, false);
  }

  /**
   * The nightly run when it is due, then the next one. The applied run, its
   * audit row and the next run time are stored together, with nothing awaited
   * between, so a failure after never applies the run twice or loses its row.
   * A failed run never stops the budget job.
   */
  private async runNightly(orgId: string, nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    const due = kv.get<number>(DECISIONS_NEXT_KEY);
    if (due === undefined || due > nowMs) return;
    try {
      const report = this.applyRun(nowMs, false);
      const audit = nightlyAuditOf(orgId, due, report);
      kv.put(`${NIGHTLY_AUDIT_PREFIX}${due}`, audit);
    } catch {
      console.log(JSON.stringify({ event: "decisions", code: "run_failed" }));
    }
    kv.delete(DECISIONS_NEXT_KEY);
    await this.scheduleNightly(nowMs, true);
  }

  /**
   * Write the audit rows the store wrote itself and D1 has not taken, each
   * idempotent on its id, and drop each once D1 has it. On a failure the rest
   * wait for the alarm, 30 seconds on, until D1 takes them all.
   */
  private async sendStoreAudits(nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    const pending = [...kv.list<StoreAudit>({ prefix: NIGHTLY_AUDIT_PREFIX }), ...kv.list<StoreAudit>({ prefix: STORE_AUDIT_PREFIX })];
    for (const [key, audit] of pending) {
      try {
        await this.env.DB.prepare(
          `INSERT OR IGNORE INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           SELECT ?1, o.org_id, ?6, ?7, ?5, 'owner', o.id, ?2, ?3
           FROM owners o WHERE o.org_id = ?4 AND o.kind = 'org'`,
        )
          .bind(audit.id, audit.detail, audit.at, audit.org_id, audit.action ?? "decision.run", audit.actor_person_id ?? null, audit.actor_device_id ?? null)
          .run();
      } catch {
        console.log(JSON.stringify({ event: "org_store", code: "audit_failed" }));
        kv.put(STORE_AUDIT_RETRY_KEY, nowMs + STORE_AUDIT_RETRY_MS);
        return;
      }
      kv.delete(key);
    }
    kv.delete(STORE_AUDIT_RETRY_KEY);
  }

  // ---------------------------------------------------------- export (#1436)

  /** How many events, or rollup rows, an export from `from` through `to` would hold, for the Worker's limits. */
  async exportCount(
    orgId: string,
    query: { from: string; to: string; kinds: string[] | null; of: "events" | "rollups" },
  ): Promise<number | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    if (query.of === "rollups") {
      return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rollup_daily WHERE day >= ? AND day <= ?", query.from, query.to).one().n;
    }
    const kinds = query.kinds === null ? null : JSON.stringify(query.kinds);
    return sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM events WHERE at >= ? AND at <= ? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))",
        `${query.from}T00:00:00.000Z`,
        `${query.to}T23:59:59.999Z`,
        kinds,
        kinds,
      )
      .one().n;
  }

  /**
   * One page of events recorded from `from` through `to` (days, inclusive),
   * oldest first, after `after`. An event of a kind in `textKinds` carries its
   * text, a long body opened from R2 a few at a time; a page stops early once
   * its text passes `EXPORT_LIMITS.pageTextBytes`. The Worker decides who may
   * ask and which kinds the policy shows.
   */
  async exportEvents(
    orgId: string,
    query: { from: string; to: string; kinds: string[] | null; textKinds: string[] },
    after: EventCursor | null,
  ): Promise<{ events: ExportedEvent[]; next: EventCursor | null } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const kinds = query.kinds === null ? null : JSON.stringify(query.kinds);
    const withText = query.textKinds.length > 0;
    const limit = withText ? EXPORT_LIMITS.textPage : EXPORT_LIMITS.eventPage;
    type Row = Omit<ExportedEvent, "team_ids" | "tokens" | "cost" | "quota" | "tool" | "approval" | "pr" | "failure" | "rules" | "text" | "text_unavailable"> &
      Record<"team_ids", string> &
      Record<"tokens" | "cost" | "quota" | "tool" | "approval" | "pr" | "failure" | "rules" | "text_inline" | "text_ref", string | null>;
    const rows = this.ctx.storage.sql
      .exec<Row>(
        `SELECT event_id, kind, at, person_id, device_id, team_ids, session_id, turn_id, origin, harness, harness_version,
           model, serving_model, billing_mode, repo, tokens, cost, quota, tool, approval, pr, failure, rules, level,
           text_inline, text_ref
         FROM events
         WHERE at >= ? AND at <= ? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))
           AND (? IS NULL OR (at, event_id) > (?, ?))
         ORDER BY at, event_id LIMIT ?`,
        `${query.from}T00:00:00.000Z`,
        `${query.to}T23:59:59.999Z`,
        kinds,
        kinds,
        after === null ? null : 1,
        after?.at ?? null,
        after?.event_id ?? null,
        limit,
      )
      .toArray();
    const encoder = new TextEncoder();
    const events: ExportedEvent[] = [];
    let bytes = 0;
    let full = false;
    for (let start = 0; start < rows.length && !full; start += EXPORT_READS_AT_ONCE) {
      const chunk = rows.slice(start, start + EXPORT_READS_AT_ONCE);
      const texts = await Promise.all(
        chunk.map((row) =>
          query.textKinds.includes(row.kind) && (row.text_inline !== null || row.text_ref !== null) ? this.textOf(orgId, row) : undefined,
        ),
      );
      for (const [at, { text_inline: _inline, text_ref: _ref, team_ids, tokens, cost, quota, tool, approval, pr, failure, rules, ...row }] of chunk.entries()) {
        const event: ExportedEvent = {
          ...row,
          team_ids: JSON.parse(team_ids) as string[],
          tokens: parsedColumn(tokens),
          cost: parsedColumn(cost),
          quota: parsedColumn(quota),
          tool: parsedColumn(tool),
          approval: parsedColumn(approval),
          pr: parsedColumn(pr),
          failure: parsedColumn(failure),
          rules: parsedColumn(rules),
        };
        const text = texts[at];
        if (text !== undefined) {
          event.text = text;
          if (text === null) event.text_unavailable = true;
          else bytes += encoder.encode(text).byteLength;
        }
        events.push(event);
        if (bytes >= EXPORT_LIMITS.pageTextBytes) {
          full = true;
          break;
        }
      }
    }
    const last = events.at(-1);
    return { events, next: (full || rows.length === limit) && last ? { at: last.at, event_id: last.event_id } : null };
  }

  /** One page of `rollup_daily` rows from `from` through `to`, by day then key, after the key `after`. */
  async exportRollups(
    orgId: string,
    query: { from: string; to: string },
    after: string[] | null,
  ): Promise<{ rows: (string | number | null)[][]; next: string[] | null } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const limit = EXPORT_LIMITS.rollupPage;
    const keys = ROLLUP_KEY_COLUMNS.join(", ");
    const rows = this.ctx.storage.sql
      .exec<Record<(typeof ROLLUP_EXPORT_COLUMNS)[number], string | number | null>>(
        `SELECT ${ROLLUP_EXPORT_COLUMNS.join(", ")} FROM rollup_daily
         WHERE day >= ? AND day <= ? AND (? IS NULL OR (${keys}) > (${ROLLUP_KEY_COLUMNS.map(() => "?").join(", ")}))
         ORDER BY ${keys} LIMIT ?`,
        query.from,
        query.to,
        after === null ? null : 1,
        ...ROLLUP_KEY_COLUMNS.map((_, at) => after?.[at] ?? null),
        limit,
      )
      .toArray()
      .map((row) => ROLLUP_EXPORT_COLUMNS.map((column) => row[column] ?? null));
    const last = rows.at(-1);
    return { rows, next: rows.length === limit && last ? last.slice(0, ROLLUP_KEY_COLUMNS.length).map(String) : null };
  }

  // --------------------------------------------- deletion and erase (#1436)

  /**
   * Delete one person's telemetry, a few batches now and the rest from the
   * alarm every few seconds, between ingests. `content` (their own call)
   * removes their events with their R2 bodies and search rows, and their
   * session summaries; the daily totals budgets and seats rest on stay under
   * their id. `all` (an org owner's) also removes their rows in every rollup,
   * with the team totals set to what the others left; seats and decisions
   * keep their amounts and history under one tombstone id, budgets on the
   * person are archived under it with their alert payloads cleared, the
   * person leaves every email channel and the last decisions run forgets
   * them. The audit row is queued with the last batch, so a deletion is never
   * done without one. A second call finds nothing.
   */
  async deletePersonTelemetry(
    orgId: string,
    personId: string,
    scope: DeletionScope,
    actor: Actor,
    bySelf: boolean,
    nowMs: number,
  ): Promise<PersonDeletion | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.serial(async () => {
      const kv = this.ctx.storage.kv;
      const key = `${PERSON_DELETE_PREFIX}${personId}`;
      const under = kv.get<PersonDeleteJob>(key);
      // An owner's full deletion is already draining: never hand a member its scope, counts or tombstone.
      if (under !== undefined && scope === "content" && under.scope === "all") {
        await this.sendStoreAudits(nowMs);
        await this.scheduleJobs(nowMs);
        return { events: 0, bodies: 0, rollup_rows: 0, tombstone: null, scope: "content", pending: true };
      }
      if (under === undefined || (scope === "all" && under.scope === "content")) {
        this.ctx.storage.transactionSync(() => {
          // Upgrading a pending self-delete audits what the person already removed under their own actor.
          if (under !== undefined) {
            kv.put(`${STORE_AUDIT_PREFIX}${under.audit_id}`, personDeletionAuditOf(orgId, under, nowMs));
          }
          const job: PersonDeleteJob = {
            person_id: personId,
            scope,
            by_self: bySelf,
            actor,
            audit_id: `aud_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`,
            tombstone: null,
            events: 0,
            bodies: 0,
            rollup_rows: 0,
            next_at: nowMs,
          };
          if (scope === "all") {
            const tombstoned = this.tombstonePerson(personId, nowMs);
            job.rollup_rows += tombstoned.rollup_rows;
            job.tombstone = tombstoned.tombstone;
          }
          kv.put(key, job);
        });
      }
      const deletion = await this.continuePersonDeletion(orgId, key, nowMs);
      await this.sendStoreAudits(nowMs);
      await this.scheduleJobs(nowMs);
      return deletion;
    });
  }

  /**
   * An owner's deletion's first step, in its caller's transaction: the
   * person's rows in every rollup, and their name on every record that stays
   * moved to a new tombstone id. Returns the rows removed and the tombstone,
   * null when no record named them.
   */
  private tombstonePerson(personId: string, nowMs: number): { rollup_rows: number; tombstone: string | null } {
    const sql = this.ctx.storage.sql;
    const kv = this.ctx.storage.kv;
    const tombstone = `deleted_${toHex(crypto.getRandomValues(new Uint8Array(8)))}`;
    const at = iso(nowMs);
    forgetFindingAlerts(sql, personId);
    const removed = deletePersonRows(sql, personId);
    // Playbook cards were counted from them too (#1440): computed afresh when next read.
    sql.exec("DELETE FROM playbook_results");
    this.playbookFigures.clear();
    let renamed = sql.exec("UPDATE seats SET person_id = ?, updated_at = ? WHERE person_id = ?", tombstone, at, personId).rowsWritten;
    renamed += sql.exec("UPDATE decisions SET person_id = ?, updated_at = ? WHERE person_id = ?", tombstone, at, personId).rowsWritten;
    renamed += sql.exec("UPDATE playbooks SET author_person_id = ?, updated_at = ? WHERE author_person_id = ?", tombstone, at, personId).rowsWritten;
    renamed += sql.exec("UPDATE playbooks SET decided_by = ? WHERE decided_by = ?", tombstone, personId).rowsWritten;
    sql.exec(CONTEXTS_OF_PERSON, personId);
    const theirs = JSON.stringify(
      sql
        .exec<{ budget_id: string }>("SELECT budget_id FROM budgets WHERE target_kind = 'person' AND target_id = ?", personId)
        .toArray()
        .map((row) => row.budget_id),
    );
    renamed += sql.exec(
      "UPDATE budgets SET target_id = ?, archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE budget_id IN (SELECT value FROM json_each(?))",
      tombstone,
      at,
      at,
      theirs,
    ).rowsWritten;
    sql.exec(
      `UPDATE budget_deliveries SET payload = '{}', status = CASE WHEN status = 'pending' THEN 'dropped' ELSE status END
       WHERE budget_id IN (SELECT value FROM json_each(?))`,
      theirs,
    );
    for (const row of sql.exec<{ budget_id: string; channels: string }>("SELECT budget_id, channels FROM budgets").toArray()) {
      const channels = JSON.parse(row.channels) as StoredChannel[];
      if (!channels.some((channel) => channel.kind === "email" && channel.people.includes(personId))) continue;
      const kept: StoredChannel[] = [];
      const removedIds: string[] = [];
      for (const channel of channels) {
        if (channel.kind !== "email") {
          kept.push(channel);
          continue;
        }
        const people = channel.people.filter((id) => id !== personId);
        if (people.length > 0) kept.push({ ...channel, people });
        else removedIds.push(channel.channel_id);
      }
      sql.exec("UPDATE budgets SET channels = ?, updated_at = ? WHERE budget_id = ?", JSON.stringify(kept), at, row.budget_id);
      if (removedIds.length > 0) {
        const dropped = JSON.stringify(removedIds);
        sql.exec(
          "UPDATE budget_deliveries SET status = 'dropped' WHERE budget_id = ? AND status = 'pending' AND channel_id IN (SELECT value FROM json_each(?))",
          row.budget_id,
          dropped,
        );
        sql.exec(
          `UPDATE budgets SET last_failure_at = NULL, last_failure_channel = NULL, last_failure_error = NULL
           WHERE budget_id = ? AND last_failure_channel IN (SELECT value FROM json_each(?))`,
          row.budget_id,
          dropped,
        );
      }
    }
    renamed += this.forgetInsightPerson(personId, tombstone);
    renamed += sql.exec("UPDATE findings SET acknowledged_by = ? WHERE acknowledged_by = ?", tombstone, personId).rowsWritten;
    const lastRun = kv.get<RunReport>(DECISIONS_LAST_RUN_KEY);
    if (lastRun && [...lastRun.proposed, ...lastRun.skipped].some((item) => item.person_id === personId)) {
      renamed += 1;
      kv.put(DECISIONS_LAST_RUN_KEY, {
        ...lastRun,
        proposed: lastRun.proposed.map((item) => (item.person_id === personId ? { ...item, person_id: tombstone } : item)),
        skipped: lastRun.skipped.map((item) => (item.person_id === personId ? { ...item, person_id: tombstone } : item)),
      } satisfies RunReport);
    }
    return { rollup_rows: removed, tombstone: renamed > 0 ? tombstone : null };
  }

  /**
   * Up to `PERSON_DELETE.batchesPerCall` batches of a deletion under way. Its
   * bodies go before their rows, so a refused R2 delete leaves the rows for
   * the retry. The last batch removes the rows an ingest wrote since, queues
   * the audit row and ends the job, in one transaction. Run in `serial`.
   */
  private async continuePersonDeletion(orgId: string, key: string, nowMs: number): Promise<PersonDeletion> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    let job = kv.get<PersonDeleteJob>(key);
    if (job === undefined) throw new Error("no deletion under way");
    const answer = (of: PersonDeleteJob, pending: boolean): PersonDeletion => ({
      events: of.events,
      bodies: of.bodies,
      rollup_rows: of.rollup_rows,
      tombstone: of.tombstone,
      scope: of.scope,
      pending,
    });
    const mapped = kv.get<number>(FTS_IDS_DONE) !== undefined;
    for (let batch = 0; batch < PERSON_DELETE.batchesPerCall; batch += 1) {
      const rows = sql
        .exec<{ event_id: string; text_ref: string | null }>("SELECT event_id, text_ref FROM events WHERE person_id = ? LIMIT ?", job.person_id, RETENTION.batch)
        .toArray();
      const refs = rows.flatMap((row) => (row.text_ref === null ? [] : [row.text_ref]));
      if (refs.length > 0) {
        try {
          await this.env.TELEMETRY_CONTENT.delete(refs);
        } catch {
          console.log(JSON.stringify({ event: "person_delete", code: "bodies_failed" }));
          const held: PersonDeleteJob = { ...job, next_at: nowMs + RETENTION_RETRY_MS };
          kv.put(key, held);
          return answer(held, true);
        }
      }
      const before: PersonDeleteJob = job;
      const last = rows.length < RETENTION.batch;
      job = this.ctx.storage.transactionSync((): PersonDeleteJob => {
        const next: PersonDeleteJob = {
          ...before,
          events: before.events + deleteEvents(sql, rows.map((row) => row.event_id), mapped),
          bodies: before.bodies + refs.length,
          next_at: nowMs + PERSON_DELETE.againMs,
        };
        if (!last) {
          kv.put(key, next);
          return next;
        }
        forgetFindingAlerts(sql, next.person_id);
        if (next.scope === "all") next.rollup_rows += deletePersonRows(sql, next.person_id);
        else for (const table of CONTENT_TABLES) next.rollup_rows += sql.exec(`DELETE FROM ${table} WHERE person_id = ?`, next.person_id).rowsWritten;
        // Playbook cards were counted from their sessions too (#1440), and
        // a context may quote them (#1595 review).
        sql.exec("DELETE FROM playbook_results");
        sql.exec(CONTEXTS_OF_PERSON, next.person_id);
        this.playbookFigures.clear();
        kv.put(`${STORE_AUDIT_PREFIX}${next.audit_id}`, personDeletionAuditOf(orgId, next, nowMs));
        kv.delete(key);
        return next;
      });
      if (last) return answer(job, false);
    }
    return answer(job, true);
  }

  /** Deletions the alarm goes on with: every one whose time has come. Run in `serial`. */
  private async runPersonDeletions(orgId: string, nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    // Read whole first: a finished job deletes its own key.
    for (const [key, job] of Array.from(kv.list<PersonDeleteJob>({ prefix: PERSON_DELETE_PREFIX }))) {
      if (job.next_at > nowMs) continue;
      try {
        await this.continuePersonDeletion(orgId, key, nowMs);
      } catch {
        console.log(JSON.stringify({ event: "person_delete", code: "run_failed" }));
        const current = kv.get<PersonDeleteJob>(key);
        if (current !== undefined) kv.put(key, { ...current, next_at: nowMs + RETENTION_RETRY_MS });
      }
    }
  }

  /**
   * Erase all of the organization's telemetry: its content key first, so every
   * body sealed under it is unreadable wherever a copy is, then every
   * telemetry table and the last decisions run, then its R2 bodies, a few
   * pages now and the rest from the alarm. Seats, budgets, decisions, their
   * settings and the secrets key stay. The next long text makes a new key.
   * The audit row is queued in the same step as the erase.
   */
  async eraseTelemetry(orgId: string, actor: Actor, nowMs: number): Promise<{ events: number; bodies: number } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.serial(() => this.eraseNow(orgId, { actor }, nowMs));
  }

  /** The erase, for its route and for the retention run of a deleted organization. Run in `serial`. */
  private async eraseNow(orgId: string, cause: EraseCause, nowMs: number): Promise<{ events: number; bodies: number }> {
    const sql = this.ctx.storage.sql;
    const kv = this.ctx.storage.kv;
    this.playbookFigures.clear();
    const events = this.ctx.storage.transactionSync(() => {
      kv.delete(DATA_KEY);
      const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n;
      for (const table of TELEMETRY_TABLES) sql.exec(`DELETE FROM ${table}`);
      // Reports are read from telemetry: they go with it (#1437).
      for (const table of INSIGHT_TABLES) sql.exec(`DELETE FROM ${table}`);
      // So are playbook cards (#1440); a card is computed afresh when next read.
      sql.exec("DELETE FROM playbook_results");
      for (const table of PLAYBOOK_TELEMETRY_TABLES) sql.exec(`DELETE FROM ${table}`);
      const running = kv.get<RetentionRun>(RETENTION_RUN_KEY);
      if (running && running.events > 0) {
        kv.put(`${STORE_AUDIT_PREFIX}retention_${running.due}`, retentionAuditOf(orgId, running, nowMs));
      }
      kv.delete(RETENTION_RUN_KEY);
      kv.delete(RETENTION_NEXT_KEY);
      kv.delete(DECISIONS_LAST_RUN_KEY);
      kv.delete(FINDINGS_NEXT_KEY);
      kv.delete(FINDINGS_LAST_RUN_KEY);
      kv.delete(PROMPTS_BACKFILL_AFTER);
      kv.put(PROMPTS_INDEXED, 1);
      kv.delete(FTS_IDS_AFTER);
      kv.put(FTS_IDS_DONE, 1);
      // A deletion under way is done: nothing of the person is left.
      for (const [key, job] of Array.from(kv.list<PersonDeleteJob>({ prefix: PERSON_DELETE_PREFIX }))) {
        kv.put(`${STORE_AUDIT_PREFIX}${job.audit_id}`, personDeletionAuditOf(orgId, job, nowMs));
        kv.delete(key);
      }
      kv.put(CONTENT_SWEEP_KEY, { next_at: nowMs } satisfies ContentSweep);
      const id = `aud_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
      kv.put(`${STORE_AUDIT_PREFIX}${id}`, {
        id,
        org_id: orgId,
        action: "telemetry.erased",
        detail: JSON.stringify("actor" in cause ? { events: count } : { events: count, organization_deleted: true }),
        at: iso(nowMs),
        ...("actor" in cause ? { actor_person_id: cause.actor.personId, actor_device_id: cause.actor.deviceId } : {}),
      } satisfies StoreAudit);
      return count;
    });
    this.dataKey = null;
    const bodies = await this.sweepContent(orgId, nowMs);
    await this.sendStoreAudits(nowMs);
    await this.scheduleJobs(nowMs);
    return { events, bodies };
  }

  /**
   * Delete up to a few list pages of the organization's R2 bodies that no live
   * event refers to, going on after the last key swept; the rest wait for the
   * alarm. Run in `serial`. An ingest writes a body before its row, so a key
   * still in `bodies` is left for a later sweep. Returns the objects deleted.
   */
  private async sweepContent(orgId: string, nowMs: number): Promise<number> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    let deleted = 0;
    for (let page = 0; page < SWEEP_PAGES; page += 1) {
      const sweep = kv.get<ContentSweep>(CONTENT_SWEEP_KEY);
      if (sweep === undefined) return deleted;
      try {
        const listed = await this.env.TELEMETRY_CONTENT.list({
          prefix: `org/${orgId}/`,
          limit: 1000,
          ...(sweep.after === undefined ? {} : { startAfter: sweep.after }),
        });
        const keys = listed.objects.map((object) => object.key);
        const live = new Set(
          sql
            .exec<{ text_ref: string }>("SELECT text_ref FROM events WHERE text_ref IN (SELECT value FROM json_each(?))", JSON.stringify(keys))
            .toArray()
            .map((row) => row.text_ref),
        );
        // A body still being written belongs to a batch whose row is not in yet.
        const gone = keys.filter((key) => !live.has(key) && !this.bodies.has(key));
        if (gone.length > 0) await this.env.TELEMETRY_CONTENT.delete(gone);
        deleted += gone.length;
        const lastKey = keys.at(-1);
        if (listed.truncated && lastKey !== undefined) kv.put(CONTENT_SWEEP_KEY, { after: lastKey, next_at: nowMs + RETENTION_AGAIN_MS } satisfies ContentSweep);
        else kv.delete(CONTENT_SWEEP_KEY);
      } catch {
        console.log(JSON.stringify({ event: "erase", code: "bodies_failed" }));
        kv.put(CONTENT_SWEEP_KEY, { ...sweep, next_at: nowMs + RETENTION_RETRY_MS } satisfies ContentSweep);
        return deleted;
      }
    }
    return deleted;
  }

  /**
   * Map up to `FTS_IDS.steps` pages of search rows written before
   * `events_fts_ids` to their events, so a deletion finds them by id. Marks
   * the store done when none is left; a store made since is done at once.
   */
  private mapFtsRows(): void {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    if (kv.get<number>(FTS_IDS_DONE) !== undefined) return;
    for (let step = 0; step < FTS_IDS.steps; step += 1) {
      this.ctx.storage.transactionSync(() => {
        const after = kv.get<number>(FTS_IDS_AFTER) ?? 0;
        const rows = sql
          .exec<{ rowid: number; event_id: string }>("SELECT rowid, event_id FROM events_fts WHERE rowid > ? ORDER BY rowid LIMIT ?", after, FTS_IDS.perStep)
          .toArray();
        for (const row of rows) sql.exec("INSERT OR IGNORE INTO events_fts_ids (event_id, fts_rowid) VALUES (?, ?)", row.event_id, row.rowid);
        const last = rows.at(-1);
        if (rows.length < FTS_IDS.perStep || last === undefined) {
          kv.put(FTS_IDS_DONE, 1);
          kv.delete(FTS_IDS_AFTER);
        } else kv.put(FTS_IDS_AFTER, last.rowid);
      });
      if (kv.get<number>(FTS_IDS_DONE) !== undefined) return;
    }
  }

  // ------------------------------------------------------ retention (#1436)

  /**
   * The organization's retention window from D1; `deleted` when the
   * organization is; null when it cannot be read or has no row.
   */
  private async retentionDays(orgId: string): Promise<number | "deleted" | null> {
    try {
      const row = await this.env.DB.prepare("SELECT policy, deleted_at FROM organizations WHERE id = ?1")
        .bind(orgId)
        .first<{ policy: string; deleted_at: string | null }>();
      if (!row) return null;
      return row.deleted_at === null ? publicPolicy(parsePolicy(row.policy)).telemetry_retention_days : "deleted";
    } catch {
      return null;
    }
  }

  /** Whether the store holds any telemetry rows or content key that retention or org-deletion erase covers. */
  private hasTelemetryData(): boolean {
    if (this.ctx.storage.kv.get<WrappedKey>(DATA_KEY) !== undefined) return true;
    const sql = this.ctx.storage.sql;
    for (const table of [
      "events",
      "rollup_daily",
      "rollup_account_daily",
      "rollup_quota_daily",
      "rollup_tool_daily",
      "sessions",
      "quota_latest",
      "quota_account_latest",
    ] as const) {
      if (sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0) return true;
    }
    return false;
  }

  /**
   * A store holding telemetry and no retention run sets one, at the next 03:00
   * UTC: a store from before #1436 when it starts or the hourly cron wakes
   * it, a new one with its first events.
   */
  private async ensureRetention(nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (kv.get<number>(RETENTION_NEXT_KEY) !== undefined) return;
    if (!this.hasTelemetryData()) return;
    kv.put(RETENTION_NEXT_KEY, nextRetentionAt(nowMs));
    await this.scheduleJobs(nowMs);
  }

  /**
   * The hourly cron's call: a store that holds an organization sets the jobs
   * it is missing and its alarm. A store never used writes nothing.
   */
  async wake(orgId: string, nowMs: number): Promise<void | OtherOrganization> {
    const owner = this.ctx.storage.kv.get<string>(ORG_KEY);
    if (owner === undefined) return;
    if (owner !== orgId) return otherOrganization;
    this.mapFtsRows();
    await this.ensureNightly(nowMs);
    await this.ensureRetention(nowMs);
    await this.ensureFindings(nowMs);
    await this.scheduleJobs(nowMs);
  }

  /**
   * The daily retention run when it is due, for `alarm()` and for tests with a
   * fake clock, between ingests. It deletes events older than the
   * organization's window in batches, with their R2 bodies and their search
   * rows; rollups, session summaries, seats, budgets and decisions stay. A
   * body is deleted before its row, so a failed R2 delete leaves the row for
   * the retry. A run with more left goes on within a minute; a finished one
   * queues its audit row, in the same step as its last batch, and sets the
   * next 03:00. A deleted organization's run erases its telemetry. Until
   * `TELEMETRY_RETENTION` is `on`, a due run deletes nothing and waits a day.
   */
  async runRetention(orgId: string, nowMs: number): Promise<{ events: number; bodies: number; done: boolean } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.serial(() => this.retentionNow(orgId, nowMs));
  }

  private async retentionNow(orgId: string, nowMs: number): Promise<{ events: number; bodies: number; done: boolean }> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    const due = kv.get<number>(RETENTION_NEXT_KEY);
    if (due === undefined || due > nowMs) return { events: 0, bodies: 0, done: true };
    if (this.env.TELEMETRY_RETENTION !== "on") {
      this.ctx.storage.transactionSync(() => {
        const running = kv.get<RetentionRun>(RETENTION_RUN_KEY);
        if (running && running.events > 0) {
          kv.put(`${STORE_AUDIT_PREFIX}retention_${running.due}`, retentionAuditOf(orgId, running, nowMs));
        }
        kv.delete(RETENTION_RUN_KEY);
        kv.put(RETENTION_NEXT_KEY, nextRetentionAt(nowMs));
      });
      await this.scheduleJobs(nowMs);
      return { events: 0, bodies: 0, done: true };
    }
    let begun = kv.get<RetentionRun>(RETENTION_RUN_KEY);
    const days = await this.retentionDays(orgId);
    if (days === "deleted") {
      const erased = await this.eraseNow(orgId, { organization_deleted: true }, nowMs);
      return { ...erased, done: true };
    }
    if (days === null) {
      console.log(JSON.stringify({ event: "retention", code: "policy_unavailable" }));
      kv.put(RETENTION_NEXT_KEY, begun ? nowMs + RETENTION_RETRY_MS : nextRetentionAt(nowMs));
      await this.scheduleJobs(nowMs);
      return { events: 0, bodies: 0, done: begun === undefined };
    }
    if (begun === undefined) {
      begun = { due, retention_days: days, cutoff: retentionCutoff(nowMs, days), events: 0, bodies: 0 };
      kv.put(RETENTION_RUN_KEY, begun);
    } else if (days !== begun.retention_days) {
      begun = { ...begun, retention_days: days, cutoff: retentionCutoff(begun.due, days) };
      kv.put(RETENTION_RUN_KEY, begun);
    }
    const first: RetentionRun = begun;
    const mapped = kv.get<number>(FTS_IDS_DONE) !== undefined;
    let run: RetentionRun = first;
    let done = false;
    for (let batch = 0; batch < RETENTION.batchesPerRun && !done; batch += 1) {
      const rows: { event_id: string; text_ref: string | null }[] = sql
        .exec<{ event_id: string; text_ref: string | null }>("SELECT event_id, text_ref FROM events WHERE at < ? ORDER BY at LIMIT ?", run.cutoff, RETENTION.batch)
        .toArray();
      const refs = rows.flatMap((row) => (row.text_ref === null ? [] : [row.text_ref]));
      if (refs.length > 0) {
        try {
          await this.env.TELEMETRY_CONTENT.delete(refs);
        } catch {
          console.log(JSON.stringify({ event: "retention", code: "bodies_failed" }));
          kv.put(RETENTION_NEXT_KEY, nowMs + RETENTION_RETRY_MS);
          await this.scheduleJobs(nowMs);
          return { events: run.events - first.events, bodies: run.bodies - first.bodies, done: false };
        }
      }
      const before: RetentionRun = run;
      const last = rows.length < RETENTION.batch;
      run = this.ctx.storage.transactionSync((): RetentionRun => {
        const next: RetentionRun = {
          ...before,
          events: before.events + deleteEvents(sql, rows.map((row) => row.event_id), mapped),
          bodies: before.bodies + refs.length,
        };
        if (last) {
          if (next.events > 0) kv.put(`${STORE_AUDIT_PREFIX}retention_${next.due}`, retentionAuditOf(orgId, next, nowMs));
          kv.delete(RETENTION_RUN_KEY);
          kv.put(RETENTION_NEXT_KEY, nextRetentionAt(nowMs));
        } else {
          kv.put(RETENTION_RUN_KEY, next);
          kv.put(RETENTION_NEXT_KEY, nowMs + RETENTION_AGAIN_MS);
        }
        return next;
      });
      done = last;
    }
    await this.scheduleJobs(nowMs);
    return { events: run.events - first.events, bodies: run.bodies - first.bodies, done };
  }

  /** The rules over every open seat; `dryRun` writes nothing. An applied run is kept as the last run. */
  async runDecisions(orgId: string, nowMs: number, dryRun: boolean): Promise<RunReport | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const report = this.applyRun(nowMs, dryRun);
    if (!dryRun) await this.scheduleNightly(nowMs, false);
    return report;
  }

  private applyRun(nowMs: number, dryRun: boolean): RunReport {
    const sql = this.ctx.storage.sql;
    const today = dayOfMs(nowMs);
    const at = iso(nowMs);
    const settings = this.decisionSettingsNow();
    const seats = sql.exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE ended_on IS NULL ORDER BY person_id, harness`).toArray();
    const seen = this.lastSeenMap(seats);
    const harnessLast = harnessLastDays(sql);
    const skipped: SkippedSeat[] = [];
    const skippedCounts: Record<SkipReason, number> = { not_seen: 0, stalled: 0, cooldown: 0 };
    const proposals: Omit<ProposedItem, "action">[] = [];
    const evidence = new Map<string, Record<string, unknown>>();
    for (const seat of seats) {
      const key = `${seat.person_id}\u0000${seat.harness}`;
      const facts = factsFor(sql, seat, today, seen.has(key), harnessLast.get(seat.harness) ?? null);
      const verdict = judgeSeat(seat, facts, settings, today);
      if (verdict === null) continue;
      if ("skip" in verdict) {
        skippedCounts[verdict.skip] += 1;
        if (skipped.length < SKIPPED_LISTED) skipped.push({ seat_id: seat.seat_id, person_id: seat.person_id, harness: seat.harness, reason: verdict.skip });
        continue;
      }
      proposals.push({
        kind: verdict.kind,
        seat_id: seat.seat_id,
        person_id: seat.person_id,
        harness: seat.harness,
        plan: verdict.plan,
        monthly_microusd: verdict.plan ? latestPrice(sql, seat.harness, verdict.plan) : null,
        reason_text: verdict.reason_text,
      });
      evidence.set(`${verdict.kind}\u0000${seat.seat_id}`, verdict.evidence);
    }
    const orgBudget = sql
      .exec<{ month_microusd: number }>("SELECT month_microusd FROM budgets WHERE target_kind = 'org' AND archived_at IS NULL LIMIT 1")
      .toArray()[0];
    const seatsMonthly = seats.reduce((sum, seat) => sum + seat.monthly_microusd, 0);
    const warning = budgetWarningOf(seatsMonthly, orgBudget?.month_microusd ?? null, settings);
    if (warning) {
      proposals.push({ kind: "budget_warning", seat_id: null, person_id: null, harness: null, plan: null, monthly_microusd: null, reason_text: warning.reason_text });
      evidence.set("budget_warning\u0000", warning.evidence);
    }
    const open = sql
      .exec<DecisionRow>(`SELECT ${DECISION_COLUMNS} FROM decisions WHERE source = 'rule' AND status IN ('pending', 'held')`)
      .toArray();
    const openByKey = new Map(open.map((row) => [`${row.kind}\u0000${row.seat_id ?? ""}`, row]));
    const proposed: ProposedItem[] = proposals.map((item) => ({ ...item, action: openByKey.has(`${item.kind}\u0000${item.seat_id ?? ""}`) ? "update" : "create" }));
    const kept = new Set(proposals.map((item) => `${item.kind}\u0000${item.seat_id ?? ""}`));
    const expiring = open.filter((row) => row.status === "pending" && !kept.has(`${row.kind}\u0000${row.seat_id ?? ""}`));
    const report: RunReport = {
      at,
      today,
      dry_run: dryRun,
      seats: seats.length,
      proposed,
      created: proposed.filter((item) => item.action === "create").length,
      updated: proposed.filter((item) => item.action === "update").length,
      expired: expiring.length,
      skipped_counts: skippedCounts,
      skipped,
    };
    if (dryRun) return report;
    this.ctx.storage.transactionSync(() => {
      for (const item of proposed) {
        const key = `${item.kind}\u0000${item.seat_id ?? ""}`;
        const facts = JSON.stringify(evidence.get(key) ?? {});
        const existing = openByKey.get(key);
        if (existing) {
          sql.exec(
            "UPDATE decisions SET evidence = ?, reason_text = ?, plan = ?, monthly_microusd = ?, updated_at = ? WHERE decision_id = ?",
            facts,
            item.reason_text,
            item.plan,
            item.monthly_microusd,
            at,
            existing.decision_id,
          );
          continue;
        }
        sql.exec(
          `INSERT INTO decisions (${DECISION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'rule', ?, NULL, ?, ?, ?, NULL, NULL, NULL)`,
          newDecisionId(),
          item.seat_id,
          item.person_id,
          item.harness,
          item.kind,
          facts,
          item.reason_text,
          item.plan,
          item.monthly_microusd,
          at,
          at,
        );
      }
      for (const row of expiring) sql.exec("UPDATE decisions SET status = 'expired', updated_at = ? WHERE decision_id = ?", at, row.decision_id);
    });
    this.ctx.storage.kv.put(DECISIONS_LAST_RUN_KEY, report);
    return report;
  }

  private viewOf(row: DecisionRow): DecisionView {
    return { ...recordOfDecision(row), seat: row.seat_id ? this.storedSeat(row.seat_id) : null };
  }

  /** The open queue (pending and held, oldest first) or the latest 200 decided, with the last applied run. */
  async decisionList(orgId: string, status: "open" | "history"): Promise<{ decisions: DecisionView[]; last_run: RunReport | null } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const rows = this.ctx.storage.sql
      .exec<DecisionRow>(
        status === "open"
          ? `SELECT ${DECISION_COLUMNS} FROM decisions WHERE status IN ('pending', 'held') ORDER BY created_at ASC, decision_id ASC`
          : `SELECT ${DECISION_COLUMNS} FROM decisions WHERE status NOT IN ('pending', 'held') ORDER BY updated_at DESC, decision_id DESC LIMIT 200`,
      )
      .toArray();
    return { decisions: rows.map((row) => this.viewOf(row)), last_run: this.ctx.storage.kv.get<RunReport>(DECISIONS_LAST_RUN_KEY) ?? null };
  }

  async decision(orgId: string, decisionId: string): Promise<DecisionView | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = decisionRow(this.ctx.storage.sql, decisionId);
    return row ? this.viewOf(row) : null;
  }

  /**
   * Approve an open decision and write what it asks for, in one transaction:
   * a failure anywhere leaves the ledger and the decision as they were.
   */
  async approveDecision(
    orgId: string,
    decisionId: string,
    approval: DecisionApproval,
    decidedBy: string,
    comment: string | null,
    nowMs: number,
  ): Promise<{ decision: DecisionView; ended: Seat | null; seat: Seat | null } | DecisionRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const result = this.ctx.storage.transactionSync((): { ended: Seat | null; seat: Seat | null } | DecisionRefusal => {
      const row = decisionRow(sql, decisionId);
      if (!row) return "not_found";
      if (row.status !== "pending" && row.status !== "held") return "decision_closed";
      if (approval.kind !== approvalKindOf(row.kind)) throw new Error(`a ${row.kind} decision is not approved by ${approval.kind}`);
      if (approval.kind === "open" && (approval.seat.person_id !== row.person_id || approval.seat.harness !== row.harness)) {
        throw new Error("a new seat must be for the person and harness requested");
      }
      let ended: Seat | null = null;
      let opened: Seat | null = null;
      if (approval.kind === "change" || approval.kind === "end") {
        const seat = row.seat_id ? this.storedSeat(row.seat_id) : null;
        if (!seat || seat.ended_on !== null) return "seat_ended";
        if (approval.on < seat.started_on) return "before_start";
        sql.exec("UPDATE seats SET ended_on = ?, updated_at = ? WHERE seat_id = ?", approval.on, at, seat.seat_id);
        ended = { ...seat, ended_on: approval.on, updated_at: at };
        if (approval.kind === "change") {
          opened = this.insertSeat({ person_id: seat.person_id, harness: seat.harness, started_on: approval.on, ...approval.change }, at);
        }
      } else if (approval.kind === "open") {
        if (this.openSeatKeys().has(`${approval.seat.person_id}\u0000${approval.seat.harness}`)) return "seat_open";
        opened = this.insertSeat(approval.seat, at);
      }
      sql.exec(
        // A new seat's decision names the seat it opened, so History shows it.
        `UPDATE decisions SET status = 'approved', decided_by = ?, decided_at = ?, comment = ?, updated_at = ?,
           plan = COALESCE(?, plan), plan_label = COALESCE(?, plan_label), monthly_microusd = COALESCE(?, monthly_microusd),
           seat_id = COALESCE(seat_id, ?)
         WHERE decision_id = ?`,
        decidedBy,
        at,
        comment,
        at,
        opened?.plan ?? null,
        opened?.plan_label ?? null,
        opened?.monthly_microusd ?? null,
        opened?.seat_id ?? null,
        decisionId,
      );
      return { ended, seat: opened };
    });
    if (typeof result === "string") return result;
    if (result.seat) await this.scheduleNightly(nowMs, false);
    const row = decisionRow(sql, decisionId);
    if (!row) return "not_found";
    return { decision: this.viewOf(row), ...result };
  }

  /** Hold (`pending` only) or dismiss (`pending` or `held`) a decision. */
  async closeDecision(
    orgId: string,
    decisionId: string,
    to: "held" | "dismissed",
    decidedBy: string,
    comment: string | null,
    nowMs: number,
  ): Promise<DecisionView | DecisionRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const done = this.ctx.storage.transactionSync((): DecisionRefusal | null => {
      const row = decisionRow(sql, decisionId);
      if (!row) return "not_found";
      if (to === "held" ? row.status !== "pending" : row.status !== "pending" && row.status !== "held") return "decision_closed";
      if (to === "held") sql.exec("UPDATE decisions SET status = 'held', updated_at = ? WHERE decision_id = ?", at, decisionId);
      else {
        sql.exec(
          "UPDATE decisions SET status = 'dismissed', decided_by = ?, decided_at = ?, comment = ?, updated_at = ? WHERE decision_id = ?",
          decidedBy,
          at,
          comment,
          at,
          decisionId,
        );
      }
      return null;
    });
    if (done !== null) return done;
    const row = decisionRow(sql, decisionId);
    return row ? this.viewOf(row) : "not_found";
  }

  /**
   * A member's request: a new seat, a change of plan or a cancel of one of
   * their seats, with their reason. One open request per person and harness.
   */
  async requestDecision(
    orgId: string,
    input: { person_id: string; kind: RequestKind; harness: string | null; seat_id: string | null; plan: string | null; plan_label: string | null; reason: string },
    nowMs: number,
  ): Promise<DecisionView | DecisionRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const made = this.ctx.storage.transactionSync((): string | DecisionRefusal => {
      let harness = input.harness;
      let seatId: string | null = null;
      if (input.kind === "new_seat") {
        if (harness === null) return "not_found";
        if (this.openSeatKeys().has(`${input.person_id}\u0000${harness}`)) return "seat_open";
      } else {
        const seat = input.seat_id ? this.storedSeat(input.seat_id) : null;
        if (!seat || seat.person_id !== input.person_id || seat.ended_on !== null) return "not_found";
        harness = seat.harness;
        seatId = seat.seat_id;
      }
      const pending = sql
        .exec("SELECT 1 FROM decisions WHERE source = 'request' AND status IN ('pending', 'held') AND person_id = ? AND harness = ?", input.person_id, harness)
        .toArray();
      if (pending.length > 0) return "decision_pending";
      const decisionId = newDecisionId();
      sql.exec(
        `INSERT INTO decisions (${DECISION_COLUMNS}) VALUES (?, ?, ?, ?, ?, '{}', ?, 'pending', 'request', ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        decisionId,
        seatId,
        input.person_id,
        harness,
        input.kind,
        input.reason,
        input.kind === "cancel" ? null : input.plan,
        input.kind === "cancel" ? null : input.plan_label,
        input.kind === "cancel" || input.plan === null || input.plan === OTHER_PLAN ? null : latestPrice(sql, harness, input.plan),
        at,
        at,
      );
      return decisionId;
    });
    if (made === "not_found" || made === "seat_open" || made === "decision_pending") return made;
    const row = decisionRow(sql, made);
    return row ? this.viewOf(row) : "not_found";
  }

  /** A member takes back their own open request; anyone else's is not found. */
  async withdrawDecision(orgId: string, decisionId: string, personId: string, nowMs: number): Promise<DecisionView | DecisionRefusal | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const done = this.ctx.storage.transactionSync((): DecisionRefusal | null => {
      const row = decisionRow(sql, decisionId);
      if (!row || row.source !== "request" || row.person_id !== personId) return "not_found";
      if (row.status !== "pending" && row.status !== "held") return "decision_closed";
      sql.exec("UPDATE decisions SET status = 'withdrawn', updated_at = ? WHERE decision_id = ?", at, decisionId);
      return null;
    });
    if (done !== null) return done;
    const row = decisionRow(sql, decisionId);
    return row ? this.viewOf(row) : "not_found";
  }

  /** The latest monthly price on a plan, from the newest seat on it; null when no seat has one. */
  async planPrice(orgId: string, harness: string, plan: string): Promise<number | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return latestPrice(this.ctx.storage.sql, harness, plan);
  }

  /**
   * A member's open seats and their requests, newest first: every open one,
   * since an open request blocks another on its harness, and the 50 newest
   * closed ones.
   */
  async myDecisions(orgId: string, personId: string): Promise<{ seats: Seat[]; requests: DecisionView[] } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const seats = sql.exec<Seat>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE person_id = ? AND ended_on IS NULL ORDER BY harness`, personId).toArray();
    const requests = sql
      .exec<DecisionRow>(
        `SELECT ${DECISION_COLUMNS} FROM decisions WHERE decision_id IN (
           SELECT decision_id FROM decisions WHERE source = 'request' AND person_id = ?1 AND status IN ('pending', 'held')
           UNION ALL
           SELECT decision_id FROM (
             SELECT decision_id FROM decisions WHERE source = 'request' AND person_id = ?1 AND status NOT IN ('pending', 'held')
             ORDER BY created_at DESC, decision_id DESC LIMIT ${CLOSED_REQUESTS_LISTED}))
         ORDER BY created_at DESC, decision_id DESC`,
        personId,
      )
      .toArray();
    return { seats, requests: requests.map((row) => this.viewOf(row)) };
  }

  /**
   * A new candidate playbook (Team Dashboard 16). A second open one with the
   * same kind, target and text is a duplicate; a member has at most
   * `MAX_OPEN_PROPOSALS` open proposals. A hand-written one published at
   * once is created here, then published like any candidate.
   */
  async createPlaybook(
    orgId: string,
    playbookId: string,
    input: PlaybookInput,
    hash: string,
    nowMs: number,
  ): Promise<Playbook | { refusal: PlaybookRefusal; playbook_id?: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const refused = this.ctx.storage.transactionSync((): { refusal: PlaybookRefusal; playbook_id?: string } | null => {
      const duplicate = duplicateOf(sql, hash);
      if (duplicate !== null) return { refusal: "playbook_duplicate", playbook_id: duplicate };
      if (input.source === "member" && openProposalsOf(sql, input.author_person_id) >= MAX_OPEN_PROPOSALS) return { refusal: "too_many_proposals" };
      insertPlaybook(sql, playbookId, input, hash, at);
      return null;
    });
    if (refused !== null) return refused;
    const row = playbookRow(sql, playbookId);
    if (!row) throw new Error("a playbook just inserted is missing");
    return playbookOf(row);
  }

  /** Which of `ids` are sessions in this store, of `people` when given (`null` is everyone). */
  async knownSessions(orgId: string, ids: string[], people: string[] | null): Promise<string[] | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM sessions
         WHERE session_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR person_id IN (SELECT value FROM json_each(?2)))`,
        JSON.stringify(ids),
        people === null ? null : JSON.stringify(people),
      )
      .toArray()
      .map((row) => row.session_id);
  }

  // ------------------------------------------------- playbook drafts (#1440 P1, P2)

  /**
   * What a playbook context reads for one target since `fromDay`: counts,
   * tool failures, turn failure reasons, merged against closed pull requests
   * by repository, sample sessions, open findings about the target's people,
   * its live rules and its declined proposals. Structured fields only. A
   * team's people are those whose events named the team in the period.
   */
  async playbookRaw(
    orgId: string,
    input: {
      target_owner_id: string;
      target_kind: "team" | "org";
      from_day: string;
      detectors: FindingFilter["detectors"];
      finding_id: string | null;
      /** Whose activity it reads, by today's directory and the caller's scope; null is everyone. */
      people: string[] | null;
      /** The organization's level now: below Activity there are no tools, failures, pull requests or samples. */
      level: number;
    },
    nowMs: number,
  ): Promise<PlaybookRaw | { finding_not_found: true } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    // The figures are only reused for the same people at the same level.
    const key = [input.target_owner_id, input.from_day, input.level, input.people === null ? "*" : input.people.join(",")].join("\u0000");
    let cached = this.playbookFigures.get(key);
    if (!cached || nowMs - cached.at >= PLAYBOOK_FIGURES_TTL_MS || nowMs < cached.at) {
      cached = { at: nowMs, ...this.playbookTelemetry(input) };
      this.playbookFigures.delete(key);
      if (this.playbookFigures.size >= PLAYBOOK_FIGURES_MAX) this.playbookFigures.delete(this.playbookFigures.keys().next().value as string);
      this.playbookFigures.set(key, cached);
    }
    const people = cached.scope;

    const lastRun = this.ctx.storage.kv.get<string>(FINDINGS_LAST_RUN_KEY);
    const open = listFindings(sql, { people, detectors: input.detectors, openOnly: true }, lastRun).filter((item) => item.firing || item.finding_id === input.finding_id);
    if (input.finding_id !== null && !open.some((item) => item.finding_id === input.finding_id)) return { finding_not_found: true };
    const findings = open.map((item) => ({ finding_id: item.finding_id, severity: item.severity, title: digestText(item, null, nowMs).title, asked: item.finding_id === input.finding_id }));

    const live = sql
      .exec<{ playbook_id: string; title: string; text: string; rule_kind: PlaybookRow["rule_kind"]; path_globs: string }>(
        `SELECT playbook_id, title, text, rule_kind, path_globs FROM playbooks
         WHERE target_owner_id = ? AND kind = 'rule' AND status IN ('active', 'flagged') ORDER BY published_at, playbook_id LIMIT 20`,
        input.target_owner_id,
      )
      .toArray()
      .map((row) => ({ ...row, path_globs: JSON.parse(row.path_globs) as string[] }));
    const declined = sql
      .exec<{ title: string; comment: string | null }>(
        "SELECT title, comment FROM playbooks WHERE target_owner_id = ? AND status = 'dismissed' ORDER BY decided_at DESC, playbook_id LIMIT 10",
        input.target_owner_id,
      )
      .toArray();

    return { ...cached.telemetry, findings, live, declined };
  }

  /** The people in scope, and the sessions, tool failures, failed turns, outcomes and samples of a playbook context. */
  private playbookTelemetry(input: { from_day: string; people: string[] | null; level: number }): {
    scope: string[] | null;
    telemetry: PlaybookTelemetry;
  } {
    const sql = this.ctx.storage.sql;
    const from = input.from_day;
    const people = input.people;
    const who = people === null ? null : JSON.stringify(people);
    const among = "(?2 IS NULL OR person_id IN (SELECT value FROM json_each(?2)))";

    const activity = sql
      .exec<{ sessions: number; people: number }>(
        `SELECT COUNT(*) AS sessions, COUNT(DISTINCT person_id) AS people FROM sessions WHERE COALESCE(started_at, first_at) >= ?1 AND ${among}`,
        from,
        who,
      )
      .one();
    // Tools, failures, pull requests and the sessions behind them are Activity (#1595 review).
    if (input.level < 2) return { scope: people, telemetry: { sessions: activity.sessions, people: activity.people, tools: [], turn_failures: [], repos: [], samples: [] } };

    const failing = sql
      .exec<{ tool: string | null; harness: string | null; error_class: string | null; failures: number }>(
        `SELECT json_extract(tool, '$.name') AS tool, harness, json_extract(tool, '$.error_class') AS error_class, COUNT(*) AS failures
         FROM events WHERE kind = 'tool.completed' AND at >= ?1 AND ${among} AND json_extract(tool, '$.success') = 0
         GROUP BY 1, 2, 3 ORDER BY failures DESC, tool, harness, error_class LIMIT ?3`,
        from,
        who,
        8,
      )
      .toArray();
    const calls = new Map(
      sql
        .exec<{ tool: string | null; harness: string | null; calls: number }>(
          `SELECT json_extract(tool, '$.name') AS tool, harness, COUNT(*) AS calls FROM events
           WHERE kind = 'tool.completed' AND at >= ?1 AND ${among} AND json_extract(tool, '$.name') IN (SELECT value FROM json_each(?3))
           GROUP BY 1, 2`,
          from,
          who,
          JSON.stringify([...new Set(failing.map((row) => row.tool))]),
        )
        .toArray()
        .map((row) => [`${row.tool}\u0000${row.harness}`, row.calls]),
    );
    const tools = failing.map((row) => ({ ...row, calls: calls.get(`${row.tool}\u0000${row.harness}`) ?? row.failures }));

    const turnFailures = sql
      .exec<{ reason: string | null; count: number }>(
        `SELECT json_extract(failure, '$.reason') AS reason, COUNT(*) AS count FROM events
         WHERE kind = 'turn.failed' AND at >= ?1 AND ${among} GROUP BY 1 ORDER BY count DESC, reason`,
        from,
        who,
      )
      .toArray();

    const linked = `linked AS (
      SELECT person_id, session_id, MAX(json_extract(pr, '$.state') = 'merged') AS merged FROM events
      WHERE kind = 'pr.linked' AND at >= ?1 AND ${among} AND session_id IS NOT NULL AND json_extract(pr, '$.state') IN ('merged', 'closed')
      GROUP BY person_id, session_id)`;
    const outcomes = sql
      .exec<{ repo: string; merged: number; sessions: number; turns: number; tool_failures: number }>(
        `WITH ${linked}
         SELECT s.repo AS repo, l.merged AS merged, COUNT(*) AS sessions, AVG(s.turns) AS turns, AVG(s.tool_failures) AS tool_failures
         FROM linked l JOIN sessions s ON s.person_id = l.person_id AND s.session_id = l.session_id
         WHERE s.repo IS NOT NULL GROUP BY s.repo, l.merged`,
        from,
        who,
      )
      .toArray();
    const byRepo = new Map<string, PlaybookRaw["repos"][number]>();
    for (const row of outcomes) {
      const entry = byRepo.get(row.repo) ?? { repo: row.repo, merged: { sessions: 0, turns: 0, tool_failures: 0 }, closed: { sessions: 0, turns: 0, tool_failures: 0 } };
      entry[row.merged === 1 ? "merged" : "closed"] = { sessions: row.sessions, turns: row.turns, tool_failures: row.tool_failures };
      byRepo.set(row.repo, entry);
    }
    const repos = [...byRepo.values()]
      .filter((row) => row.merged.sessions > 0 && row.closed.sessions > 0)
      .toSorted((a, b) => b.merged.sessions + b.closed.sessions - (a.merged.sessions + a.closed.sessions) || a.repo.localeCompare(b.repo))
      .slice(0, 5);

    const samples: PlaybookRaw["samples"] = [];
    for (const row of tools.slice(0, 3)) {
      const found = sql
        .exec<{ session_id: string; harness: string | null; repo: string | null; turns: number; tool_failures: number }>(
          `SELECT e.session_id AS session_id, s.harness AS harness, s.repo AS repo, s.turns AS turns, s.tool_failures AS tool_failures
           FROM events e JOIN sessions s ON s.person_id = e.person_id AND s.session_id = e.session_id
           WHERE e.kind = 'tool.completed' AND e.at >= ?1 AND (?2 IS NULL OR e.person_id IN (SELECT value FROM json_each(?2)))
             AND json_extract(e.tool, '$.success') = 0 AND json_extract(e.tool, '$.name') IS ?3 AND e.harness IS ?4
           GROUP BY e.person_id, e.session_id ORDER BY COUNT(*) DESC, e.session_id LIMIT 1`,
          from,
          who,
          row.tool,
          row.harness,
        )
        .toArray()[0];
      if (found) samples.push({ ...found, outcome: null, why: "the most failures of a listed tool" });
    }
    if (repos.length > 0) {
      const picked = sql
        .exec<{ session_id: string; harness: string | null; repo: string; turns: number; tool_failures: number; merged: number }>(
          `WITH ${linked}, ranked AS (
             SELECT s.session_id, s.harness, s.repo, s.turns, s.tool_failures, l.merged,
               ROW_NUMBER() OVER (PARTITION BY s.repo, l.merged ORDER BY s.tool_failures DESC, s.turns DESC, s.session_id) AS rank
             FROM linked l JOIN sessions s ON s.person_id = l.person_id AND s.session_id = l.session_id
             WHERE s.repo IN (SELECT value FROM json_each(?3)))
           SELECT session_id, harness, repo, turns, tool_failures, merged FROM ranked WHERE rank = 1`,
          from,
          who,
          JSON.stringify(repos.map((row) => row.repo)),
        )
        .toArray();
      for (const repo of repos) {
        for (const merged of [0, 1]) {
          const row = picked.find((item) => item.repo === repo.repo && item.merged === merged);
          if (row) samples.push({ ...row, outcome: merged === 1 ? "merged" : "closed", why: "the most tool failures of its outcome in that repository" });
        }
      }
    }

    return { scope: people, telemetry: { sessions: activity.sessions, people: activity.people, tools, turn_failures: turnFailures, repos, samples } };
  }

  /** Keep a playbook context for its fetcher, for `ttlMs`. Expired contexts go first. */
  async savePlaybookContext(
    orgId: string,
    input: {
      target_owner_id: string;
      target_kind: "team" | "org";
      digest: string;
      labels: Record<string, ContextLabel>;
      untrusted: string[];
      created_by: string;
      level: number;
      people: string[] | null;
      tools: string[];
    },
    nowMs: number,
    ttlMs: number,
  ): Promise<{ context_id: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const contextId = `pctx_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM playbook_contexts WHERE expires_at <= ?", nowMs);
      sql.exec(
        `INSERT INTO playbook_contexts (context_id, target_owner_id, target_kind, digest, labels, untrusted, created_by, created_at, expires_at, level, scope, tools)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        contextId,
        input.target_owner_id,
        input.target_kind,
        input.digest,
        JSON.stringify(input.labels),
        JSON.stringify(input.untrusted),
        input.created_by,
        iso(nowMs),
        nowMs + ttlMs,
        input.level,
        input.people === null ? null : JSON.stringify(input.people),
        JSON.stringify(input.tools),
      );
    });
    await this.scheduleJobs(nowMs);
    return { context_id: contextId };
  }

  /** The target of a context `personId` fetched and may still draft from; null when there is none. */
  async playbookContextTarget(orgId: string, contextId: string, personId: string, nowMs: number): Promise<string | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    return (
      this.ctx.storage.sql
        .exec<{ target_owner_id: string }>(
          "SELECT target_owner_id FROM playbook_contexts WHERE context_id = ? AND created_by = ? AND expires_at > ?",
          contextId,
          personId,
          nowMs,
        )
        .toArray()[0]?.target_owner_id ?? null
    );
  }

  /**
   * An agent's draft: judged against the context its fetcher was given, then
   * kept as a candidate with a snapshot of what each cited label stood for
   * and the live rule it suggests replacing. The context is used up. Nothing
   * is stored when the judge refuses it.
   */
  async draftPlaybook(
    orgId: string,
    input: {
      context_id: string;
      person_id: string;
      harness: string;
      model: string;
      proposal: PlaybookProposal;
      hash: string;
      /** The caller's level and people now: a context built for more than that is not drafted from. */
      level: number;
      people: string[] | null;
    },
    nowMs: number,
  ): Promise<Playbook | { unsupported: ProposalVerdict } | { refusal: PlaybookRefusal; playbook_id?: string } | "context_not_found" | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const playbookId = `pbk_${crypto.randomUUID().replaceAll("-", "")}`;
    const outcome = this.ctx.storage.transactionSync((): { unsupported: ProposalVerdict } | { refusal: PlaybookRefusal; playbook_id?: string } | "context_not_found" | null => {
      const context = sql
        .exec<{
          target_owner_id: string;
          target_kind: "team" | "org";
          labels: string;
          untrusted: string;
          created_by: string;
          expires_at: number;
          level: number;
          scope: string | null;
          tools: string;
        }>(
          "SELECT target_owner_id, target_kind, labels, untrusted, created_by, expires_at, level, scope, tools FROM playbook_contexts WHERE context_id = ?",
          input.context_id,
        )
        .toArray()[0];
      if (!context || context.created_by !== input.person_id || context.expires_at <= nowMs) return "context_not_found";
      // A context built at a higher level, or over people the caller no longer sees, is not drafted from.
      if (context.level > input.level) return "context_not_found";
      if (input.people !== null) {
        if (context.scope === null) return "context_not_found";
        const now = new Set(input.people);
        if ((JSON.parse(context.scope) as string[]).some((person) => !now.has(person))) return "context_not_found";
      }
      const labels = JSON.parse(context.labels) as Record<string, ContextLabel>;
      const names = Object.keys(labels);
      const verdict = judgeProposal(input.proposal, {
        evidence: names.filter((name) => name.startsWith("E")),
        live: names.filter((name) => name.startsWith("L")),
        untrusted: JSON.parse(context.untrusted) as string[],
        tools: JSON.parse(context.tools) as string[],
      });
      if (!verdict.ok) return { unsupported: verdict };
      // What it cites must still be here: a deleted person's finding or session is not written back.
      const gone = input.proposal.evidence.some((name) => {
        const item = labels[name];
        if (item?.kind === "finding") return sql.exec("SELECT 1 FROM findings WHERE finding_id = ?", item.id).toArray().length === 0;
        if (item?.kind === "session") return sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", item.id).toArray().length === 0;
        return false;
      });
      if (gone) return "context_not_found";
      const duplicate = duplicateOf(sql, input.hash);
      if (duplicate !== null) return { refusal: "playbook_duplicate", playbook_id: duplicate };
      const evidence = input.proposal.evidence.flatMap((label) => {
        const item = labels[label];
        return item && item.kind !== "playbook" ? [{ label, kind: item.kind, id: item.id, text: item.text }] : [];
      });
      const replaced = input.proposal.replaces === null ? undefined : labels[input.proposal.replaces];
      const stillLive =
        replaced?.kind === "playbook" &&
        sql.exec("SELECT 1 FROM playbooks WHERE playbook_id = ? AND status IN ('active', 'flagged')", replaced.id).toArray().length > 0;
      insertPlaybook(
        sql,
        playbookId,
        {
          kind: "rule",
          source: "agent",
          target_owner_id: context.target_owner_id,
          target_kind: context.target_kind,
          title: input.proposal.title,
          text: input.proposal.text,
          rule_kind: input.proposal.rule_kind,
          path_globs: input.proposal.path_globs,
          required: false,
          reason: input.proposal.reason,
          primary_metric: input.proposal.primary_metric,
          harness: input.harness,
          model: input.model,
          evidence,
          author_person_id: input.person_id,
          replaces_suggested: stillLive ? replaced.id : null,
        },
        input.hash,
        iso(nowMs),
      );
      sql.exec("DELETE FROM playbook_contexts WHERE context_id = ?", input.context_id);
      return null;
    });
    if (outcome !== null) return outcome;
    const row = playbookRow(sql, playbookId);
    if (!row) throw new Error("a playbook just inserted is missing");
    return playbookOf(row);
  }

  async playbook(orgId: string, playbookId: string): Promise<Playbook | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = playbookRow(this.ctx.storage.sql, playbookId);
    return row ? playbookOf(row) : null;
  }

  /**
   * Playbooks in `statuses`, for every target or only `targets`: open and
   * live ones oldest first, closed ones the newest `CLOSED_PLAYBOOKS_LISTED`.
   */
  async listPlaybooks(orgId: string, statuses: PlaybookStatus[], targets: string[] | null): Promise<{ playbooks: Playbook[] } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const closed = statuses.every((status) => status === "dismissed" || status === "withdrawn" || status === "retired");
    const rows = this.ctx.storage.sql
      .exec<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM playbooks
         WHERE status IN (SELECT value FROM json_each(?1))
           AND (?2 IS NULL OR target_owner_id IN (SELECT value FROM json_each(?2)))
         ORDER BY ${closed ? "updated_at DESC, playbook_id DESC" : "created_at ASC, playbook_id ASC"}
         LIMIT ${closed ? CLOSED_PLAYBOOKS_LISTED : 1000}`,
        JSON.stringify(statuses),
        targets === null ? null : JSON.stringify(targets),
      )
      .toArray();
    return { playbooks: rows.map(playbookOf) };
  }

  /**
   * A member's own proposals (every open one and the 50 newest closed), and
   * the live playbooks on the owners that reach them.
   */
  async myPlaybooks(orgId: string, personId: string, reaching: string[]): Promise<{ proposals: Playbook[]; active: ReachingPlaybook[] } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const proposals = sql
      .exec<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM playbooks WHERE playbook_id IN (
           SELECT playbook_id FROM playbooks WHERE author_person_id = ?1 AND status = 'candidate'
           UNION ALL
           SELECT playbook_id FROM (
             SELECT playbook_id FROM playbooks WHERE author_person_id = ?1 AND status <> 'candidate'
             ORDER BY updated_at DESC, playbook_id DESC LIMIT 50))
         ORDER BY created_at DESC, playbook_id DESC`,
        personId,
      )
      .toArray();
    const active = sql
      .exec<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM playbooks
         WHERE status IN ('active', 'flagged') AND target_owner_id IN (SELECT value FROM json_each(?))
         ORDER BY published_at DESC, playbook_id DESC`,
        JSON.stringify(reaching),
      )
      .toArray();
    // Live ones are someone else's work: what reaches the person, not the evidence behind it.
    return { proposals: proposals.map(playbookOf), active: active.map((row) => reachingView(playbookOf(row))) };
  }

  /** The publish holding `playbookId` now, if one does. */
  private publishHold(playbookId: string, nowMs: number): { token: string; at: number } | null {
    const hold = this.ctx.storage.kv.get<{ token: string; at: number }>(publishHoldKey(playbookId));
    return hold && nowMs - hold.at < PUBLISH_HOLD_MS && nowMs >= hold.at ? hold : null;
  }

  /**
   * Hold a candidate for one publish, before it writes anything: refused when
   * it is no longer a candidate, another publish holds it, or the edited text
   * is a duplicate. Only the holder writes the rule record, finishes the
   * publish, or takes the record back.
   */
  async holdForPublish(orgId: string, playbookId: string, hash: string, token: string, nowMs: number): Promise<{ held: true } | { refusal: PlaybookRefusal; playbook_id?: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync((): { held: true } | { refusal: PlaybookRefusal; playbook_id?: string } => {
      const row = playbookRow(sql, playbookId);
      if (!row) return { refusal: "not_found" };
      if (row.status !== "candidate") return { refusal: "playbook_closed" };
      if (this.publishHold(playbookId, nowMs) !== null) return { refusal: "playbook_busy" };
      const duplicate = duplicateOf(sql, hash, playbookId);
      if (duplicate !== null) return { refusal: "playbook_duplicate", playbook_id: duplicate };
      this.ctx.storage.kv.put(publishHoldKey(playbookId), { token, at: nowMs });
      return { held: true };
    });
  }

  /** Let go of a hold this publish took, when it could not finish. */
  async releasePublish(orgId: string, playbookId: string, token: string): Promise<{ released: boolean } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const hold = this.ctx.storage.kv.get<{ token: string; at: number }>(publishHoldKey(playbookId));
    if (hold?.token !== token) return { released: false };
    this.ctx.storage.kv.delete(publishHoldKey(playbookId));
    return { released: true };
  }

  /**
   * Publish a candidate this publish holds, with the publisher's edits: it
   * becomes active and names the record publishing wrote (null for a
   * recommendation). Refused when the hold is not this publish's any more,
   * it is no longer a candidate, or the edits make it a duplicate.
   */
  async publishPlaybook(
    orgId: string,
    playbookId: string,
    edits: PlaybookEdits,
    hash: string,
    publishedBy: string,
    recordId: string | null,
    comment: string | null,
    nowMs: number,
    token: string,
  ): Promise<Playbook | { refusal: PlaybookRefusal; playbook_id?: string } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const done = this.ctx.storage.transactionSync((): { refusal: PlaybookRefusal; playbook_id?: string } | null => {
      const row = playbookRow(sql, playbookId);
      if (!row) return { refusal: "not_found" };
      if (row.status !== "candidate") return { refusal: "playbook_closed" };
      const hold = this.ctx.storage.kv.get<{ token: string; at: number }>(publishHoldKey(playbookId));
      if (hold?.token !== token) return { refusal: "playbook_busy" };
      const duplicate = duplicateOf(sql, hash, playbookId);
      if (duplicate !== null) return { refusal: "playbook_duplicate", playbook_id: duplicate };
      this.ctx.storage.kv.delete(publishHoldKey(playbookId));
      const next = withEdits(row, edits);
      sql.exec(
        `UPDATE playbooks SET status = 'active', title = ?, text = ?, rule_kind = ?, path_globs = ?, required = ?, primary_metric = ?,
           content_hash = ?, decided_by = ?, decided_at = ?, comment = ?, published_at = ?, published_record_id = ?, updated_at = ?
         WHERE playbook_id = ?`,
        next.title,
        next.text,
        next.rule_kind,
        next.path_globs,
        next.required,
        next.primary_metric,
        hash,
        publishedBy,
        at,
        comment,
        at,
        recordId,
        at,
        playbookId,
      );
      return null;
    });
    if (done !== null) return done;
    const row = playbookRow(sql, playbookId);
    if (!row) return { refusal: "not_found" };
    return playbookOf(row);
  }

  /**
   * Close a playbook: dismiss a candidate, withdraw the author's own
   * candidate (`author` names them; anyone else's is not found), or retire a
   * live one.
   */
  async closePlaybook(
    orgId: string,
    playbookId: string,
    to: "dismissed" | "withdrawn" | "retired",
    by: string,
    comment: string | null,
    nowMs: number,
    author: string | null = null,
  ): Promise<Playbook | { refusal: PlaybookRefusal } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const at = iso(nowMs);
    const done = this.ctx.storage.transactionSync((): PlaybookRefusal | null => {
      const row = playbookRow(sql, playbookId);
      if (!row || (author !== null && row.author_person_id !== author)) return "not_found";
      const from: readonly PlaybookStatus[] = to === "retired" ? ["active", "flagged"] : ["candidate"];
      if (!from.includes(row.status)) return "playbook_closed";
      // A candidate being published is decided by that publish.
      if (to !== "retired" && this.publishHold(playbookId, nowMs) !== null) return "playbook_busy";
      sql.exec(
        `UPDATE playbooks SET status = ?, decided_by = CASE WHEN ? = 'withdrawn' THEN decided_by ELSE ? END,
           decided_at = CASE WHEN ? = 'withdrawn' THEN decided_at ELSE ? END, comment = COALESCE(?, comment),
           retired_at = CASE WHEN ? = 'retired' THEN ? ELSE retired_at END, updated_at = ?
         WHERE playbook_id = ?`,
        to,
        to,
        by,
        to,
        at,
        comment,
        to,
        at,
        at,
        playbookId,
      );
      return null;
    });
    if (done !== null) return { refusal: done };
    const row = playbookRow(sql, playbookId);
    if (!row) return { refusal: "not_found" };
    return playbookOf(row);
  }

  /** Whether any playbook is live (active or flagged), so the daily measurement has work. */
  private livePlaybooks(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM playbooks WHERE status IN ('active', 'flagged') LIMIT 1").toArray().length > 0;
  }

  /** Schedule the daily measurement (#1440) when something is live and nothing is scheduled. */
  private async ensurePlaybookMeasure(nowMs: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (kv.get<number>(PLAYBOOKS_NEXT_KEY) !== undefined || !this.livePlaybooks()) return;
    kv.put(PLAYBOOKS_NEXT_KEY, nextMeasureAt(nowMs));
    await this.scheduleJobs(nowMs);
  }

  /** The people whose work a playbook reaches: its team's, or everyone's for the organization. */
  private playbookPeople(row: Pick<PlaybookRow, "target_kind" | "target_owner_id">, fromDay: string, toDay: string): { treatment: string[]; comparison: string[] | null } {
    const sql = this.ctx.storage.sql;
    const everyone = sql
      .exec<{ person_id: string }>("SELECT DISTINCT person_id FROM rollup_daily WHERE day >= ? AND day < ?", fromDay, toDay)
      .toArray()
      .map((item) => item.person_id);
    if (row.target_kind === "org") return { treatment: everyone, comparison: null };
    const treatment = sql
      .exec<{ person_id: string }>("SELECT DISTINCT person_id FROM rollup_team_person_daily WHERE team_id = ? AND day >= ? AND day < ?", row.target_owner_id, fromDay, toDay)
      .toArray()
      .map((item) => item.person_id);
    const inTeam = new Set(treatment);
    return { treatment, comparison: everyone.filter((person) => !inTeam.has(person)) };
  }

  /** One group's metric over the days `[fromDay, toDay)`. */
  private windowStats(people: string[], metric: PlaybookMetricRow, fromDay: string, toDay: string): WindowStats {
    const sql = this.ctx.storage.sql;
    const who = JSON.stringify(people);
    const totals = sql
      .exec<{ sessions: number | null; people: number }>(
        `SELECT SUM(sessions) AS sessions, COUNT(DISTINCT CASE WHEN sessions > 0 THEN person_id END) AS people
         FROM rollup_daily WHERE day >= ? AND day < ? AND person_id IN (SELECT value FROM json_each(?))`,
        fromDay,
        toDay,
        who,
      )
      .one();
    const byDay = new Map<string, { num: number; den: number }>();
    const add = (day: string, num: number, den: number) => {
      const entry = byDay.get(day) ?? { num: 0, den: 0 };
      entry.num += num;
      entry.den += den;
      byDay.set(day, entry);
    };
    const rows = (query: string, ...binds: unknown[]) => sql.exec<{ day: string; num: number | null; den: number | null }>(query, ...binds).toArray();
    const among = `person_id IN (SELECT value FROM json_each(?))`;
    if (metric === null || metric.kind === "cost_per_session") {
      for (const row of rows(`SELECT day, SUM(COALESCE(cost_microusd, 0)) AS num, SUM(sessions) AS den FROM rollup_daily WHERE day >= ? AND day < ? AND ${among} GROUP BY day`, fromDay, toDay, who)) {
        add(row.day, row.num ?? 0, row.den ?? 0);
      }
    } else if (metric.kind === "tool_failure_rate") {
      for (const row of rows(`SELECT day, SUM(failures) AS num, SUM(calls) AS den FROM rollup_tool_daily WHERE name = ? AND day >= ? AND day < ? AND ${among} GROUP BY day`, metric.tool, fromDay, toDay, who)) {
        add(row.day, row.num ?? 0, row.den ?? 0);
      }
    } else if (metric.kind === "turn_failure_rate") {
      // Both sides from rollups, which retention leaves: the events behind a
      // before window are often gone by the time its after window is full.
      for (const row of rows(`SELECT day, 0 AS num, SUM(turns) AS den FROM rollup_daily WHERE day >= ? AND day < ? AND ${among} GROUP BY day`, fromDay, toDay, who)) add(row.day, 0, row.den ?? 0);
      for (const row of rows(`SELECT day, SUM(turn_failures) AS num, 0 AS den FROM rollup_outcome_daily WHERE day >= ? AND day < ? AND ${among} GROUP BY day`, fromDay, toDay, who)) {
        add(row.day, row.num ?? 0, 0);
      }
    } else {
      for (const row of rows(`SELECT day, SUM(denials) AS num, SUM(approvals) AS den FROM rollup_outcome_daily WHERE day >= ? AND day < ? AND ${among} GROUP BY day`, fromDay, toDay, who)) {
        add(row.day, row.num ?? 0, row.den ?? 0);
      }
    }
    let num = 0;
    let den = 0;
    const daily: number[] = [];
    for (const entry of byDay.values()) {
      num += entry.num;
      den += entry.den;
      if (entry.den > 0) daily.push(entry.num / entry.den);
    }
    return { sessions: totals.sessions ?? 0, people: totals.people, num, den, daily };
  }

  /** Pull requests the people linked in `[fromDay, toDay)`, merged and closed unmerged, each counted once. */
  private pullRequestsOf(people: string[], fromDay: string, toDay: string): { merged: number; closed: number } {
    const rows = this.ctx.storage.sql
      .exec<{ state: string; n: number }>(
        `SELECT json_extract(pr, '$.state') AS state, COUNT(DISTINCT json_extract(pr, '$.repo') || '#' || json_extract(pr, '$.number')) AS n
         FROM events WHERE kind = 'pr.linked' AND at >= ? AND at < ? AND person_id IN (SELECT value FROM json_each(?))
           AND json_extract(pr, '$.state') IN ('merged', 'closed') GROUP BY 1`,
        fromDay,
        toDay,
        JSON.stringify(people),
      )
      .toArray();
    return { merged: rows.find((row) => row.state === "merged")?.n ?? 0, closed: rows.find((row) => row.state === "closed")?.n ?? 0 };
  }

  /** The before and after card of one published playbook, computed now from the store. */
  private measurePlaybook(row: PlaybookRow, nowMs: number): MeasureResult {
    const published = row.published_at ?? row.created_at;
    const day = (offset: number) => dayOfMs(Date.parse(published) + offset * DAY_MS);
    const metric: PlaybookMetricRow = row.primary_metric === null ? null : (JSON.parse(row.primary_metric) as NonNullable<PlaybookMetricRow>);
    const { treatment, comparison } = this.playbookPeople(row, day(-2 * MEASURE_WINDOW_DAYS), dayOfMs(nowMs + DAY_MS));
    const group = (people: string[], afterDays: number): GroupStats => ({
      prior: this.windowStats(people, metric, day(-2 * MEASURE_WINDOW_DAYS), day(-MEASURE_WINDOW_DAYS)),
      before: this.windowStats(people, metric, day(-MEASURE_WINDOW_DAYS), day(0)),
      after: this.windowStats(people, metric, day(0), day(Math.max(afterDays, 1))),
    });
    let afterDays = afterDaysFor(published, nowMs, false);
    let treated = group(treatment, afterDays);
    let compared = comparison === null ? null : group(comparison, afterDays);
    const short = shortfall([treated.before, treated.after, ...(compared ? [compared.before, compared.after] : [])]) !== null;
    if (short && afterDaysFor(published, nowMs, true) !== afterDays) {
      afterDays = afterDaysFor(published, nowMs, true);
      treated = group(treatment, afterDays);
      compared = comparison === null ? null : group(comparison, afterDays);
    }
    const sql = this.ctx.storage.sql;
    const isRule = row.kind === "rule" && row.published_record_id !== null;
    const deliveredTo = `FROM events, json_each(events.rules) AS delivered
       WHERE events.kind = 'rule.delivered' AND json_extract(delivered.value, '$.record_id') = ? AND json_extract(delivered.value, '$.owner_id') = ?`;
    const lastUsed = isRule ? sql.exec<{ at: string | null }>(`SELECT MAX(events.at) AS at ${deliveredTo}`, row.published_record_id, row.target_owner_id).one().at : null;
    let adherence: { in_scope: number; reporting: number; delivered: number } | null = null;
    if (isRule) {
      // One set of sessions for both sides: the team's since publishing and
      // since the oldest event retention left. Of those, the ones that sent
      // anything at Activity or above could report a delivery; a delivery
      // counts only in its own session, by person, session, owner and record.
      const oldest = sql.exec<{ at: string | null }>("SELECT MIN(at) AS at FROM events").one().at;
      const since = oldest !== null && oldest > published ? oldest : published;
      const counted = sql
        .exec<{ in_scope: number; reporting: number | null; delivered: number | null }>(
          `SELECT COUNT(*) AS in_scope,
             SUM(EXISTS (SELECT 1 FROM events WHERE events.person_id = s.person_id AND events.session_id = s.session_id AND events.level >= 2)) AS reporting,
             SUM(EXISTS (SELECT 1 FROM events, json_each(events.rules) AS delivered
               WHERE events.person_id = s.person_id AND events.session_id = s.session_id AND events.kind = 'rule.delivered'
                 AND json_extract(delivered.value, '$.record_id') = ? AND json_extract(delivered.value, '$.owner_id') = ?)) AS delivered
           FROM sessions AS s WHERE COALESCE(s.started_at, s.first_at) >= ? AND s.person_id IN (SELECT value FROM json_each(?))`,
          row.published_record_id,
          row.target_owner_id,
          since,
          JSON.stringify(treatment),
        )
        .one();
      adherence = { in_scope: counted.in_scope, reporting: counted.reporting ?? 0, delivered: counted.delivered ?? 0 };
    }
    const cost = (fromDay: string, toDay: string) => {
      const stats = this.windowStats(treatment, null, fromDay, toDay);
      return stats.den > 0 ? Math.round(stats.num / stats.den) : null;
    };
    return measure({
      metric: metric ?? null,
      published_at: published,
      now_ms: nowMs,
      after_days: afterDays,
      treatment: treated,
      comparison: compared,
      adherence,
      last_used: lastUsed,
      novelty: {
        weeks_1_2: this.windowStats(treatment, metric, day(0), day(14)),
        weeks_3_4: this.windowStats(treatment, metric, day(14), day(MEASURE_WINDOW_DAYS)),
      },
      guardrails: {
        cost_per_session: { before: cost(day(-MEASURE_WINDOW_DAYS), day(0)), after: cost(day(0), day(Math.max(afterDays, 1))) },
        prs: { before: this.pullRequestsOf(treatment, day(-MEASURE_WINDOW_DAYS), day(0)), after: this.pullRequestsOf(treatment, day(0), day(Math.max(afterDays, 1))) },
      },
    });
  }

  /**
   * The daily measurement (#1440): every live playbook, newest first, at most
   * 50, its card stored, and an active one flagged when it hurt or nobody got
   * it. Nothing is ever retired here. Returns how many were measured and
   * flagged.
   */
  private measurePlaybooks(orgId: string, nowMs: number): { measured: number; flagged: number } {
    const sql = this.ctx.storage.sql;
    // Never measured first, then the longest since measured, so the cap
    // rotates: every live playbook is measured within a few days.
    const rows = sql
      .exec<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM playbooks WHERE status IN ('active', 'flagged') AND published_at IS NOT NULL
         ORDER BY (SELECT computed_at FROM playbook_results AS r WHERE r.playbook_id = playbooks.playbook_id) IS NOT NULL,
           (SELECT computed_at FROM playbook_results AS r WHERE r.playbook_id = playbooks.playbook_id), published_at DESC, playbook_id LIMIT ?`,
        MAX_MEASURED,
      )
      .toArray();
    let flagged = 0;
    for (const row of rows) {
      const result = this.measurePlaybook(row, nowMs);
      const reason = row.status === "active" ? flagReasonOf(result, row.kind, row.published_at ?? row.created_at, nowMs) : null;
      this.ctx.storage.transactionSync(() => {
        sql.exec(
          `INSERT INTO playbook_results (playbook_id, computed_at, result, flag_reason) VALUES (?, ?, ?, ?)
           ON CONFLICT (playbook_id) DO UPDATE SET computed_at = excluded.computed_at, result = excluded.result,
             flag_reason = COALESCE(excluded.flag_reason, playbook_results.flag_reason)`,
          row.playbook_id,
          result.computed_at,
          JSON.stringify(result),
          reason,
        );
        if (reason === null) return;
        sql.exec("UPDATE playbooks SET status = 'flagged', updated_at = ? WHERE playbook_id = ? AND status = 'active'", iso(nowMs), row.playbook_id);
        const id = `playbook_flag_${row.playbook_id}_${dayOfMs(nowMs)}`;
        this.ctx.storage.kv.put(`${STORE_AUDIT_PREFIX}${id}`, {
          id,
          org_id: orgId,
          action: "playbook.flag",
          detail: JSON.stringify({ playbook_id: row.playbook_id, reason, verdict: result.verdict }),
          at: iso(nowMs),
        } satisfies StoreAudit);
        flagged += 1;
      });
    }
    return { measured: rows.length, flagged };
  }

  /** One run of the daily measurement, for tests with a fake clock. */
  async runPlaybookMeasure(orgId: string, nowMs: number): Promise<{ measured: number; flagged: number } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const run = this.measurePlaybooks(orgId, nowMs);
    await this.sendStoreAudits(nowMs);
    await this.scheduleJobs(nowMs);
    return run;
  }

  /** A live playbook's card: the one the daily job stored, else one computed now. Null before it is published. */
  async playbookResults(orgId: string, playbookId: string, nowMs: number): Promise<{ result: MeasureResult | null; flag_reason: string | null } | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const row = playbookRow(this.ctx.storage.sql, playbookId);
    if (!row) return null;
    const stored = this.ctx.storage.sql
      .exec<{ result: string; flag_reason: string | null }>("SELECT result, flag_reason FROM playbook_results WHERE playbook_id = ?", playbookId)
      .toArray()[0];
    if (stored) return { result: JSON.parse(stored.result) as MeasureResult, flag_reason: stored.flag_reason };
    if (row.published_at === null) return { result: null, flag_reason: null };
    return { result: this.measurePlaybook(row, nowMs), flag_reason: null };
  }

  /**
   * What a reviewer weighs before publishing (#1440): who it would have
   * reached in the last 28 days, what it costs every chat against the
   * target's budget of always-on rules, and the live rules it overlaps.
   */
  async reviewPlaybook(orgId: string, playbookId: string, nowMs: number, ownerNames: Record<string, string> = {}): Promise<PlaybookReview | null | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const row = playbookRow(sql, playbookId);
    if (!row) return null;
    const fromDay = dayOfMs(nowMs - MEASURE_WINDOW_DAYS * DAY_MS);
    const toDay = dayOfMs(nowMs + DAY_MS);
    const { treatment } = this.playbookPeople(row, fromDay, toDay);
    const reach = this.windowStats(treatment, null, fromDay, toDay);
    const live = sql
      .exec<{ playbook_id: string; title: string; text: string; target_owner_id: string; target_kind: string; rule_kind: string | null; path_globs: string; required: number }>(
        `SELECT playbook_id, title, text, target_owner_id, target_kind, rule_kind, path_globs, required FROM playbooks
         WHERE status IN ('active', 'flagged') AND kind = 'rule' AND playbook_id <> ? AND (target_owner_id = ? OR target_kind = 'org')`,
        playbookId,
        row.target_owner_id,
      )
      .toArray();
    return {
      reach: { sessions: reach.sessions, people: reach.people, days: MEASURE_WINDOW_DAYS },
      context: {
        tokens: row.kind === "rule" ? tokensOf(row.text) : 0,
        live_tokens: live.reduce((sum, item) => sum + tokensOf(item.text), 0),
        budget: CONTEXT_BUDGET_TOKENS,
      },
      section: {
        bytes:
          bytesOf(TEAM_HEADING) +
          live.reduce(
            (sum, item) =>
              sum +
              bytesOf(
                teamLine({
                  id: item.playbook_id,
                  required: item.required === 1,
                  owner_name: ownerNames[item.target_owner_id] ?? null,
                  path_globs: JSON.parse(item.path_globs) as string[],
                  rule_kind: item.rule_kind,
                  text: item.text,
                }),
              ) +
              1,
            0,
          ),
        budget: TEAM_RULES_MAX_BYTES,
        owner_name: ownerNames[row.target_owner_id] ?? null,
      },
      conflicts: live
        .map((item) => ({ playbook_id: item.playbook_id, title: item.title, target_owner_id: item.target_owner_id, overlap: overlap(row.text, item.text) }))
        .filter((item) => row.kind === "rule" && item.overlap >= CONFLICT_OVERLAP)
        .toSorted((a, b) => b.overlap - a.overlap),
    };
  }

  /** An admin keeps a flagged playbook: it is active again until the job flags it anew. */
  async keepPlaybook(orgId: string, playbookId: string, by: string, nowMs: number): Promise<Playbook | { refusal: PlaybookRefusal } | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const refusal = this.ctx.storage.transactionSync((): PlaybookRefusal | null => {
      const row = playbookRow(sql, playbookId);
      if (!row) return "not_found";
      if (row.status !== "flagged") return "playbook_closed";
      sql.exec("UPDATE playbooks SET status = 'active', decided_by = ?, decided_at = ?, updated_at = ? WHERE playbook_id = ?", by, iso(nowMs), iso(nowMs), playbookId);
      sql.exec("UPDATE playbook_results SET flag_reason = NULL WHERE playbook_id = ?", playbookId);
      return null;
    });
    if (refusal !== null) return { refusal };
    const row = playbookRow(sql, playbookId);
    return row ? playbookOf(row) : { refusal: "not_found" };
  }

  /**
   * One checked SELECT over the caller's views (#1438). Checked again here
   * against this store's own names, then run under the views built from
   * `scope`, capped one row past the limit so `truncated` is known.
   */
  async query(orgId: string, raw: string, scope: ViewScope): Promise<QueryAnswer | QueryProblem | OtherOrganization> {
    if (!this.claim(orgId)) return otherOrganization;
    const sql = this.ctx.storage.sql;
    const objects = sql.exec<{ name: string; type: string }>("SELECT lower(name) AS name, type FROM sqlite_master").toArray();
    const names = new Set(objects.map((row) => row.name));
    const shadowTables = objects.filter((row) => row.type === "table" || row.type === "view").map((row) => row.name);
    let checked: CheckedQuery;
    try {
      checked = checkSelect(raw, names);
    } catch (error) {
      if (error instanceof QueryRefused) return { problem: "query_refused", detail: error.detail };
      throw error;
    }
    try {
      const cursor = sql.exec(wrappedQuery(checked, shadowTables), ...bindings(scope));
      const columns = cursor.columnNames;
      let bytes = columns.reduce((sum, name) => sum + name.length + 3, 64);
      const rows: QueryCell[][] = [];
      let truncated = false;
      for (const row of cursor.raw()) {
        if (rows.length >= QUERY_LIMITS.rows) {
          truncated = true;
          break;
        }
        const cells = row.map(queryCell);
        for (const cell of cells) bytes += queryCellBytes(cell);
        if (bytes > QUERY_LIMITS.maxResponseBytes) {
          return { problem: "query_failed", detail: "query: result exceeds the size limit; select fewer columns or shorter text" };
        }
        rows.push(cells);
      }
      return { columns, rows, row_count: rows.length, truncated };
    } catch (error) {
      // SQLite's own message (no such column, a syntax error) is what the agent needs to fix it.
      const message = error instanceof Error ? error.message.replace(/:?\s*SQLITE_[A-Z_]+\s*$/, "").slice(0, 300) : "";
      return { problem: "query_failed", detail: message || "SQLite could not run the query" };
    }
  }
}
