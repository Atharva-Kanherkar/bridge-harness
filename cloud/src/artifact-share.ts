/**
 * Sharing an artifact (A3): grants to people, teams and the organization,
 * an independent public link, single-artifact email invites, and
 * same-organization access requests. Design in `docs/artifacts.md` (D5) and
 * issue #1459.
 *
 * Every mutation writes its audit row in the same D1 batch as the change, so
 * a crash never leaves a change without its row. Every narrowing change
 * (a grant removed or lowered, the link reset or turned off) bumps
 * `artifacts.grant_epoch`, which voids viewer tickets minted before it (A4).
 * Tokens are never logged, audited or stored in the clear.
 */
import { ACCESS_REQUEST_ID, INVITE_ID, newArtifactScopedId, newPublicToken } from "./artifact-ids";
import {
  artifactAccess,
  artifactPolicy,
  artifactPurgeTags,
  governed,
  requireArtifactsOn,
  artifactView,
  auditArtifact,
  getArtifact,
  parseArtifactId,
  reread,
  type ArtifactRow,
} from "./artifacts";
import { enqueuePurge, INVITE_TOKEN, newInviteToken, sealToken, tokenHash, tokenKeyReady } from "./artifact-tokens";
import { iso } from "./bytes";
import { badRequest, HttpError, json, notFound } from "./http";
import { atLeast, grantRole, highest, inheritedRole, primary } from "./page-access";
import { ownerAccess } from "./directory";
import type { ArtifactAudience, PublicPolicy } from "./policy";
import type { Context } from "./routes";
import { getWorkosUser } from "./workos";
import { readJson, strictObject } from "./validate";

export type GrantRole = "viewer" | "commenter" | "editor";
export type PrincipalKind = "person" | "team" | "organization";

