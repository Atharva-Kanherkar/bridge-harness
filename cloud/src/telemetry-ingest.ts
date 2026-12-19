import { telemetrySource } from "./directory";
import { badRequest, HttpError, json, OVERLOADED_RETRY_S, storeOverloaded, telemetryBusy } from "./http";
import {
  EVENT_KINDS,
  FAILURE_REASONS,
  INLINE_TEXT_BYTES,
  MAX_DELIVERED_RULES,
  TOKEN_FIELDS,
  type Account,
  type Approval,
  type Cost,
  type DeliveredRule,
  type PullRequest,
  type Quota,
  type TelemetryEvent,
  type Tokens,
  type ToolUse,
  type TurnFailure,
} from "./org-telemetry";
import { effectiveTelemetry, publicPolicy, repositoryMatches, type TelemetryLevel } from "./policy";
import type { Context } from "./routes";
import { wrappingKeyBytes } from "./telemetry-content";
import { retentionCutoff } from "./telemetry-lifecycle";
import { readJson, strictQuery } from "./validate";

/**
 * `POST /v1/telemetry:ingest`: a device hands over a batch of agent telemetry
 * (event contract v1, #1424). The server decides who it is about and where it
 * goes: the person from the token, the organization and teams from the
 * directory, the device from the header. It then drops every field the
 * organization's level and repository scope do not allow (rule 2) before the
 * organization's store sees the batch.
 */

export const INGEST_LIMITS = {
  maxEvents: 500,
  maxBodyBytes: 1024 * 1024,
  maxTextBytes: 16 * 1024,
  maxAheadMs: 24 * 60 * 60 * 1000,
  maxAgeMs: 730 * 24 * 60 * 60 * 1000,
  /** Any token, cost, duration or number: far past any real turn, and small enough that one turn's token total stays exact. */
  maxCount: 1_000_000_000_000,
  /** Texts long enough for R2 that one batch may keep, so one batch holds the store briefly. */
  maxLongTexts: 64,
} as const;

const EVENT_KEYS = new Set([
  "event_id",
  "kind",
  "at",
  "device_id",
  "session_id",
  "turn_id",
  "origin",
  "harness",
  "harness_version",
  "account",
  "model",
  "serving_model",
  "tokens",
  "cost",
  "billing_mode",
  "quota",
  "repo",
  "tool",
  "approval",
  "pr",
  "failure",
  "rules",
  "text",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BRIDGE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const REPO = /^([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})$/;
/** A path segment a URL would resolve away. */
const isDotSegment = (value: string) => value === "." || value === "..";

const ORIGINS = ["bridge", "import", "otlp"] as const;
const HARNESSES = ["claude", "codex", "opencode", "cursor", "pi", "grok", "antigravity", "gemini", "other"] as const;
const BILLING_MODES = ["subscription", "api_key", "local", "unknown"] as const;
const WINDOWS = ["5h", "7d", "7d_model"] as const;
const TOOL_KINDS = ["builtin", "mcp", "skill", "subagent"] as const;
const DECISIONS = ["allow", "deny", "auto"] as const;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Printable: no control character, and not blank. */
function printable(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return value.trim().length > 0;
}

function shortText(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !printable(value)) {
    throw badRequest(`${where}: printable text of 1 to ${max} characters`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, where: string, options: readonly T[]): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
    throw badRequest(`${where}: one of ${options.join(", ")}`);
  }
  return value as T;
}

function count(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > INGEST_LIMITS.maxCount) {
    throw badRequest(`${where}: a whole number from 0 to ${INGEST_LIMITS.maxCount}`);
  }
  return value;
}

