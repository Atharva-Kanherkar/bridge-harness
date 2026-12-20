import { toHex } from "../bytes";
import { telemetrySources } from "../directory";
import { HttpError, OVERLOADED_RETRY_S, overloaded, telemetryBusy, unauthorized } from "../http";
import { authenticateIngestKey, recordKeyUse, serviceId, type IngestKey } from "../ingest-keys";
import { INLINE_TEXT_BYTES, type TelemetryEvent } from "../org-telemetry";
import { effectiveTelemetry, publicPolicy, type TelemetryLevel } from "../policy";
import type { PublicContext } from "../companion";
import { filterEvent, INGEST_LIMITS } from "../telemetry-ingest";
import { wrappingKeyBytes } from "../telemetry-content";
import { retentionCutoff } from "../telemetry-lifecycle";
import { strictQuery } from "../validate";
import { decodeLogs, decodeMetrics, encodingOf, exportResponse, readOtlpBody, type Attributes, type LogRecord, type OtlpValue } from "./decode";
import { mapRecord } from "./map";

export const STORE_CHUNK = 500;

interface StorePiece {
  subject: Subject;
  events: TelemetryEvent[];
  counted: boolean;
}

export function storeCalls<T extends { events: TelemetryEvent[] }>(pieces: T[]): T[][] {
  const calls: T[][] = [];
  let call: T[] = [];
  let size = 0;
  for (const piece of pieces) {
    for (let start = 0; start < piece.events.length; start += STORE_CHUNK) {
      const events = piece.events.slice(start, start + STORE_CHUNK);
      if (call.length > 0 && size + events.length > STORE_CHUNK) {
        calls.push(call);
        call = [];
        size = 0;
      }
      call.push({ ...piece, events });
      size += events.length;
    }
  }
  if (call.length > 0) calls.push(call);
  return calls;
}

export interface Subject {
  personId: string;
  teamIds: string[];
  level: TelemetryLevel;
  repositories: string[] | null;
}

type Reason = "unknown event" | "no time" | "time out of range" | "unmatched" | "expired" | "capture off";

class Tally {
  readonly counts = new Map<Reason, number>();
  add(reason: Reason, by = 1) {
    if (by > 0) this.counts.set(reason, (this.counts.get(reason) ?? 0) + by);
  }
  get total() {
    let sum = 0;
    for (const value of this.counts.values()) sum += value;
    return sum;
  }
  get message() {
    return [...this.counts].map(([reason, value]) => `${value} ${reason}`).join(", ");
  }
}

async function requireKey(ctx: PublicContext): Promise<IngestKey> {
  const key = await authenticateIngestKey(ctx.env.DB, ctx.request.headers.get("authorization"));
  if (!key) throw unauthorized();
  if (publicPolicy(key.policy).telemetry_level === 0) throw new HttpError(409, "telemetry_off");
  return key;
}

function canonical(value: OtlpValue): unknown {
  if (typeof value === "bigint") return `i:${value}`;
  if (value instanceof Uint8Array) return `b:${toHex(value)}`;
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Map) return canonicalAttributes(value);
  return value;
}

function canonicalAttributes(attributes: Attributes): unknown {
  return [...attributes].toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([key, value]) => [key, canonical(value)]);
}

const RESOURCE_FORMS = new WeakMap<Attributes, string>();

function resourceForm(resource: Attributes): string {
  let form = RESOURCE_FORMS.get(resource);
  if (form === undefined) {
    form = JSON.stringify(canonicalAttributes(resource));
    RESOURCE_FORMS.set(resource, form);
  }
  return form;
}

export function eventIdFor(keyId: string, record: LogRecord): Promise<string> {
  return uuidOf([
    keyId,
    String(record.timeUnixNano),
    record.eventName,
    record.body === undefined ? null : canonical(record.body),
    resourceForm(record.resource),
    canonicalAttributes(record.attributes),
  ]);
}

