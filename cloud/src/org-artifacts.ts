import { ARTIFACT_ID, REPORT_ID } from "./artifact-ids";
import { enqueuePurge } from "./artifact-tokens";
import { artifactPrefix, artifactPurgeTags, getArtifact, releaseStatements, room, type ArtifactRow } from "./artifacts";
import { iso } from "./bytes";
import { getOrgAccess, newAuditId, type OrgAccess } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { ORG_ADMIN_ROLES, requireOrgAdminView } from "./orgs";
import { primary } from "./page-access";
import { recheckLive } from "./pages";
import type { Context } from "./routes";
import { takedownArtifact } from "./takedown";
import { queryInt, readJson, strictObject, strictQuery } from "./validate";

/**
 * A11: an organization's admins oversee its shared pages from the console.
 * They see metadata, never content, and act without a content grant:
 * unpublish, a sticky takedown with a reason, clearing it, and delete. Every
 * audit row says `actor_role: "org_admin_override"`. A guest's personal
 * artifact (`org_id IS NULL`) is never theirs to see.
 */

const OVERRIDE = "org_admin_override";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY = 100;
const MAX_REASON = 500;
const VISIBILITIES = ["private", "shared", "organization", "public"] as const;
const REPORT_STATUSES = ["open", "dismissed", "actioned"] as const;
const BASE64URL = /^[A-Za-z0-9_-]{1,200}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Mutations: a non-member gets 404, a member who is not an admin 403. */
async function requireOrgAdminAct(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  if (!ORG_ADMIN_ROLES.includes(access.role)) throw new HttpError(403, "role_required");
  return access;
}

/** The artifact, only when it belongs to this organization and is live. */
async function orgArtifact(ctx: Context, orgId: string): Promise<ArtifactRow> {
  const id = ctx.params[1] ?? "";
  if (!ARTIFACT_ID.test(id)) throw notFound();
  const artifact = await getArtifact(primary(ctx.env), id);
  if (!artifact || artifact.org_id !== orgId) throw notFound();
  return artifact;
}

