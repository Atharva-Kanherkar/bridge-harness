import { badRequest, json, notFound } from "./http";
import type { DayRange, OtherOrganization, SessionKey } from "./org-telemetry";
import { requireOrgAdminView } from "./orgs";
import type { Context } from "./routes";
import { queryInt, strictQuery } from "./validate";

/**
 * `GET /v1/organizations/:org_id/telemetry/...`: what an organization's
 * telemetry store adds up to (#1426). Aggregates only, every list a page.
 *
 * For now only the organization's owners and admins may read, and anyone
 * else gets the same 404 an unknown organization gets. #1428 adds the team
 * admin and member views through one access function.
 */

export const READ_LIMITS = { defaultDays: 30, maxDays: 366, defaultLimit: 50, maxLimit: 200 } as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
const DAY_MS = 86_400_000;

const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(raw: string, name: string): string {
  if (!DAY.test(raw) || !Number.isFinite(dayMs(raw)) || dayOf(dayMs(raw)) !== raw) {
    throw badRequest(`query.${name}: a day as YYYY-MM-DD`);
  }
  return raw;
}

/** `from` and `to`, inclusive UTC days. By default the 30 days ending today. */
export function parseRange(query: Map<string, string>, now: number): DayRange {
  const toRaw = query.get("to");
  const fromRaw = query.get("from");
  const to = toRaw === undefined ? dayOf(now) : parseDay(toRaw, "to");
  const from = fromRaw === undefined ? dayOf(dayMs(to) - (READ_LIMITS.defaultDays - 1) * DAY_MS) : parseDay(fromRaw, "from");
  if (from > to) throw badRequest("query.from: on or before to");
  if ((dayMs(to) - dayMs(from)) / DAY_MS + 1 > READ_LIMITS.maxDays) {
    throw badRequest(`query.from: at most ${READ_LIMITS.maxDays} days up to to`);
  }
  return { from, to };
}

function parseLimit(query: Map<string, string>): number {
  const limit = queryInt(query.get("limit"), READ_LIMITS.defaultLimit, "query.limit");
  if (limit < 1 || limit > READ_LIMITS.maxLimit) throw badRequest(`query.limit: 1 to ${READ_LIMITS.maxLimit}`);
  return limit;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string | null {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** An opaque cursor: which list it belongs to and the key of the last row shown. */
export function encodeCursor(list: string, key: unknown): string {
  return toBase64Url(JSON.stringify({ list, key }));
}

/** The key inside a cursor from this list, or a 400 for any other text. */
export function decodeCursor<Key>(raw: string | undefined, list: string, valid: (key: unknown) => key is Key): Key | null {
  if (raw === undefined) return null;
  const text = raw.length <= 2048 ? fromBase64Url(raw) : null;
  let parsed: unknown = null;
  try {
    parsed = text === null ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  const cursor = parsed as { list?: unknown; key?: unknown } | null;
  if (!cursor || typeof cursor !== "object" || cursor.list !== list || !valid(cursor.key)) {
    throw badRequest("query.cursor: not a cursor from this list");
  }
  return cursor.key;
}

const isText = (key: unknown): key is string => typeof key === "string" && key.length <= 512;
const isSessionKey = (key: unknown): key is SessionKey =>
  Array.isArray(key) && key.length === 3 && key.every((part) => typeof part === "string" && part.length <= 512);

function answered<R extends object | null>(result: R): Exclude<R, OtherOrganization> {
  if (result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Exclude<R, OtherOrganization>;
}

async function orgStore(ctx: Context) {
  const access = await requireOrgAdminView(ctx);
  const orgId = access.org.id;
  return { orgId, store: ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId)) };
}

/** Names and emails for a page of people, read from the directory in chunks D1 accepts. */
async function peopleNames(db: D1Database, ids: string[]) {
  const names = new Map<string, { name: string | null; email: string | null }>();
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const { results } = await db
      .prepare(`SELECT id, name, email FROM persons WHERE id IN (${chunk.map((_, index) => `?${index + 1}`).join(", ")})`)
      .bind(...chunk)
      .all<{ id: string; name: string | null; email: string | null }>();
    for (const row of results) names.set(row.id, { name: row.name, email: row.email });
  }
  return names;
}

async function teamNames(db: D1Database, orgId: string, ids: string[]) {
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const { results } = await db
      .prepare(
        `SELECT id, name FROM owners
         WHERE org_id = ?1 AND kind = 'team' AND deleted_at IS NULL
           AND id IN (${chunk.map((_, index) => `?${index + 2}`).join(", ")})`,
      )
      .bind(orgId, ...chunk)
      .all<{ id: string; name: string }>();
    for (const row of results) names.set(row.id, row.name);
  }
  return names;
}

