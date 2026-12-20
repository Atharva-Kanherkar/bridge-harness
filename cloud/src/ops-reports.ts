import { REPORT_ID } from "./artifact-ids";
import { iso } from "./bytes";
import type { PublicContext } from "./companion";
import { loadGoverned } from "./artifacts";
import { primary } from "./page-access";
import { badRequest, json, notFound } from "./http";
import { takedownArtifact } from "./takedown";
import { readJson, strictObject } from "./validate";

/**
 * Operator triage for reports on personal artifacts (A12), the ones no
 * organization's console sees. Inert until `ABUSE_REVIEWER_SECRET` is set:
 * without it, or with a wrong bearer, every route answers the plain 404.
 * Driven by `scripts/cloud-abuse-triage.mjs`.
 */

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function requireReviewer(ctx: PublicContext): Promise<void> {
  const secret = ctx.env.ABUSE_REVIEWER_SECRET;
  const header = ctx.request.headers.get("authorization") ?? "";
  if (!secret || secret.length < 32 || !header.startsWith("Bearer ")) throw notFound();
  // Equal-length digests, so the comparison takes the same time whatever was sent.
  if (!crypto.subtle.timingSafeEqual(await digest(header.slice(7)), await digest(secret))) throw notFound();
}

const STATUSES = ["open", "dismissed", "actioned"] as const;

/** GET /v1/ops/artifact-reports?status=open */
export async function listReportsHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  const status = ctx.url.searchParams.get("status") ?? "open";
  if (!(STATUSES as readonly string[]).includes(status)) throw badRequest("status: invalid");
  const rows = await ctx.env.DB.prepare(
    `SELECT r.id, r.artifact_id, r.reason, r.detail, r.status, r.created_at, r.resolved_at,
            a.published_title AS title, a.takedown_at,
            (SELECT count(*) FROM artifact_reports o WHERE o.artifact_id = r.artifact_id AND o.status = 'open') AS open_on_artifact
     FROM artifact_reports r JOIN artifacts a ON a.id = r.artifact_id
     WHERE r.org_id IS NULL AND r.status = ?1 ORDER BY r.created_at DESC LIMIT 200`,
  )
    .bind(status)
    .all();
  return json(200, { reports: rows.results });
}

/** POST /v1/ops/artifact-reports/:id/resolve { action, reason } */
export async function resolveReportHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  const id = ctx.params[0] ?? "";
  if (!REPORT_ID.test(id)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["action", "reason"], "body");
  if (body.action !== "dismiss" && body.action !== "takedown") throw badRequest("body.action: invalid");
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
  if (body.action === "takedown" && reason === "") throw badRequest("body.reason: required for a takedown");
  const db = ctx.env.DB;
  const report = await db
    .prepare("SELECT id, artifact_id, status FROM artifact_reports WHERE id = ?1 AND org_id IS NULL")
    .bind(id)
    .first<{ id: string; artifact_id: string; status: string }>();
  if (!report) throw notFound();
  const at = iso(ctx.now);
  if (body.action === "dismiss") {
    await db.prepare("UPDATE artifact_reports SET status = 'dismissed', resolved_by = 'ops', resolved_at = ?2 WHERE id = ?1 AND status = 'open'").bind(id, at).run();
    return json(200, { status: "dismissed" });
  }
  const loaded = await loadGoverned(primary(ctx.env), report.artifact_id);
  const took = loaded ? await takedownArtifact(ctx.env, loaded, { personId: null, label: "ops" }, reason, ctx.now, { report_id: id }) : false;
  await db
    .prepare("UPDATE artifact_reports SET status = 'actioned', resolved_by = 'ops', resolved_at = ?2 WHERE artifact_id = ?1 AND status = 'open'")
    .bind(report.artifact_id, at)
    .run();
  return json(200, { status: "actioned", taken_down: took });
}
