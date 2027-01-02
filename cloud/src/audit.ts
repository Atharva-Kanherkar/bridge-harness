import { getOrgAccess, newAuditId, type OrgAccess } from "./directory";
import { badRequest, json, notFound } from "./http";
import type { Context } from "./routes";
import { ORG_ID, queryInt, strictQuery } from "./validate";

/**
 * The audit log: reading it, and the one list of actions anything may write
 * to it. `audit_events` is append only. The D1 triggers refuse an update or a
 * delete, and no code here or anywhere else issues one.
 */

/**
 * Every `action` an `audit_events` row may carry. Documented in
 * `cloud/README.md`; `test/policy-audit.test.ts` fails when code writes an
 * action that is not here.
 */
export const AUDIT_ACTIONS = [
  "organization.create",
  "organization.rename",
  "team.create",
  "team.update",
  "team.cloud_change",
  "team.rename",
  "team.delete",
  "team.archive",
  "membership.add",
  "membership.remove",
  "membership.role_change",
  "membership.leave",
  "invitation.create",
  "invitation.resend",
  "invitation.revoke",
  "records.push",
  "record.share",
  "record.lock",
  "record.unlock",
  "device.revoke",
  "owner.delete",
  "person.manage",
  "person.offboard",
  "directory.event",
  "admin_portal.link",
  "policy.update",
  "policy.telemetry_changed",
  "policy.remove_records",
  "audit.export",
  "artifact.create",
  "artifact.publish",
  "artifact.version_restore",
  "artifact.version_delete",
  "artifact.share",
  "artifact.unshare",
  "artifact.role_change",
  "artifact.invite_create",
  "artifact.invite_accept",
  "artifact.invite_revoke",
  "artifact.link_create",
  "artifact.link_reset",
  "artifact.link_disable",
  "artifact.unpublish",
  "artifact.takedown",
  "artifact.takedown_clear",
  "artifact.transfer",
  "artifact.delete",
  "artifact.expire",
  "artifact.token_mint",
  "artifact.token_revoke",
  "artifact.report",
  "artifact.access_request",
  "artifact.access_deny",
  "seat.create",
  "seat.end",
  "seat.change",
  "seat.import",
  "budget.create",
  "budget.update",
  "budget.archive",
  "decision.request",
  "decision.withdraw",
  "decision.approve",
  "decision.hold",
  "decision.dismiss",
  "decision.run",
  "decision.settings",
  "insight.generate",
  "insight.settings",
  "finding.acknowledge",
  "finding.reopen",
  "finding.settings",
  "playbook.create",
  "playbook.propose",
  "playbook.publish",
  "playbook.dismiss",
  "playbook.withdraw",
  "playbook.retire",
  "playbook.keep",
  "playbook.draft",
  "playbook.flag",
  "telemetry.content_viewed",
  "telemetry.content_searched",
  "telemetry.exported",
  "telemetry.person_deleted",
  "telemetry.retention_run",
  "telemetry.erased",
  "ingest_key.create",
  "ingest_key.revoke",
  "skill.publish",
  "skill.update",
  "skill.remove",
  "theme.approve",
  "theme.reject",
  "theme.remove",
  "theme.restore",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const ACTIONS: ReadonlySet<string> = new Set(AUDIT_ACTIONS);
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z$/;
const AUDIT_ID = /^aud_[A-Za-z0-9_]{1,200}$/;
const BASE64URL = /^[A-Za-z0-9_-]{1,512}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Rows an export reads from D1 at a time. */
const EXPORT_PAGE = 1000;
const ADMIN_ROLES = new Set(["org_owner", "org_admin"]);

interface Filters {
  actor?: string;
  action?: AuditAction;
  /** Inclusive. */
  from?: string;
  /** Exclusive. */
  to?: string;
}

interface Cursor {
  at: string;
  id: string;
}

interface AuditRow {
  id: string;
  at: string;
  action: string;
  actor_person_id: string | null;
  actor_device_id: string | null;
  target_kind: string | null;
  target_id: string | null;
  detail: string;
}

export interface AuditEventView {
  id: string;
  at: string;
  action: string;
  actor_person_id: string | null;
  actor_device_id: string | null;
  target_kind: string | null;
  target_id: string | null;
  detail: unknown;
}

/**
 * The organization, for its org owner or org admin. Anyone else, a team
 * admin or a member included, gets 404: the log is not theirs to know about.
 */
async function requireAuditReader(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access || !ADMIN_ROLES.has(access.role)) throw notFound();
  return access;
}

/** Parse a UTC ISO timestamp, rejecting calendar rollovers like Feb 31. */
function parseIsoTime(value: string): string | null {
  const match = ISO_TIME.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return date.toISOString();
}

function parseFilters(query: Map<string, string>): Filters {
  const filters: Filters = {};
  const actor = query.get("actor");
  if (actor !== undefined) {
    if (!PERSON_ID.test(actor)) throw badRequest("actor: expected a person id");
    filters.actor = actor;
  }
  const action = query.get("action");
  if (action !== undefined) {
    if (!ACTIONS.has(action)) throw badRequest("action: not an audit action");
    filters.action = action as AuditAction;
  }
  for (const key of ["from", "to"] as const) {
    const value = query.get(key);
    if (value === undefined) continue;
    // Rows store `toISOString()` (milliseconds, `Z`); compare like with like,
    // or "...00Z" would sort after "...00.000Z" as text.
    const normalized = parseIsoTime(value);
    if (!normalized) {
      throw badRequest(`${key}: expected an ISO time like 2026-01-31T00:00:00Z`);
    }
    filters[key] = normalized;
  }
  return filters;
}