function encodeCursor(at: string, id: string): string {
  return btoa(`${at}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const badCursor = () => badRequest("after: not a cursor from this list");

function decodeCursor(raw: string, idPattern: RegExp): { at: string; id: string } {
  if (!BASE64URL.test(raw)) throw badCursor();
  let text: string;
  try {
    text = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    throw badCursor();
  }
  const [at, id, ...rest] = text.split("|");
  if (rest.length > 0 || !at || !ISO.test(at) || !id || !idPattern.test(id)) throw badCursor();
  return { at, id };
}

function trimmedReason(value: unknown): string {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason === "" || reason.length > MAX_REASON) throw badRequest(`body.reason: 1 to ${MAX_REASON} characters`);
  return reason;
}

// Derived per row; the list filters on the same expression.
const VISIBILITY_SQL = `CASE
  WHEN a.public_link_role IS NOT NULL THEN 'public'
  WHEN o.kind = 'org' OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = a.id AND g.principal_kind = 'organization') THEN 'organization'
  WHEN o.kind = 'team' OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = a.id)
    OR EXISTS (SELECT 1 FROM artifact_email_invites i WHERE i.artifact_id = a.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?2)
    THEN 'shared'
  ELSE 'private' END`;

interface CatalogRow {
  id: string;
  page_id: string;
  owner_id: string;
  owner_kind: string;
  owner_display_name: string | null;
  published_title: string;
  visibility: string;
  has_public_link: number;
  grant_count: number;
  takedown_at: string | null;
  takedown_by: string | null;
  takedown_reason: string | null;
  last_published_at: string | null;
  updated_at: string;
}

/** GET /v1/organizations/:org_id/artifacts */
export async function listOrgArtifactsHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminView(ctx);
  const query = strictQuery(ctx.url, ["after", "limit", "visibility", "has_public_link", "takedown", "owner_id", "q"]);
  const limit = queryInt(query.get("limit"), DEFAULT_LIMIT, "limit");
  if (limit < 1 || limit > MAX_LIMIT) throw badRequest(`limit: 1 to ${MAX_LIMIT}`);
  const where: string[] = ["a.org_id = ?1", "a.deleted_at IS NULL"];
  const binds: unknown[] = [access.org.id, iso(ctx.now)];
  const bind = (value: unknown) => {
    binds.push(value);
    return `?${binds.length}`;
  };
  const visibility = query.get("visibility");
  if (visibility !== undefined) {
    if (!(VISIBILITIES as readonly string[]).includes(visibility)) throw badRequest("visibility: invalid");
    where.push(`(${VISIBILITY_SQL}) = ${bind(visibility)}`);
  }
  const hasLink = query.get("has_public_link");
  if (hasLink !== undefined) {
    if (hasLink !== "true" && hasLink !== "false") throw badRequest("has_public_link: true or false");
    where.push(hasLink === "true" ? "a.public_link_role IS NOT NULL" : "a.public_link_role IS NULL");
  }
  const takedown = query.get("takedown");
  if (takedown !== undefined) {
    if (takedown !== "active" && takedown !== "none") throw badRequest("takedown: active or none");
    where.push(takedown === "active" ? "a.takedown_at IS NOT NULL" : "a.takedown_at IS NULL");
  }
  const ownerId = query.get("owner_id");
  if (ownerId !== undefined) where.push(`a.owner_id = ${bind(ownerId)}`);
  const q = query.get("q");
  if (q !== undefined) {
    if (q.length === 0 || q.length > MAX_QUERY) throw badRequest(`q: 1 to ${MAX_QUERY} characters`);
    // `%` and `_` are literal: escaped for LIKE.
    where.push(`a.published_title LIKE ${bind(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)} ESCAPE '\\'`);
  }
  const after = query.get("after");
  if (after !== undefined) {
    const cursor = decodeCursor(after, ARTIFACT_ID);
    const at = bind(cursor.at);
    where.push(`(a.updated_at < ${at} OR (a.updated_at = ${at} AND a.id < ${bind(cursor.id)}))`);
  }
  const rows = await ctx.env.DB.withSession("first-unconstrained")
    .prepare(
      `SELECT a.id, a.page_id, a.owner_id, o.kind AS owner_kind, o.name AS owner_display_name, a.published_title,
              ${VISIBILITY_SQL} AS visibility,
              a.public_link_role IS NOT NULL AS has_public_link,
              (SELECT count(*) FROM artifact_grants g WHERE g.artifact_id = a.id) AS grant_count,
              a.takedown_at, a.takedown_by, a.takedown_reason, a.last_published_at, a.updated_at
       FROM artifacts a JOIN owners o ON o.id = a.owner_id
       WHERE ${where.join(" AND ")}
       ORDER BY a.updated_at DESC, a.id DESC
       LIMIT ${bind(limit + 1)}`,
    )
    .bind(...binds)
    .all<CatalogRow>();
  const page = rows.results.slice(0, limit);
  const last = page.at(-1);
  return json(200, {
    artifacts: page.map((row) => ({ ...row, owner_kind: row.owner_kind === "org" ? "organization" : row.owner_kind, has_public_link: row.has_public_link === 1 })),
    next_after: rows.results.length > limit && last ? encodeCursor(last.updated_at, last.id) : null,
  });
}

async function audit(ctx: Context, orgId: string, action: string, artifactId: string, detail: Record<string, unknown>): Promise<D1PreparedStatement> {
  return ctx.env.DB.prepare(
    `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
     SELECT ?1, ?2, ?3, ?4, ?5, 'artifact', ?6, ?7, ?8 WHERE changes() > 0`,
  ).bind(newAuditId(), orgId, ctx.caller.personId, ctx.deviceId, action, artifactId, JSON.stringify({ actor_role: OVERRIDE, ...detail }), iso(ctx.now));
}

/** POST /v1/organizations/:org_id/artifacts/:id/unpublish: the owner may publish again. */
export async function orgUnpublishHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminAct(ctx);
  const artifact = await orgArtifact(ctx, access.org.id);
  const db = primary(ctx.env);
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET current_version = NULL, pinned_version = NULL, share_latest = 0,
           public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifact.id, iso(ctx.now)),
    await audit(ctx, access.org.id, "artifact.unpublish", artifact.id, { before: artifact.current_version }),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw notFound();
  await enqueuePurge(ctx.env, artifactPurgeTags(artifact));
  await recheckLive(ctx.env, artifact.page_id, "artifact_unpublished");
  return json(200, { ok: true });
}

/** POST /v1/organizations/:org_id/artifacts/:id/takedown { reason } */
export async function orgTakedownHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminAct(ctx);
  const artifact = await orgArtifact(ctx, access.org.id);
  const body = strictObject(await readJson(ctx.request), ["reason"], "body");
  const reason = trimmedReason(body.reason);
  const took = await takedownArtifact(ctx.env, artifact, { personId: ctx.caller.personId, label: OVERRIDE }, reason, ctx.now, { actor_role: OVERRIDE });
  if (!took) throw new HttpError(409, "already_taken_down");
  return json(200, { ok: true });
}

/** POST /v1/organizations/:org_id/artifacts/:id/takedown:clear: the lock goes; the old link does not come back. */
export async function orgClearTakedownHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminAct(ctx);
  const artifact = await orgArtifact(ctx, access.org.id);
  const db = primary(ctx.env);
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET takedown_at = NULL, takedown_by = NULL, takedown_reason = NULL, grant_epoch = grant_epoch + 1, updated_at = ?2
         WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NOT NULL`,
      )
      .bind(artifact.id, iso(ctx.now)),
    await audit(ctx, access.org.id, "artifact.takedown_clear", artifact.id, { reason: artifact.takedown_reason }),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw new HttpError(409, "not_taken_down");
  await enqueuePurge(ctx.env, [`a:${artifact.id}`]);
  await recheckLive(ctx.env, artifact.page_id, "share_changed");
  return json(200, { ok: true });
}

