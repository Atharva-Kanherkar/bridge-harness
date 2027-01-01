import { WorkosUnreachable } from "./auth";
import type { ConsoleConfig } from "./config";
import { messageFor } from "./errors";

/**
 * Bridge Cloud, as the console calls it: the same endpoints and role checks
 * the desktop uses. The access token goes to the API's origin and nowhere
 * else; a path that would leave it is refused before any request.
 */

export type Role = "org_owner" | "org_admin" | "team_admin" | "member";

export type TelemetryLevel = 0 | 1 | 2 | 3 | 4;

export interface Policy {
  version: 1;
  collections_allowed: string[] | null;
  about_me_memory: "allowed" | "off";
  personal_sync: "allowed" | "off";
  share_needs_team_admin: boolean;
  telemetry_level: TelemetryLevel;
  telemetry_scope: { repositories: string[] | null };
  telemetry_member_visibility: "own" | "team_totals" | "org_totals";
  telemetry_content_readers: "org_admins" | "org_and_team_admins";
  telemetry_retention_days: number;
  /** Whether a person may delete their own recorded agent work. */
  telemetry_self_delete: boolean;
  /** Published artifacts (docs/artifacts.md): off stops new publishing and sharing. */
  artifacts: "on" | "off";
  artifact_audiences: ArtifactAudience[];
  artifact_people_outside_org: boolean;
  artifact_agent_publish: "ask" | "always_ask" | "allowed" | "off";
  artifact_agent_comments: "off" | "owner_approve" | "page_only";
  /** Days a private page is kept after its last change; `null` keeps it. */
  artifact_retention_days_private: number | null;
  /** Days a shared page is kept after its last change; `null` keeps it. */
  artifact_retention_days_shared: number | null;
}

export type ArtifactAudience = "people" | "team" | "organization" | "public_link";

export type PolicyPatch = Partial<Omit<Policy, "version">>;

/** What an export of recorded agent work covers (#1436). */
export interface TelemetryExportQuery {
  data: "events" | "rollups";
  from: string;
  to: string;
  /** Events only: include each event's text. */
  text?: boolean;
}

/** The export's path, as the API takes it. */
export function telemetryExportPath(orgId: string, query: TelemetryExportQuery): string {
  const params = new URLSearchParams({ data: query.data, from: query.from, to: query.to });
  if (query.data === "events" && query.text) params.set("text", "true");
  return `/v1/organizations/${encodeURIComponent(orgId)}/telemetry/export?${params.toString()}`;
}

/** The file name an export gets when the API does not name one. */
export const telemetryExportName = (query: TelemetryExportQuery) =>
  `bridge-telemetry-${query.data}-${query.from}-${query.to}.${query.data === "events" ? "jsonl" : "csv"}`;

/**
 * What deleting a person's agent data removed so far, and the id their seats
 * and decisions now carry. `content`, a person's own, keeps the daily totals;
 * `all`, an org owner's, removes everything. `pending`: the rest is deleted
 * in the background.
 */
export interface PersonDeletion {
  deleted: { events: number; bodies: number; rollup_rows: number };
  tombstone: string | null;
  scope: "content" | "all";
  pending: boolean;
}

/** A person whose agent data was deleted: their seats and decisions keep this id in place of theirs. */
export const isDeletedPerson = (personId: string | null | undefined) => typeof personId === "string" && personId.startsWith("deleted_");

/** How the console names a deleted person. */
export const DELETED_PERSON = "Deleted person";

export interface Owner {
  id: string;
  kind: "person" | "team" | "org";
  name: string;
  org_id: string | null;
  role: Role;
  parent_owner_id?: string;
  policy?: Policy;
}

export interface Me {
  /** `managed_org_id`: the organization that manages this person, if any. */
  person: { id: string; email: string | null; name: string | null; managed_org_id?: string | null };
  owners: Owner[];
}

/** What the caller may read of an organization's agent telemetry (#1428). */
export interface TelemetryAccess {
  scope: "org" | { teams: string[] } | "self";
  content: boolean;
  totals: Policy["telemetry_member_visibility"];
  self_id: string;
  /** The organization's capture level. */
  level: TelemetryLevel;
}

/** What the Overview ranks and draws by (#1429). */
export type BoardMetric = "sessions" | "tokens" | "billed" | "api_equivalent";

export interface BoardFigures {
  sessions: number;
  tokens: number | null;
  /** API-key turns: reported cost, else the list-price estimate. */
  billed_microusd: number;
  /** Subscription turns at list price. Not billed. */
  api_equivalent_microusd: number | null;
}

export type HeatMetric = "sessions" | "active_minutes" | "tokens";

export interface HeatCell {
  /** Monday is 0. */
  weekday: number;
  hour: number;
  sessions: number;
  active_minutes: number;
  tokens: number | null;
  top?: Record<HeatMetric, { person_id: string; value: number }[]>;
}

/**
 * Cost two ways (#1540): `bridge_microusd` is agents run in Bridge;
 * `all_microusd` adds agents not run in Bridge (Claude Code or Codex in a
 * terminal, read from their transcripts at list price), which are
 * `outside_microusd` over `outside_turns`. Null when nothing in it was priced.
 */
export interface CostLedgers {
  bridge_microusd: number | null;
  all_microusd: number | null;
  outside_microusd: number | null;
  outside_turns: number;
}

/** `GET .../telemetry/overview`: the Overview screen's numbers. Who-fields are null for members. */
export interface Board {
  from: string;
  to: string;
  tz: string;
  level: TelemetryLevel;
  totals: UsageTotals;
  by_harness: (UsageTotals & { harness: string | null })[];
  people_reporting: number;
  kpis: BoardFigures & { active_people: number; unpriced_turns: number; ledgers: CostLedgers };
  trend: (BoardFigures & { day: string; harness: string | null })[];
  heatmap: { tz: string; cells: HeatCell[] };
  pressure: {
    people: { person_id: string; harness: string | null; peak_7d: number | null; five_hour_hits: number }[];
    not_measured: (string | null)[];
  } | null;
  coverage: {
    managed: number;
    signed_in: number;
    reporting: number;
    never_reported: number;
    /** Events ingest keys sent that named no one Bridge could find; null for a team admin. */
    unmatched_events?: number | null;
    people: { person_id: string; signed_in: boolean; reporting: boolean; ever_reported: boolean }[];
  } | null;
  top: {
    people: Record<BoardMetric, { person_id: string; value: number }[]>;
    teams: Record<BoardMetric, { team_id: string; value: number }[]>;
    repositories: Record<BoardMetric, { repo: string | null; value: number }[]>;
    models: Record<BoardMetric, { model: string | null; value: number }[]>;
  } | null;
  names: { people: Record<string, { name: string | null; email: string | null }>; teams: Record<string, string> };
}

export interface BoardQuery {
  from: string;
  to: string;
  team?: string;
  harness?: string;
  tz?: string;
}

export type TokenField = "uncached_input" | "cache_read" | "cache_write" | "output" | "reasoning";

/** Sums over a range. A count is 0 when nothing happened; a sum nobody reported is null. */
export interface UsageTotals {
  sessions: number;
  turns: number;
  tokens: Record<TokenField, number | null>;
  cost: { reported_microusd: number | null; estimated_microusd: number | null };
  unpriced_turns: number;
  active_minutes: number;
}

export interface PlanReading {
  harness: string | null;
  account_id?: string | null;
  account_label?: string | null;
  account_email?: string | null;
  window: string;
  used_percent: number | null;
  resets_at: string | null;
  plan: string | null;
  at: string;
}

export interface AccountUsageRow extends UsageTotals {
  harness: string | null;
  account_id: string | null;
  account_label: string | null;
  account_email: string | null;
}

/** Figures the person page shows (#1430). A cost nobody priced is null; billed and API-equivalent are never added. */
export interface PersonFigures {
  /** Sessions that called a model. */
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  active_minutes: number;
}

export interface ToolUsage {
  kind: string | null;
  server: string | null;
  name: string | null;
  calls: number;
  failures: number;
  outcomes: number;
  mean_duration_ms: number | null;
}

export interface HarnessPressure {
  harness: string | null;
  measured: boolean;
  daily: { day: string; peak_7d: number | null; peak_5h: number | null }[];
  weekly: { week: string; peak_7d: number | null }[];
  five_hour_hits: number | null;
  hit_days: { day: string; hits: number }[];
}

export interface PersonUsage {
  from: string;
  to: string;
  /** The organization's capture level. */
  level: TelemetryLevel;
  person: { id: string; name: string | null; email: string | null };
  totals: UsageTotals;
  by_day: (UsageTotals & { day: string })[];
  by_harness: (UsageTotals & { harness: string | null })[];
  by_account?: AccountUsageRow[];
  quota: PlanReading[];
  kpis: PersonFigures & { unpriced_turns: number; active_days: number; ledgers: CostLedgers };
  trend: (PersonFigures & { day: string; harness: string | null })[];
  models: {
    model: string | null;
    harness: string | null;
    turns: number;
    tokens: number | null;
    billed_microusd: number | null;
    api_equivalent_microusd: number | null;
  }[];
  tools: ToolUsage[];
  pressure: HarnessPressure[];
}