const GRANT_ROLES: readonly GrantRole[] = ["viewer", "commenter", "editor"];
const RANK: Record<GrantRole, number> = { viewer: 1, commenter: 2, editor: 3 };
const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["person", "team", "organization"];
const AUDIENCE: Record<PrincipalKind, ArtifactAudience> = { person: "people", team: "team", organization: "organization" };
/** How long an email invite can be redeemed. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]{1,253}\.[a-z0-9-]{2,63}$/i;
const NOTE_MAX = 500;

function grantRoleOf(value: unknown, field: string): GrantRole {
  if (!(GRANT_ROLES as readonly unknown[]).includes(value)) throw badRequest(`${field}: viewer, commenter or editor`);
  return value as GrantRole;
}

function principalKindOf(value: string | undefined): PrincipalKind {
  if (!(PRINCIPAL_KINDS as readonly unknown[]).includes(value)) throw notFound();
  return value as PrincipalKind;
}

function principalIdOf(value: string | undefined): string {
  let id: string;
  try {
    id = decodeURIComponent(value ?? "");
  } catch {
    throw notFound();
  }
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw notFound();
  return id;
}

function policyRefused(reason: string): HttpError {
  return new HttpError(403, reason);
}

function requireAudience(policy: PublicPolicy | null, audience: ArtifactAudience): void {
  requireArtifactsOn(policy);
  if (policy && !policy.artifact_audiences.includes(audience)) throw policyRefused(`policy_audience_${audience}`);
}

function requireNoTakedown(artifact: ArtifactRow): void {
  if (artifact.takedown_at !== null) throw new HttpError(403, "takedown_active");
}

/** Whether a person is an active member of an organization's own owner. */
async function inOrganization(db: D1Database, personId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL`,
    )
    .bind(personId, orgId)
    .first();
  return row !== null;
}

/**
 * Whether `principal` is someone this artifact may be shared with. Inside an
 * organization: its members, its live teams, the organization itself.
 * Outside one: a person Bridge knows, or a team or organization the sharer
 * belongs to. Anyone else gets the same 404 as a missing principal.
 */
async function requirePrincipal(
  db: D1Database,
  artifact: ArtifactRow,
  sharer: string,
  kind: PrincipalKind,
  principalId: string,
): Promise<void> {
  const orgId = artifact.org_id;
  if (kind === "person") {
    const person = await db.prepare("SELECT id FROM persons WHERE id = ?1").bind(principalId).first();
    if (!person) throw notFound();
    // An outsider comes in through an email invite, which policy governs.
    if (orgId !== null && !(await inOrganization(db, principalId, orgId))) throw policyRefused("policy_people_outside_org");
    return;
  }
  if (kind === "team") {
    const team = await db
      .prepare("SELECT org_id FROM owners WHERE id = ?1 AND kind = 'team' AND deleted_at IS NULL")
      .bind(principalId)
      .first<{ org_id: string | null }>();
    if (!team) throw notFound();
    if (orgId !== null ? team.org_id !== orgId : (await ownerAccess(db, sharer, principalId))?.role == null) throw notFound();
    return;
  }
  const org = await db.prepare("SELECT id FROM organizations WHERE id = ?1 AND deleted_at IS NULL").bind(principalId).first();
  if (!org) throw notFound();
  if (orgId !== null ? principalId !== orgId : !(await inOrganization(db, sharer, principalId))) throw notFound();
}

/** The share-only access: the caller must be able to share (owner role). */
async function shareAccess(ctx: Context): Promise<{ artifact: ArtifactRow; policy: PublicPolicy | null }> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const { artifact: recorded } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "owner");
  const artifact = await governed(primary(ctx.env), recorded);
  return { artifact, policy: await artifactPolicy(primary(ctx.env), artifact.org_id) };
}

async function respond(ctx: Context, artifactId: string, status = 200): Promise<Response> {
  return json(status, { artifact: await artifactView(ctx.env, await reread(ctx.env, ctx, artifactId)) });
}

// ---------------------------------------------------------------- settings and public link

/**
 * PATCH /v1/artifacts/:id: owner settings and the public link. Turning the
 * link on mints a token; off clears it. Grants are never touched here.
 */
export async function patchArtifactHandler(ctx: Context): Promise<Response> {
  const body = strictObject(
    await readJson(ctx.request),
    ["share_latest", "allow_viewer_history", "allow_viewer_shared_storage", "public_link_role"],
    "body",
  );
  for (const key of ["share_latest", "allow_viewer_history", "allow_viewer_shared_storage"] as const) {
    if (key in body && typeof body[key] !== "boolean") throw badRequest(`body.${key}: expected a boolean`);
  }
  if ("public_link_role" in body && body.public_link_role !== null && body.public_link_role !== "viewer") {
    throw badRequest("body.public_link_role: viewer or null");
  }
  const { artifact, policy } = await shareAccess(ctx);
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const statements: D1PreparedStatement[] = [];
  const purge: string[] = [];

  const settings = {
    share_latest: artifact.share_latest === 1,
    allow_viewer_history: artifact.allow_viewer_history === 1,
    allow_viewer_shared_storage: artifact.allow_viewer_shared_storage === 1,
  };
  const next = { ...settings };
  for (const key of ["share_latest", "allow_viewer_history", "allow_viewer_shared_storage"] as const) {
    if (key in body) next[key] = body[key] as boolean;
  }
  if (JSON.stringify(next) !== JSON.stringify(settings)) {
    const widening =
      (next.allow_viewer_history && !settings.allow_viewer_history) ||
      (next.allow_viewer_shared_storage && !settings.allow_viewer_shared_storage);
    if (widening) {
      requireArtifactsOn(policy);
      requireNoTakedown(artifact);
    }
    // Viewers losing history (or shared storage) is a narrowing change.
    const narrowing =
      (settings.allow_viewer_history && !next.allow_viewer_history) ||
      (settings.allow_viewer_shared_storage && !next.allow_viewer_shared_storage);
    statements.push(
      db
        .prepare(
          `UPDATE artifacts SET share_latest = ?2, allow_viewer_history = ?3, allow_viewer_shared_storage = ?4,
             grant_epoch = grant_epoch + ?5, updated_at = ?6 WHERE id = ?1 AND deleted_at IS NULL`,
        )
        .bind(
          artifact.id,
          next.share_latest ? 1 : 0,
          next.allow_viewer_history ? 1 : 0,
          next.allow_viewer_shared_storage ? 1 : 0,
          narrowing ? 1 : 0,
          at,
        ),
      auditArtifact(db, artifact, "artifact.share", ctx, { settings: { before: settings, after: next } }),
    );
    if (narrowing) purge.push(`a:${artifact.id}`);
  }

  if ("public_link_role" in body) {
    const wanted = body.public_link_role as "viewer" | null;
    if (wanted === "viewer" && artifact.public_link_role === null) {
      requireAudience(policy, "public_link");
      requireNoTakedown(artifact);
      if (!tokenKeyReady(ctx.env)) throw new HttpError(503, "artifacts_unavailable");
      const token = newPublicToken();
      statements.push(
        db
          .prepare(
            `UPDATE artifacts SET public_link_role = 'viewer', public_token_hash = ?2, public_token_ciphertext = ?3,
               public_token_created_at = ?4, updated_at = ?4 WHERE id = ?1 AND deleted_at IS NULL AND public_link_role IS NULL`,
          )
          .bind(artifact.id, await tokenHash(token), await sealToken(ctx.env, artifact.id, token), at),
        auditArtifact(db, artifact, "artifact.link_create", ctx, { public_link_role: { before: null, after: "viewer" } }),
      );
    } else if (wanted === null && artifact.public_link_role !== null) {
      statements.push(...linkOffStatements(db, artifact, ctx, at));
      purge.push(...artifactPurgeTags(artifact));
    }
  }

  if (statements.length > 0) await db.batch(statements);
  await enqueuePurge(ctx.env, purge);
  return respond(ctx, artifact.id);
}

/** Clear the public link and its token, bump the epoch, and audit it. */
function linkOffStatements(db: D1Database, artifact: ArtifactRow, ctx: Context, at: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifact.id, at),
    auditArtifact(db, artifact, "artifact.link_disable", ctx, { public_link_role: { before: artifact.public_link_role, after: null } }),
  ];
}

/** POST /v1/artifacts/:id/link:reset: a new public token; the old link stops working. */
export async function resetLinkHandler(ctx: Context): Promise<Response> {
  const { artifact, policy } = await shareAccess(ctx);
  if (artifact.public_link_role === null || artifact.public_token_hash === null) {
    throw new HttpError(409, "public_link_off", "Turn the public link on before resetting it.");
  }
  requireAudience(policy, "public_link");
  requireNoTakedown(artifact);
  if (!tokenKeyReady(ctx.env)) throw new HttpError(503, "artifacts_unavailable");
  const db = primary(ctx.env);
  const token = newPublicToken();
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET public_token_hash = ?3, public_token_ciphertext = ?4, public_token_created_at = ?5,
           grant_epoch = grant_epoch + 1, updated_at = ?5 WHERE id = ?1 AND deleted_at IS NULL AND public_token_hash = ?2`,
      )
      .bind(artifact.id, artifact.public_token_hash, await tokenHash(token), await sealToken(ctx.env, artifact.id, token), iso(ctx.now)),
    auditArtifact(db, artifact, "artifact.link_reset", ctx, {}, true),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw new HttpError(409, "artifact_changed", "The link changed meanwhile. Try again.");
  await enqueuePurge(ctx.env, artifactPurgeTags(artifact));
  return respond(ctx, artifact.id);
}


