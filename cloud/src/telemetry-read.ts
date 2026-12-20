import type { AuditAction } from "./audit";
import { newAuditId } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import { isServiceId, serviceNames, unmatchedEvents } from "./ingest-keys";
import {
  ATTRIBUTIONS,
  type Attribution,
  type Board,
  compareNullable,
  type DayRange,
  type EventKind,
  MATCH_CLOSE,
  MATCH_OPEN,
  type OtherOrganization,
  type RepositoryRow,
  type RosterRow,
  SESSION_SORTS,
  type SessionKey,
  type SessionSort,
  type SessionView,
  type TeamAsk,
  type TeamFigures,
  type TimelineEvent,
  type TimelineKey,
} from "./org-telemetry";
import type { TelemetryLevel } from "./policy";
import type { Context } from "./routes";
import { accessView, inScope, mayReadContent, teamSubtree, telemetryAccess, type TelemetryAccess } from "./telemetry-access";
import { checkSelect, QUERY_BUDGET, QUERY_LIMITS, QueryRefused, VIEWS, type DirectoryPerson, type ViewScope } from "./telemetry-query";
import { ORG_ID, OWNER_ID, queryInt, readJson, strictObject, strictQuery } from "./validate";

export const READ_LIMITS = { defaultDays: 30, maxDays: 366, defaultLimit: 50, maxLimit: 200 } as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
const DAY_MS = 86_400_000;

const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(raw: string, name: string): string {
  if (!DAY.test(raw) || raw < "1970-01-01" || !Number.isFinite(dayMs(raw)) || dayOf(dayMs(raw)) !== raw) {
    throw badRequest(`query.${name}: a day as YYYY-MM-DD, 1970-01-01 or later`);
  }
  return raw;
}