/** How the People list reads a person's last 14 days (#1430). */
export type PersonStatus = "active" | "quiet" | "not_reporting" | "never_reported";

export interface PeopleHarnessCell {
  harness: string | null;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  api_key_turns: number;
  subscription_turns: number;
  /** Null when no 7-day reading arrived. */
  peak_7d: number | null;
  /** Null when no 5-hour reading arrived. */
  five_hour_hits: number | null;
}

export interface PeopleRow {
  person_id: string;
  name: string | null;
  email: string | null;
  teams: { team_id: string; name: string }[];
  signed_in: boolean;
  managed: boolean;
  /** An ingest key's identity, such as a CI pipeline (Team Dashboard 18): never a managed person. */
  service?: boolean;
  status: PersonStatus;
  active_days: number;
  sessions: number;
  turns: number;
  top_model: string | null;
  by_harness: PeopleHarnessCell[];
}

export interface PeopleList {
  from: string;
  to: string;
  level: TelemetryLevel;
  sort: string;
  dir: "asc" | "desc";
  total: number;
  /** Every harness in the whole list, and whether any row has API-key or subscription turns on it. */
  harnesses: { harness: string | null; api_key: boolean; subscription: boolean }[];
  people: PeopleRow[];
  next_cursor: string | null;
}

export interface PeopleQuery {
  from: string;
  to: string;
  team?: string;
  sort?: string;
  dir?: "asc" | "desc";
  limit?: number;
  cursor?: string;
}

export interface SessionRow {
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
  /** Absent when the caller may not know whether the session holds text. */
  has_text?: boolean;
  /** From start to end; null until the session ends. */
  duration_ms?: number | null;
  /** An agent not run in Bridge, read from its transcript (#1540). */
  outside?: boolean;
}

/** A row of the sessions explorer (#1432): a session with its person's name and teams. */
export interface SessionListRow extends SessionRow {
  duration_ms: number | null;
  name: string | null;
  email: string | null;
  teams: { team_id: string; name: string }[];
}

export type SessionSort = "started" | "cost" | "duration";

export interface SessionsQuery {
  from: string;
  to: string;
  person_id?: string;
  team?: string;
  harness?: string;
  repo?: string;
  /** Only sessions with text the caller may read. */
  text?: boolean;
  sort?: SessionSort;
  limit?: number;
  cursor?: string;
}

export interface SessionsPage {
  level: TelemetryLevel;
  sort: SessionSort;
  sessions: SessionListRow[];
  next_cursor: string | null;
}

/** The "Needs attention" rules (#1439), in `cloud/src/detectors/types.ts`. */
export type FindingRule = "login_expired" | "provider_down" | "limit_days" | "spend_jump" | "tool_failing" | "harness_silent" | "person_silent";

interface FindingBase {
  finding_id: string;
  severity: "high" | "medium" | "low";
  status: "open" | "acknowledged" | "resolved";
  /** Whether the last check still saw it; an open one it did not is a past day's, or not fixed yet. */
  firing: boolean;
  person: { person_id: string; name: string | null } | null;
  harness: string | null;
  tool: string | null;
  /** The words, written by the API for this reader. */
  title: string;
  detail: string;
  fix: string;
  first_seen: string;
  last_seen: string;
  acknowledged: { name: string | null; at: string } | null;
}

/** One thing that needs attention. Evidence the console links to is typed; the rest is in the words. */
export type Finding = FindingBase &
  (
    | { rule: "login_expired"; evidence: { session_id: string | null } }
    | { rule: "spend_jump"; evidence: { sessions: { session_id: string; microusd: number }[] } }
    | { rule: Exclude<FindingRule, "login_expired" | "spend_jump">; evidence: Record<string, unknown> }
  );

export interface FindingList {
  level: TelemetryLevel;
  /** When the store last checked, or null before its first check. */
  last_run: string | null;
  /** Rules the organization's level records nothing for. */
  needs_activity: FindingRule[];
  may_acknowledge: boolean;
  may_configure: boolean;
  findings: Finding[];
}

export interface FindingSettings {
  outage_people: number;
  limit_days: number;
  spend_times: number;
  spend_floor_microusd: number;
  tool_min_calls: number;
  tool_fail_percent: number;
  tool_people: number;
  silent_people: number;
  silent_days: number;
  person_silent_days: number;
  /** Rules turned off, and rules that send an alert. */
  off: FindingRule[];
  alerts: FindingRule[];
}

export interface FindingSettingsView {
  settings: FindingSettings;
  defaults: FindingSettings;
  /** How many digest channels there are for an alert to go to. */
  channels: number;
}

export type TimelineKind =
  | "session.started"
  | "session.ended"
  | "turn.usage"
  | "tool.completed"
  | "approval.decided"
  | "pr.linked"
  | "turn.failed"
  | "prompt"
  | "reply"
  | "tool.io";

/** One event of a session's timeline. A field the event did not carry is absent; text is never here. */
export interface TimelineEvent {
  event_id: string;
  kind: TimelineKind;
  at: string;
  turn_id?: string;
  model?: string;
  serving_model?: string;
  billing_mode?: "subscription" | "api_key" | "local" | "unknown";
  tokens?: Partial<Record<"uncached_input" | "cache_read" | "cache_write" | "output" | "reasoning", number>>;
  cost?: { reported_microusd?: number; estimated_microusd?: number; price_source?: string };
  tool?: { name?: string; kind?: "builtin" | "mcp" | "skill" | "subagent"; mcp_server?: string; success?: boolean; duration_ms?: number; error_class?: string };
  approval?: { decision?: "allow" | "deny" | "auto"; tool?: string };
  pr?: { repo?: string; number?: number; state?: string };
  /** Why a turn failed: one of a fixed list, never the error's words. */
  failure?: { reason?: string };
  /** Only on prompts, replies and tool output. */
  has_text?: boolean;
}

export interface TimelinePage {
  level: TelemetryLevel;
  /** Whether the caller may read this session's text at the level now. */
  content: boolean;
  events: TimelineEvent[];
  next_cursor: string | null;
}

export interface EventText {
  event_id: string;
  kind: TimelineKind;
  text: string;
}

/** A prompt that matched a search; `snippet` holds the matched words apart, never as markup. */
export interface PromptHit {
  event_id: string;
  session_id: string | null;
  person_id: string;
  at: string;
  name: string | null;
  email: string | null;
  snippet: { text: string; match: boolean }[];
}

export interface PromptSearch {
  q: string;
  total: number;
  results: PromptHit[];
  next_cursor: string | null;
}

export interface RepositoryUsage extends UsageTotals {
  repo: string | null;
}

export interface TeamUsage extends UsageTotals {
  team_id: string;
  name: string | null;
}

/** Which team work counts for (#1433): the team recorded at the time, or today's teams. */
export type Attribution = "recorded" | "current";

/** One team's row on the Team usage table. Billed spend and API-equivalent are never added together. */
export interface TeamUsageFigures {
  /** People with usage counted for the team. */
  people: number;
  active_people: number;
  sessions: number;
  turns: number;
  unpriced_turns: number;
  tokens: number | null;
  /** API-key turns. Null when none was priced. */
  billed_microusd: number | null;
  /** Subscription turns at list price, not billed. */
  api_equivalent_microusd: number | null;
  harnesses: { harness: string | null; sessions: number; turns: number; tokens: number | null }[];
  /** People at plan pressure in the range. */
  pressure: number;
  /** Only whoever runs the telemetry gets it. */
  not_reporting?: number;
  /** Seats of today's members, prorated over the range. Only org admins get it. */
  seats_microusd?: number;
}

export interface TeamUsageRow extends TeamUsageFigures {
  team_id: string;
  name: string;
  parent_id: string | null;
  /** Today's members of the team and the teams inside it. */
  members_now: number;
}

export interface TeamUsageList {
  from: string;
  to: string;
  level: TelemetryLevel;
  attribution: Attribution;
  total: number;
  teams: TeamUsageRow[];
  /** The whole organization once; org admins only. */
  organization: TeamUsageFigures | null;
  next_cursor: string | null;
}

export interface TeamMemberRow {
  person_id: string;
  name: string | null;
  email: string | null;
  /** Whether they are in the team or a team inside it today. */
  member_now: boolean;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  active_days: number;
  peak_7d: number | null;
  five_hour_hits: number | null;
}

export interface RepoFigures {
  repo: string;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
}