// ---------------------------------------------------------------- grants

/** PUT /v1/artifacts/:id/grants/:kind/:principal `{role}`: add or change one grant. */
export async function putGrantHandler(ctx: Context): Promise<Response> {
  const kind = principalKindOf(ctx.params[1]);
  const principalId = principalIdOf(ctx.params[2]);
  const body = strictObject(await readJson(ctx.request), ["role"], "body");
  const role = grantRoleOf(body.role, "body.role");
  const { artifact, policy } = await shareAccess(ctx);
  requireAudience(policy, AUDIENCE[kind]);
  await requirePrincipal(primary(ctx.env), artifact, ctx.caller.personId, kind, principalId);
  await applyGrant(ctx, artifact, kind, principalId, role);
  return respond(ctx, artifact.id);
}

/** Write one grant (callers checked policy and the principal). */
async function applyGrant(
  ctx: Context,
  artifact: ArtifactRow,
  kind: PrincipalKind,
  principalId: string,
  role: GrantRole,
): Promise<void> {
  const db = primary(ctx.env);
  const existing = await db
    .prepare("SELECT role FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?2 AND principal_id = ?3")
    .bind(artifact.id, kind, principalId)
    .first<{ role: GrantRole }>();
  if (existing?.role === role) return;
  const narrowing = existing !== null && RANK[role] < RANK[existing.role];
  if (!narrowing) requireNoTakedown(artifact);
  const at = iso(ctx.now);
  await db.batch([
    db
      .prepare(
        `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (artifact_id, principal_kind, principal_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by`,
      )
      .bind(artifact.id, kind, principalId, role, ctx.caller.personId, at),
    db
      .prepare("UPDATE artifacts SET grant_epoch = grant_epoch + ?2, updated_at = ?3 WHERE id = ?1")
      .bind(artifact.id, narrowing ? 1 : 0, at),
    auditArtifact(db, artifact, existing ? "artifact.role_change" : "artifact.share", ctx, {
      principal_kind: kind,
      principal_id: principalId,
      before: existing?.role ?? null,
      after: role,
    }),
  ]);
  if (narrowing) await enqueuePurge(ctx.env, [`a:${artifact.id}`]);
}