export function parseRange(query: Map<string, string>, now: number, maxDays: number = READ_LIMITS.maxDays): DayRange {
  const toRaw = query.get("to");
  const fromRaw = query.get("from");
  const to = toRaw === undefined ? dayOf(now) : parseDay(toRaw, "to");
  const from = fromRaw === undefined ? dayOf(dayMs(to) - (READ_LIMITS.defaultDays - 1) * DAY_MS) : parseDay(fromRaw, "from");
  if (from > to) throw badRequest("query.from: on or before to");
  if ((dayMs(to) - dayMs(from)) / DAY_MS + 1 > maxDays) {
    throw badRequest(`query.from: at most ${maxDays} days up to to`);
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
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function encodeCursor(list: string, key: unknown): string {
  return toBase64Url(JSON.stringify({ list, key }));
}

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
const isSessionKey = (key: unknown): key is SessionKey =>
  Array.isArray(key) &&
  key.length === 4 &&
  (SESSION_SORTS as readonly unknown[]).includes(key[0]) &&
  (key[0] === "started"
    ? typeof key[1] === "string" && ISO_TIME.test(key[1])
    : typeof key[1] === "number" && Number.isSafeInteger(key[1]) && key[1] >= -1) &&
  isPersonKey(key[2]) &&
  typeof key[3] === "string" &&
  SESSION_ID.test(key[3]);

const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isTimelineKey = (key: unknown): key is TimelineKey =>
  Array.isArray(key) && key.length === 2 && typeof key[0] === "string" && ISO_TIME.test(key[0]) && typeof key[1] === "string" && EVENT_ID.test(key[1]);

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

const TEXT_LEVEL: Partial<Record<EventKind, TelemetryLevel>> = { prompt: 3, reply: 4, "tool.io": 4 };

export const textKindsAt = (level: TelemetryLevel): EventKind[] =>
  Object.entries(TEXT_LEVEL).flatMap(([kind, needs]) => (needs <= level ? [kind as EventKind] : []));

const readsText = (access: TelemetryAccess, personId: string) => access.level >= 3 && mayReadContent(access, personId);

function sessionFor(access: TelemetryAccess, session: SessionView) {
  if (readsText(access, session.person_id)) return session;
  const { has_text: _hidden, ...rest } = session;
  return rest;
}

function timelineKinds(level: TelemetryLevel, content: boolean): EventKind[] {
  const kinds: EventKind[] = ["session.started", "session.ended", "turn.usage"];
  if (level >= 2) kinds.push("tool.completed", "approval.decided", "pr.linked", "turn.failed", "rule.delivered");
  if (content) {
    for (const [kind, needs] of Object.entries(TEXT_LEVEL)) if (needs <= level) kinds.push(kind as EventKind);
  }
  return kinds;
}

function eventFor(level: TelemetryLevel, event: TimelineEvent) {
  const { tool, approval, pr, failure, rules, has_text: hasText, ...rest } = event;
  return {
    ...rest,
    ...(level >= 2 ? { tool, approval, pr, failure, rules } : {}),
    ...(TEXT_LEVEL[event.kind] === undefined ? {} : { has_text: hasText }),
  };
}

async function auditRead(
  ctx: Context,
  orgId: string,
  action: Extract<AuditAction, "telemetry.content_viewed" | "telemetry.content_searched">,
  target: { kind: "person" | "organization"; id: string },
  detail: Record<string, unknown>,
): Promise<void> {
  await ctx.env.DB.prepare(
    `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(newAuditId(), orgId, ctx.caller.personId, ctx.deviceId, action, target.kind, target.id, JSON.stringify(detail), new Date(ctx.now).toISOString())
    .run();
}

const NO_STORE = { "cache-control": "no-store" };

export async function telemetryAccessHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access } = await orgStore(ctx);
  return json(200, accessView(access));
}

export async function peopleNames(db: D1Database, ids: string[]) {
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

export async function namedRows(db: D1Database, orgId: string, ids: string[]) {
  const names = await peopleNames(db, ids);
  for (const [id, name] of await serviceNames(db, orgId, ids)) names.set(id, { name, email: null });
  return names;
}

export async function teamNames(db: D1Database, orgId: string, ids: string[]) {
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

export async function isOrgMember(db: D1Database, orgId: string, personId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL AND m.person_id = ?2`,
    )
    .bind(orgId, personId)
    .first();
  return row !== null;
}

const HARNESS = /^[A-Za-z0-9._-]{1,64}$/;
const ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

function parseZone(raw: string | undefined): string {
  if (raw === undefined) return "UTC";
  let known = ZONE.test(raw);
  if (known) {
    try {
      known = new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions().timeZone !== "";
    } catch {
      known = false;
    }
  }
  if (!known) throw badRequest("query.tz: an IANA time zone, such as Europe/Berlin");
  return raw;
}

const within = (list: string[] | null, allowed: string[]) => (list === null ? allowed : list.filter((id) => allowed.includes(id)));

async function liveTeamIds(db: D1Database, orgId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT id FROM owners WHERE org_id = ?1 AND kind = 'team' AND deleted_at IS NULL ORDER BY id")
    .bind(orgId)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}

export async function managedPeople(db: D1Database, orgId: string, people: string[] | null) {
  const allowed = people === null ? null : JSON.stringify(people);
  const { results } = await db
    .prepare(
      `SELECT p.id, EXISTS (SELECT 1 FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL) AS signed_in
       FROM persons p
       JOIN organizations org ON org.id = p.managed_org_id AND org.deleted_at IS NULL
       JOIN owners oo ON oo.org_id = org.id AND oo.kind = 'org' AND oo.deleted_at IS NULL
       JOIN memberships m ON m.owner_id = oo.id AND m.person_id = p.id
       WHERE p.managed_org_id = ?1 AND (?2 IS NULL OR p.id IN (SELECT value FROM json_each(?2)))
       ORDER BY p.id`,
    )
    .bind(orgId, allowed)
    .all<{ id: string; signed_in: number }>();
  return results;
}

export async function telemetryOverviewHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "team", "harness", "tz"]);
  const range = parseRange(query, ctx.now);
  const harness = query.get("harness") ?? null;
  if (harness !== null && !HARNESS.test(harness)) throw badRequest("query.harness: a harness name");
  const tz = parseZone(query.get("tz"));
  const teamId = query.get("team") ?? null;
  if (teamId !== null && !OWNER_ID.test(teamId)) throw badRequest("query.team: a team id");
  const { access, orgId, store } = await orgStore(ctx);
  const db = ctx.env.DB;

  const names = access.scope === "org" || typeof access.scope === "object";
  let people = names ? access.people : access.summed;
  let teams: string[] | null = access.scope === "org" ? null : typeof access.scope === "object" ? access.scope.teams : [];
  if (teamId !== null) {
    const subtree = names ? await teamSubtree(db, orgId, teamId) : null;
    if (!subtree || (teams !== null && !teams.includes(teamId))) throw notFound();
    people = within(people, subtree.people);
    teams = within(teams, subtree.teams);
  } else if (teams === null) {
    teams = await liveTeamIds(db, orgId);
  }

  const managed = names ? await managedPeople(db, orgId, people) : null;
  const board = answered(
    await store.board(orgId, range, {
      people,
      teams,
      harness,
      tz,
      names,
      coverage: managed === null ? null : managed.map((row) => row.id),
    }),
  );
  const { reporting, ...shown } = board;

  let coverage = null;
  let named: { people: Record<string, { name: string | null; email: string | null }>; teams: Record<string, string> } = {
    people: {},
    teams: {},
  };
  if (managed !== null && reporting !== null) {
    const recent = new Set(reporting.recent);
    const ever = new Set(reporting.ever);
    coverage = {
      managed: managed.length,
      signed_in: managed.filter((row) => row.signed_in === 1).length,
      reporting: managed.filter((row) => recent.has(row.id)).length,
      never_reported: managed.filter((row) => !ever.has(row.id)).length,
      unmatched_events: access.scope === "org" ? await unmatchedEvents(db, orgId) : null,
      people: managed.map((row) => ({
        person_id: row.id,
        signed_in: row.signed_in === 1,
        reporting: recent.has(row.id),
        ever_reported: ever.has(row.id),
      })),
    };
    named = await namesFor(db, orgId, board, coverage.people.map((row) => row.person_id));
  }
  return json(200, { ...range, tz, level: access.level, ...shown, coverage, names: named });
}

async function namesFor(db: D1Database, orgId: string, board: Board, more: string[]) {
  const personIds = new Set(more);
  const teamIds = new Set<string>();
  for (const list of Object.values(board.top?.people ?? {})) for (const row of list) personIds.add(row.person_id);
  for (const list of Object.values(board.top?.teams ?? {})) for (const row of list) teamIds.add(row.team_id);
  for (const row of board.pressure?.people ?? []) personIds.add(row.person_id);
  for (const cell of board.heatmap.cells) {
    for (const list of Object.values(cell.top ?? {})) for (const row of list) personIds.add(row.person_id);
  }
  const people = await namedRows(db, orgId, [...personIds].toSorted());
  const teams = await teamNames(db, orgId, [...teamIds].toSorted());
  return { people: Object.fromEntries(people), teams: Object.fromEntries(teams) };
}

export const PERSON_STATUSES = ["active", "quiet", "not_reporting", "never_reported"] as const;
export type PersonStatus = (typeof PERSON_STATUSES)[number];

export function statusOf(row: Pick<RosterRow, "ever" | "recent" | "recent_session">): PersonStatus {
  if (!row.ever) return "never_reported";
  if (!row.recent) return "not_reporting";
  return row.recent_session ? "active" : "quiet";
}

const PERSON_SORTS = ["active_days", "name", "status", "sessions", "top_model"] as const;
const HARNESS_SORTS = ["tokens", "billed", "api_equivalent", "peak_7d", "five_hour_hits"] as const;
type HarnessSort = (typeof HARNESS_SORTS)[number];