export interface TeamUsagePage {
  from: string;
  to: string;
  level: TelemetryLevel;
  attribution: Attribution;
  team: { id: string; name: string; parent: { id: string; name: string } | null };
  figures: TeamUsageRow;
  children: TeamUsageRow[];
  trend: (BoardFigures & { day: string; harness: string | null })[];
  repositories: RepoFigures[];
  members: TeamMemberRow[];
  members_total: number;
  /** People the figures count whom the caller may not name. */
  unlisted: number;
  next_cursor: string | null;
}

export type RepositorySort = "tokens" | "sessions" | "people" | "billed" | "api_equivalent" | "name";

/** One repository's row (#1433). Tool and pull request figures only from Activity. */
export interface RepositoryRow {
  repo: string;
  people: number;
  sessions: number;
  turns: number;
  unpriced_turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  top_harness: string | null;
  top_model: string | null;
  tool_calls?: number;
  tool_failures?: number;
  prs?: number;
}

export interface RepositoryList {
  from: string;
  to: string;
  level: TelemetryLevel;
  sort: RepositorySort;
  total: number;
  repositories: RepositoryRow[];
  next_cursor: string | null;
}

/** What a set of linked pull requests turned into (Team Dashboard 17). Billed and API-equivalent are never added. */
export interface OutcomeFigures {
  prs: number;
  merged: number;
  closed: number;
  open: number;
  merge_rate: number | null;
  median_hours_to_merge: number | null;
  billed_per_merged_microusd: number | null;
  api_equivalent_per_merged_microusd: number | null;
  reviewed: number;
  findings_per_reviewed: number | null;
}

/** Outcomes: pull requests first linked in the range, below Activity only the level. */
export type Outcomes =
  | { state: "needs_activity"; level: TelemetryLevel; from: string; to: string }
  | {
      state: "ready";
      level: TelemetryLevel;
      from: string;
      to: string;
      totals: OutcomeFigures;
      by_team: (OutcomeFigures & { team_id: string; name: string | null })[];
      by_repo: (OutcomeFigures & { repo: string })[];
      by_harness: (OutcomeFigures & { harness: string })[];
    };

export type RoiVerdict = "thin_data" | "barely_used" | "needs_more" | "at_limit" | "could_downgrade" | "right_sized";

/** One open seat's ROI (Team Dashboard 17). */
export interface SeatRoiRow {
  seat_id: string;
  person_id: string;
  name: string | null;
  email: string | null;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  started_on: string;
  verdict: RoiVerdict;
  reason: string;
  best_guess: Exclude<RoiVerdict, "thin_data">;
  suggested_plan: string | null;
  monthly_impact_microusd: number | null;
  api_equivalent_microusd: number | null;
  seat_cost_microusd: number;
  value_multiple: number | null;
}

export interface SeatRoi {
  today: string;
  window_days: number;
  seats: SeatRoiRow[];
  totals: { seats: number; monthly_microusd: number; monthly_impact_microusd: number };
}

export interface RepositoryPage {
  from: string;
  to: string;
  level: TelemetryLevel;
  repo: string;
  figures: RepositoryRow;
  harnesses: (Omit<RepoFigures, "repo"> & { harness: string | null })[];
  trend: (BoardFigures & { day: string; harness: string | null })[];
  people: (Omit<RepoFigures, "repo"> & { person_id: string; name: string | null; email: string | null })[];
  people_total: number;
  /** People counted in the figures whom the caller may not see by name. */
  unlisted: number;
  next_cursor: string | null;
}

export interface Team {
  id: string;
  name: string;
  org_id: string;
  parent_owner_id: string;
  share_requires_approval: boolean;
  /** The most this team records; `null` follows the organization. */
  telemetry_level: TelemetryLevel | null;
  directory_managed: boolean;
  created_at: string;
}

/** A shared skill as a team's or organization's list shows it: never its files. */
export interface SharedSkill {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  description: string;
  harnesses: string[];
  author_person_id: string;
  author_name: string | null;
  version: number;
  rev: number;
  updated_at: string;
  file_count: number;
  bytes: number;
}

export interface TeamMembership {
  owner_id: string;
  name: string;
  role: Role;
  /** Only org owners and admins get these. */
  source?: string;
  directory_managed?: boolean;
}

/** Seats (#1431): one paid agent seat per person per harness. */
export type SeatFlag = "stale" | "unconfirmed";