function bridgeId(value: unknown, where: string): string {
  if (typeof value !== "string" || !BRIDGE_ID.test(value) || isDotSegment(value)) {
    throw badRequest(`${where}: 1 to 128 of letters, digits, '.', '_', ':' or '-', not '.' or '..'`);
  }
  return value;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysIn(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
}

/** Whether the written date, time and offset exist: `Date.parse` rolls 2026-02-31 over to March. */
function realMoment(match: RegExpExecArray): boolean {
  const part = (index: number) => Number(match[index] ?? 0);
  const month = part(2);
  const day = part(3);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysIn(part(1), month) &&
    part(4) <= 23 &&
    part(5) <= 59 &&
    part(6) <= 59 &&
    part(7) <= 23 &&
    part(8) <= 59
  );
}

/** An RFC 3339 moment as ISO 8601 UTC, so a day or hour is a prefix of it. */
function moment(value: unknown, where: string): { iso: string; ms: number } {
  const match = typeof value === "string" ? RFC3339.exec(value) : null;
  const ms = match && realMoment(match) ? Date.parse(match[0]) : Number.NaN;
  const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : "";
  // An offset can carry 0000-01-01 or 9999-12-31 past a 4-digit UTC year.
  if (!/^\d{4}-/.test(iso)) throw badRequest(`${where}: an RFC 3339 time such as 2026-12-09T10:00:00Z`);
  return { iso, ms };
}

function repository(value: unknown, where: string): string {
  const match = typeof value === "string" ? REPO.exec(value) : null;
  if (!match || match.slice(1).some((part) => part === undefined || isDotSegment(part))) {
    throw badRequest(`${where}: owner/name from the git remote`);
  }
  return match[0].toLowerCase();
}

/** A nested object whose every key is one of `keys`. */
function fields(value: unknown, where: string, keys: readonly string[]): Fields {
  if (!isObject(value) || !Object.keys(value).every((key) => keys.includes(key))) {
    throw badRequest(`${where}: an object with only ${keys.join(", ")}`);
  }
  return value;
}

function parseTokens(value: unknown, where: string): Tokens {
  const raw = fields(value, where, TOKEN_FIELDS);
  const tokens: Tokens = {};
  for (const field of TOKEN_FIELDS) {
    if (raw[field] !== undefined) tokens[field] = count(raw[field], `${where}.${field}`);
  }
  return tokens;
}

function parseCost(value: unknown, where: string): Cost {
  const raw = fields(value, where, ["reported_microusd", "estimated_microusd", "price_source"]);
  const cost: Cost = {};
  if (raw.reported_microusd !== undefined) cost.reported_microusd = count(raw.reported_microusd, `${where}.reported_microusd`);
  if (raw.estimated_microusd !== undefined) cost.estimated_microusd = count(raw.estimated_microusd, `${where}.estimated_microusd`);
  if (raw.price_source !== undefined) cost.price_source = shortText(raw.price_source, `${where}.price_source`, 64);
  return cost;
}

function parseQuota(value: unknown, where: string): Quota {
  const raw = fields(value, where, ["window", "used_percent", "resets_at", "plan"]);
  const quota: Quota = {};
  if (raw.window !== undefined) quota.window = oneOf(raw.window, `${where}.window`, WINDOWS);
  if (raw.used_percent !== undefined) {
    const used = raw.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 1000) {
      throw badRequest(`${where}.used_percent: a number from 0 to 1000`);
    }
    quota.used_percent = used;
  }
  if (raw.resets_at !== undefined) quota.resets_at = moment(raw.resets_at, `${where}.resets_at`).iso;
  if (raw.plan !== undefined) quota.plan = shortText(raw.plan, `${where}.plan`, 64);
  return quota;
}

function parseTool(value: unknown, where: string): ToolUse {
  const raw = fields(value, where, ["name", "kind", "mcp_server", "success", "duration_ms", "error_class"]);
  const tool: ToolUse = {};
  if (raw.name !== undefined) tool.name = shortText(raw.name, `${where}.name`, 128);
  if (raw.kind !== undefined) tool.kind = oneOf(raw.kind, `${where}.kind`, TOOL_KINDS);
  if (raw.mcp_server !== undefined) tool.mcp_server = shortText(raw.mcp_server, `${where}.mcp_server`, 128);
  if (raw.success !== undefined) {
    if (typeof raw.success !== "boolean") throw badRequest(`${where}.success: true or false`);
    tool.success = raw.success;
  }
  if (raw.duration_ms !== undefined) tool.duration_ms = count(raw.duration_ms, `${where}.duration_ms`);
  if (raw.error_class !== undefined) tool.error_class = shortText(raw.error_class, `${where}.error_class`, 64);
  return tool;
}