function parseSort(raw: string | undefined): string {
  if (raw === undefined) return "active_days";
  if ((PERSON_SORTS as readonly string[]).includes(raw)) return raw;
  const [figure, harness, extra] = raw.split(":");
  if (
    extra === undefined &&
    harness !== undefined &&
    (HARNESS_SORTS as readonly string[]).includes(figure ?? "") &&
    (harness === "" || HARNESS.test(harness))
  ) {
    return raw;
  }
  throw badRequest(`query.sort: one of ${PERSON_SORTS.join(", ")}, or <${HARNESS_SORTS.join("|")}>:<harness>`);
}

type PeopleCursor = [sort: string, dir: "asc" | "desc", offset: number];
const isPeopleCursor = (key: unknown): key is PeopleCursor =>
  Array.isArray(key) &&
  key.length === 3 &&
  typeof key[0] === "string" &&
  key[0].length <= 80 &&
  (key[1] === "asc" || key[1] === "desc") &&
  Number.isSafeInteger(key[2]) &&
  (key[2] as number) >= 0;

interface ListedPerson extends RosterRow {
  name: string | null;
  email: string | null;
  teams: { team_id: string; name: string }[];
  signed_in: boolean;
  managed: boolean;
  service: boolean;
  status: PersonStatus;
}

const STATUS_RANK: Record<PersonStatus, number> = { active: 3, quiet: 2, not_reporting: 1, never_reported: 0 };

const personSortLabel = (row: ListedPerson) => (row.name || row.email || row.person_id).toLowerCase();

function sortValue(row: ListedPerson, sort: string): number | string | null {
  switch (sort) {
    case "active_days":
      return row.active_days;
    case "sessions":
      return row.sessions;
    case "status":
      return STATUS_RANK[row.status];
    case "top_model":
      return row.top_model;
    case "name":
      return personSortLabel(row);
    default: {
      const [figure, harness] = sort.split(":") as [HarnessSort, string];
      const entry = row.by_harness.find((item) => (item.harness ?? "") === harness);
      if (!entry) return null;
      if (figure === "tokens") return entry.tokens;
      if (figure === "billed") return entry.billed_microusd;
      if (figure === "api_equivalent") return entry.api_equivalent_microusd;
      if (figure === "peak_7d") return entry.peak_7d;
      return entry.five_hour_hits;
    }
  }
}

function sortPeople(rows: ListedPerson[], sort: string, dir: "asc" | "desc"): ListedPerson[] {
  return rows.toSorted((a, b) => {
    const left = sortValue(a, sort);
    const right = sortValue(b, sort);
    if (left !== right) {
      if (left === null) return 1;
      if (right === null) return -1;
      const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
      if (order !== 0) return dir === "asc" ? order : -order;
    }
    return personSortLabel(a).localeCompare(personSortLabel(b)) || a.person_id.localeCompare(b.person_id);
  });
}