async function isOrgMember(db: D1Database, orgId: string, personId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL AND m.person_id = ?2`,
    )
    .bind(orgId, personId)
    .first();
  return row !== null;
}

export async function telemetryOverviewHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to"]);
  const range = parseRange(query, ctx.now);
  const { orgId, store } = await orgStore(ctx);
  return json(200, { ...range, ...answered(await store.overview(orgId, range)) });
}

export async function telemetryPeopleHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const after = decodeCursor(query.get("cursor"), "people", isText);
  const { orgId, store } = await orgStore(ctx);
  const page = answered(await store.people(orgId, range, after, limit));
  const names = await peopleNames(ctx.env.DB, page.rows.map((row) => row.person_id));
  return json(200, {
    ...range,
    people: page.rows.map((row) => ({
      ...row,
      name: names.get(row.person_id)?.name ?? null,
      email: names.get(row.person_id)?.email ?? null,
    })),
    next_cursor: page.next === null ? null : encodeCursor("people", page.next),
  });
}

export async function telemetryPersonHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to"]);
  const range = parseRange(query, ctx.now);
  const personId = ctx.params[1] ?? "";
  const { orgId, store } = await orgStore(ctx);
  if (!PERSON_ID.test(personId)) throw notFound();
  const { known, ...view } = answered(await store.person(orgId, range, personId));
  if (!known && !(await isOrgMember(ctx.env.DB, orgId, personId))) throw notFound();
  const names = await peopleNames(ctx.env.DB, [personId]);
  return json(200, {
    ...range,
    person: { id: personId, name: names.get(personId)?.name ?? null, email: names.get(personId)?.email ?? null },
    ...view,
  });
}

export async function telemetrySessionsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor", "person_id"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const personId = query.get("person_id") ?? null;
  if (personId !== null && !PERSON_ID.test(personId)) throw badRequest("query.person_id: malformed");
  const after = decodeCursor(query.get("cursor"), "sessions", isSessionKey);
  const { orgId, store } = await orgStore(ctx);
  const page = answered(await store.sessions(orgId, range, personId, after, limit));
  return json(200, {
    ...range,
    sessions: page.rows,
    next_cursor: page.next === null ? null : encodeCursor("sessions", page.next),
  });
}

export async function telemetrySessionHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["person_id"]);
  const personId = query.get("person_id") ?? null;
  if (personId !== null && !PERSON_ID.test(personId)) throw badRequest("query.person_id: malformed");
  const sessionId = ctx.params[1] ?? "";
  const { orgId, store } = await orgStore(ctx);
  if (!SESSION_ID.test(sessionId)) throw notFound();
  const session = answered(await store.session(orgId, sessionId, personId));
  if (!session) throw notFound();
  return json(200, { session });
}

export async function telemetryTeamsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const after = decodeCursor(query.get("cursor"), "teams", isText);
  const { orgId, store } = await orgStore(ctx);
  const page = answered(await store.teams(orgId, range, after, limit));
  const names = await teamNames(ctx.env.DB, orgId, page.rows.map((row) => row.team_id));
  return json(200, {
    ...range,
    teams: page.rows.map((row) => ({ ...row, name: names.get(row.team_id) ?? null })),
    next_cursor: page.next === null ? null : encodeCursor("teams", page.next),
  });
}

export async function telemetryRepositoriesHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const after = decodeCursor(query.get("cursor"), "repositories", isText);
  const { orgId, store } = await orgStore(ctx);
  const page = answered(await store.repositories(orgId, range, after, limit));
  return json(200, {
    ...range,
    repositories: page.rows,
    next_cursor: page.next === null ? null : encodeCursor("repositories", page.next),
  });
}
