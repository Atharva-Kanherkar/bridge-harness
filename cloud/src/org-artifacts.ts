import { ARTIFACT_ID, REPORT_ID } from "./artifact-ids";
import { ABORT } from "./artifact-share";
import { enqueuePurge } from "./artifact-tokens";
import { artifactPrefix, artifactPurgeTags, loadGoverned, releaseStatements, room, type ArtifactRow } from "./artifacts";
import { iso } from "./bytes";
import { getOrgAccess, newAuditId, type OrgAccess } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { ORG_ADMIN_ROLES, requireOrgAdminView } from "./orgs";
import { primary } from "./page-access";
import { recheckLive } from "./pages";
import type { Context } from "./routes";
import { takedownArtifact } from "./takedown";
import { ORG_ID, OWNER_ID, queryInt, readJson, strictObject, strictQuery } from "./validate";

/**
 * A11: an organization's admins oversee its shared pages from the console.
 * They see metadata, never content, and act without a content grant:
 * unpublish, a sticky takedown with a reason, clearing it, and delete. Every
 * audit row says `actor_role: "org_admin_override"`. A guest's personal
 * artifact (`coalesce(owner.org_id, artifact.org_id) IS NULL`) is never theirs to see.
 */

const OVERRIDE = "org_admin_override";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY = 100;
const MAX_REASON = 500;
const RELEASE_BATCH_LIMIT = 100;
const VISIBILITIES = ["private", "shared", "organization", "public"] as const;
const REPORT_STATUSES = ["open", "dismissed", "actioned"] as const;
const BASE64URL = /^[A-Za-z0-9_-]{1,200}$/;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?Z$/;

/** Mutations: a non-member gets 404, a member who is not an admin 403. */
async function requireOrgAdminAct(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(primary(ctx.env), ctx.caller.personId, orgId);
  if (!access) throw notFound();
  if (!ORG_ADMIN_ROLES.includes(access.role)) throw new HttpError(403, "role_required");
  return access;
}

/** The artifact, only when it is governed by this organization and live. */
async function orgArtifact(ctx: Context, orgId: string): Promise<ArtifactRow> {
  const id = ctx.params[1] ?? "";
  if (!ARTIFACT_ID.test(id)) throw notFound();
  const loaded = await loadGoverned(primary(ctx.env), id);
  if (!loaded || loaded.governingOrg !== orgId) throw notFound();
  return { ...loaded.artifact, org_id: orgId };
}