async function directoryOf(db: D1Database, orgId: string, ids: string[]) {
  const list = JSON.stringify(ids);
  const [persons, teams] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, p.name, p.email,
           EXISTS (SELECT 1 FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL) AS signed_in
         FROM persons p WHERE p.id IN (SELECT value FROM json_each(?1))`,
      )
      .bind(list)
      .all<{ id: string; name: string | null; email: string | null; signed_in: number }>(),
    db
      .prepare(
        `SELECT m.person_id, o.id, o.name FROM memberships m JOIN owners o ON o.id = m.owner_id
         WHERE o.org_id = ?1 AND o.kind = 'team' AND o.deleted_at IS NULL
           AND m.person_id IN (SELECT value FROM json_each(?2))
         ORDER BY o.name, o.id`,
      )
      .bind(orgId, list)
      .all<{ person_id: string; id: string; name: string }>(),
  ]);
  const out = new Map<string, { name: string | null; email: string | null; signed_in: boolean; teams: { team_id: string; name: string }[] }>();
  for (const row of persons.results) out.set(row.id, { name: row.name, email: row.email, signed_in: row.signed_in === 1, teams: [] });
  for (const [id, name] of await serviceNames(db, orgId, ids)) out.set(id, { name, email: null, signed_in: false, teams: [] });
  for (const row of teams.results) out.get(row.person_id)?.teams.push({ team_id: row.id, name: row.name });
  return out;
}

export async function telemetryPeopleHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor", "team", "sort", "dir"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const sort = parseSort(query.get("sort"));
  const dirRaw = query.get("dir");
  if (dirRaw !== undefined && dirRaw !== "asc" && dirRaw !== "desc") throw badRequest("query.dir: asc or desc");
  const dir = dirRaw ?? (sort === "name" ? "asc" : "desc");
  const cursor = decodeCursor(query.get("cursor"), "people", isPeopleCursor);
  if (cursor && (cursor[0] !== sort || cursor[1] !== dir)) throw badRequest("query.cursor: from another sort");
  const teamId = query.get("team") ?? null;
  if (teamId !== null && !OWNER_ID.test(teamId)) throw badRequest("query.team: a team id");
  const { access, orgId, store } = await orgStore(ctx);
  const db = ctx.env.DB;

  let people = access.people;
  if (teamId !== null) {
    const names = access.scope === "org" || typeof access.scope === "object";
    const subtree = names ? await teamSubtree(db, orgId, teamId) : null;
    if (!subtree || (typeof access.scope === "object" && !access.scope.teams.includes(teamId))) throw notFound();
    people = within(people, subtree.people);
  }
  const managed = await managedPeople(db, orgId, people);
  const managedIds = new Set(managed.map((row) => row.id));
  const roster = answered(await store.roster(orgId, range, people, [...managedIds]));
  const directory = await directoryOf(db, orgId, roster.map((row) => row.person_id));
  const allowedTeams = typeof access.scope === "object" ? new Set(access.scope.teams) : null;
  const listed: ListedPerson[] = roster.map((row) => {
    const entry = directory.get(row.person_id);
    const teams =
      allowedTeams === null || row.person_id === access.selfId
        ? (entry?.teams ?? [])
        : (entry?.teams ?? []).filter((team) => allowedTeams.has(team.team_id));
    return {
      ...row,
      name: entry?.name ?? null,
      email: entry?.email ?? null,
      teams,
      signed_in: entry?.signed_in ?? false,
      managed: managedIds.has(row.person_id),
      service: isServiceId(row.person_id),
      status: statusOf(row),
    };
  });

  const harnesses = new Map<string, { harness: string | null; api_key: boolean; subscription: boolean }>();
  for (const row of listed) {
    for (const entry of row.by_harness) {
      const key = entry.harness ?? "";
      const held = harnesses.get(key) ?? { harness: entry.harness, api_key: false, subscription: false };
      held.api_key ||= entry.api_key_turns > 0;
      held.subscription ||= entry.subscription_turns > 0;
      harnesses.set(key, held);
    }
  }
  const sorted = sortPeople(listed, sort, dir);
  const offset = cursor?.[2] ?? 0;
  const page = sorted.slice(offset, offset + limit);
  const next = offset + limit < sorted.length ? encodeCursor("people", [sort, dir, offset + limit]) : null;
  return json(200, {
    ...range,
    level: access.level,
    sort,
    dir,
    total: sorted.length,
    harnesses: [...harnesses.values()].toSorted((a, b) => compareNullable(a.harness, b.harness)),
    people: page.map(({ recent: _recent, recent_session: _session, ever: _ever, ...row }) => row),
    next_cursor: next,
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
  const service = (await serviceNames(ctx.env.DB, orgId, [personId])).get(personId);
  return json(200, {
    ...range,
    level: access.level,
    person: {
      id: personId,
      name: service ?? names.get(personId)?.name ?? null,
      email: names.get(personId)?.email ?? null,
      service: isServiceId(personId),
    },
    ...view,
  });
}

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

async function withPeople<Row extends { person_id: string }>(db: D1Database, orgId: string, access: TelemetryAccess, rows: Row[]) {
  const directory = await directoryOf(db, orgId, [...new Set(rows.map((row) => row.person_id))]);
  const allowed = typeof access.scope === "object" ? new Set(access.scope.teams) : null;
  return rows.map((row) => {
    const entry = directory.get(row.person_id);
    const teams = entry?.teams ?? [];
    return {
      ...row,
      name: entry?.name ?? null,
      email: entry?.email ?? null,
      teams: allowed === null || row.person_id === access.selfId ? teams : teams.filter((team) => allowed.has(team.team_id)),
    };
  });
}

export async function telemetrySessionsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor", "person_id", "called_model", "team", "harness", "repo", "text", "sort"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const personId = query.get("person_id") ?? null;
  if (personId !== null && !PERSON_ID.test(personId)) throw badRequest("query.person_id: malformed");
  const calledModel = query.get("called_model");
  if (calledModel !== undefined && calledModel !== "1") throw badRequest("query.called_model: 1, or leave it out");
  const harness = query.get("harness") ?? null;
  if (harness !== null && !HARNESS.test(harness)) throw badRequest("query.harness: a harness name");
  const repo = query.get("repo") ?? null;
  if (repo !== null && !REPO.test(repo)) throw badRequest("query.repo: owner/name");
  const text = query.get("text");
  if (text !== undefined && text !== "1") throw badRequest("query.text: 1, or leave it out");
  const sortRaw = query.get("sort") ?? "started";
  if (!(SESSION_SORTS as readonly string[]).includes(sortRaw)) throw badRequest(`query.sort: one of ${SESSION_SORTS.join(", ")}`);
  const sort = sortRaw as SessionSort;
  const after = decodeCursor(query.get("cursor"), "sessions", isSessionKey);
  if (after && after[0] !== sort) throw badRequest("query.cursor: from another sort");
  const teamId = query.get("team") ?? null;
  if (teamId !== null && !OWNER_ID.test(teamId)) throw badRequest("query.team: a team id");
  const { access, orgId, store } = await orgStore(ctx);
  const db = ctx.env.DB;

  let people = access.people;
  if (teamId !== null) {
    const names = access.scope === "org" || typeof access.scope === "object";
    const subtree = names ? await teamSubtree(db, orgId, teamId) : null;
    if (!subtree || (typeof access.scope === "object" && !access.scope.teams.includes(teamId))) throw notFound();
    people = within(people, subtree.people);
  }
  const readable = access.level < 3 ? [] : access.content ? access.people : [access.selfId];
  const page = answered(
    await store.sessions(
      orgId,
      range,
      { people, personId, harness, repo, calledModel: calledModel === "1", withText: text === "1" ? readable : undefined, sort },
      after,
      limit,
    ),
  );
  return json(200, {
    ...range,
    level: access.level,
    sort,
    sessions: await withPeople(db, orgId, access, page.rows.map((row) => sessionFor(access, row))),
    next_cursor: page.next === null ? null : encodeCursor("sessions", page.next),
  });
}

async function sessionAt(ctx: Context, personId: string | null) {
  const sessionId = pathId(ctx);
  const opened = await orgStore(ctx);
  if (sessionId === null || !SESSION_ID.test(sessionId)) throw notFound();
  const session = answered(await opened.store.session(opened.orgId, sessionId, personId, opened.access.people));
  if (!session) throw notFound();
  return { ...opened, session };
}

function personQuery(query: Map<string, string>): string | null {
  const personId = query.get("person_id") ?? null;
  if (personId !== null && !PERSON_ID.test(personId)) throw badRequest("query.person_id: malformed");
  return personId;
}

export async function telemetrySessionHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["person_id"]);
  const { access, orgId, session } = await sessionAt(ctx, personQuery(query));
  const [shown] = await withPeople(ctx.env.DB, orgId, access, [sessionFor(access, session)]);
  return json(200, { level: access.level, session: shown });
}

export const TIMELINE_LIMITS = { defaultLimit: 500, maxLimit: 1000 } as const;

export async function telemetrySessionEventsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["person_id", "cursor", "limit"]);
  const personId = personQuery(query);
  const limit = queryInt(query.get("limit"), TIMELINE_LIMITS.defaultLimit, "query.limit");
  if (limit < 1 || limit > TIMELINE_LIMITS.maxLimit) throw badRequest(`query.limit: 1 to ${TIMELINE_LIMITS.maxLimit}`);
  const after = decodeCursor(query.get("cursor"), "events", isTimelineKey);
  const { access, orgId, store, session } = await sessionAt(ctx, personId);
  const content = readsText(access, session.person_id);
  const page = answered(
    await store.timeline(orgId, session.person_id, session.session_id, timelineKinds(access.level, content), after, limit),
  );
  return json(200, {
    level: access.level,
    content,
    events: page.rows.map((event) => eventFor(access.level, event)),
    next_cursor: page.next === null ? null : encodeCursor("events", page.next),
  });
}

export async function telemetrySessionTextHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["event_id", "person_id"]);
  const eventId = query.get("event_id");
  if (eventId === undefined || !EVENT_ID.test(eventId)) throw badRequest("query.event_id: an event id");
  const { access, orgId, store, session } = await sessionAt(ctx, personQuery(query));
  if (!readsText(access, session.person_id)) throw notFound();
  const found = answered(await store.eventText(orgId, session.person_id, session.session_id, eventId));
  const needs = found ? TEXT_LEVEL[found.kind] : undefined;
  if (!found || needs === undefined || needs > access.level) throw notFound();
  await auditRead(
    ctx,
    orgId,
    "telemetry.content_viewed",
    { kind: "person", id: session.person_id },
    { session_id: session.session_id, event_id: eventId, kind: found.kind },
  );
  return json(200, { event_id: eventId, kind: found.kind, text: found.text }, undefined, NO_STORE);
}

const WORD = /[\p{L}\p{N}]/u;
const CONTROL = /\p{Cc}/gu;
export const SEARCH_LIMITS = { maxQuery: 200, maxTerms: 16 } as const;

export function ftsQuery(raw: string | undefined): string {
  if (raw === undefined || raw.length === 0 || raw.length > SEARCH_LIMITS.maxQuery) {
    throw badRequest(`query.q: 1 to ${SEARCH_LIMITS.maxQuery} characters`);
  }
  const terms = raw
    .replace(CONTROL, " ")
    .split(/\s+/)
    .filter((term) => WORD.test(term))
    .slice(0, SEARCH_LIMITS.maxTerms);
  if (terms.length === 0) throw badRequest("query.q: at least one word");
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
}

export function snippetParts(snippet: string): { text: string; match: boolean }[] {
  const parts: { text: string; match: boolean }[] = [];
  const push = (text: string, match: boolean) => {
    if (text) parts.push({ text, match });
  };
  for (const [index, piece] of snippet.split(MATCH_OPEN).entries()) {
    if (index === 0) {
      push(piece.replaceAll(MATCH_CLOSE, ""), false);
      continue;
    }
    const close = piece.indexOf(MATCH_CLOSE);
    if (close === -1) {
      push(piece, true);
      continue;
    }
    push(piece.slice(0, close), true);
    push(piece.slice(close + 1).replaceAll(MATCH_CLOSE, ""), false);
  }
  return parts;
}

export async function telemetrySearchHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["q", "from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const q = query.get("q");
  const match = ftsQuery(q);
  const after = decodeCursor(query.get("cursor"), "search", isTimelineKey);
  const { access, orgId, store } = await orgStore(ctx);
  if (access.level < 3) throw notFound();
  const readable = access.content ? access.people : [access.selfId];
  const found = answered(await store.searchPrompts(orgId, match, range, readable, after, limit));
  await auditRead(ctx, orgId, "telemetry.content_searched", { kind: "organization", id: orgId }, { q, hits: found.total, ...range });
  const results = await withPeople(
    ctx.env.DB,
    orgId,
    access,
    found.page.rows.map((row) => ({ ...row, snippet: snippetParts(row.snippet) })),
  );
  return json(
    200,
    {
      ...range,
      q,
      total: found.total,
      results,
      next_cursor: found.page.next === null ? null : encodeCursor("search", found.page.next),
    },
    undefined,
    NO_STORE,
  );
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

export async function outcomesHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to"]);
  const range = parseRange(query, ctx.now);
  const { access, orgId, store } = await runnerStore(ctx);
  if (access.level < 2) return json(200, { state: "needs_activity", level: access.level, ...range });
  const counts = answered(await store.pullRequestOutcomes(orgId, range, access.people));
  const allowed = access.teams === null ? null : new Set(access.teams);
  const teams = counts.by_team.filter((group) => allowed === null || allowed.has(group.key));
  const names = await teamNames(ctx.env.DB, orgId, teams.map((group) => group.key));
  return json(200, {
    state: "ready",
    level: access.level,
    ...range,
    totals: counts.totals,
    by_team: teams.map(({ key, ...figures }) => ({ team_id: key, name: names.get(key) ?? null, ...figures })),
    by_repo: counts.by_repo.map(({ key, ...figures }) => ({ repo: key, ...figures })),
    by_harness: counts.by_harness.map(({ key, ...figures }) => ({ harness: key, ...figures })),
  });
}

function parseAttribution(raw: string | undefined): Attribution {
  if (raw === undefined) return "recorded";
  if ((ATTRIBUTIONS as readonly string[]).includes(raw)) return raw as Attribution;
  throw badRequest(`query.attribution: one of ${ATTRIBUTIONS.join(", ")}`);
}

const isOffset = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const isTeamCursor = (key: unknown): key is [Attribution, number] =>
  Array.isArray(key) && key.length === 2 && (ATTRIBUTIONS as readonly unknown[]).includes(key[0]) && isOffset(key[1]);

const isMembersCursor = (key: unknown): key is [string, Attribution, number] =>
  Array.isArray(key) &&
  key.length === 3 &&
  typeof key[0] === "string" &&
  OWNER_ID.test(key[0]) &&
  (ATTRIBUTIONS as readonly unknown[]).includes(key[1]) &&
  isOffset(key[2]);

export async function runnerStore(ctx: Context) {
  const opened = await orgStore(ctx);
  if (opened.access.scope !== "org" && typeof opened.access.scope !== "object") throw notFound();
  return opened;
}

export interface LiveTeam {
  id: string;
  name: string;
  parent_id: string | null;
}

export async function liveTeams(db: D1Database, orgId: string): Promise<LiveTeam[]> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.name,
         CASE WHEN p.kind = 'team' AND p.deleted_at IS NULL THEN t.parent_owner_id END AS parent_id
       FROM owners t LEFT JOIN owners p ON p.id = t.parent_owner_id
       WHERE t.org_id = ?1 AND t.kind = 'team' AND t.deleted_at IS NULL`,
    )
    .bind(orgId)
    .all<LiveTeam>();
  return results;
}

