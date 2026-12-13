// What an organization does with its recorded agent work beyond reading it
// (#1436): export it, delete one person's, or erase it all. Org owners only,
// except that a person may delete their own when the policy allows. Each is
// one audit row.

import type { AuditAction } from "./audit";
import { auditStatement, getOrgAccess, type OrgAccess } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import {
  EVENT_KINDS,
  ROLLUP_EXPORT_COLUMNS,
  type EventCursor,
  type OrgTelemetry,
  type OtherOrganization,
} from "./org-telemetry";
import { publicPolicy } from "./policy";
import type { Context } from "./routes";
import { parseRange } from "./telemetry-read";
import { ORG_ID, readJson, strictObject, strictQuery } from "./validate";

/** Rows the Worker asks the store for at a time while it streams an export. */
export const EXPORT_PAGE = 500;
/** The longest range one export covers, in days. */
export const EXPORT_MAX_DAYS = 400;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;

type Answer<K extends keyof OrgTelemetry> = OrgTelemetry[K] extends (...args: never[]) => Promise<infer R> ? Exclude<R, OtherOrganization> : never;

/** The store's answer, typed as the store declares it: RPC types the events' free-form objects as `never`. */
async function answered<K extends keyof OrgTelemetry>(pending: Promise<unknown>): Promise<Answer<K>> {
  const result = await pending;
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Answer<K>;
}

const storeOf = (ctx: Context, orgId: string) => ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId));

async function orgAccess(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  return access;
}

/** The organization, for its org owner. Anyone else gets 404, as for the other admin-only lists. */
async function ownerAccess(ctx: Context): Promise<OrgAccess> {
  const access = await orgAccess(ctx);
  if (access.role !== "org_owner") throw notFound();
  return access;
}

function audit(ctx: Context, access: OrgAccess, action: AuditAction, detail: Record<string, unknown>) {
  return auditStatement(
    ctx.env.DB,
    { action, targetId: access.orgOwnerId, detail },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    new Date(ctx.now).toISOString(),
    "1 = 1",
  ).run();
}

/** A CSV field: quoted when it holds a comma, a quote or a line break. */
function csvField(value: string | number | null): string {
  if (value === null) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * `GET /v1/organizations/{org_id}/telemetry/export?data=events|rollups`: the
 * recorded events as JSON lines, or the daily rollups as CSV, for `from`
 * through `to`, streamed page by page from the store. `kinds` and `text`
 * shape an events export. The export is an audit row, written before the
 * first byte.
 */
export async function telemetryExportHandler(ctx: Context): Promise<Response> {
  const access = await ownerAccess(ctx);
  const query = strictQuery(ctx.url, ["data", "from", "to", "kinds", "text"]);
  const data = query.get("data");
  if (data !== "events" && data !== "rollups") throw badRequest("query.data: events or rollups");
  const range = parseRange(query, ctx.now, EXPORT_MAX_DAYS);
  const kindsRaw = query.get("kinds");
  const textRaw = query.get("text");
  if (data === "rollups" && (kindsRaw !== undefined || textRaw !== undefined)) {
    throw badRequest(`query.${kindsRaw !== undefined ? "kinds" : "text"}: only for data=events`);
  }
  let kinds: string[] | null = null;
  if (kindsRaw !== undefined) {
    kinds = [...new Set(kindsRaw.split(","))];
    const unknown = kinds.find((kind) => !(EVENT_KINDS as readonly string[]).includes(kind));
    if (unknown !== undefined) throw badRequest(`query.kinds: ${unknown} is not an event kind`);
  }
  if (textRaw !== undefined && textRaw !== "true" && textRaw !== "false") throw badRequest("query.text: true or false");
  const text = textRaw === "true";
  const orgId = access.org.id;
  await audit(ctx, access, "telemetry.exported", { data, ...range, kinds, text });

  const store = storeOf(ctx, orgId);
  const encoder = new TextEncoder();
  let body: ReadableStream<Uint8Array>;
  if (data === "events") {
    let after: EventCursor | null = null;
    let done = false;
    body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (done) {
          controller.close();
          return;
        }
        const page = await answered<"exportEvents">(store.exportEvents(orgId, { ...range, kinds, text }, after, EXPORT_PAGE));
        const chunk = page.events.map((event) => `${JSON.stringify(event)}\n`).join("");
        if (chunk) controller.enqueue(encoder.encode(chunk));
        after = page.next;
        done = page.next === null;
        if (done) controller.close();
      },
    });
  } else {
    let after: string[] | null = null;
    let started = false;
    let done = false;
    body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (done) {
          controller.close();
          return;
        }
        let chunk = started ? "" : `${ROLLUP_EXPORT_COLUMNS.join(",")}\r\n`;
        started = true;
        const page = await answered<"exportRollups">(store.exportRollups(orgId, range, after, EXPORT_PAGE));
        for (const row of page.rows) chunk += `${row.map(csvField).join(",")}\r\n`;
        controller.enqueue(encoder.encode(chunk));
        after = page.next;
        done = page.next === null;
        if (done) controller.close();
      },
    });
  }
  const extension = data === "events" ? "jsonl" : "csv";
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": data === "events" ? "application/x-ndjson; charset=utf-8" : "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="bridge-telemetry-${data}-${range.from}-${range.to}.${extension}"`,
      "cache-control": "no-store",
    },
  });
}

/**
 * `DELETE /v1/organizations/{org_id}/telemetry/people/{person_id}`: delete one
 * person's recorded agent work. Org owners may delete anyone's; a person their
 * own, when `telemetry_self_delete` is on. Anyone else gets 404.
 */
export async function telemetryPersonDeleteHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await orgAccess(ctx);
  let personId: string;
  try {
    personId = decodeURIComponent(ctx.params[1] ?? "");
  } catch {
    throw notFound();
  }
  if (!PERSON_ID.test(personId)) throw notFound();
  const own = personId === ctx.caller.personId;
  const owner = access.role === "org_owner";
  if (!owner && !(own && publicPolicy(access.org.policy).telemetry_self_delete)) throw notFound();
  const deleted = await answered<"deletePersonTelemetry">(storeOf(ctx, access.org.id).deletePersonTelemetry(access.org.id, personId, ctx.now));
  await audit(ctx, access, "telemetry.person_deleted", { person_id: personId, events: deleted.events, bodies: deleted.bodies, by_self: own });
  const { tombstone, ...counts } = deleted;
  return json(200, { deleted: counts, tombstone });
}

/**
 * `POST /v1/organizations/{org_id}/telemetry:erase` `{ "confirm": "<organization name>" }`:
 * erase every recorded event, body and rollup of the organization, its
 * content key first. Seats, budgets and decisions stay. Org owners only.
 */
export async function telemetryEraseHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await ownerAccess(ctx);
  const body = strictObject(await readJson(ctx.request), ["confirm"], "body");
  if (body.confirm !== access.org.name) {
    throw new HttpError(400, "bad_request", "body.confirm: the organization's name, exactly");
  }
  const erased = await answered<"eraseTelemetry">(storeOf(ctx, access.org.id).eraseTelemetry(access.org.id, ctx.now));
  await audit(ctx, access, "telemetry.erased", { events: erased.events, bodies: erased.bodies });
  return json(200, { erased });
}