/** DELETE /v1/artifacts/:id/grants/:kind/:principal: remove one grant. */
export async function deleteGrantHandler(ctx: Context): Promise<Response> {
  const kind = principalKindOf(ctx.params[1]);
  const principalId = principalIdOf(ctx.params[2]);
  const { artifact } = await shareAccess(ctx);
  const db = primary(ctx.env);
  const existing = await db
    .prepare("SELECT role FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?2 AND principal_id = ?3")
    .bind(artifact.id, kind, principalId)
    .first<{ role: GrantRole }>();
  if (!existing) return respond(ctx, artifact.id);
  const at = iso(ctx.now);
  await db.batch([
    db
      .prepare("DELETE FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?2 AND principal_id = ?3")
      .bind(artifact.id, kind, principalId),
    db
      .prepare("UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND changes() > 0")
      .bind(artifact.id, at),
    auditArtifact(db, artifact, "artifact.unshare", ctx, {
      principal_kind: kind,
      principal_id: principalId,
      before: existing.role,
      after: null,
    }, true),
  ]);
  await enqueuePurge(ctx.env, [`a:${artifact.id}`]);
  return respond(ctx, artifact.id);
}

// ---------------------------------------------------------------- email invites

/**
 * POST /v1/artifacts/:id/invites `{email, role}`. A member of the artifact's
 * organization is granted directly; anyone else gets a single-artifact invite
 * that never makes them a member of the organization.
 */