export async function directMembers(db: D1Database, orgId: string): Promise<Map<string, string[]>> {
  const { results } = await db
    .prepare(
      `SELECT m.owner_id AS team_id, m.person_id
       FROM memberships m
       JOIN owners t ON t.id = m.owner_id AND t.org_id = ?1 AND t.kind = 'team' AND t.deleted_at IS NULL
       JOIN owners oo ON oo.org_id = ?1 AND oo.kind = 'org' AND oo.deleted_at IS NULL
       JOIN memberships om ON om.owner_id = oo.id AND om.person_id = m.person_id
       ORDER BY m.person_id`,
    )
    .bind(orgId)
    .all<{ team_id: string; person_id: string }>();
  const out = new Map<string, string[]>();
  for (const row of results) out.set(row.team_id, [...(out.get(row.team_id) ?? []), row.person_id]);
  return out;
}

export function subtreePeople(teamId: string, teams: LiveTeam[], members: Map<string, string[]>): string[] {
  const people = new Set<string>();
  const seen = new Set<string>();
  const walk = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const person of members.get(id) ?? []) people.add(person);
    for (const child of teams) if (child.parent_id === id) walk(child.id);
  };
  walk(teamId);
  return [...people].toSorted();
}

const teamOrder = (a: LiveTeam, b: LiveTeam) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