/**
 * Soft-delete an artifact the way the owner's delete does: link cleared,
 * epoch bumped, usage down once, purge, live recheck, versions released, and
 * one audit row. False when it was already gone. The hourly job hard-deletes
 * it after 30 days. `actorPersonId` is null for Bridge's own jobs.
 */
export async function softDeleteArtifact(
  env: Env,
  artifact: ArtifactRow,
  record: { action: "artifact.delete" | "artifact.expire"; actorPersonId: string | null; deviceId: string | null; detail: Record<string, unknown> },
  now: number,
): Promise<boolean> {
  const db = primary(env);
  const at = iso(now);
  const auditId = newAuditId();
  const [deleted] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET deleted_at = ?2, public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifact.id, at),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'artifact', ?6, ?7, ?8 WHERE changes() > 0`,
      )
      .bind(auditId, artifact.org_id, record.actorPersonId, record.deviceId, record.action, artifact.id, JSON.stringify({ page_id: artifact.page_id, ...record.detail }), at),
    db
      .prepare(
        `UPDATE owner_usage SET artifact_count = max(0, artifact_count - 1), updated_at = ?2
         WHERE owner_id = ?1 AND EXISTS (SELECT 1 FROM audit_events WHERE id = ?3)`,
      )
      .bind(artifact.owner_id, at, auditId),
  ]);
  if ((deleted?.meta.changes ?? 0) === 0) return false;
  await enqueuePurge(env, artifactPurgeTags(artifact));
  await recheckLive(env, artifact.page_id, "artifact_deleted");
  const removed = await room(env, artifact.page_id).clearVersions(artifact.owner_id, artifactPrefix(artifact.id));
  if (removed.length > 0) await db.batch(releaseStatements(db, artifact, removed, now));
  return true;
}

/** DELETE /v1/organizations/:org_id/artifacts/:id: soft delete; the hourly job hard-deletes after 30 days. */
export async function orgDeleteHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminAct(ctx);
  const artifact = await orgArtifact(ctx, access.org.id);
  const done = await softDeleteArtifact(
    ctx.env,
    { ...artifact, org_id: access.org.id },
    { action: "artifact.delete", actorPersonId: ctx.caller.personId, deviceId: ctx.deviceId, detail: { actor_role: OVERRIDE } },
    ctx.now,
  );
  if (!done) throw notFound();
  return json(200, { ok: true });
}

/** GET /v1/organizations/:org_id/artifact-reports?status=open */
export async function listOrgReportsHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminView(ctx);
  const query = strictQuery(ctx.url, ["status", "after", "limit"]);
  const status = query.get("status") ?? "open";
  if (!(REPORT_STATUSES as readonly string[]).includes(status)) throw badRequest("status: invalid");
  const limit = queryInt(query.get("limit"), DEFAULT_LIMIT, "limit");
  if (limit < 1 || limit > MAX_LIMIT) throw badRequest(`limit: 1 to ${MAX_LIMIT}`);
  const binds: unknown[] = [access.org.id, status];
  let page = "";
  const after = query.get("after");
  if (after !== undefined) {
    const cursor = decodeCursor(after, REPORT_ID);
    binds.push(cursor.at, cursor.id);
    page = "AND (r.created_at < ?3 OR (r.created_at = ?3 AND r.id < ?4))";
  }
  binds.push(limit + 1);
  const rows = await ctx.env.DB.withSession("first-unconstrained")
    .prepare(
      `SELECT r.id, r.artifact_id, r.reason, r.detail, r.status, r.created_at, r.resolved_by, r.resolved_at,
              a.published_title AS title, a.owner_id, a.takedown_at,
              (SELECT count(*) FROM artifact_reports s WHERE s.artifact_id = r.artifact_id AND s.status = 'open') AS open_on_artifact
       FROM artifact_reports r JOIN artifacts a ON a.id = r.artifact_id
       WHERE r.org_id = ?1 AND r.status = ?2 ${page}
       ORDER BY r.created_at DESC, r.id DESC LIMIT ?${binds.length}`,
    )
    .bind(...binds)
    .all<{ id: string; created_at: string }>();
  const results = rows.results.slice(0, limit);
  const last = results.at(-1);
  return json(200, { reports: results, next_after: rows.results.length > limit && last ? encodeCursor(last.created_at, last.id) : null });
}

/** POST /v1/organizations/:org_id/artifact-reports/:id/resolve { action, reason } */
export async function resolveOrgReportHandler(ctx: Context): Promise<Response> {
  const access = await requireOrgAdminAct(ctx);
  const id = ctx.params[1] ?? "";
  if (!REPORT_ID.test(id)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["action", "reason"], "body");
  if (body.action !== "dismiss" && body.action !== "takedown") throw badRequest("body.action: dismiss or takedown");
  const db = primary(ctx.env);
  const report = await db
    .prepare("SELECT id, artifact_id, status FROM artifact_reports WHERE id = ?1 AND org_id = ?2")
    .bind(id, access.org.id)
    .first<{ id: string; artifact_id: string; status: string }>();
  if (!report) throw notFound();
  const at = iso(ctx.now);
  if (body.action === "dismiss") {
    await db.prepare("UPDATE artifact_reports SET status = 'dismissed', resolved_by = ?2, resolved_at = ?3 WHERE id = ?1 AND status = 'open'").bind(id, ctx.caller.personId, at).run();
    return json(200, { status: "dismissed" });
  }
  const reason = trimmedReason(body.reason);
  const artifact = await getArtifact(db, report.artifact_id);
  const took =
    artifact && artifact.org_id === access.org.id
      ? await takedownArtifact(ctx.env, artifact, { personId: ctx.caller.personId, label: OVERRIDE }, reason, ctx.now, { actor_role: OVERRIDE, report_id: id })
      : false;
  await db
    .prepare("UPDATE artifact_reports SET status = 'actioned', resolved_by = ?2, resolved_at = ?3 WHERE artifact_id = ?1 AND org_id = ?4 AND status = 'open'")
    .bind(report.artifact_id, ctx.caller.personId, at, access.org.id)
    .run();
  return json(200, { status: "actioned", taken_down: took });
}