function encodeCursor(at: string, id: string): string {
  return btoa(`${at}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const badCursor = () => badRequest("after: not a cursor from this list");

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

function decodeCursor(raw: string, idPattern: RegExp): { at: string; id: string } {
  if (!BASE64URL.test(raw)) throw badCursor();
  let text: string;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(raw.length / 4) * 4, "=");
    text = atob(padded);
  } catch {
    throw badCursor();
  }
  const [at, id, ...rest] = text.split("|");
  const normalized = at ? parseIsoTime(at) : null;
  if (rest.length > 0 || !normalized || !id || !idPattern.test(id)) throw badCursor();
  return { at: normalized, id };
}

function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function trimmedReason(value: unknown): string {
  if (typeof value !== "string") throw badRequest(`body.reason: 1 to ${MAX_REASON} characters`);
  const reason = value.trim();
  if (reason === "" || reason.length > MAX_REASON) throw badRequest(`body.reason: 1 to ${MAX_REASON} characters`);
  if (hasControl(reason)) throw badRequest("body.reason: no control characters");
  return reason;
}

function checkOptionalReason(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "string") throw badRequest("body.reason: a string");
  const reason = value.trim();
  if (reason.length > MAX_REASON) throw badRequest(`body.reason: at most ${MAX_REASON} characters`);
  if (hasControl(reason)) throw badRequest("body.reason: no control characters");
}

export async function runBatched(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += RELEASE_BATCH_LIMIT) {
    await db.batch(statements.slice(i, i + RELEASE_BATCH_LIMIT));
  }
}

// Derived per row; the list filters on the same expression.
const VISIBILITY_SQL = `CASE
  WHEN a.public_link_role IS NOT NULL THEN 'public'
  WHEN o.kind = 'org' OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = a.id AND g.principal_kind = 'organization') THEN 'organization'
  WHEN o.kind = 'team' OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = a.id)
    OR EXISTS (SELECT 1 FROM artifact_email_invites i WHERE i.artifact_id = a.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?2)
    THEN 'shared'
  ELSE 'private' END`;

const OWNER_DISPLAY_SQL = `CASE
  WHEN o.kind = 'person' THEN coalesce(
    (SELECT coalesce(nullif(p.name, ''), nullif(p.verified_email, ''), nullif(p.email, ''))
     FROM memberships m JOIN persons p ON p.id = m.person_id
     WHERE m.owner_id = o.id LIMIT 1),
    (SELECT coalesce(nullif(p.name, ''), nullif(p.verified_email, ''), nullif(p.email, ''))
     FROM persons p WHERE p.id = a.created_by),
    o.name
  )
  ELSE o.name END`;

interface CatalogRow {
  id: string;
  page_id: string;
  owner_id: string;
  owner_kind: string;
  owner_display_name: string | null;
  published_title: string;
  is_published: number;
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
  const where: string[] = ["coalesce(o.org_id, a.org_id) = ?1", "a.deleted_at IS NULL"];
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
  if (ownerId !== undefined) {
    if (!OWNER_ID.test(ownerId)) throw badRequest("owner_id: invalid");
    where.push(`a.owner_id = ${bind(ownerId)}`);
  }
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
      `SELECT a.id, a.page_id, a.owner_id, o.kind AS owner_kind, ${OWNER_DISPLAY_SQL} AS owner_display_name, a.published_title,
              a.current_version IS NOT NULL AS is_published,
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
    artifacts: page.map((row) => ({
      ...row,
      owner_kind: row.owner_kind === "org" ? "organization" : row.owner_kind,
      is_published: row.is_published === 1,
      has_public_link: row.has_public_link === 1,
    })),
    next_after: rows.results.length > limit && last ? encodeCursor(last.updated_at, last.id) : null,
  });
}