function encodeCursor(cursor: Cursor): string {
  return btoa(`${cursor.at}|${cursor.id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string): Cursor {
  if (!BASE64URL.test(raw)) throw badRequest("after: not a cursor from this log");
  let text: string;
  try {
    text = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    throw badRequest("after: not a cursor from this log");
  }
  const [at, id, ...rest] = text.split("|");
  const normalizedAt = at ? parseIsoTime(at) : null;
  if (rest.length || !normalizedAt || !id || !AUDIT_ID.test(id)) {
    throw badRequest("after: not a cursor from this log");
  }
  return { at: normalizedAt, id };
}

/** One page, newest first: `at`, then `id`, so equal times never reorder. */
async function readPage(
  db: D1Database,
  orgId: string,
  filters: Filters,
  cursor: Cursor | null,
  limit: number,
): Promise<AuditRow[]> {
  const clauses = ["org_id = ?"];
  const binds: unknown[] = [orgId];
  if (filters.actor) {
    clauses.push("actor_person_id = ?");
    binds.push(filters.actor);
  }
  if (filters.action) {
    clauses.push("action = ?");
    binds.push(filters.action);
  }
  if (filters.from) {
    clauses.push("at >= ?");
    binds.push(filters.from);
  }
  if (filters.to) {
    clauses.push("at < ?");
    binds.push(filters.to);
  }
  if (cursor) {
    clauses.push("(at < ? OR (at = ? AND id < ?))");
    binds.push(cursor.at, cursor.at, cursor.id);
  }
  binds.push(limit);
  const { results } = await db
    .prepare(
      `SELECT id, at, action, actor_person_id, actor_device_id, target_kind, target_id, detail
       FROM audit_events WHERE ${clauses.join(" AND ")}
       ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .bind(...binds)
    .all<AuditRow>();
  return results;
}

function view(row: AuditRow): AuditEventView {
  let detail: unknown = {};
  try {
    detail = JSON.parse(row.detail);
  } catch {
    // The column is checked as JSON on write; an unreadable one shows empty.
  }
  return { ...row, detail };
}

/** `GET /v1/organizations/{org_id}/audit`: one page, newest first. */
export async function auditListHandler(ctx: Context): Promise<Response> {
  const access = await requireAuditReader(ctx);
  const query = strictQuery(ctx.url, ["after", "actor", "action", "from", "to", "limit"]);
  const filters = parseFilters(query);
  const limit = queryInt(query.get("limit"), DEFAULT_LIMIT, "limit");
  if (limit < 1 || limit > MAX_LIMIT) throw badRequest(`limit: 1 to ${MAX_LIMIT}`);
  const after = query.get("after");
  const cursor = after === undefined ? null : decodeCursor(after);
  const rows = await readPage(ctx.env.DB, access.org.id, filters, cursor, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return json(200, {
    events: page.map(view),
    next_after: rows.length > limit && last ? encodeCursor({ at: last.at, id: last.id }) : null,
  });
}

const CSV_COLUMNS = [
  "id",
  "at",
  "action",
  "actor_person_id",
  "actor_device_id",
  "target_kind",
  "target_id",
  "detail",
] as const;

/**
 * One CSV cell, RFC 4180 quoted. A cell a spreadsheet would read as a
 * formula gets a leading apostrophe, so opening an export runs nothing.
 */
export function csvCell(value: string | null): string {
  let text = value ?? "";
  if (/^[\t\r\n ]*[=+\-@]|^[\t\r\n]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvLine(row: AuditRow): string {
  return CSV_COLUMNS.map((column) => csvCell(row[column])).join(",");
}

function jsonLine(row: AuditRow): string {
  return JSON.stringify(view(row));
}

/**
 * `GET /v1/organizations/{org_id}/audit/export?format=jsonl|csv`: every row
 * that matches, newest first, streamed as it is read from D1. The export is
 * itself an audit row, written before the first byte, so the export lists it.
 */
export async function auditExportHandler(ctx: Context): Promise<Response> {
  const access = await requireAuditReader(ctx);
  const query = strictQuery(ctx.url, ["format", "actor", "action", "from", "to"]);
  const format = query.get("format") ?? "jsonl";
  if (format !== "jsonl" && format !== "csv") throw badRequest("format: jsonl or csv");
  const filters = parseFilters(query);
  const db = ctx.env.DB;
  const orgId = access.org.id;

  await db
    .prepare(
      `INSERT INTO audit_events
         (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       VALUES (?1, ?2, ?3, ?4, 'audit.export', 'organization', ?2, ?5, ?6)`,
    )
    .bind(
      newAuditId(),
      orgId,
      ctx.caller.personId,
      ctx.deviceId,
      JSON.stringify({ format, filters }),
      new Date(ctx.now).toISOString(),
    )
    .run();

  const encoder = new TextEncoder();
  const line = format === "csv" ? csvLine : jsonLine;
  let cursor: Cursor | null = null;
  let started = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const rows = await readPage(db, orgId, filters, cursor, EXPORT_PAGE);
      let chunk = "";
      if (!started) {
        started = true;
        if (format === "csv") chunk += `${CSV_COLUMNS.join(",")}\r\n`;
      }
      for (const row of rows) chunk += `${line(row)}${format === "csv" ? "\r\n" : "\n"}`;
      if (chunk) controller.enqueue(encoder.encode(chunk));
      const last = rows.at(-1);
      if (rows.length < EXPORT_PAGE || !last) {
        controller.close();
        return;
      }
      cursor = { at: last.at, id: last.id };
    },
  });

  const stamp = new Date(ctx.now).toISOString().slice(0, 10);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="bridge-audit-${stamp}.${format}"`,
      "cache-control": "no-store",
    },
  });
}