async function uuidOf(parts: unknown[]): Promise<string> {
  const content = JSON.stringify(parts);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)));
  const bytes = hash.slice(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = toHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const EMAILS_AT_ONCE = 500;

export async function subjectsByEmail(db: D1Database, key: IngestKey, emails: Iterable<string>): Promise<Map<string, Subject>> {
  const unique = [...new Set(emails)];
  const holders = new Map<string, string[]>();
  for (let start = 0; start < unique.length; start += EMAILS_AT_ONCE) {
    const { results } = await db
      .prepare(
        `SELECT id, lower(coalesce(verified_email, email)) AS address FROM persons
         WHERE managed_org_id = ?1 AND lower(coalesce(verified_email, email)) IN (SELECT value FROM json_each(?2))`,
      )
      .bind(key.orgId, JSON.stringify(unique.slice(start, start + EMAILS_AT_ONCE)))
      .all<{ id: string; address: string }>();
    for (const row of results) holders.set(row.address, [...(holders.get(row.address) ?? []), row.id]);
  }
  const sources = await telemetrySources(db, [...holders.values()].flat());
  const subjects = new Map<string, Subject>();
  for (const [address, ids] of holders) {
    const members = ids.flatMap((personId) => {
      const source = sources.get(personId);
      return source?.orgId === key.orgId ? [{ personId, source }] : [];
    });
    const only = members[0];
    if (members.length !== 1 || only === undefined) continue;
    const { personId, source } = only;
    const effective = effectiveTelemetry(source.policy, source.teamIds, true);
    subjects.set(address, { personId, teamIds: source.teamIds, level: effective.level, repositories: effective.repositories });
  }
  return subjects;
}

export async function sessionStarts(subject: Subject, events: TelemetryEvent[]): Promise<TelemetryEvent[]> {
  const first = new Map<string, TelemetryEvent>();
  for (const event of events) {
    if (event.session_id === undefined || event.kind === "session.started") continue;
    const held = first.get(event.session_id);
    if (held === undefined || Date.parse(event.at) < Date.parse(held.at)) first.set(event.session_id, event);
  }
  return Promise.all(
    [...first].map(async ([session, event]) => {
      const start: TelemetryEvent = {
        event_id: await uuidOf(["session.started", subject.personId, session]),
        kind: "session.started",
        at: event.at,
        session_id: session,
        origin: "otlp",
        billing_mode: event.billing_mode ?? "unknown",
      };
      if (event.harness !== undefined) start.harness = event.harness;
      if (event.harness_version !== undefined) start.harness_version = event.harness_version;
      if (event.repo !== undefined) start.repo = event.repo;
      return filterEvent(start, subject.level, subject.repositories).event;
    }),
  );
}

async function serviceSubject(key: IngestKey, identity: string): Promise<Subject> {
  const effective = effectiveTelemetry(key.policy, [], true);
  return { personId: await serviceId(key.orgId, identity), teamIds: [], level: effective.level, repositories: effective.repositories };
}

export async function otlpLogsHandler(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const key = await requireKey(ctx);
  const encoding = encodingOf(ctx.request.headers.get("content-type"));
  const records = decodeLogs(await readOtlpBody(ctx.request), encoding);
  const db = ctx.env.DB;
  const tally = new Tally();
  const cutoff = retentionCutoff(ctx.now, publicPolicy(key.policy).telemetry_retention_days);

  const service = key.identity !== null ? await serviceSubject(key, key.identity) : null;
  const outcomes = records.map((record) => ({ record, outcome: mapRecord(record, { keyRepo: key.repo, claudeBilling: key.claudeBilling, now: ctx.now }) }));
  const byEmail =
    service === null
      ? await subjectsByEmail(db, key, outcomes.flatMap(({ outcome }) => ("mapped" in outcome && outcome.mapped.email !== undefined ? [outcome.mapped.email] : [])))
      : new Map<string, Subject>();
  const groups = new Map<string, { subject: Subject; events: TelemetryEvent[] }>();
  let unmatched = 0;
  for (const { record, outcome } of outcomes) {
    if ("skipped" in outcome) {
      tally.add(outcome.skipped === "unknown_event" ? "unknown event" : outcome.skipped === "no_time" ? "no time" : "time out of range");
      continue;
    }
    const email = outcome.mapped.email;
    const subject = service ?? (email === undefined ? null : (byEmail.get(email) ?? null));
    if (subject === null) {
      unmatched += 1;
      tally.add("unmatched");
      continue;
    }
    if (subject.level === 0) {
      tally.add("capture off");
      continue;
    }
    if (outcome.mapped.event.at < cutoff) {
      tally.add("expired");
      continue;
    }
    const event = filterEvent({ ...outcome.mapped.event, event_id: await eventIdFor(key.id, record) }, subject.level, subject.repositories).event;
    const group = groups.get(subject.personId) ?? { subject, events: [] };
    group.events.push(event);
    groups.set(subject.personId, group);
  }

  let longTexts = 0;
  for (const group of groups.values()) {
    for (const event of group.events) {
      if (event.text === undefined || new TextEncoder().encode(event.text).byteLength <= INLINE_TEXT_BYTES) continue;
      longTexts += 1;
      if (longTexts > INGEST_LIMITS.maxLongTexts) delete event.text;
    }
  }
  if (longTexts > 0 && !wrappingKeyBytes(ctx.env.TELEMETRY_CONTENT_KEY)) throw new HttpError(503, "telemetry_content_unavailable");

  const pieces: StorePiece[] = [];
  for (const { subject, events } of groups.values()) {
    pieces.push({ subject, events, counted: true });
    pieces.push({ subject, events: await sessionStarts(subject, events), counted: false });
  }
  let accepted = 0;
  const store = ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(key.orgId));
  const busy = async (retryAfterS: number) => {
    await recordKeyUse(db, key.id, new Date(ctx.now).toISOString(), accepted, 0);
    return telemetryBusy(retryAfterS);
  };
  for (const call of storeCalls(pieces)) {
    let result: Awaited<ReturnType<typeof store.ingestMany>>;
    try {
      result = await store.ingestMany(
        call.map(({ subject, events }) => ({
          source: { orgId: key.orgId, personId: subject.personId, deviceId: `otlp:${key.id}`, teamIds: subject.teamIds, level: subject.level },
          events,
        })),
      );
    } catch (error) {
      if (overloaded(error)) throw await busy(OVERLOADED_RETRY_S);
      throw error;
    }
    if ("refused" in result) throw new Error("an organization's telemetry store refused its own organization");
    result.accepted.forEach((stored, index) => {
      if (call[index]?.counted) accepted += stored;
    });
    if (result.busy !== null) throw await busy(result.busy.retry_after_s);
  }
  await recordKeyUse(db, key.id, new Date(ctx.now).toISOString(), accepted, unmatched);
  return exportResponse("logs", encoding, tally.total, tally.total > 0 ? `not stored: ${tally.message}` : "");
}

export async function otlpMetricsHandler(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const key = await requireKey(ctx);
  const encoding = encodingOf(ctx.request.headers.get("content-type"));
  const { dataPoints } = decodeMetrics(await readOtlpBody(ctx.request), encoding);
  await recordKeyUse(ctx.env.DB, key.id, new Date(ctx.now).toISOString(), 0, 0);
  return exportResponse("metrics", encoding, dataPoints, dataPoints > 0 ? "Bridge reads usage from logs; metrics are not stored" : "");
}