export interface Seat {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  billing_source: string;
  payment_ref: string | null;
  started_on: string;
  /** The first day without the seat; null while open. */
  ended_on: string | null;
  approved_by: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface SeatRow extends Seat {
  last_seen: string | null;
  flag: SeatFlag | null;
  name: string | null;
  email: string | null;
}

export interface SeatSummary {
  open: number;
  monthly_microusd: number;
  stale: number;
  unconfirmed: number;
}

/** An ingest key for OpenTelemetry from CI and machines without Bridge (Team Dashboard 18). */
/** How the people behind an ingest key pay for Claude Code, which its telemetry does not say. */
export type ClaudeBilling = "subscription" | "api_key" | "unknown";

export interface IngestKey {
  id: string;
  label: string;
  identity: string | null;
  repo: string | null;
  claude_billing: ClaudeBilling;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  accepted_events: number;
  unmatched_events: number;
}

export interface IngestKeyInput {
  label: string;
  identity?: string;
  repo?: string;
  claude_billing?: ClaudeBilling;
}

export interface SeatList {
  seats: SeatRow[];
  summary: SeatSummary;
  next_cursor: string | null;
}

export interface SeatFieldsInput {
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  billing_source: string;
  payment_ref?: string | null;
  approved_by?: string | null;
  note?: string | null;
}

export interface SeatInput extends SeatFieldsInput {
  person_id: string;
  harness: string;
  started_on?: string;
}

export interface DetectedSeat {
  person_id: string;
  harness: string;
  reading_plan: string;
  read_at: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number | null;
  name: string | null;
  email: string | null;
}

export interface SeatImportRow {
  row: number;
  email: string;
  person_id: string | null;
  name: string | null;
  seat: (SeatFieldsInput & { harness: string; started_on: string }) | null;
  errors: string[];
}

export interface SeatImportPreview {
  rows: SeatImportRow[];
  valid: boolean;
}

/** Budgets (#1434): a monthly limit on billed spend for the organization, a team or a person. */
export type BudgetTarget = "org" | "team" | "person";

/** A channel as the API shows it: Slack and webhook URLs only as a hint. */
export type BudgetChannel =
  | { channel_id: string; kind: "email"; people: string[] }
  | { channel_id: string; kind: "slack" | "webhook"; hint: string };

/** A channel to save: a new one, or `{channel_id}` to keep a stored one with its secrets. */
export type BudgetChannelInput = { kind: "email"; people: string[] } | { kind: "slack" | "webhook"; url: string } | { channel_id: string };

export interface BudgetSpend {
  /** How the total splits. Only whoever manages budgets gets it. */
  api_key_microusd?: number;
  seats_microusd?: number;
  total_microusd: number;
  unpriced_turns: number;
}

export interface Budget {
  budget_id: string;
  target_kind: BudgetTarget;
  target_id: string;
  target_name: string;
  month_microusd: number;
  thresholds: number[];
  /** Who is alerted, and the last alert that failed. Only whoever manages budgets gets these. */
  channels?: BudgetChannel[];
  last_failure?: { at: string; channel_id: string; kind: BudgetChannel["kind"] | null; error: string } | null;
  can_edit: boolean;
}

export interface BudgetStatus extends Budget {
  month: string;
  spent: BudgetSpend;
  percent: number;
  forecast_microusd: number;
  /** Thresholds reached this month, each recorded once. */
  fired: number[];
  /** Thresholds with an alert delivered on some channel this month. Only whoever manages budgets gets it. */
  sent?: number[];
  /** Cumulative billed spend at the end of each day of the month so far. */
  days: { day: string; total_microusd: number }[];
}

export interface BudgetList {
  month: string;
  today: string;
  level: TelemetryLevel;
  may_create: Record<BudgetTarget, boolean>;
  budgets: BudgetStatus[];
  /** Names for targets and email people. */
  people: Record<string, { name: string | null; email: string | null }>;
  /** Who and what the caller may budget or email. */
  choices: { people: { person_id: string; name: string | null; email: string | null }[]; teams: { id: string; name: string }[] };
}

export interface BudgetInput {
  target_kind: BudgetTarget;
  target_id: string;
  month_microusd: number;
  thresholds: number[];
  channels: BudgetChannelInput[];
}

/** A saved budget, and each new webhook's signing secret, shown this once. */
export interface BudgetSaved {
  budget: Budget;
  signing_secrets: { channel_id: string; secret: string }[];
}

/** Org insights (#1437): a model's report on a scope's usage, checked against the figures it read. */
export type InsightTone = "neutral" | "good" | "watch";

export interface InsightReport {
  headline: string;
  summary: string;
  highlights: { title: string; detail: string; tone: InsightTone }[];
  risks: { title: string; detail: string }[];
  recommendations: { title: string; why: string; action: string; target: string }[];
}

export interface Insight {
  insight_id: string;
  /** `org`, `team:<owner id>` or `person:<person id>`. */
  scope: string;
  scope_name: string;
  period: { from: string; to: string };
  harness: string;
  model: string;
  /** People appear in the text as `Person N`. */
  report: InsightReport;
  /** The `Person N` labels this reader may see a name for. */
  names: Record<string, { person_id: string; name: string | null }>;
  created_by: { person_id: string; name: string | null };
  created_at: string;
}

export interface InsightList {
  level: TelemetryLevel;
  /** `teams` is null when the caller may generate for any team. */
  may_generate: { org: boolean; teams: string[] | null };
  insights: Insight[];
  next_cursor: string | null;
}

export interface InsightSettings {
  channels: BudgetChannel[];
  last_failure: Budget["last_failure"];
}

export interface InsightSettingsView extends InsightSettings {
  choices: { people: { person_id: string; name: string | null; email: string | null }[] };
}

export interface InsightSettingsSaved extends InsightSettings {
  signing_secrets: { channel_id: string; secret: string }[];
}

/** Plan decisions (#1435): rule suggestions and members' seat requests, for admins to decide. */
export type DecisionKind = "upgrade" | "downgrade" | "cancel" | "budget_warning" | "new_seat" | "change";
export type DecisionStatus = "pending" | "held" | "approved" | "dismissed" | "withdrawn" | "expired";
export type RequestKind = "new_seat" | "change" | "cancel";
export type SkipReason = "not_seen" | "stalled" | "cooldown";

export interface Decision {
  decision_id: string;
  seat_id: string | null;
  person_id: string | null;
  harness: string | null;
  kind: DecisionKind;
  evidence: Record<string, unknown>;
  reason_text: string;
  status: DecisionStatus;
  source: "rule" | "request";
  /** The plan proposed or asked for, and the organization's latest price on it. */
  plan: string | null;
  plan_label: string | null;
  monthly_microusd: number | null;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
  /** The seat it is about, as it is now. */
  seat: Seat | null;
}

export interface DecisionRunReport {
  at: string;
  today: string;
  dry_run: boolean;
  seats: number;
  proposed: { kind: DecisionKind; seat_id: string | null; person_id: string | null; harness: string | null; plan: string | null; monthly_microusd: number | null; reason_text: string; action: "create" | "update" }[];
  created: number;
  updated: number;
  expired: number;
  skipped_counts: Record<SkipReason, number>;
  skipped: { seat_id: string; person_id: string; harness: string; reason: SkipReason }[];
}

export type DecisionPeople = Record<string, { name: string | null; email: string | null }>;

export interface DecisionList {
  status: "open" | "history";
  today: string;
  decisions: Decision[];
  last_run: DecisionRunReport | null;
  people: DecisionPeople;
}

export interface DecisionSettings {
  time_zone: string;
  upgrade_peak_percent: number;
  upgrade_peak_weeks: number;
  upgrade_cap_hits: number;
  upgrade_rate_limit_days: number;
  upgrade_active_days: number;
  downgrade_min_monthly_microusd: number;
  downgrade_peak_percent: number;
  cancel_active_days: number;
  budget_warning_percent: number;
}

export interface DecisionApprovalInput {
  on?: string;
  plan?: string;
  plan_label?: string | null;
  monthly_microusd?: number;
  billing_source?: string;
  payment_ref?: string | null;
  note?: string | null;
  comment?: string | null;
}

export interface MyDecisions {
  seats: Seat[];
  requests: Decision[];
  plans: Record<string, string[]>;
}

export type DecisionRequestInput =
  | { kind: "new_seat"; harness: string; plan: string; plan_label?: string | null; reason: string }
  | { kind: "change"; seat_id: string; plan: string; plan_label?: string | null; reason: string }
  | { kind: "cancel"; seat_id: string; reason: string };

export interface PersonRow {
  person_id: string;
  email: string | null;
  name: string | null;
  role: Role;
  /** How they got here and who manages them. Only org owners and admins get these. */
  source?: string;
  managed?: boolean;
  directory_managed?: boolean;
  created_at?: string;
  teams: TeamMembership[];
}

export interface SetupStatus {
  type: string;
  state: string;
  name: string;
}

export interface SignInStatus {
  domains: { domain: string; verified: boolean }[];
  connections: SetupStatus[] | null;
  directories: SetupStatus[] | null;
}

export interface CloudRecord {
  collection: string;
  id: string;
  payload: unknown;
  rev: number;
  seq: number;
  locked?: boolean;
  deleted: boolean;
}

export interface AuditEvent {
  id: string;
  at: string;
  action: string;
  actor_person_id: string | null;
  actor_device_id: string | null;
  target_kind: string | null;
  target_id: string | null;
  detail: unknown;
}

export interface AuditFilters {
  actor?: string;
  action?: string;
  /** ISO times; `from` inclusive, `to` exclusive. */
  from?: string;
  to?: string;
}

export type ArtifactVisibility = "private" | "shared" | "organization" | "public";

/** One row of the organization's artifact catalog: metadata only, never a link or content. */
export interface OrgArtifact {
  id: string;
  page_id: string;
  owner_id: string;
  owner_kind: "person" | "team" | "organization";
  owner_display_name: string | null;
  published_title: string | null;
  is_published: boolean;
  visibility: ArtifactVisibility;
  has_public_link: boolean;
  grant_count: number;
  takedown_at: string | null;
  takedown_by: string | null;
  takedown_reason: string | null;
  last_published_at: string | null;
  updated_at: string;
}

export interface OrgArtifactFilters {
  visibility?: ArtifactVisibility;
  has_public_link?: "true" | "false";
  takedown?: "active" | "none";
  q?: string;
}

export type ReportStatus = "open" | "dismissed" | "actioned";

export interface OrgReport {
  id: string;
  artifact_id: string;
  reason: string;
  detail: string;
  status: ReportStatus;
  created_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  title: string | null;
  owner_id: string;
  takedown_at: string | null;
  open_on_artifact: number;
}

export type OrgArtifactAction = "unpublish" | "takedown" | "clear" | "delete";

export type PortalIntent = "sso" | "dsync" | "domain_verification";

export interface InviteInput {
  email: string;
  role: "org_admin" | "member";
  team_owner_id?: string;
  team_role?: "team_admin" | "member";
}

export interface Invitation {
  id: string;
  email: string;
  role: "org_admin" | "member";
  team_owner_id: string | null;
  team_name: string | null;
  team_role: "team_admin" | "member" | null;
  invited_by: string;
  created_at: string;
}

/** Playbooks (#1440): rules and recommendations admins publish to a team or the organization. */
export type PlaybookKind = "rule" | "mcp_setup" | "model_default";
export type PlaybookStatus = "candidate" | "active" | "flagged" | "dismissed" | "withdrawn" | "retired";
export type PlaybookRuleKind = "code_prefer" | "review_prefer" | "review_avoid";
export type PlaybookMetric = { kind: "tool_failure_rate"; tool: string } | { kind: "turn_failure_rate" | "denial_rate" | "cost_per_session" };

export interface Playbook {
  playbook_id: string;
  kind: PlaybookKind;
  source: "manual" | "member" | "agent";
  status: PlaybookStatus;
  target_owner_id: string;
  target_kind: "org" | "team";
  title: string;
  text: string;
  rule_kind: PlaybookRuleKind | null;
  path_globs: string[];
  required: boolean;
  reason: string | null;
  primary_metric: PlaybookMetric | null;
  /** A model default's harness and model, or the harness and model that drafted an agent's draft (#1440); else null. */
  harness: string | null;
  model: string | null;
  author_person_id: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  comment: string | null;
  published_at: string | null;
  published_record_id: string | null;
  /** Sessions a playbook points to; an agent's draft keeps what each cited label stood for. */
  evidence?: PlaybookEvidence[];
  /** The live playbook an agent's draft suggests it replaces. */
  replaces_suggested?: string | null;
}

export interface PlaybookEvidence {
  kind: "session" | "finding";
  id: string;
  label?: string;
  text?: string;
}

export type PlaybookPeople = Record<string, { name: string | null; email: string | null }>;

export interface PlaybookInput {
  kind: PlaybookKind;
  target_owner_id: string;
  title: string;
  text: string;
  rule_kind?: PlaybookRuleKind;
  path_globs?: string[];
  required?: boolean;
  reason?: string;
  primary_metric?: PlaybookMetric | null;
  /** Both required for a model default, and refused on any other kind. */
  harness?: string;
  model?: string;
}

/** A live playbook as a member is shown it: what reaches them, not who asked for it or why. */
export type ReachingPlaybook = Pick<
  Playbook,
  "playbook_id" | "kind" | "status" | "target_owner_id" | "target_kind" | "title" | "text" | "rule_kind" | "path_globs" | "required" | "harness" | "model" | "created_at" | "published_at"
>;

export interface PlaybookPublishInput {
  title?: string;
  text?: string;
  required?: boolean;
  comment?: string;
  replaces?: string;
}

export interface PlaybookReview {
  reach: { sessions: number; people: number; days: number };
  context: { tokens: number; live_tokens: number; budget: number };
  /** The desktop's team section without this rule, in UTF-8 bytes, against its cap; and the owner name its line carries. */
  section: { bytes: number; budget: number; owner_name: string | null };
  conflicts: { playbook_id: string; title: string; target_owner_id: string; overlap: number }[];
}

type PlaybookCounts = { sessions: number; people: number };

export interface PlaybookResult {
  computed_at: string;
  adherence: number | null;
  adoption: "adopted" | "not_adopted" | "unknown" | null;
  last_used: string | null;
  never_used: boolean;
  verdict: "measuring" | "likely_helped" | "no_detectable_change" | "likely_hurt" | "not_enough_data";
  reason?: "too_few_sessions" | "too_few_people" | "too_few_observations" | "no_comparison" | "no_metric" | "pretrend" | "not_adopted" | "delivery_unknown";
  estimate?: number;
  interval?: [number, number];
  windows: { before_days: number; after_days: number };
  counts: { treatment: { before: PlaybookCounts; after: PlaybookCounts }; comparison: { before: PlaybookCounts; after: PlaybookCounts } | null };
  novelty?: { weeks_1_2: number | null; weeks_3_4: number | null };
  guardrails: {
    cost_per_session: { before: number | null; after: number | null };
    prs: { before: { merged: number; closed: number }; after: { merged: number; closed: number } };
  };
}

/** Reads a busy answer may send again before the console says so. */
const BUSY_RETRIES = 2;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** The API's own line about what it refused, such as which header a CSV needs. */
    readonly detail: string | null = null,
  ) {
    super(messageFor(code));
  }
}