export function treeOrder<Team extends LiveTeam>(teams: Team[]): Team[] {
  const shown = new Set(teams.map((team) => team.id));
  const out: Team[] = [];
  const placed = new Set<string>();
  const place = (team: Team) => {
    if (placed.has(team.id)) return;
    placed.add(team.id);
    out.push(team);
    for (const child of teams.filter((item) => item.parent_id === team.id).toSorted(teamOrder)) place(child);
  };
  for (const team of teams.filter((item) => item.parent_id === null || !shown.has(item.parent_id)).toSorted(teamOrder)) place(team);
  return out;
}

const dayOfNow = (ctx: Context) => dayOf(ctx.now);

const nameKey = (row: { name: string | null; email: string | null; person_id: string }) => (row.name || row.email || row.person_id).toLowerCase();

async function teamRows(
  ctx: Context,
  opened: Awaited<ReturnType<typeof runnerStore>>,
  range: DayRange,
  attribution: Attribution,
  shown: LiveTeam[],
  all: LiveTeam[],
  members: Map<string, string[]>,
  organization: boolean,
) {
  const { access, orgId, store } = opened;
  const db = ctx.env.DB;
  const managed = new Set((await managedPeople(db, orgId, access.people)).map((row) => row.id));
  const asks: TeamAsk[] = shown.map((team) => ({ team_id: team.id, people: subtreePeople(team.id, all, members) }));
  const asked = organization ? [...managed] : asks.flatMap((ask) => ask.people.filter((id) => managed.has(id)));
  const result = answered(await store.teamUsage(orgId, range, { attribution, teams: asks, organization, reporting: asked }));
  const reporting = new Set(result.reporting);
  const seats = access.scope === "org" ? answered(await store.seatCost(orgId, range, dayOfNow(ctx))) : null;
  const seatOf = new Map<string, number>();
  for (const row of seats?.by_person ?? []) seatOf.set(row.person_id, (seatOf.get(row.person_id) ?? 0) + row.microusd);
  const notReporting = (people: string[]) => people.filter((id) => managed.has(id) && !reporting.has(id)).length;
  const rows = shown.map((team, index) => {
    const ask = asks[index] as TeamAsk;
    const figures = result.rows[index] as TeamFigures;
    return {
      ...figures,
      name: team.name,
      parent_id: team.parent_id,
      members_now: ask.people.length,
      not_reporting: notReporting(ask.people),
      ...(seats ? { seats_microusd: ask.people.reduce((sum, id) => sum + (seatOf.get(id) ?? 0), 0) } : {}),
    };
  });
  const org =
    result.organization && seats
      ? {
          ...result.organization,
          not_reporting: notReporting([...managed]),
          seats_microusd: seats.total_microusd,
        }
      : null;
  return { rows, organization: org };
}

