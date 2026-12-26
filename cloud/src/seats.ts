import { auditStatement } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import type { OtherOrganization, SeatRefusal } from "./org-telemetry";
import { requireOrgAdminView } from "./orgs";
import { WINDOW_DAYS } from "./decision-rules";
import { isSeatHarness } from "./plans";
import type { Context } from "./routes";
import { checkSeatFields, CSV_LIMITS, dayInReach, isDay, readSeatCsv, type SeatFields } from "./seat-csv";
import type { Seat, SeatCursor, SeatInput } from "./seat-cost";
import { decodeCursor, encodeCursor, parseRange } from "./telemetry-read";
import { queryInt, readBody, readJson, strictObject, strictQuery } from "./validate";

/**
 * The seat ledger's routes (#1431): org owners and org admins only, everyone
 * else a 404, as for the audit log. Every write is an `audit_events` row.
 * The ledger lives in the organization's telemetry store.
 */

const SEAT_ID = /^seat_[0-9a-f]{32}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATUSES = ["open", "ended", "all"] as const;
type Status = (typeof STATUSES)[number];
const PAGE = 200;
const MAX_SEAT_JSON_BYTES = 64 * 1024;

const isSeatCursor = (key: unknown): key is SeatCursor =>
  Array.isArray(key) &&
  key.length === 3 &&
  isDay(key[0]) &&
  typeof key[1] === "string" &&
  ISO_TIME.test(key[1]) &&
  typeof key[2] === "string" &&
  SEAT_ID.test(key[2]);

const today = (ctx: Context) => new Date(ctx.now).toISOString().slice(0, 10);
const nowIso = (ctx: Context) => new Date(ctx.now).toISOString();

function answered<R>(result: R): Exclude<R, OtherOrganization> {
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Exclude<R, OtherOrganization>;
}

async function seatStore(ctx: Context) {
  const access = await requireOrgAdminView(ctx);
  const orgId = access.org.id;
  return { access, orgId, store: ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId)) };
}

interface Member {
  id: string;
  email: string | null;
  name: string | null;
}

/** The organization's members now. */
async function membersOf(db: D1Database, orgOwnerId: string): Promise<Member[]> {
  const rows = await db
    .prepare(
      `SELECT p.id, p.email, p.name FROM memberships m JOIN persons p ON p.id = m.person_id
       WHERE m.owner_id = ?1 ORDER BY p.id`,
    )
    .bind(orgOwnerId)
    .all<Member>();
  return rows.results;
}

/** Whether `personId` is currently a member of the organization. */
export async function isMember(db: D1Database, orgOwnerId: string, personId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM memberships WHERE owner_id = ?1 AND person_id = ?2 LIMIT 1")
    .bind(orgOwnerId, personId)
    .first<{ ok: number }>();
  return row !== null;
}

/** Names and emails for `ids`, members or not: a seat outlives its person's membership. */
async function namesOf(db: D1Database, ids: string[]): Promise<Map<string, { name: string | null; email: string | null }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .prepare("SELECT id, name, email FROM persons WHERE id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify([...new Set(ids)]))
    .all<Member>();
  return new Map(rows.results.map((row) => [row.id, { name: row.name, email: row.email }]));
}

async function audit(ctx: Context, orgOwnerId: string, action: "seat.create" | "seat.end" | "seat.change" | "seat.import", detail: Record<string, unknown>) {
  await auditStatement(
    ctx.env.DB,
    { action, targetId: orgOwnerId, detail },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    nowIso(ctx),
    "1 = 1",
  ).run();
}

/** What an audit row says about a seat. */
const seatDetail = (seat: Seat) => ({
  seat_id: seat.seat_id,
  person_id: seat.person_id,
  harness: seat.harness,
  plan: seat.plan,
  plan_label: seat.plan_label,
  monthly_microusd: seat.monthly_microusd,
  billing_source: seat.billing_source,
  started_on: seat.started_on,
  ended_on: seat.ended_on,
});

function refused(refusal: SeatRefusal): never {
  if (refusal === "not_found") throw notFound();
  if (refusal === "seat_ended") throw new HttpError(409, "seat_ended", "This seat has already ended.");
  throw badRequest("body: the day is before the seat started");
}

const seatOpen = () => new HttpError(409, "seat_open", "This person already has an open seat for this harness. Change or end it instead.");

function fieldsOrThrow(raw: Parameters<typeof checkSeatFields>[0], day: string): SeatFields {
  const checked = checkSeatFields(raw, day);
  if ("reasons" in checked) throw badRequest(`body.${checked.reasons[0]}`);
  return checked.fields;
}

function seatPath(ctx: Context): string {
  const seatId = ctx.params[1] ?? "";
  if (!SEAT_ID.test(seatId)) throw notFound();
  return seatId;
}

/** A day from a body field, defaulting to today. */
function dayField(value: unknown, field: string, day: string): string {
  if (value === undefined || value === null) return day;
  if (!isDay(value) || !dayInReach(value, day)) throw badRequest(`body.${field}: a day as YYYY-MM-DD, from 2000-01-01 to a year from today`);
  return value;
}

