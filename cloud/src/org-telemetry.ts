import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { TelemetryLevel } from "./policy";
import { newWrappedKey, openBody, sealBody, unwrapKey, wrappingKeyBytes, type WrappedKey } from "./telemetry-content";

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
  "prompt",
  "reply",
  "tool.io",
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

export interface PullRequest {
  repo?: string;
  number?: number;
  state?: string;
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

/**
 * Answers from a store asked about an organization it does not belong to.
 * The Worker addresses each store by its organization id, so this is a bug,
 * never a person's doing; it stores and reads nothing.
 */
export interface OtherOrganization {
  refused: "another_organization";
}

const otherOrganization: OtherOrganization = { refused: "another_organization" };

/** Text longer than this many UTF-8 bytes goes to R2; shorter stays in the row. */
export const INLINE_TEXT_BYTES = 2048;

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
];

/** The organization this object belongs to, set by its first call. */
const ORG_KEY = "org_id";
/** The organization's data key for bodies in R2, wrapped by the Worker secret. */
const DATA_KEY = "content_key";

const textBytes = (text: string) => new TextEncoder().encode(text).byteLength;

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

function rollupUpsert(table: string, keys: readonly string[]): string {
  const columns = [...keys, ...COUNTERS, ...SUMS];
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
    ON CONFLICT (${keys.join(", ")}) DO UPDATE SET
    ${[...COUNTERS.map((column) => `${column} = ${column} + excluded.${column}`), ...SUMS.map(addSum)].join(",\n    ")}`;
}

const DAILY_UPSERT = rollupUpsert("rollup_daily", ["day", "person_id", "harness", "model", "repo", "billing_mode"]);
const TEAM_UPSERT = rollupUpsert("rollup_team_daily", ["day", "team_id", "harness", "model", "repo", "billing_mode"]);

const SESSION_UPSERT = `INSERT INTO sessions (person_id, session_id, harness, repo, started_at, first_at, ended_at,
    turns, tokens_total, estimated_microusd, tool_calls, tool_failures, denials, has_text)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    has_text = MAX(has_text, excluded.has_text)`;

const QUOTA_UPSERT = `INSERT INTO quota_latest (person_id, harness, "window", used_percent, resets_at, plan, at, event_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (person_id, harness, "window") DO UPDATE SET
    used_percent = excluded.used_percent,
    resets_at = excluded.resets_at,
    plan = excluded.plan,
    at = excluded.at,
    event_id = excluded.event_id
  WHERE excluded.at > quota_latest.at OR (excluded.at = quota_latest.at AND excluded.event_id > quota_latest.event_id)`;

const json = (value: object | undefined) => (value === undefined ? null : JSON.stringify(value));

/** The sum of the token fields a turn reported, or null when it reported none. */
function tokensTotal(tokens: Tokens | undefined): number | null {
  const values = TOKEN_FIELDS.map((field) => tokens?.[field]).filter((value) => value !== undefined);
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
}

export class OrgTelemetry extends DurableObject<Env> {
  /** Ingests run one at a time, so the duplicate check, R2 write and insert act as one step. */
  private queue: Promise<unknown> = Promise.resolve();
  private dataKey: CryptoKey | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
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

  /** The organization's data key, made on first use. Throws when the secret is missing. */
  private async contentKey(orgId: string): Promise<CryptoKey> {
    if (this.dataKey) return this.dataKey;
    const wrapping = wrappingKeyBytes(this.env.TELEMETRY_CONTENT_KEY);
    if (!wrapping) throw new Error("telemetry_content_unavailable");
    const kv = this.ctx.storage.kv;
    if (kv.get<WrappedKey>(DATA_KEY) === undefined) {
      const made = await newWrappedKey(wrapping, orgId);
      // Two first uses can both make one; the first stored wins.
      if (kv.get<WrappedKey>(DATA_KEY) === undefined) kv.put(DATA_KEY, made);
    }
    const stored = kv.get<WrappedKey>(DATA_KEY);
    if (!stored) throw new Error("telemetry_content_unavailable");
    this.dataKey = await unwrapKey(wrapping, orgId, stored);
    return this.dataKey;
  }

  private stored(eventId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM events WHERE event_id = ?", eventId).toArray().length > 0;
  }

  /**
   * Store a batch. An event id already stored is a duplicate whatever its body
   * and changes nothing. Rollups move in the same transaction as the rows
   * they come from, so they always equal a recount of `events`.
   */
  async ingest(source: IngestSource, events: TelemetryEvent[]): Promise<IngestResult | OtherOrganization> {
    return this.serial(async () => {
      if (!this.claim(source.orgId)) return otherOrganization;
      const from = { ...source, teamIds: [...new Set(source.teamIds)].toSorted() };
      const seen = new Set<string>();
      const fresh = events.filter((event) => {
        if (seen.has(event.event_id)) return false;
        seen.add(event.event_id);
        return !this.stored(event.event_id);
      });
      const refs = new Map<string, string>();
      for (const event of fresh) {
        if (event.text === undefined || textBytes(event.text) <= INLINE_TEXT_BYTES) continue;
        const key = contentObjectKey(source.orgId, event);
        const body = await sealBody(await this.contentKey(source.orgId), key, event.text);
        await this.env.TELEMETRY_CONTENT.put(key, body);
        refs.set(event.event_id, key);
      }
      let accepted = 0;
      this.ctx.storage.transactionSync(() => {
        for (const event of fresh) {
          if (this.insert(from, event, refs.get(event.event_id) ?? null)) {
            accepted += 1;
            this.rollUp(from, event);
          }
        }
      });
      return { accepted, duplicates: events.length - accepted };
    });
  }

  private insert(source: IngestSource, event: TelemetryEvent, textRef: string | null): boolean {
    const cursor = this.ctx.storage.sql.exec(
      `INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, turn_id, origin,
         harness, harness_version, model, serving_model, billing_mode, repo, tokens, cost, quota, tool,
         approval, pr, text_inline, text_ref, level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      textRef === null ? (event.text ?? null) : null,
      textRef,
      source.level,
    );
    return cursor.rowsWritten > 0;
  }

  private rollUp(source: IngestSource, event: TelemetryEvent): void {
    const sql = this.ctx.storage.sql;
    const harness = event.harness ?? "";
    const measures = measuresOf(event);
    if (measures) {
      const values = [...COUNTERS.map((column) => measures[column]), ...SUMS.map((column) => measures[column])];
      const dims = [event.harness ?? "", event.model ?? "", event.repo ?? "", event.billing_mode ?? ""];
      const day = event.at.slice(0, 10);
      sql.exec(DAILY_UPSERT, day, source.personId, ...dims, ...values);
      for (const teamId of source.teamIds) sql.exec(TEAM_UPSERT, day, teamId, ...dims, ...values);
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
        event.kind === "tool.completed" ? 1 : 0,
        event.kind === "tool.completed" && event.tool?.success === false ? 1 : 0,
        event.kind === "approval.decided" && event.approval?.decision === "deny" ? 1 : 0,
        event.text !== undefined ? 1 : 0,
      );
    }
  }

  /**
   * An event's text, decrypted when it lives in R2; null when there is none or
   * the body is missing or does not open. Not on any route yet: the slice
   * that shows text audits every read (#1424 rule 7).
   */
  async readText(orgId: string, eventId: string): Promise<string | null> {
    if (!this.claim(orgId)) return null;
    const row = this.ctx.storage.sql
      .exec<{ text_inline: string | null; text_ref: string | null }>(
        "SELECT text_inline, text_ref FROM events WHERE event_id = ?",
        eventId,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.text_ref === null) return row.text_inline;
    const object = await this.env.TELEMETRY_CONTENT.get(row.text_ref);
    if (!object) return null;
    return openBody(await this.contentKey(orgId), row.text_ref, new Uint8Array(await object.arrayBuffer()));
  }
}