export async function telemetryTeamUsageHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "attribution", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const attribution = parseAttribution(query.get("attribution"));
  const cursor = decodeCursor(query.get("cursor"), "team-usage", isTeamCursor);
  if (cursor && cursor[0] !== attribution) throw badRequest("query.cursor: from another attribution");
  const opened = await runnerStore(ctx);
  const { access } = opened;
  const db = ctx.env.DB;
  const [all, members] = await Promise.all([liveTeams(db, opened.orgId), directMembers(db, opened.orgId)]);
  const allowed = typeof access.scope === "object" ? new Set(access.scope.teams) : null;
  const ordered = treeOrder(all.filter((team) => allowed === null || allowed.has(team.id)));
  const offset = cursor?.[1] ?? 0;
  const page = ordered.slice(offset, offset + limit);
  const { rows, organization } = await teamRows(ctx, opened, range, attribution, page, all, members, access.scope === "org");
  return json(200, {
    ...range,
    level: access.level,
    attribution,
    total: ordered.length,
    teams: rows,
    organization,
    next_cursor: offset + limit < ordered.length ? encodeCursor("team-usage", [attribution, offset + limit]) : null,
  });
}

export async function telemetryTeamUsageDetailHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "attribution", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const attribution = parseAttribution(query.get("attribution"));
  const teamId = pathId(ctx);
  const cursor = decodeCursor(query.get("cursor"), "team-members", isMembersCursor);
  if (cursor && (cursor[0] !== teamId || cursor[1] !== attribution)) throw badRequest("query.cursor: from another team or attribution");
  const opened = await runnerStore(ctx);
  const { access, orgId, store } = opened;
  if (teamId === null || !OWNER_ID.test(teamId)) throw notFound();
  const db = ctx.env.DB;
  const [all, members] = await Promise.all([liveTeams(db, orgId), directMembers(db, orgId)]);
  const allowed = typeof access.scope === "object" ? new Set(access.scope.teams) : null;
  const team = all.find((item) => item.id === teamId);
  if (!team || (allowed !== null && !allowed.has(team.id))) throw notFound();
  const children = treeOrder(all.filter((item) => item.parent_id === team.id && (allowed === null || allowed.has(item.id))));
  const { rows } = await teamRows(ctx, opened, range, attribution, [team, ...children], all, members, false);
  const people = subtreePeople(team.id, all, members);
  const detail = answered(await store.teamDetail(orgId, range, { attribution, team: { team_id: team.id, people }, also: people }));

  const now = new Set(people);
  const nameable = detail.members.filter((row) => inScope(access, row.person_id));
  const directory = await directoryOf(db, orgId, nameable.map((row) => row.person_id));
  const listed = nameable
    .map((row) => ({
      ...row,
      name: directory.get(row.person_id)?.name ?? null,
      email: directory.get(row.person_id)?.email ?? null,
      member_now: now.has(row.person_id),
    }))
    .toSorted(
      (a, b) =>
        (b.tokens ?? -1) - (a.tokens ?? -1) || nameKey(a).localeCompare(nameKey(b)) || a.person_id.localeCompare(b.person_id),
    );
  const offset = cursor?.[2] ?? 0;
  const parent = team.parent_id === null ? undefined : all.find((item) => item.id === team.parent_id);
  return json(200, {
    ...range,
    level: access.level,
    attribution,
    team: {
      id: team.id,
      name: team.name,
      parent: parent && (allowed === null || allowed.has(parent.id)) ? { id: parent.id, name: parent.name } : null,
    },
    figures: rows[0],
    children: rows.slice(1),
    trend: detail.trend,
    repositories: detail.repositories,
    members: listed.slice(offset, offset + limit),
    members_total: listed.length,
    unlisted: detail.members.length - nameable.length,
    next_cursor: offset + limit < listed.length ? encodeCursor("team-members", [team.id, attribution, offset + limit]) : null,
  });
}

export const REPOSITORY_SORTS = ["tokens", "sessions", "people", "billed", "api_equivalent", "name"] as const;
type RepositorySort = (typeof REPOSITORY_SORTS)[number];

const isRepositoryCursor = (key: unknown): key is [RepositorySort, number] =>
  Array.isArray(key) && key.length === 2 && (REPOSITORY_SORTS as readonly unknown[]).includes(key[0]) && isOffset(key[1]);

const isRepositoryPeopleCursor = (key: unknown): key is [string, number] =>
  Array.isArray(key) && key.length === 2 && typeof key[0] === "string" && REPO.test(key[0]) && isOffset(key[1]);

const DOT_SEGMENT = /^\.{1,2}$/;

function repositoryName(owner: string | null, name: string | null): string | null {
  if (owner === null || name === null || DOT_SEGMENT.test(owner) || DOT_SEGMENT.test(name)) return null;
  const repo = `${owner}/${name}`.toLowerCase();
  return REPO.test(repo) ? repo : null;
}

function repositoryValue(row: RepositoryRow, sort: RepositorySort): number | null {
  if (sort === "tokens") return row.tokens;
  if (sort === "sessions") return row.sessions;
  if (sort === "people") return row.people;
  if (sort === "billed") return row.billed_microusd;
  if (sort === "api_equivalent") return row.api_equivalent_microusd;
  return null;
}

function sortRepositories(rows: RepositoryRow[], sort: RepositorySort): RepositoryRow[] {
  return rows.toSorted((a, b) => {
    if (sort !== "name") {
      const left = repositoryValue(a, sort);
      const right = repositoryValue(b, sort);
      if (left !== right) {
        if (left === null) return 1;
        if (right === null) return -1;
        return right - left;
      }
    }
    return a.repo.localeCompare(b.repo);
  });
}

