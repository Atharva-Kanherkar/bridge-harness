import { badRequest, json, notFound } from "./http";
import type { DayRange, OtherOrganization, SessionKey, SessionView } from "./org-telemetry";
import type { Context } from "./routes";
import { accessView, inScope, mayReadContent, telemetryAccess, type TelemetryAccess } from "./telemetry-access";
import { ORG_ID, queryInt, strictQuery } from "./validate";

/**
 * `GET /v1/organizations/:org_id/telemetry/...`: what an organization's
 * telemetry store adds up to (#1426). Aggregates only, every list a page.
 *
 * Who may read what is `telemetryAccess` (#1428), applied in each store
 * query. Anyone with no access gets the same 404 an unknown organization gets,
 * before any store is opened.
 */

export const READ_LIMITS = { defaultDays: 30, maxDays: 366, defaultLimit: 50, maxLimit: 200 } as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
const DAY_MS = 86_400_000;

const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A real day from 1970 on. Earlier days hold no telemetry, and counting a default range back from year 0000 leaves ISO's 4-digit years. */
function parseDay(raw: string, name: string): string {
  if (!DAY.test(raw) || raw < "1970-01-01" || !Number.isFinite(dayMs(raw)) || dayOf(dayMs(raw)) !== raw) {
    throw badRequest(`query.${name}: a day as YYYY-MM-DD, 1970-01-01 or later`);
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
  // `atob` also takes '+', '/', '=' and spaces; a cursor this API wrote has none of them.
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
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

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const isText = (key: unknown): key is string => typeof key === "string" && key.length <= 512;
const isPersonKey = (key: unknown): key is string => typeof key === "string" && PERSON_ID.test(key);
/** A session cursor's key: the stored start time, person id and session id of the last row. */
const isSessionKey = (key: unknown): key is SessionKey =>
  Array.isArray(key) &&
  key.length === 3 &&
  typeof key[0] === "string" &&
  ISO_TIME.test(key[0]) &&
  isPersonKey(key[1]) &&
  typeof key[2] === "string" &&
  SESSION_ID.test(key[2]);

/** A path id percent-decoded, as a client's `encodeURIComponent` wrote it; null when it does not decode. */
function pathId(ctx: Context): string | null {
  try {
    return decodeURIComponent(ctx.params[1] ?? "");
  } catch {
    return null;
  }
}

function answered<R extends object | null>(result: R): Exclude<R, OtherOrganization> {
  if (result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Exclude<R, OtherOrganization>;
}

async function orgStore(ctx: Context) {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await telemetryAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access || access.scope === "none") throw notFound();
  return { access, orgId, store: ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId)) };
}

/** A session row, without whether it holds text when that is not the caller's to know. */
function sessionFor(access: TelemetryAccess, session: SessionView) {
  if (mayReadContent(access, session.person_id)) return session;
  const { has_text: _hidden, ...rest } = session;
  return rest;
}

/** `GET .../telemetry/access`: what the caller may read here, for the console's nav. */
export async function telemetryAccessHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access } = await orgStore(ctx);
  return json(200, accessView(access));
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
  const { access, orgId, store } = await orgStore(ctx);
  return json(200, { ...range, ...answered(await store.overview(orgId, range, access.summed)) });
}

export async function telemetryPeopleHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const after = decodeCursor(query.get("cursor"), "people", isPersonKey);
  const { access, orgId, store } = await orgStore(ctx);
  const page = answered(await store.people(orgId, range, after, limit, access.people));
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
  const personId = pathId(ctx);
  const { access, orgId, store } = await orgStore(ctx);
  if (personId === null || !PERSON_ID.test(personId) || !inScope(access, personId)) throw notFound();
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
  const { access, orgId, store } = await orgStore(ctx);
  const page = answered(await store.sessions(orgId, range, personId, after, limit, access.people));
  return json(200, {
    ...range,
    sessions: page.rows.map((row) => sessionFor(access, row)),
    next_cursor: page.next === null ? null : encodeCursor("sessions", page.next),
  });
}

export async function telemetrySessionHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["person_id"]);
  const personId = query.get("person_id") ?? null;
  if (personId !== null && !PERSON_ID.test(personId)) throw badRequest("query.person_id: malformed");
  const sessionId = pathId(ctx);
  const { access, orgId, store } = await orgStore(ctx);
  if (sessionId === null || !SESSION_ID.test(sessionId)) throw notFound();
  const session = answered(await store.session(orgId, sessionId, personId, access.people));
  if (!session) throw notFound();
  return json(200, { session: sessionFor(access, session) });
}

export async function telemetryTeamsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const after = decodeCursor(query.get("cursor"), "teams", isText);
  const { access, orgId, store } = await orgStore(ctx);
  if (!access.teamsOpen) throw notFound();
  const page = answered(await store.teams(orgId, range, after, limit, access.teams));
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
  const { access, orgId, store } = await orgStore(ctx);
  const page = answered(await store.repositories(orgId, range, after, limit, access.people));
  return json(200, {
    ...range,
    repositories: page.rows,
    next_cursor: page.next === null ? null : encodeCursor("repositories", page.next),
  });
}