/** GET /v1/organizations/:org_id/seats?status&limit&cursor */
export async function listSeatsHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  const query = strictQuery(ctx.url, ["status", "limit", "cursor"]);
  const status = (query.get("status") ?? "open") as Status;
  if (!STATUSES.includes(status)) throw badRequest(`query.status: one of ${STATUSES.join(", ")}`);
  const limit = queryInt(query.get("limit"), PAGE, "query.limit");
  if (limit < 1 || limit > PAGE) throw badRequest(`query.limit: 1 to ${PAGE}`);
  const cursorList = `seats:${orgId}:${status}`;
  const cursor = decodeCursor(query.get("cursor"), cursorList, isSeatCursor);
  const page = answered(await store.seatList(orgId, status, cursor, limit, today(ctx)));
  const names = await namesOf(ctx.env.DB, page.rows.map((row) => row.person_id));
  return json(200, {
    seats: page.rows.map((row) => ({ ...row, name: names.get(row.person_id)?.name ?? null, email: names.get(row.person_id)?.email ?? null })),
    summary: page.summary,
    next_cursor: page.next === null ? null : encodeCursor(cursorList, page.next),
    org_owner_id: access.orgOwnerId,
  });
}

const CREATE_KEYS = [
  "person_id",
  "harness",
  "plan",
  "plan_label",
  "monthly_microusd",
  "billing_source",
  "payment_ref",
  "started_on",
  "approved_by",
  "note",
];

/** POST /v1/organizations/:org_id/seats */
export async function createSeatHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_SEAT_JSON_BYTES), CREATE_KEYS, "body");
  const day = today(ctx);
  const fields = fieldsOrThrow(body, day);
  const personId = body.person_id;
  if (typeof personId !== "string" || !(await isMember(ctx.env.DB, access.orgOwnerId, personId))) {
    throw badRequest("body.person_id: a member of this organization");
  }
  const result = answered(await store.openSeats(orgId, [{ person_id: personId, ...fields }], nowIso(ctx)));
  if ("clashes" in result) throw seatOpen();
  const [seat] = result.seats as [Seat];
  await audit(ctx, access.orgOwnerId, "seat.create", seatDetail(seat));
  return json(201, { seat });
}

/** POST /v1/organizations/:org_id/seats/:seat_id:end */
export async function endSeatHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  strictQuery(ctx.url, []);
  const seatId = seatPath(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_SEAT_JSON_BYTES), ["ended_on"], "body");
  const endedOn = dayField(body.ended_on, "ended_on", today(ctx));
  const result = answered(await store.endSeat(orgId, seatId, endedOn, nowIso(ctx)));
  if (typeof result === "string") refused(result);
  await audit(ctx, access.orgOwnerId, "seat.end", seatDetail(result.seat));
  return json(200, { seat: result.seat });
}

const CHANGE_KEYS = ["on", "plan", "plan_label", "monthly_microusd", "billing_source", "payment_ref", "approved_by", "note"];

/** POST /v1/organizations/:org_id/seats/:seat_id:change */
export async function changeSeatHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  strictQuery(ctx.url, []);
  const seatId = seatPath(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_SEAT_JSON_BYTES), CHANGE_KEYS, "body");
  const day = today(ctx);
  const on = dayField(body.on, "on", day);
  // The harness decides which plans fit, so read it from the seat being changed.
  const seat = answered(await store.seat(orgId, seatId));
  if (seat === null) throw notFound();
  const { harness: _harness, started_on: _started, ...change } = fieldsOrThrow({ ...body, harness: seat.harness, started_on: on }, day);
  const result = answered(await store.changeSeat(orgId, seatId, on, change, nowIso(ctx)));
  if (typeof result === "string") refused(result);
  await audit(ctx, access.orgOwnerId, "seat.change", { ended: seatDetail(result.ended), opened: seatDetail(result.seat) });
  return json(200, result);
}

/** One import row as the preview shows it. */
interface ImportRow {
  row: number;
  email: string;
  person_id: string | null;
  name: string | null;
  seat: SeatFields | null;
  errors: string[];
}

/**
 * POST /v1/organizations/:org_id/seats:import[?dry_run=1], a `text/csv`
 * body. Every row is checked; one bad row stores nothing and the answer names
 * every bad row. A clean file opens every seat in one transaction.
 */