function decodedSegment(raw: string | undefined): string | null {
  try {
    return raw === undefined ? null : decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const pathPair = (ctx: Context): [string | null, string | null] => [decodedSegment(ctx.params[1]), decodedSegment(ctx.params[2])];

export async function telemetryRepositoryUsageHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "sort", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const sortRaw = query.get("sort") ?? "tokens";
  if (!(REPOSITORY_SORTS as readonly string[]).includes(sortRaw)) throw badRequest(`query.sort: one of ${REPOSITORY_SORTS.join(", ")}`);
  const sort = sortRaw as RepositorySort;
  const cursor = decodeCursor(query.get("cursor"), "repository-usage", isRepositoryCursor);
  if (cursor && cursor[0] !== sort) throw badRequest("query.cursor: from another sort");
  const { access, orgId, store } = await runnerStore(ctx);
  const rows = answered(await store.repositoryUsage(orgId, range, access.people, access.level >= 2)).filter((row) => REPO.test(row.repo));
  const sorted = sortRepositories(rows, sort);
  const offset = cursor?.[1] ?? 0;
  return json(200, {
    ...range,
    level: access.level,
    sort,
    total: sorted.length,
    repositories: sorted.slice(offset, offset + limit),
    next_cursor: offset + limit < sorted.length ? encodeCursor("repository-usage", [sort, offset + limit]) : null,
  });
}

export async function telemetryRepositoryDetailHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["from", "to", "limit", "cursor"]);
  const range = parseRange(query, ctx.now);
  const limit = parseLimit(query);
  const [owner, name] = pathPair(ctx);
  const repo = repositoryName(owner, name);
  const cursor = decodeCursor(query.get("cursor"), "repository-people", isRepositoryPeopleCursor);
  const { access, orgId, store } = await runnerStore(ctx);
  if (repo === null) throw notFound();
  if (cursor && cursor[0] !== repo) throw badRequest("query.cursor: from another repository");
  const activity = access.level >= 2;
  const detail = answered(await store.repositoryDetail(orgId, range, repo, access.people, activity));
  const directory = await directoryOf(ctx.env.DB, orgId, detail.people.map((row) => row.person_id));
  const people = detail.people
    .map((row) => ({ ...row, name: directory.get(row.person_id)?.name ?? null, email: directory.get(row.person_id)?.email ?? null }))
    .toSorted((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || nameKey(a).localeCompare(nameKey(b)) || a.person_id.localeCompare(b.person_id));
  const offset = cursor?.[1] ?? 0;
  const zero: RepositoryRow = {
    repo,
    people: 0,
    sessions: 0,
    turns: 0,
    unpriced_turns: 0,
    tokens: null,
    billed_microusd: null,
    api_equivalent_microusd: null,
    top_harness: null,
    top_model: null,
    ...(activity ? { tool_calls: 0, tool_failures: 0, prs: 0 } : {}),
  };
  return json(200, {
    ...range,
    level: access.level,
    repo,
    figures: detail.row ?? zero,
    harnesses: detail.harnesses,
    trend: detail.trend,
    people: people.slice(offset, offset + limit),
    people_total: people.length,
    next_cursor: offset + limit < people.length ? encodeCursor("repository-people", [repo, offset + limit]) : null,
  });
}

const MAX_QUERY_BODY_BYTES = 16 * 1024;

async function directoryFor(db: D1Database, orgId: string, access: TelemetryAccess): Promise<DirectoryPerson[]> {
  const allowed = access.people === null ? null : JSON.stringify(access.people);
  const { results } = await db
    .prepare(
      `SELECT p.id, p.name, p.email
       FROM owners oo JOIN memberships m ON m.owner_id = oo.id JOIN persons p ON p.id = m.person_id
       WHERE oo.org_id = ?1 AND oo.kind = 'org' AND oo.deleted_at IS NULL
         AND (?2 IS NULL OR p.id IN (SELECT value FROM json_each(?2)))
       ORDER BY p.id`,
    )
    .bind(orgId, allowed)
    .all<{ id: string; name: string | null; email: string | null }>();
  const teams = await liveTeams(db, orgId);
  const members = await directMembers(db, orgId);
  const allowedTeams = typeof access.scope === "object" ? new Set(access.scope.teams) : null;
  const teamsOf = new Map<string, { id: string; name: string }[]>();
  for (const team of treeOrder(teams)) {
    for (const person of members.get(team.id) ?? []) {
      if (allowedTeams !== null && person !== access.selfId && !allowedTeams.has(team.id)) continue;
      teamsOf.set(person, [...(teamsOf.get(person) ?? []), team]);
    }
  }
  return results.map((row) => ({
    person_id: row.id,
    name: row.name,
    email: row.email,
    team_ids: (teamsOf.get(row.id) ?? []).map((team) => team.id),
    team_names: (teamsOf.get(row.id) ?? []).map((team) => team.name),
  }));
}

const TIMED_OUT = Symbol("timed out");

export async function telemetryQueryHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_QUERY_BODY_BYTES), ["query"], "body");
  try {
    checkSelect(body.query);
  } catch (error) {
    if (error instanceof QueryRefused) throw new HttpError(400, "query_refused", error.detail);
    throw error;
  }
  const { access, orgId, store } = await orgStore(ctx);
  const scope: ViewScope = {
    people: access.people,
    selfId: access.selfId,
    allSeats: access.scope === "org",
    directory: await directoryFor(ctx.env.DB, orgId, access),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), QUERY_BUDGET.ms);
  });
  const running = store.query(orgId, body.query as string, scope);
  running.catch(() => {});
  const answer = await Promise.race([running, budget]).finally(() => clearTimeout(timer));
  if (answer === TIMED_OUT) {
    throw new HttpError(422, "query_timeout", `query: ran past its ${QUERY_BUDGET.ms} ms budget; narrow the days or the joins`);
  }
  if ("refused" in answer) throw new Error("an organization's telemetry store refused its own organization");
  if ("problem" in answer) throw new HttpError(400, answer.problem, answer.detail);
  return json(
    200,
    {
      columns: answer.columns,
      rows: answer.rows,
      row_count: answer.row_count,
      truncated: answer.truncated,
      limit: QUERY_LIMITS.rows,
      scope: accessView(access),
      views: Object.keys(VIEWS),
    },
    undefined,
    NO_STORE,
  );
}