function parseApproval(value: unknown, where: string): Approval {
  const raw = fields(value, where, ["decision", "tool"]);
  const approval: Approval = {};
  if (raw.decision !== undefined) approval.decision = oneOf(raw.decision, `${where}.decision`, DECISIONS);
  if (raw.tool !== undefined) approval.tool = shortText(raw.tool, `${where}.tool`, 128);
  return approval;
}

/** The most distinct findings a pull request's finished Bridge reviews can report (Team Dashboard 17). */
const MAX_PR_FINDINGS = 10_000;

function parsePullRequest(value: unknown, where: string): PullRequest {
  const raw = fields(value, where, ["repo", "number", "state", "findings"]);
  const pr: PullRequest = {};
  if (raw.repo !== undefined) pr.repo = repository(raw.repo, `${where}.repo`);
  if (raw.number !== undefined) {
    const number = count(raw.number, `${where}.number`);
    if (number === 0) throw badRequest(`${where}.number: 1 or more`);
    pr.number = number;
  }
  if (raw.state !== undefined) pr.state = shortText(raw.state, `${where}.state`, 32);
  if (raw.findings !== undefined) {
    const findings = raw.findings;
    if (typeof findings !== "number" || !Number.isSafeInteger(findings) || findings < 0 || findings > MAX_PR_FINDINGS) {
      throw badRequest(`${where}.findings: a whole number from 0 to ${MAX_PR_FINDINGS}`);
    }
    pr.findings = findings;
  }
  return pr;
}

function parseFailure(value: unknown, where: string): TurnFailure {
  const raw = fields(value, where, ["reason"]);
  return { reason: oneOf(raw.reason, `${where}.reason`, FAILURE_REASONS) };
}

function parseRules(value: unknown, where: string): DeliveredRule[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DELIVERED_RULES) {
    throw badRequest(`${where}: 1 to ${MAX_DELIVERED_RULES} rules`);
  }
  return value.map((item, index) => {
    const raw = fields(item, `${where}[${index}]`, ["owner_id", "record_id"]);
    return {
      owner_id: bridgeId(raw.owner_id, `${where}[${index}].owner_id`),
      record_id: bridgeId(raw.record_id, `${where}[${index}].record_id`),
    };
  });
}

function parseAccount(value: unknown, where: string): Account | undefined {
  const raw = fields(value, where, ["id", "label", "email"]);
  const account: Account = {};
  if (raw.id !== undefined) account.id = bridgeId(raw.id, `${where}.id`);
  if (raw.label !== undefined) account.label = shortText(raw.label, `${where}.label`, 64);
  if (raw.email !== undefined) account.email = shortText(raw.email, `${where}.email`, 254).toLowerCase();
  return Object.keys(account).length > 0 ? account : undefined;
}

export interface ParsedEvent {
  event: TelemetryEvent;
  /** Keys that are not stored: `person_id`, `org_id` and anything unknown, or a `device_id` the header contradicts. */
  dropped: number;
}