export async function createInviteHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request), ["email", "role"], "body");
  if (typeof body.email !== "string") throw badRequest("body.email: expected a string");
  const email = body.email.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw badRequest("body.email: not an email address");
  const role = grantRoleOf(body.role, "body.role");
  const { artifact, policy } = await shareAccess(ctx);
  requireAudience(policy, "people");
  requireNoTakedown(artifact);
  const db = primary(ctx.env);
  if (artifact.org_id !== null) {
    const member = await db
      .prepare(
        `SELECT p.id FROM persons p WHERE lower(p.email) = ?1 AND EXISTS (
           SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = p.id AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL)
         LIMIT 1`,
      )
      .bind(email, artifact.org_id)
      .first<{ id: string }>();
    if (member) {
      // A colleague needs no invite: share with them directly.
      await applyGrant(ctx, artifact, "person", member.id, role);
      return respond(ctx, artifact.id);
    }
    if (!policy?.artifact_people_outside_org) throw policyRefused("policy_people_outside_org");
  }
  if (!tokenKeyReady(ctx.env)) throw new HttpError(503, "artifacts_unavailable");
  const token = newInviteToken();
  const id = newArtifactScopedId("ainv");
  const at = iso(ctx.now);
  await db.batch([
    // A newer invite to the same address replaces the open one.
    db
      .prepare(
        `UPDATE artifact_email_invites SET revoked_at = ?3
         WHERE artifact_id = ?1 AND email_lower = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(artifact.id, email, at),
    db
      .prepare(
        `INSERT INTO artifact_email_invites
           (id, artifact_id, email_lower, role, token_hash, token_ciphertext, invited_by, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(
        id,
        artifact.id,
        email,
        role,
        await tokenHash(token),
        await sealToken(ctx.env, id, token),
        ctx.caller.personId,
        iso(ctx.now + INVITE_TTL_MS),
        at,
      ),
    auditArtifact(db, artifact, "artifact.invite_create", ctx, { invite_id: id, email, role }),
  ]);
  return respond(ctx, artifact.id, 201);
}

/** DELETE /v1/artifacts/:id/invites/:invite_id: the invite stops working. */
export async function revokeInviteHandler(ctx: Context): Promise<Response> {
  const inviteId = ctx.params[1] ?? "";
  if (!INVITE_ID.test(inviteId)) throw notFound();
  const { artifact } = await shareAccess(ctx);
  const db = primary(ctx.env);
  const [revoked] = await db.batch([
    db
      .prepare(
        `UPDATE artifact_email_invites SET revoked_at = ?3
         WHERE id = ?1 AND artifact_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(inviteId, artifact.id, iso(ctx.now)),
    auditArtifact(db, artifact, "artifact.invite_revoke", ctx, { invite_id: inviteId }, true),
  ]);
  if ((revoked?.meta.changes ?? 0) === 0) throw notFound();
  return respond(ctx, artifact.id);
}

/**
 * POST /v1/artifact-invites/accept `{token}`: the signed-in person redeems an
 * invite. Their email and its verification come from WorkOS, never from
 * `persons.email`. Every refusal is the same 404, so a token cannot be probed.
 */
export async function acceptInviteHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request), ["token"], "body");
  if (typeof body.token !== "string" || !INVITE_TOKEN.test(body.token)) throw notFound();
  const db = primary(ctx.env);
  const invite = await db
    .prepare(
      `SELECT i.id, i.artifact_id, i.email_lower, i.role FROM artifact_email_invites i
       JOIN artifacts a ON a.id = i.artifact_id
       WHERE i.token_hash = ?1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?2
         AND a.deleted_at IS NULL`,
    )
    .bind(await tokenHash(body.token), iso(ctx.now))
    .first<{ id: string; artifact_id: string; email_lower: string; role: GrantRole }>();
  if (!invite) throw notFound();
  const user = await getWorkosUser(ctx.env, ctx.caller.personId);
  if (!user || !user.email_verified || user.email.toLowerCase() !== invite.email_lower) throw notFound();
  const found = await getArtifact(db, invite.artifact_id);
  if (!found) throw notFound();
  const artifact = await governed(db, found);
  const policy = await artifactPolicy(db, artifact.org_id);
  requireArtifactsOn(policy);
  if (artifact.org_id !== null && !policy?.artifact_people_outside_org && !(await inOrganization(db, ctx.caller.personId, artifact.org_id))) {
    throw notFound();
  }
  const at = iso(ctx.now);
  const [stamped] = await db.batch([
    db
      .prepare(
        `UPDATE artifact_email_invites SET accepted_by = ?2, accepted_at = ?3
         WHERE id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(invite.id, ctx.caller.personId, at),
    // The invite's role, unless they already hold a higher grant.
    db
      .prepare(
        `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
         SELECT ?1, 'person', ?2, ?3, i.invited_by, ?4 FROM artifact_email_invites i WHERE i.id = ?5 AND i.accepted_by = ?2 AND i.accepted_at = ?4
         ON CONFLICT (artifact_id, principal_kind, principal_id) DO UPDATE SET role = CASE
           WHEN excluded.role = 'editor' OR (excluded.role = 'commenter' AND artifact_grants.role = 'viewer') THEN excluded.role
           ELSE artifact_grants.role END`,
      )
      .bind(artifact.id, ctx.caller.personId, invite.role, at, invite.id),
    // Epochs move on every grant change the invite makes (#1459).
    db
      .prepare(
        `UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?3 WHERE id = ?1
           AND EXISTS (SELECT 1 FROM artifact_email_invites WHERE id = ?2 AND accepted_by = ?4 AND accepted_at = ?3)`,
      )
      .bind(artifact.id, invite.id, at, ctx.caller.personId),
    auditArtifact(db, artifact, "artifact.invite_accept", ctx, { invite_id: invite.id, role: invite.role }, true),
  ]);
  if ((stamped?.meta.changes ?? 0) === 0) throw notFound();
  return json(200, { artifact_id: artifact.id, page_id: artifact.page_id, role: invite.role });
}

// ---------------------------------------------------------------- access requests

/**
 * POST /v1/artifacts/:id/access-requests `{role?, note?}`: a member of the
 * artifact's organization who cannot open it asks its owner. Anyone else,
 * and any artifact outside an organization, gets the generic 404.
 */
export async function requestAccessHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const body = strictObject(await readJson(ctx.request), ["role", "note"], "body");
  const role = body.role === undefined ? "viewer" : grantRoleOf(body.role, "body.role");
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > NOTE_MAX)) {
    throw badRequest(`body.note: at most ${NOTE_MAX} characters`);
  }
  // Control characters become spaces: the note is shown in the owner's dialog.
  const note =
    typeof body.note === "string"
      ? [...body.note].map((char) => (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? " " : char)).join("").trim()
      : "";
  const db = primary(ctx.env);
  const found = await getArtifact(db, artifactId);
  if (!found) throw notFound();
  const artifact = await governed(db, found);
  if (artifact.takedown_at !== null || artifact.org_id === null) throw notFound();
  if (!(await inOrganization(db, ctx.caller.personId, artifact.org_id))) throw notFound();
  const policy = await artifactPolicy(db, artifact.org_id);
  if (policy?.artifacts === "off") throw notFound();
  const role_now = highest(inheritedRole(await ownerAccess(db, ctx.caller.personId, artifact.owner_id)), await grantRole(db, artifactId, ctx.caller.personId));
  if (atLeast(role_now, "viewer")) throw new HttpError(409, "already_has_access");
  const id = newArtifactScopedId("areq");
  await db
    .prepare(
      `INSERT INTO artifact_access_requests (id, artifact_id, requester_person_id, requested_role, note, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6) ON CONFLICT DO NOTHING`,
    )
    .bind(id, artifactId, ctx.caller.personId, role, note, iso(ctx.now))
    .run();
  const pending = await db
    .prepare("SELECT id, requested_role, created_at FROM artifact_access_requests WHERE artifact_id = ?1 AND requester_person_id = ?2 AND status = 'pending'")
    .bind(artifactId, ctx.caller.personId)
    .first<{ id: string; requested_role: GrantRole; created_at: string }>();
  return json(202, { request: { id: pending?.id ?? id, role: pending?.requested_role ?? role, status: "pending" } });
}