function audit(db: D1Database, ctx: Context, orgId: string, action: string, artifactId: string, detail: Record<string, unknown>): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'artifact', ?6, ?7, ?8 WHERE changes() > 0`,
    )
    .bind(newAuditId(), orgId, ctx.caller.personId, ctx.deviceId, action, artifactId, JSON.stringify({ actor_role: OVERRIDE, ...detail }), iso(ctx.now));
}

/** POST /v1/organizations/:org_id/artifacts/:id/unpublish: the owner may publish again. */
export async function orgUnpublishHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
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
    audit(db, ctx, access.org.id, "artifact.unpublish", artifact.id, { before: artifact.current_version }),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw notFound();
  await enqueuePurge(ctx.env, artifactPurgeTags(artifact));
  await recheckLive(ctx.env, artifact.page_id, "artifact_unpublished");
  return json(200, { ok: true });
}

/** POST /v1/organizations/:org_id/artifacts/:id/takedown { reason } */
export async function orgTakedownHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminAct(ctx);
  const artifact = await orgArtifact(ctx, access.org.id);
  const body = strictObject(await readJson(ctx.request), ["reason"], "body");
  const reason = trimmedReason(body.reason);
  const took = await takedownArtifact(
    ctx.env,
    { artifact, governingOrg: access.org.id },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId, label: OVERRIDE },
    reason,
    ctx.now,
    { actor_role: OVERRIDE },
  );
  if (!took) throw new HttpError(409, "already_taken_down");
  return json(200, { ok: true });
}

/** POST /v1/organizations/:org_id/artifacts/:id/takedown:clear: the lock goes; the old link does not come back. */
export async function orgClearTakedownHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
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
    audit(db, ctx, access.org.id, "artifact.takedown_clear", artifact.id, { reason: artifact.takedown_reason }),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw new HttpError(409, "not_taken_down");
  await enqueuePurge(ctx.env, [`a:${artifact.id}`]);
  await recheckLive(ctx.env, artifact.page_id, "share_changed");
  return json(200, { ok: true });
}

export interface SoftDeleteGuard {
  updatedAt: string;
  lastPublishedAt: string | null;
  /** When set, refuse unless the artifact is still private at this ISO timestamp. */
  expectPrivateAt?: string;
}

/**
 * Soft-delete an artifact the way the owner's delete does: link cleared,
 * epoch bumped, usage down once, preview image queued, purge, live recheck,
 * versions released, and one audit row. False when it was already gone or the
 * optional expiry guard no longer holds. The hourly job hard-deletes it after
 * 30 days. `actorPersonId` is null for Bridge's own jobs.
 */
export async function softDeleteArtifact(
  env: Env,
  artifact: ArtifactRow,
  record: { action: "artifact.delete" | "artifact.expire"; actorPersonId: string | null; deviceId: string | null; detail: Record<string, unknown> },
  now: number,
  guard?: SoftDeleteGuard,
): Promise<boolean> {
  const db = primary(env);
  const at = iso(now);
  const auditId = newAuditId();
  const where: string[] = ["id = ?1", "deleted_at IS NULL"];
  const updateBinds: unknown[] = [artifact.id, at];
  if (guard) {
    updateBinds.push(guard.updatedAt, guard.lastPublishedAt);
    where.push("updated_at = ?3", "last_published_at IS ?4");
    if (guard.expectPrivateAt !== undefined) {
      updateBinds.push(guard.expectPrivateAt);
      where.push(
        "public_link_role IS NULL",
        "NOT EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = artifacts.id)",
        "NOT EXISTS (SELECT 1 FROM artifact_email_invites i WHERE i.artifact_id = artifacts.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?5)",
      );
    }
  }
  const [deleted] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET deleted_at = ?2, public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE ${where.join(" AND ")}`,
      )
      .bind(...updateBinds),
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
    db
      .prepare(
        `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
         SELECT 'artifacts/' || id || '/og/' || og_image_hash || '.png', owner_id, 'og', 0, ?2, ?2
         FROM artifacts WHERE id = ?1 AND deleted_at IS NOT NULL AND og_image_hash IS NOT NULL
         ON CONFLICT (r2_key) DO NOTHING`,
      )
      .bind(artifact.id, at),
  ]);
  if ((deleted?.meta.changes ?? 0) === 0) return false;
  await enqueuePurge(env, artifactPurgeTags(artifact));
  await recheckLive(env, artifact.page_id, "artifact_deleted");
  const removed = await room(env, artifact.page_id).clearVersions(artifact.owner_id, artifactPrefix(artifact.id));
  if (removed.length > 0) await runBatched(db, releaseStatements(db, artifact, removed, now));
  return true;
}