export function parseEvent(raw: unknown, where: string, deviceId: string, now: number): ParsedEvent {
  if (!isObject(raw)) throw badRequest(`${where}: an object`);
  let dropped = Object.keys(raw).filter((key) => !EVENT_KEYS.has(key)).length;
  if (typeof raw.event_id !== "string" || !UUID.test(raw.event_id)) throw badRequest(`${where}.event_id: a UUID`);
  const at = moment(raw.at, `${where}.at`);
  if (at.ms > now + INGEST_LIMITS.maxAheadMs) throw badRequest(`${where}.at: not more than a day ahead`);
  if (at.ms < now - INGEST_LIMITS.maxAgeMs) throw badRequest(`${where}.at: not older than 730 days`);
  const event: TelemetryEvent = {
    event_id: raw.event_id.toLowerCase(),
    kind: oneOf(raw.kind, `${where}.kind`, EVENT_KINDS),
    at: at.iso,
  };
  if (raw.device_id !== undefined && bridgeId(raw.device_id, `${where}.device_id`) !== deviceId) dropped += 1;
  if (raw.session_id !== undefined) event.session_id = bridgeId(raw.session_id, `${where}.session_id`);
  if (raw.turn_id !== undefined) event.turn_id = bridgeId(raw.turn_id, `${where}.turn_id`);
  if (raw.origin !== undefined) event.origin = oneOf(raw.origin, `${where}.origin`, ORIGINS);
  if (raw.harness !== undefined) event.harness = oneOf(raw.harness, `${where}.harness`, HARNESSES);
  if (raw.harness_version !== undefined) event.harness_version = shortText(raw.harness_version, `${where}.harness_version`, 64);
  if (raw.account !== undefined) {
    const account = parseAccount(raw.account, `${where}.account`);
    if (account !== undefined) event.account = account;
  }
  if (raw.model !== undefined) event.model = shortText(raw.model, `${where}.model`, 128);
  if (raw.serving_model !== undefined) event.serving_model = shortText(raw.serving_model, `${where}.serving_model`, 128);
  if (raw.billing_mode !== undefined) event.billing_mode = oneOf(raw.billing_mode, `${where}.billing_mode`, BILLING_MODES);
  if (raw.repo !== undefined) event.repo = repository(raw.repo, `${where}.repo`);
  if (raw.tokens !== undefined) event.tokens = parseTokens(raw.tokens, `${where}.tokens`);
  if (raw.cost !== undefined) event.cost = parseCost(raw.cost, `${where}.cost`);
  if (raw.quota !== undefined) event.quota = parseQuota(raw.quota, `${where}.quota`);
  if (raw.tool !== undefined) event.tool = parseTool(raw.tool, `${where}.tool`);
  if (raw.approval !== undefined) event.approval = parseApproval(raw.approval, `${where}.approval`);
  if (raw.pr !== undefined) event.pr = parsePullRequest(raw.pr, `${where}.pr`);
  if (raw.failure !== undefined) event.failure = parseFailure(raw.failure, `${where}.failure`);
  if (raw.rules !== undefined) event.rules = parseRules(raw.rules, `${where}.rules`);
  if (raw.text !== undefined) {
    if (typeof raw.text !== "string" || utf8Bytes(raw.text) > INGEST_LIMITS.maxTextBytes) {
      throw badRequest(`${where}.text: a string of at most 16384 bytes`);
    }
    event.text = raw.text;
  }
  return { event, dropped };
}

export interface ParsedBatch {
  events: TelemetryEvent[];
  dropped: number;
}

/** The whole batch or a 400 naming the first field at fault; nothing is stored from a bad batch. */
export function parseBatch(body: unknown, deviceId: string, now: number): ParsedBatch {
  if (!isObject(body) || !Object.keys(body).every((key) => key === "schema" || key === "events")) {
    throw badRequest("body: an object with only schema and events");
  }
  if (body.schema !== 1) throw badRequest("body.schema: 1");
  const raw = body.events;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > INGEST_LIMITS.maxEvents) {
    throw badRequest(`body.events: 1 to ${INGEST_LIMITS.maxEvents} events`);
  }
  const seen = new Set<string>();
  const events: TelemetryEvent[] = [];
  let dropped = 0;
  raw.forEach((item, index) => {
    const where = `body.events[${index}]`;
    const parsed = parseEvent(item, where, deviceId, now);
    if (seen.has(parsed.event.event_id)) throw badRequest(`${where}.event_id: repeated in this batch`);
    seen.add(parsed.event.event_id);
    events.push(parsed.event);
    dropped += parsed.dropped;
  });
  return { events, dropped };
}

