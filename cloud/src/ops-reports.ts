import { ARTIFACT_ID, REPORT_ID } from "./artifact-ids";
import { iso } from "./bytes";
import type { PublicContext } from "./companion";
import { ABORT } from "./artifact-share";
import { loadGoverned } from "./artifacts";
import { primary } from "./page-access";
import { badRequest, HttpError, json, notFound } from "./http";
import { takedownArtifact } from "./takedown";
import { readJson, strictObject, strictQuery } from "./validate";

/**
 * Operator triage for reports on personal artifacts (A12), the ones no
 * organization's console sees. Inert until `ABUSE_REVIEWER_SECRET` is set:
 * without it, or with a wrong bearer, every route answers the plain 404.
 * Driven by `scripts/cloud-abuse-triage.mjs`.
 */

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function requireReviewer(ctx: PublicContext): Promise<void> {
  // Trimmed, so a trailing newline from secret tooling neither breaks the
  // match nor pads a short secret past the length check.
  const secret = ctx.env.ABUSE_REVIEWER_SECRET?.trim();
  const header = ctx.request.headers.get("authorization") ?? "";
  if (!secret || secret.length < 32 || !header.startsWith("Bearer ")) throw notFound();
  // Equal-length digests, so the comparison takes the same time whatever was sent.
  if (!crypto.subtle.timingSafeEqual(await digest(header.slice(7)), await digest(secret))) throw notFound();
}

const STATUSES = ["open", "dismissed", "actioned"] as const;

/** Reports a page of the list holds; `next_before` reaches the rest. */
export const REPORTS_PAGE = 200;
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|(arep_[A-Za-z0-9]{24})$/;

/**
 * Whether a report's artifact is personal now: no organization governs it
 * through its owner or itself. An owner who joined an organization after the
 * report moves it to that organization's console.
 */
const PERSONAL_SQL = "r.org_id IS NULL AND coalesce(ow.org_id, a.org_id) IS NULL AND a.deleted_at IS NULL";

/**
 * GET /v1/ops/artifact-reports?status=open&artifact=<id>&before=<created_at>|<id>
 * Newest first, on the primary, so a list right after a resolve is current.
 */
export async function listReportsHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  const query = strictQuery(ctx.url, ["status", "artifact", "before"]);
  const status = query.get("status") ?? "open";
  if (!(STATUSES as readonly string[]).includes(status)) throw badRequest("status: invalid");
  const artifact = query.get("artifact") ?? null;
  if (artifact !== null && !ARTIFACT_ID.test(artifact)) throw badRequest("artifact: invalid");
  const before = query.get("before");
  const cursor = before === undefined ? null : CURSOR.exec(before);
  if (before !== undefined && !cursor) throw badRequest("before: invalid");
  const rows = await primary(ctx.env)
    .prepare(
      `SELECT r.id, r.artifact_id, r.reason, r.detail, r.status, r.created_at, r.resolved_at,
              a.published_title AS title, a.takedown_at,
              (SELECT count(*) FROM artifact_reports o WHERE o.artifact_id = r.artifact_id AND o.status = 'open' AND o.org_id IS NULL) AS open_on_artifact
       FROM artifact_reports r JOIN artifacts a ON a.id = r.artifact_id LEFT JOIN owners ow ON ow.id = a.owner_id
       WHERE ${PERSONAL_SQL} AND r.status = ?1
         AND (?2 IS NULL OR r.artifact_id = ?2)
         AND (?3 IS NULL OR r.created_at < ?3 OR (r.created_at = ?3 AND r.id < ?4))
       ORDER BY r.created_at DESC, r.id DESC LIMIT ?5`,
    )
    .bind(status, artifact, cursor?.[1] ?? null, cursor?.[2] ?? null, REPORTS_PAGE + 1)
    .all<{ id: string; created_at: string }>();
  const reports = rows.results.slice(0, REPORTS_PAGE);
  const last = reports.at(-1);
  const nextBefore = rows.results.length > REPORTS_PAGE && last ? `${last.created_at}|${last.id}` : null;
  return json(200, { reports, next_before: nextBefore });
}

/** Whether any character is a control character (C0, DEL or C1). */
function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
export const RESOLVE_REASON_MAX = 500;

function resolveReason(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw badRequest("body.reason: a string");
  const reason = value.trim();
  if (reason.length > RESOLVE_REASON_MAX) throw badRequest(`body.reason: at most ${RESOLVE_REASON_MAX} characters`);
  if (hasControl(reason)) throw badRequest("body.reason: no control characters");
  return reason;
}

/**
 * POST /v1/ops/artifact-reports/:id/resolve { action, reason }. The report
 * must still be open (else 409) and its artifact live and personal now (else
 * 404): an owner who joined an organization since is that organization's to
 * judge, never the operator's.
 */
export async function resolveReportHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  const id = ctx.params[0] ?? "";
  if (!REPORT_ID.test(id)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["action", "reason"], "body");
  if (body.action !== "dismiss" && body.action !== "takedown") throw badRequest("body.action: invalid");
  const reason = resolveReason(body.reason);
  if (body.action === "takedown" && reason === "") throw badRequest("body.reason: required for a takedown");
  const db = primary(ctx.env);
  const report = await db
    .prepare("SELECT id, artifact_id, status FROM artifact_reports WHERE id = ?1 AND org_id IS NULL")
    .bind(id)
    .first<{ id: string; artifact_id: string; status: string }>();
  if (!report) throw notFound();
  const loaded = await loadGoverned(db, report.artifact_id);
  if (!loaded || loaded.governingOrg !== null) throw notFound();
  if (report.status !== "open") throw new HttpError(409, "report_resolved");
  const at = iso(ctx.now);
  if (body.action === "dismiss") {
    const dismissed = await db
      .prepare("UPDATE artifact_reports SET status = 'dismissed', resolved_by = 'ops', resolved_at = ?2 WHERE id = ?1 AND status = 'open' AND org_id IS NULL")
      .bind(id, at)
      .run();
    if (dismissed.meta.changes === 0) throw new HttpError(409, "report_resolved");
    return json(200, { status: "dismissed" });
  }
  // One transaction: the report is still open and personal and its artifact
  // still live and personal, or nothing is taken down and no report moves.
  const guard = db
    .prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM artifact_reports WHERE id = ?1 AND status = 'open' AND org_id IS NULL)
         AND EXISTS (SELECT 1 FROM artifacts a LEFT JOIN owners ow ON ow.id = a.owner_id
                     WHERE a.id = ?2 AND a.deleted_at IS NULL AND coalesce(ow.org_id, a.org_id) IS NULL)
       THEN 1 ELSE ${ABORT} END`,
    )
    .bind(id, report.artifact_id);
  const actioned = db
    .prepare("UPDATE artifact_reports SET status = 'actioned', resolved_by = 'ops', resolved_at = ?2 WHERE artifact_id = ?1 AND status = 'open' AND org_id IS NULL")
    .bind(report.artifact_id, at);
  let took: boolean;
  try {
    took = await takedownArtifact(ctx.env, loaded, { personId: null, label: "ops" }, reason, ctx.now, { report_id: id }, { guard, after: [actioned] });
  } catch (error) {
    if (!/integer overflow/i.test(String(error))) throw error;
    // The guard failed: say why from what is there now.
    const now = await db.prepare("SELECT status FROM artifact_reports WHERE id = ?1 AND org_id IS NULL").bind(id).first<{ status: string }>();
    if (now && now.status !== "open") throw new HttpError(409, "report_resolved");
    throw notFound();
  }
  return json(200, { status: "actioned", taken_down: took });
}