/** DELETE /v1/organizations/:org_id/artifacts/:id: soft delete; the hourly job hard-deletes after 30 days. */
export async function orgDeleteHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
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
              (SELECT count(*) FROM artifact_reports s
               WHERE s.artifact_id = r.artifact_id AND s.status = 'open' AND (s.org_id = ?1 OR s.org_id IS NULL)) AS open_on_artifact
       FROM artifact_reports r
       JOIN artifacts a ON a.id = r.artifact_id
       LEFT JOIN owners ow ON ow.id = a.owner_id
       WHERE (r.org_id = ?1 OR (r.org_id IS NULL AND coalesce(ow.org_id, a.org_id) = ?1))
         AND r.status = ?2
         AND (?2 <> 'open' OR (a.deleted_at IS NULL AND coalesce(ow.org_id, a.org_id) = ?1))
         ${page}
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
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminAct(ctx);
  const id = ctx.params[1] ?? "";
  if (!REPORT_ID.test(id)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["action", "reason"], "body");
  if (body.action !== "dismiss" && body.action !== "takedown") throw badRequest("body.action: dismiss or takedown");
  if (body.action === "dismiss") checkOptionalReason(body.reason);
  const db = primary(ctx.env);
  const report = await db
    .prepare(
      `SELECT r.id, r.artifact_id, r.status, a.deleted_at, coalesce(ow.org_id, a.org_id) AS governing_org
       FROM artifact_reports r
       JOIN artifacts a ON a.id = r.artifact_id
       LEFT JOIN owners ow ON ow.id = a.owner_id
       WHERE r.id = ?1 AND (r.org_id = ?2 OR (r.org_id IS NULL AND coalesce(ow.org_id, a.org_id) = ?2))`,
    )
    .bind(id, access.org.id)
    .first<{ id: string; artifact_id: string; status: string; deleted_at: string | null; governing_org: string | null }>();
  if (!report || report.deleted_at !== null || report.governing_org !== access.org.id) throw notFound();
  if (report.status !== "open") throw new HttpError(409, "report_resolved");
  const at = iso(ctx.now);
  if (body.action === "dismiss") {
    const dismissed = await db
      .prepare(
        `UPDATE artifact_reports SET status = 'dismissed', resolved_by = ?2, resolved_at = ?3
         WHERE id = ?1 AND status = 'open' AND (org_id = ?4 OR org_id IS NULL)`,
      )
      .bind(id, ctx.caller.personId, at, access.org.id)
      .run();
    if ((dismissed.meta.changes ?? 0) === 0) throw new HttpError(409, "report_resolved");
    return json(200, { status: "dismissed" });
  }
  const reason = trimmedReason(body.reason);
  const loaded = await loadGoverned(db, report.artifact_id);
  if (!loaded || loaded.governingOrg !== access.org.id) throw notFound();
  // One transaction: the report is still open for this org and its artifact is
  // still live and governed by this org, or nothing is taken down and no report moves.
  const guard = db
    .prepare(
      `SELECT CASE WHEN EXISTS (
           SELECT 1 FROM artifact_reports WHERE id = ?1 AND status = 'open' AND (org_id = ?3 OR org_id IS NULL)
         ) AND EXISTS (
           SELECT 1 FROM artifacts a LEFT JOIN owners ow ON ow.id = a.owner_id
           WHERE a.id = ?2 AND a.deleted_at IS NULL AND coalesce(ow.org_id, a.org_id) = ?3
         ) THEN 1 ELSE ${ABORT} END`,
    )
    .bind(id, report.artifact_id, access.org.id);
  const actioned = db
    .prepare(
      `UPDATE artifact_reports SET status = 'actioned', resolved_by = ?2, resolved_at = ?3
       WHERE artifact_id = ?1 AND status = 'open' AND (org_id = ?4 OR org_id IS NULL)`,
    )
    .bind(report.artifact_id, ctx.caller.personId, at, access.org.id);
  let took: boolean;
  try {
    took = await takedownArtifact(
      ctx.env,
      loaded,
      { personId: ctx.caller.personId, deviceId: ctx.deviceId, label: OVERRIDE },
      reason,
      ctx.now,
      { actor_role: OVERRIDE, report_id: id },
      { guard, after: [actioned] },
    );
  } catch (error) {
    if (!/integer overflow/i.test(String(error))) throw error;
    const now = await db
      .prepare("SELECT status FROM artifact_reports WHERE id = ?1 AND (org_id = ?2 OR org_id IS NULL)")
      .bind(id, access.org.id)
      .first<{ status: string }>();
    if (now && now.status !== "open") throw new HttpError(409, "report_resolved");
    throw notFound();
  }
  return json(200, { status: "actioned", taken_down: took });
}