/** A request body sent as is, with its own content type, such as a CSV file. */
export class RawBody {
  constructor(
    readonly text: string,
    readonly type: string,
  ) {}
}

export interface TokenSource {
  accessToken(): Promise<string>;
  refresh(): Promise<void>;
}

const enc = encodeURIComponent;

function filterQuery(filters: AuditFilters, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra);
  for (const key of ["actor", "action", "from", "to"] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export class Api {
  /** Called when the session cannot go on: signed out, or ended from another device. */
  onSignedOut: ((code: string) => void) | null = null;
  /** How the client waits before reading again after a busy answer; tests replace it. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly config: Pick<ConsoleConfig, "api">,
    private readonly tokens: TokenSource,
    readonly deviceId: string,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  /** The URL for an API path, refused unless it stays on the API's origin. */
  urlFor(path: string): string {
    const url = new URL(path, this.config.api);
    if (url.origin !== this.config.api || !url.pathname.startsWith("/v1/")) {
      throw new ApiError(0, "not_api");
    }
    return url.toString();
  }

  async #send(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
    extra: Record<string, string> = {},
    busyRetries = 0,
  ): Promise<Response> {
    const url = this.urlFor(path);
    let token: string;
    try {
      token = await this.tokens.accessToken();
    } catch (failure) {
      throw this.#refreshFailed(failure);
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "x-bridge-device": this.deviceId,
      accept: "application/json",
      ...extra,
    };
    let payload: string | undefined;
    if (body instanceof RawBody) {
      headers["content-type"] = body.type;
      payload = body.text;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: payload,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new ApiError(0, "network");
    }
    if (response.ok) return response;
    let code = "unknown";
    let detail: string | null = null;
    try {
      const parsed = (await response.json()) as { error?: unknown; detail?: unknown };
      if (typeof parsed.error === "string") code = parsed.error;
      if (typeof parsed.detail === "string") detail = parsed.detail;
    } catch {
      code = "unknown";
    }
    // An access token that expired early: refresh once and try again.
    if (response.status === 401 && code === "unauthorized" && !retried) {
      try {
        await this.tokens.refresh();
      } catch (failure) {
        throw this.#refreshFailed(failure);
      }
      return this.#send(method, path, body, true, extra, busyRetries);
    }
    // Cloudflare turned the read away because a store's queue was long: nothing ran, so read again after the wait asked.
    if (response.status === 503 && (code === "busy" || code === "telemetry_busy") && method === "GET" && busyRetries < BUSY_RETRIES) {
      const seconds = Number(response.headers.get("retry-after"));
      await this.sleep(Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds : 2, 10) * 1000);
      return this.#send(method, path, body, retried, extra, busyRetries + 1);
    }
    if (response.status === 401) this.onSignedOut?.(code);
    throw new ApiError(response.status, code, detail);
  }

  /**
   * A refresh that did not work. WorkOS refusing it ends the session; WorkOS
   * not answering is a network error, and the session may still be good.
   */
  #refreshFailed(failure: unknown): ApiError {
    if (failure instanceof WorkosUnreachable) return new ApiError(0, "network");
    this.onSignedOut?.("unauthorized");
    return new ApiError(401, "unauthorized");
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#send(method, path, body);
    return (await response.json()) as T;
  }

  registerDevice(): Promise<unknown> {
    return this.request("POST", "/v1/devices", { id: this.deviceId, name: "Admin console", platform: "web" });
  }

  /** Revoke this console's own device, which also ends its WorkOS session for Bridge Cloud. */
  async revokeDevice(): Promise<void> {
    await this.#send("DELETE", `/v1/devices/${enc(this.deviceId)}`);
  }

  /** The person and their owners. `profile` is shown, never used for access, as from the desktop. */
  async me(profile?: { email: string; name: string }): Promise<Me> {
    const extra: Record<string, string> = {};
    if (profile) {
      const json = JSON.stringify({ email: profile.email || null, name: profile.name || null });
      const bytes = new TextEncoder().encode(json);
      extra["x-bridge-profile"] = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }
    const response = await this.#send("GET", "/v1/me", undefined, false, extra);
    return (await response.json()) as Me;
  }

  /** Start an organization. The caller becomes its owner. */
  async createOrganization(name: string): Promise<{ id: string; name: string }> {
    const created = await this.request<{ organization: { id: string; name: string } }>("POST", "/v1/organizations", { name });
    return { id: created.organization.id, name: created.organization.name };
  }

  /** Rename an organization; WorkOS takes the name first, for its invitation emails. */
  async renameOrganization(orgId: string, name: string): Promise<{ id: string; name: string }> {
    return (await this.request<{ organization: { id: string; name: string } }>("PATCH", `/v1/organizations/${enc(orgId)}`, { name }))
      .organization;
  }

  /** Leave an organization or team. The only owner of an organization is refused. */
  leave(ownerId: string): Promise<unknown> {
    return this.request("POST", `/v1/owners/${enc(ownerId)}/leave`);
  }

  async teams(orgId: string): Promise<Team[]> {
    return (await this.request<{ teams: Team[] }>("GET", `/v1/organizations/${enc(orgId)}/teams`)).teams;
  }

  async createTeam(orgId: string, name: string, parentOwnerId: string | null): Promise<Team> {
    const body = parentOwnerId ? { name, parent_owner_id: parentOwnerId } : { name };
    return (await this.request<{ team: Team }>("POST", `/v1/organizations/${enc(orgId)}/teams`, body)).team;
  }

  async renameTeam(orgId: string, teamId: string, name: string): Promise<Team> {
    return (await this.request<{ team: Team }>("PATCH", `/v1/organizations/${enc(orgId)}/teams/${enc(teamId)}`, { name })).team;
  }

  async setShareApproval(orgId: string, teamId: string, required: boolean): Promise<Team> {
    return (
      await this.request<{ team: Team }>("PATCH", `/v1/organizations/${enc(orgId)}/teams/${enc(teamId)}`, {
        share_requires_approval: required,
      })
    ).team;
  }

  /** Cap what a team records, or `null` to follow the organization again. */
  async setTeamTelemetryLevel(orgId: string, teamId: string, level: TelemetryLevel | null): Promise<Team> {
    return (
      await this.request<{ team: Team }>("PATCH", `/v1/organizations/${enc(orgId)}/teams/${enc(teamId)}`, {
        telemetry_level: level,
      })
    ).team;
  }

  /** Put someone already in the organization in one of its teams. */
  addTeamMember(orgId: string, teamId: string, personId: string, role: "team_admin" | "member"): Promise<unknown> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/teams/${enc(teamId)}/members`, { person_id: personId, role });
  }

  async deleteTeam(orgId: string, teamId: string, cascade: boolean): Promise<string[]> {
    const query = cascade ? "?cascade=true" : "";
    const answer = await this.request<{ deleted_owner_ids: string[] }>(
      "DELETE",
      `/v1/organizations/${enc(orgId)}/teams/${enc(teamId)}${query}`,
    );
    return answer.deleted_owner_ids;
  }

  /** Each open seat's ROI verdict over the last 30 days (Team Dashboard 17). */
  seatRoi(orgId: string): Promise<SeatRoi> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/seats/roi`);
  }

  /** Every ingest key, live and revoked, newest first. */
  async ingestKeys(orgId: string): Promise<IngestKey[]> {
    return (await this.request<{ keys: IngestKey[] }>("GET", `/v1/organizations/${enc(orgId)}/ingest-keys`)).keys;
  }

  /** A new key and its token, which no later answer repeats. */
  createIngestKey(orgId: string, input: IngestKeyInput): Promise<{ key: IngestKey; token: string }> {
    return this.request<{ key: IngestKey; token: string }>("POST", `/v1/organizations/${enc(orgId)}/ingest-keys`, input);
  }

  async revokeIngestKey(orgId: string, keyId: string): Promise<IngestKey> {
    return (await this.request<{ key: IngestKey }>("DELETE", `/v1/organizations/${enc(orgId)}/ingest-keys/${enc(keyId)}`)).key;
  }

  /** Where OpenTelemetry exporters send, without the signal's own path. */
  otlpBase(): string {
    return this.urlFor("/v1/otlp").replace(/\/$/, "");
  }

  /** One page of the seat ledger: open, ended or all seats, newest start first. */
  seats(orgId: string, status: "open" | "ended" | "all", cursor?: string): Promise<SeatList> {
    const params = new URLSearchParams({ status });
    if (cursor) params.set("cursor", cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/seats?${params.toString()}`);
  }

  async openSeat(orgId: string, input: SeatInput): Promise<Seat> {
    return (await this.request<{ seat: Seat }>("POST", `/v1/organizations/${enc(orgId)}/seats`, input)).seat;
  }

  /** End a seat; `endedOn` is its first day without it, today when left out. */
  async endSeat(orgId: string, seatId: string, endedOn?: string): Promise<Seat> {
    const body = endedOn ? { ended_on: endedOn } : {};
    return (await this.request<{ seat: Seat }>("POST", `/v1/organizations/${enc(orgId)}/seats/${enc(seatId)}:end`, body)).seat;
  }

  /** A new plan, price or payer from `on` (today when left out): ends the seat and opens its successor. */
  changeSeat(orgId: string, seatId: string, input: SeatFieldsInput & { on?: string }): Promise<{ ended: Seat; seat: Seat }> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/seats/${enc(seatId)}:change`, input);
  }

  /** Check a seat CSV row by row; stores nothing. */
  previewSeatImport(orgId: string, csv: string): Promise<SeatImportPreview> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/seats:import?dry_run=1`, new RawBody(csv, "text/csv"));
  }

  /** Import a seat CSV: every seat, or none when a row is bad. */
  async importSeats(orgId: string, csv: string): Promise<number> {
    return (await this.request<{ imported: number }>("POST", `/v1/organizations/${enc(orgId)}/seats:import`, new RawBody(csv, "text/csv"))).imported;
  }

  async detectedSeats(orgId: string): Promise<DetectedSeat[]> {
    return (await this.request<{ detected: DetectedSeat[] }>("GET", `/v1/organizations/${enc(orgId)}/seats/detected`)).detected;
  }

  /** The decision queue: open items oldest first, or the last decided ones, with the last applied run. */
  decisions(orgId: string, status: "open" | "history"): Promise<DecisionList> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/decisions?status=${status}`);
  }

  /** Run the plan rules now; `dryRun` previews and writes nothing. */
  runDecisions(orgId: string, dryRun: boolean): Promise<{ report: DecisionRunReport; people: DecisionPeople }> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/decisions:run${dryRun ? "?dry_run=1" : ""}`);
  }

  async decisionSettings(orgId: string): Promise<DecisionSettings> {
    return (await this.request<{ settings: DecisionSettings }>("GET", `/v1/organizations/${enc(orgId)}/decisions/settings`)).settings;
  }

  async updateDecisionSettings(orgId: string, patch: Partial<DecisionSettings>): Promise<DecisionSettings> {
    return (await this.request<{ settings: DecisionSettings }>("PUT", `/v1/organizations/${enc(orgId)}/decisions/settings`, patch)).settings;
  }

  /** Approve a decision: a plan change or new seat with its plan and price, a cancel on a day. */
  approveDecision(orgId: string, decisionId: string, input: DecisionApprovalInput): Promise<{ decision: Decision; ended: Seat | null; seat: Seat | null }> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/decisions/${enc(decisionId)}:approve`, input);
  }

  async holdDecision(orgId: string, decisionId: string): Promise<Decision> {
    return (await this.request<{ decision: Decision }>("POST", `/v1/organizations/${enc(orgId)}/decisions/${enc(decisionId)}:hold`, {})).decision;
  }

  async dismissDecision(orgId: string, decisionId: string, comment: string | null): Promise<Decision> {
    return (await this.request<{ decision: Decision }>("POST", `/v1/organizations/${enc(orgId)}/decisions/${enc(decisionId)}:dismiss`, comment ? { comment } : {})).decision;
  }

  /** The caller's own seats and seat requests, and the plans they may ask for. */
  myDecisions(orgId: string): Promise<MyDecisions> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/decisions/mine`);
  }

  async requestDecision(orgId: string, input: DecisionRequestInput): Promise<Decision> {
    return (await this.request<{ decision: Decision }>("POST", `/v1/organizations/${enc(orgId)}/decisions/requests`, input)).decision;
  }

  async withdrawDecision(orgId: string, decisionId: string): Promise<Decision> {
    return (await this.request<{ decision: Decision }>("POST", `/v1/organizations/${enc(orgId)}/decisions/${enc(decisionId)}:withdraw`, {})).decision;
  }

  /** This month's budgets the caller may read, where each stands, and what they may budget. */
  budgets(orgId: string): Promise<BudgetList> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/budgets`);
  }

  createBudget(orgId: string, input: BudgetInput): Promise<BudgetSaved> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/budgets`, input);
  }

  /** Change the amount, thresholds or channels; `channels` replaces the list. */
  updateBudget(orgId: string, budgetId: string, patch: Partial<Omit<BudgetInput, "target_kind" | "target_id">>): Promise<BudgetSaved> {
    return this.request("PATCH", `/v1/organizations/${enc(orgId)}/budgets/${enc(budgetId)}`, patch);
  }

  async archiveBudget(orgId: string, budgetId: string): Promise<Budget> {
    return (await this.request<{ budget: Budget }>("POST", `/v1/organizations/${enc(orgId)}/budgets/${enc(budgetId)}:archive`)).budget;
  }

  /** What needs attention, as far as the caller may see it. `all` adds what was acknowledged or is over. */
  /** Playbooks (#1440) in one tab of the queue: `candidates`, `active` (with flagged), `flagged` or `closed`. */
  playbooks(orgId: string, status: "candidates" | "active" | "flagged" | "closed"): Promise<{ playbooks: Playbook[]; people: PlaybookPeople; scope: "organization" | "teams" }> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/playbooks?status=${status}`);
  }

  /** The caller's own proposals and the live playbooks that reach them. */
  myPlaybooks(orgId: string): Promise<{ proposals: Playbook[]; active: ReachingPlaybook[]; max_open_proposals: number }> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/playbooks/mine`);
  }

  /** An admin writes one by hand; `publish` publishes it at once. */
  async createPlaybook(orgId: string, input: PlaybookInput, publish: boolean): Promise<Playbook> {
    return (await this.request<{ playbook: Playbook }>("POST", `/v1/organizations/${enc(orgId)}/playbooks`, { ...input, publish, via: "web" })).playbook;
  }

  /** A member proposes one for an admin to decide. */
  async proposePlaybook(orgId: string, input: PlaybookInput): Promise<Playbook> {
    return (await this.request<{ playbook: Playbook }>("POST", `/v1/organizations/${enc(orgId)}/playbooks/proposals`, { ...input, via: "web" })).playbook;
  }

  async publishPlaybook(orgId: string, playbookId: string, input: PlaybookPublishInput): Promise<Playbook> {
    return (await this.request<{ playbook: Playbook }>("POST", `/v1/organizations/${enc(orgId)}/playbooks/${enc(playbookId)}:publish`, { ...input, via: "web" })).playbook;
  }

  /** Dismiss, withdraw, retire or keep one; `comment` is what its author sees. */
  async decidePlaybook(orgId: string, playbookId: string, verb: "dismiss" | "withdraw" | "retire" | "keep", comment: string | null): Promise<Playbook> {
    const body = verb === "withdraw" || comment === null ? { via: "web" } : { comment, via: "web" };
    return (await this.request<{ playbook: Playbook }>("POST", `/v1/organizations/${enc(orgId)}/playbooks/${enc(playbookId)}:${verb}`, body)).playbook;
  }

  reviewPlaybook(orgId: string, playbookId: string): Promise<PlaybookReview> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/playbooks/${enc(playbookId)}/review`);
  }

  playbookResults(orgId: string, playbookId: string): Promise<{ result: PlaybookResult | null; flag_reason: "hurt" | "unused" | null }> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/playbooks/${enc(playbookId)}/results`);
  }

  findings(orgId: string, query: { status: "open" | "all"; person?: string }): Promise<FindingList> {
    const params = new URLSearchParams({ status: query.status });
    if (query.person) params.set("person", query.person);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/findings?${params.toString()}`);
  }

  /** Acknowledge a finding, or open it again. */
  async setFindingStatus(orgId: string, findingId: string, status: "acknowledged" | "open"): Promise<Finding> {
    return (await this.request<{ finding: Finding }>("PATCH", `/v1/organizations/${enc(orgId)}/telemetry/findings/${enc(findingId)}`, { status })).finding;
  }

  /** The rules' thresholds and which are on. Org owners and admins only. */
  findingSettings(orgId: string): Promise<FindingSettingsView> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/findings/settings`);
  }

  /** Change the settings given; the rest stay. */
  async updateFindingSettings(orgId: string, patch: Partial<FindingSettings>): Promise<FindingSettings> {
    return (await this.request<{ settings: FindingSettings }>("PUT", `/v1/organizations/${enc(orgId)}/telemetry/findings/settings`, patch)).settings;
  }

  /** Insights the caller may read, newest period first; `scope` narrows to one. */
  insights(orgId: string, query: { scope?: string; cursor?: string } = {}): Promise<InsightList> {
    const params = new URLSearchParams();
    if (query.scope) params.set("scope", query.scope);
    if (query.cursor) params.set("cursor", query.cursor);
    const text = params.toString();
    return this.request("GET", `/v1/organizations/${enc(orgId)}/insights${text ? `?${text}` : ""}`);
  }

  /** Where the weekly org digest goes. Org owners and admins only. */
  insightSettings(orgId: string): Promise<InsightSettingsView> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/insights/settings`);
  }

  /** Replace the digest channels; `{channel_id}` keeps a stored one with its secrets. */
  updateInsightSettings(orgId: string, channels: BudgetChannelInput[]): Promise<InsightSettingsSaved> {
    return this.request("PUT", `/v1/organizations/${enc(orgId)}/insights/settings`, { channels });
  }

  async people(orgId: string): Promise<PersonRow[]> {
    return (await this.request<{ people: PersonRow[] }>("GET", `/v1/organizations/${enc(orgId)}/people`)).people;
  }

  async invite(orgId: string, input: InviteInput): Promise<{ email: string }> {
    return (await this.request<{ invitation: { email: string } }>("POST", `/v1/organizations/${enc(orgId)}/invitations`, input))
      .invitation;
  }

  async invitations(orgId: string): Promise<Invitation[]> {
    return (await this.request<{ invitations: Invitation[] }>("GET", `/v1/organizations/${enc(orgId)}/invitations`)).invitations;
  }

  resendInvitation(orgId: string, invitationId: string): Promise<unknown> {
    return this.request("POST", `/v1/organizations/${enc(orgId)}/invitations/${enc(invitationId)}/resend`);
  }

  cancelInvitation(orgId: string, invitationId: string): Promise<unknown> {
    return this.request("DELETE", `/v1/organizations/${enc(orgId)}/invitations/${enc(invitationId)}`);
  }

  changeRole(ownerId: string, personId: string, role: Role): Promise<unknown> {
    return this.request("PATCH", `/v1/owners/${enc(ownerId)}/members/${enc(personId)}`, { role });
  }

  removeMember(ownerId: string, personId: string): Promise<unknown> {
    return this.request("DELETE", `/v1/owners/${enc(ownerId)}/members/${enc(personId)}`);
  }

  signInStatus(orgId: string): Promise<SignInStatus> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/sign_in`);
  }

  async portalLink(orgId: string, intent: PortalIntent): Promise<string> {
    return (await this.request<{ link: string }>("POST", `/v1/organizations/${enc(orgId)}/admin_portal`, { intent })).link;
  }

  async policy(orgId: string): Promise<Policy> {
    return (await this.request<{ policy: Policy }>("GET", `/v1/organizations/${enc(orgId)}/policy`)).policy;
  }

  async updatePolicy(orgId: string, patch: PolicyPatch): Promise<Policy> {
    return (await this.request<{ policy: Policy }>("PATCH", `/v1/organizations/${enc(orgId)}/policy`, patch)).policy;
  }

  async removeForbidden(orgId: string): Promise<Record<string, number>> {
    return (await this.request<{ removed: Record<string, number> }>("POST", `/v1/organizations/${enc(orgId)}/policy/remove_records`))
      .removed;
  }

  /** Every record in an owner, following pages to the end. */
  async allRecords(ownerId: string): Promise<CloudRecord[]> {
    const out: CloudRecord[] = [];
    let after = 0;
    for (;;) {
      const page = await this.request<{ records: CloudRecord[]; next_after: number; has_more: boolean }>(
        "GET",
        `/v1/owners/${enc(ownerId)}/records?after=${after}&limit=500`,
      );
      out.push(...page.records);
      if (!page.has_more || page.next_after <= after) return out;
      after = page.next_after;
    }
  }

  /** The shared skills on a team or the organization, newest first. */
  async skills(ownerId: string): Promise<SharedSkill[]> {
    return (await this.request<{ skills: SharedSkill[] }>("GET", `/v1/owners/${enc(ownerId)}/skills`)).skills;
  }

  async removeSkill(ownerId: string, skillId: string): Promise<void> {
    await this.request("DELETE", `/v1/owners/${enc(ownerId)}/skills/${enc(skillId)}`);
  }

  async setLocked(ownerId: string, collection: string, recordId: string, locked: boolean): Promise<CloudRecord> {
    const action = locked ? "lock" : "unlock";
    return (
      await this.request<{ record: CloudRecord }>(
        "POST",
        `/v1/owners/${enc(ownerId)}/records/${enc(collection)}/${enc(recordId)}/${action}`,
      )
    ).record;
  }

  telemetryAccess(orgId: string): Promise<TelemetryAccess> {
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/access`);
  }

  telemetryPerson(orgId: string, personId: string, range?: { from: string; to: string }): Promise<PersonUsage> {
    const query = range ? `?${new URLSearchParams(range).toString()}` : "";
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/people/${enc(personId)}${query}`);
  }

  telemetryPeople(orgId: string, query: PeopleQuery): Promise<PeopleList> {
    const params = new URLSearchParams({ from: query.from, to: query.to });
    if (query.team) params.set("team", query.team);
    if (query.sort) params.set("sort", query.sort);
    if (query.dir) params.set("dir", query.dir);
    if (query.limit) params.set("limit", String(query.limit));
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/people?${params.toString()}`);
  }

  /** One person's sessions that called a model, newest first. */
  telemetrySessions(
    orgId: string,
    query: { from: string; to: string; person_id: string; cursor?: string; limit?: number },
  ): Promise<{ sessions: SessionRow[]; next_cursor: string | null }> {
    const params = new URLSearchParams({ from: query.from, to: query.to, person_id: query.person_id, called_model: "1" });
    params.set("limit", String(query.limit ?? 20));
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/sessions?${params.toString()}`);
  }

  /** The sessions explorer (#1432): any session in the caller's scope, filtered and sorted on the server. */
  telemetrySessionList(orgId: string, query: SessionsQuery): Promise<SessionsPage> {
    const params = new URLSearchParams({ from: query.from, to: query.to, limit: String(query.limit ?? 50) });
    for (const key of ["person_id", "team", "harness", "repo", "sort", "cursor"] as const) {
      const value = query[key];
      if (value) params.set(key, value);
    }
    if (query.text) params.set("text", "1");
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/sessions?${params.toString()}`);
  }

  /** One session's counts and person; `personId` picks it when two people share its id. */
  telemetrySession(orgId: string, sessionId: string, personId?: string | null): Promise<{ level: TelemetryLevel; session: SessionListRow }> {
    const query = personId ? `?${new URLSearchParams({ person_id: personId }).toString()}` : "";
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/sessions/${enc(sessionId)}${query}`);
  }

  telemetrySessionEvents(orgId: string, sessionId: string, query: { person_id?: string | null; cursor?: string }): Promise<TimelinePage> {
    const params = new URLSearchParams();
    if (query.person_id) params.set("person_id", query.person_id);
    if (query.cursor) params.set("cursor", query.cursor);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/sessions/${enc(sessionId)}/events${suffix}`);
  }

  /** One event's text. The server writes an audit row for every answer, so call it only when someone asks to read. */
  telemetryText(orgId: string, sessionId: string, eventId: string, personId?: string | null): Promise<EventText> {
    const params = new URLSearchParams({ event_id: eventId });
    if (personId) params.set("person_id", personId);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/sessions/${enc(sessionId)}/text?${params.toString()}`);
  }

  /** Search prompt text. Every call is an audit row. */
  telemetrySearch(orgId: string, query: { q: string; from: string; to: string; cursor?: string }): Promise<PromptSearch> {
    const params = new URLSearchParams({ q: query.q, from: query.from, to: query.to, limit: "20" });
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/search?${params.toString()}`);
  }

  telemetryRepositories(orgId: string, range: { from: string; to: string }): Promise<{ repositories: RepositoryUsage[]; next_cursor: string | null }> {
    const params = new URLSearchParams({ ...range, limit: "200" });
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/repositories?${params.toString()}`);
  }

  telemetryOverview(orgId: string, range?: { from: string; to: string }): Promise<{ totals: UsageTotals; people_reporting: number }> {
    const query = range ? `?${new URLSearchParams(range).toString()}` : "";
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/overview${query}`);
  }

  telemetryBoard(orgId: string, query: BoardQuery): Promise<Board> {
    const params = new URLSearchParams({ from: query.from, to: query.to });
    if (query.team) params.set("team", query.team);
    if (query.harness) params.set("harness", query.harness);
    if (query.tz) params.set("tz", query.tz);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/overview?${params.toString()}`);
  }

  telemetryTeams(orgId: string, range?: { from: string; to: string }): Promise<{ teams: TeamUsage[]; next_cursor: string | null }> {
    const params = new URLSearchParams({ limit: "200" });
    if (range) {
      params.set("from", range.from);
      params.set("to", range.to);
    }
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/teams?${params.toString()}`);
  }

  /** The Team usage table (#1433): every team in the caller's scope, in tree order. */
  telemetryTeamUsage(
    orgId: string,
    query: { from: string; to: string; attribution: Attribution; cursor?: string; limit?: number },
  ): Promise<TeamUsageList> {
    const params = new URLSearchParams({ from: query.from, to: query.to, attribution: query.attribution, limit: String(query.limit ?? 50) });
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/team-usage?${params.toString()}`);
  }

  /** One team's page; `cursor` pages its members. */
  telemetryTeamUsagePage(
    orgId: string,
    teamId: string,
    query: { from: string; to: string; attribution: Attribution; cursor?: string; limit?: number },
  ): Promise<TeamUsagePage> {
    const params = new URLSearchParams({ from: query.from, to: query.to, attribution: query.attribution, limit: String(query.limit ?? 50) });
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/team-usage/${enc(teamId)}?${params.toString()}`);
  }

  /** The Repositories table (#1433), sorted on the server. */
  telemetryRepositoryUsage(
    orgId: string,
    query: { from: string; to: string; sort: RepositorySort; cursor?: string; limit?: number },
  ): Promise<RepositoryList> {
    const params = new URLSearchParams({ from: query.from, to: query.to, sort: query.sort, limit: String(query.limit ?? 50) });
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/repository-usage?${params.toString()}`);
  }

  /** Outcomes (Team Dashboard 17): the pull requests first linked in the range and what became of them. */
  outcomes(orgId: string, query: { from: string; to: string }): Promise<Outcomes> {
    const params = new URLSearchParams({ from: query.from, to: query.to });
    return this.request("GET", `/v1/organizations/${enc(orgId)}/outcomes?${params.toString()}`);
  }

  /** One repository's page; `repo` is `owner/name`, and `cursor` pages its people. */
  telemetryRepositoryPage(orgId: string, repo: string, query: { from: string; to: string; cursor?: string; limit?: number }): Promise<RepositoryPage> {
    const [owner = "", name = ""] = repo.split("/");
    const params = new URLSearchParams({ from: query.from, to: query.to, limit: String(query.limit ?? 50) });
    if (query.cursor) params.set("cursor", query.cursor);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/telemetry/repository-usage/${enc(owner)}/${enc(name)}?${params.toString()}`);
  }

  audit(orgId: string, filters: AuditFilters, after?: string): Promise<{ events: AuditEvent[]; next_after: string | null }> {
    const extra: Record<string, string> = { limit: "50" };
    if (after) extra.after = after;
    return this.request("GET", `/v1/organizations/${enc(orgId)}/audit${filterQuery(filters, extra)}`);
  }

  /** Recorded agent work as the file the API names: events as JSON lines, or the daily rollups as CSV. */
  async exportTelemetry(orgId: string, query: TelemetryExportQuery): Promise<{ blob: Blob; filename: string }> {
    const { response, filename } = await this.#telemetryExport(orgId, query);
    return { blob: await response.blob(), filename };
  }

  /** The same export as it arrives, for a caller that writes it straight to a file. */
  async exportTelemetryStream(orgId: string, query: TelemetryExportQuery): Promise<{ body: ReadableStream<Uint8Array>; filename: string }> {
    const { response, filename } = await this.#telemetryExport(orgId, query);
    if (!response.body) throw new ApiError(0, "network");
    return { body: response.body, filename };
  }

  async #telemetryExport(orgId: string, query: TelemetryExportQuery): Promise<{ response: Response; filename: string }> {
    const response = await this.#send("GET", telemetryExportPath(orgId, query));
    const disposition = response.headers.get("content-disposition") ?? "";
    return { response, filename: /filename="([^"]+)"/.exec(disposition)?.[1] ?? telemetryExportName(query) };
  }

  /** Delete one person's recorded agent work: an org owner's call, or the person's own when the policy allows. */
  deletePersonTelemetry(orgId: string, personId: string): Promise<PersonDeletion> {
    return this.request("DELETE", `/v1/organizations/${enc(orgId)}/telemetry/people/${enc(personId)}`);
  }

  /** Erase all of the organization's recorded agent work; `confirm` is its name, exactly. */
  async eraseTelemetry(orgId: string, confirm: string): Promise<{ events: number; bodies: number }> {
    return (await this.request<{ erased: { events: number; bodies: number } }>("POST", `/v1/organizations/${enc(orgId)}/telemetry:erase`, { confirm }))
      .erased;
  }

  /** The organization's artifacts, newest change first. */
  orgArtifacts(orgId: string, filters: OrgArtifactFilters, after?: string): Promise<{ artifacts: OrgArtifact[]; next_after: string | null }> {
    const params = new URLSearchParams({ limit: "50" });
    for (const key of ["visibility", "has_public_link", "takedown", "q"] as const) {
      const value = filters[key];
      if (value) params.set(key, value);
    }
    if (after) params.set("after", after);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/artifacts?${params.toString()}`);
  }

  /** An admin override on one artifact. `takedown` needs a reason. */
  async orgArtifactAction(orgId: string, artifactId: string, action: OrgArtifactAction, reason?: string): Promise<void> {
    const base = `/v1/organizations/${enc(orgId)}/artifacts/${enc(artifactId)}`;
    if (action === "delete") await this.request("DELETE", base);
    else if (action === "takedown") await this.request("POST", `${base}/takedown`, { reason });
    else if (action === "clear") await this.request("POST", `${base}/takedown:clear`, {});
    else await this.request("POST", `${base}/unpublish`, {});
  }

  orgReports(orgId: string, status: ReportStatus, after?: string): Promise<{ reports: OrgReport[]; next_after: string | null }> {
    const params = new URLSearchParams({ status, limit: "50" });
    if (after) params.set("after", after);
    return this.request("GET", `/v1/organizations/${enc(orgId)}/artifact-reports?${params.toString()}`);
  }

  /** Dismiss a report, or take its page down (which closes every open report on it). */
  async resolveOrgReport(orgId: string, reportId: string, action: "dismiss" | "takedown", reason?: string): Promise<void> {
    await this.request("POST", `/v1/organizations/${enc(orgId)}/artifact-reports/${enc(reportId)}/resolve`, action === "takedown" ? { action, reason } : { action });
  }

  /** The whole log for these filters, as the file the API names. */
  async exportAudit(orgId: string, filters: AuditFilters, format: "csv" | "jsonl"): Promise<{ blob: Blob; filename: string }> {
    const response = await this.#send("GET", `/v1/organizations/${enc(orgId)}/audit/export${filterQuery(filters, { format })}`);
    const disposition = response.headers.get("content-disposition") ?? "";
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `bridge-audit.${format}`;
    return { blob: await response.blob(), filename };
  }
}