/**
 * The event as the organization may keep it (#1424 rule 2). Tool, approval
 * and pull request details, why a turn failed, and the team rules a chat was
 * given, need Activity; a prompt's text needs Prompts; a
 * reply's or tool output's text needs Transcripts. At Activity and above, an
 * event outside the repository scope keeps only what Usage allows. The event
 * itself always stays, so totals stay complete.
 */
export function filterEvent(
  event: TelemetryEvent,
  level: TelemetryLevel,
  repositories: string[] | null,
): { event: TelemetryEvent; dropped: number } {
  const { tool, approval, pr, failure, rules, text: body, ...kept } = event;
  const inScope = repositoryMatches(repositories, event.repo);
  const activity = level >= 2 && inScope;
  const content =
    inScope &&
    ((event.kind === "prompt" && level >= 3) || ((event.kind === "reply" || event.kind === "tool.io") && level >= 4));
  const out: TelemetryEvent = kept;
  let dropped = 0;
  for (const [key, value] of [["tool", tool], ["approval", approval], ["pr", pr], ["failure", failure], ["rules", rules]] as const) {
    if (value === undefined) continue;
    if (activity) Object.assign(out, { [key]: value });
    else dropped += 1;
  }
  if (body !== undefined) {
    if (content) out.text = body;
    else dropped += 1;
  }
  return { event: out, dropped };
}

export async function ingestTelemetryHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const batch = parseBatch(await readJson(ctx.request, INGEST_LIMITS.maxBodyBytes), ctx.deviceId, ctx.now);
  const source = await telemetrySource(ctx.env.DB, ctx.caller.personId);
  if (!source) throw new HttpError(403, "not_managed");
  const effective = effectiveTelemetry(source.policy, source.teamIds, true);
  if (effective.level === 0) throw new HttpError(409, "telemetry_off");

  // An event already past the retention window would outlive it: it is not kept (#1436).
  const cutoff = retentionCutoff(ctx.now, publicPolicy(source.policy).telemetry_retention_days);
  const current = batch.events.filter((event) => event.at >= cutoff);
  const expired = batch.events.length - current.length;
  let dropped = batch.dropped;
  const events = current.map((event) => {
    const filtered = filterEvent(event, effective.level, effective.repositories);
    dropped += filtered.dropped;
    return filtered.event;
  });
  const longTexts = events.filter((event) => event.text !== undefined && utf8Bytes(event.text) > INLINE_TEXT_BYTES).length;
  if (longTexts > INGEST_LIMITS.maxLongTexts) {
    throw badRequest(`body.events: at most ${INGEST_LIMITS.maxLongTexts} texts over ${INLINE_TEXT_BYTES} bytes in one batch`);
  }
  if (longTexts > 0 && !wrappingKeyBytes(ctx.env.TELEMETRY_CONTENT_KEY)) {
    throw new HttpError(503, "telemetry_content_unavailable");
  }

  if (events.length === 0) return json(202, { accepted: 0, duplicates: 0, dropped_fields: dropped, expired });
  const store = ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(source.orgId));
  let result: Awaited<ReturnType<typeof store.ingest>>;
  try {
    result = await store.ingest(
      {
        orgId: source.orgId,
        personId: ctx.caller.personId,
        deviceId: ctx.deviceId,
        teamIds: source.teamIds,
        level: effective.level,
      },
      events,
    );
  } catch (error) {
    if (storeOverloaded(error)) throw telemetryBusy(OVERLOADED_RETRY_S);
    throw error;
  }
  if ("refused" in result) throw new Error("an organization's telemetry store refused its own organization");
  // Nothing was stored: the device sends the same batch again after the wait (#1541).
  if ("busy" in result) throw telemetryBusy(result.retry_after_s);
  return json(202, { accepted: result.accepted, duplicates: result.duplicates, dropped_fields: dropped, expired });
}