export async function importSeatsHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  const query = strictQuery(ctx.url, ["dry_run"]);
  const dryRun = query.get("dry_run");
  if (dryRun !== undefined && dryRun !== "1") throw badRequest("query.dry_run: 1");
  const type = ctx.request.headers.get("content-type") ?? "";
  if (!/^text\/csv(\s*;|$)/i.test(type)) throw new HttpError(415, "unsupported_media_type");
  const bytes = await readBody(ctx.request, CSV_LIMITS.maxBytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw badRequest("body: a UTF-8 CSV file");
  }
  const read = readSeatCsv(text);
  if ("reason" in read) return json(400, { error: "invalid_file", detail: read.reason });

  const day = today(ctx);
  const byEmail = new Map<string, { id: string; name: string | null }>();
  const ambiguousEmails = new Set<string>();
  for (const member of await membersOf(ctx.env.DB, access.orgOwnerId)) {
    const email = member.email?.trim().toLowerCase();
    if (!email) continue;
    if (byEmail.has(email)) {
      ambiguousEmails.add(email);
      byEmail.delete(email);
    } else if (!ambiguousEmails.has(email)) {
      byEmail.set(email, { id: member.id, name: member.name });
    }
  }
  const entries = read.rows.map((row) => {
    const errors = [...row.reasons];
    const ambiguous = ambiguousEmails.has(row.email);
    const person = ambiguous ? null : (byEmail.get(row.email) ?? null);
    if (ambiguous) errors.push("email: matches more than one member; add this seat individually");
    else if (!person) errors.push("email: not a member of this organization");
    const checked = checkSeatFields(row.fields, day);
    if ("reasons" in checked) errors.push(...checked.reasons);
    const harness = isSeatHarness(row.fields.harness) ? row.fields.harness : null;
    const item: ImportRow = {
      row: row.row,
      email: row.email,
      person_id: person?.id ?? null,
      name: person?.name ?? null,
      seat: "fields" in checked ? checked.fields : null,
      errors,
    };
    return { item, harness, duplicate: false };
  });
  const firstRow = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.item.person_id || !entry.harness) continue;
    const key = `${entry.item.person_id}\u0000${entry.harness}`;
    const first = firstRow.get(key);
    if (first === undefined) firstRow.set(key, entry.item.row);
    else {
      entry.duplicate = true;
      entry.item.errors.push(`another seat for this person and harness on row ${first}`);
    }
  }
  const clashTargets = entries.filter((entry) => entry.item.person_id && entry.harness && !entry.duplicate);
  const clashes = answered(
    await store.seatClashes(
      orgId,
      clashTargets.map((entry) => ({ person_id: entry.item.person_id as string, harness: entry.harness as string })),
    ),
  );
  for (const index of clashes) clashTargets[index]?.item.errors.push("this person already has an open seat for this harness");
  const rows = entries.map((entry) => entry.item);
  const bad = rows.filter((row) => row.errors.length > 0);

  if (dryRun === "1") return json(200, { rows, valid: bad.length === 0 });
  if (bad.length > 0) {
    return json(400, { error: "invalid_rows", detail: `${bad.length} of ${rows.length} rows cannot be imported. Nothing was imported.`, rows: bad });
  }
  const inputs: SeatInput[] = rows.map((row) => ({ person_id: row.person_id as string, ...(row.seat as SeatFields) }));
  const result = answered(await store.openSeats(orgId, inputs, nowIso(ctx)));
  if ("clashes" in result) throw seatOpen();
  await audit(ctx, access.orgOwnerId, "seat.import", { count: result.seats.length, seat_ids: result.seats.map((seat) => seat.seat_id) });
  return json(201, { imported: result.seats.length, seats: result.seats });
}

/** GET /v1/organizations/:org_id/seats/detected */
export async function detectedSeatsHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await seatStore(ctx);
  strictQuery(ctx.url, []);
  const members = await membersOf(ctx.env.DB, access.orgOwnerId);
  const detected = answered(await store.detectedSeats(orgId, members.map((member) => member.id)));
  const byId = new Map(members.map((member) => [member.id, member]));
  return json(200, {
    detected: detected.map((row) => ({ ...row, name: byId.get(row.person_id)?.name ?? null, email: byId.get(row.person_id)?.email ?? null })),
  });
}

/** GET /v1/organizations/:org_id/seats/cost?from&to */
/**
 * Seat ROI (Team Dashboard 17): each open seat's verdict over the last 30 days, the monthly impact of acting on
 * it, and its value multiple at list API prices. Org owners and admins only, like the rest of the seat ledger.
 */
export async function seatRoiHandler(ctx: Context): Promise<Response> {
  const { orgId, store } = await seatStore(ctx);
  strictQuery(ctx.url, []);
  const day = today(ctx);
  const rows = answered(await store.seatRoi(orgId, day));
  const names = await namesOf(ctx.env.DB, rows.map((row) => row.person_id));
  return json(200, {
    today: day,
    window_days: WINDOW_DAYS,
    seats: rows.map((row) => ({ ...row, name: names.get(row.person_id)?.name ?? null, email: names.get(row.person_id)?.email ?? null })),
    totals: {
      seats: rows.length,
      monthly_microusd: rows.reduce((sum, row) => sum + row.monthly_microusd, 0),
      monthly_impact_microusd: rows.reduce((sum, row) => sum + (row.monthly_impact_microusd ?? 0), 0),
    },
  });
}

export async function seatCostHandler(ctx: Context): Promise<Response> {
  const { orgId, store } = await seatStore(ctx);
  const query = strictQuery(ctx.url, ["from", "to"]);
  const range = parseRange(query, ctx.now);
  return json(200, answered(await store.seatCost(orgId, range, today(ctx))));
}