/** GET /v1/artifacts/:id/access-requests: owner only. */
export async function listAccessRequestsHandler(ctx: Context): Promise<Response> {
  const { artifact } = await shareAccess(ctx);
  const view = await artifactView(ctx.env, await reread(ctx.env, ctx, artifact.id));
  return json(200, { requests: view.access_requests });
}

/**
 * POST /v1/artifacts/:id/access-requests/:req_id:decide `{decision, role?}`.
 * Approving grants the person (people audience) and audits it as a share.
 */
export async function decideAccessRequestHandler(ctx: Context): Promise<Response> {
  const requestId = ctx.params[1] ?? "";
  if (!ACCESS_REQUEST_ID.test(requestId)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["decision", "role"], "body");
  if (body.decision !== "approve" && body.decision !== "deny") throw badRequest("body.decision: approve or deny");
  const { artifact, policy } = await shareAccess(ctx);
  const db = primary(ctx.env);
  const request = await db
    .prepare("SELECT requester_person_id, requested_role FROM artifact_access_requests WHERE id = ?1 AND artifact_id = ?2 AND status = 'pending'")
    .bind(requestId, artifact.id)
    .first<{ requester_person_id: string; requested_role: GrantRole }>();
  if (!request) throw notFound();
  const at = iso(ctx.now);
  if (body.decision === "deny") {
    await db
      .prepare("UPDATE artifact_access_requests SET status = 'denied', decided_by = ?2, decided_at = ?3 WHERE id = ?1 AND status = 'pending'")
      .bind(requestId, ctx.caller.personId, at)
      .run();
    return respond(ctx, artifact.id);
  }
  const role = body.role === undefined ? request.requested_role : grantRoleOf(body.role, "body.role");
  requireAudience(policy, "people");
  requireNoTakedown(artifact);
  const existing = await db
    .prepare("SELECT role FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = 'person' AND principal_id = ?2")
    .bind(artifact.id, request.requester_person_id)
    .first<{ role: GrantRole }>();
  const granted = existing && RANK[existing.role] >= RANK[role] ? existing.role : role;
  await db.batch([
    db
      .prepare("UPDATE artifact_access_requests SET status = 'approved', decided_by = ?2, decided_at = ?3 WHERE id = ?1 AND status = 'pending'")
      .bind(requestId, ctx.caller.personId, at),
    db
      .prepare(
        `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
         SELECT ?1, 'person', ?2, ?3, ?4, ?5 WHERE changes() > 0
         ON CONFLICT (artifact_id, principal_kind, principal_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by`,
      )
      .bind(artifact.id, request.requester_person_id, granted, ctx.caller.personId, at),
    auditArtifact(db, artifact, "artifact.share", ctx, {
      principal_kind: "person",
      principal_id: request.requester_person_id,
      before: existing?.role ?? null,
      after: granted,
      access_request_id: requestId,
    }, true),
  ]);
  return respond(ctx, artifact.id);
}

