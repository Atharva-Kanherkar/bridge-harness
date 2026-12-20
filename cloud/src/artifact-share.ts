/**
 * Sharing an artifact (A3): grants to people, teams and the organization,
 * an independent public link, single-artifact email invites, and
 * same-organization access requests. Design in `docs/artifacts.md` (D5) and
 * issue #1459.
 *
 * Every change is planned first (every check runs, nothing is written), then
 * written as one D1 batch together with its audit rows. The batch opens with
 * a guard that re-asserts, inside the transaction, what the plan was checked
 * against: the artifact is live, its `grant_epoch` has not moved, and for a
 * widening change no takedown landed and the governing policy did not change.
 * A guard that fails aborts the whole batch, which answers `409
 * artifact_changed`. Narrowing (a grant removed or lowered, the link reset or
 * turned off, viewer history off) bumps `grant_epoch`, computed in SQL from
 * the stored row, which voids viewer tickets minted before it (A4). Tokens
 * are never logged, audited or stored in the clear.
 */
import { recheckLive } from "./pages";
import { ACCESS_REQUEST_ID, INVITE_ID, newArtifactScopedId, newPublicToken } from "./artifact-ids";
import {
  agentApproved,
  agentOf,
  artifactAccess,
  artifactPurgeTags,
  artifactView,
  auditArtifact,
  type Acting,
  loadGoverned,
  pagesOrigin,
  parseArtifactId,
  queueOgImage,
  reread,
  requireAgentAllowed,
  requireArtifactsOn,
  unqueueLiveOgImage,
  type ArtifactAccess,
  type ArtifactRow,
} from "./artifacts";
import { enqueuePurge, INVITE_TOKEN, newInviteToken, sealPublicToken, tokenHash, tokenKeyReady } from "./artifact-tokens";
import { iso, sha256Hex } from "./bytes";
import { newAuditId, ownerAccess } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import { readBody } from "./validate";
import { rateLimit } from "./rate-limit";
import { atLeast, grantRole, highest, inheritedRole, primary } from "./page-access";
import type { ArtifactAudience, PublicPolicy } from "./policy";
import type { Env } from "./env";
import type { Context } from "./routes";
import { findVerifiedWorkosUser, getWorkosUser, workosConfigured, type WorkosEnv } from "./workos";
import { readJson, strictObject } from "./validate";

export type GrantRole = "viewer" | "commenter" | "editor";
export type PrincipalKind = "person" | "team" | "organization";

const GRANT_ROLES: readonly GrantRole[] = ["viewer", "commenter", "editor"];
const RANK: Record<GrantRole, number> = { viewer: 1, commenter: 2, editor: 3 };
const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["person", "team", "organization"];
const AUDIENCE: Record<PrincipalKind, ArtifactAudience> = { person: "people", team: "team", organization: "organization" };
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long an email invite can be redeemed. */
export const INVITE_TTL_MS = 7 * DAY_MS;
const EMAIL = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]{1,253}\.[a-z0-9-]{2,63}$/i;
const NOTE_MAX = 500;

/** Bounds that keep one artifact's share state, and one person's requests, small. */
export const SHARE_LIMITS = {
  /** Grants on one artifact. */
  maxGrants: 200,
  /** Open (not accepted, revoked or expired) invites on one artifact. */
  maxOpenInvites: 50,
  /** Invites one person may create per hour, across artifacts. */
  invitesPerHour: 30,
  /** Access requests one person may file per hour, across artifacts. */
  requestsPerHour: 20,
  /** How long a denied person waits before asking for the same artifact again. */
  denyCooldownMs: 7 * DAY_MS,
  /** Decided requests are deleted after this long. */
  decidedRetentionMs: 30 * DAY_MS,
  /** Changes in one share call. */
  maxChanges: 100,
} as const;

/** A SQL expression that fails, aborting the batch it runs in (integer overflow). */
/** In a batch guard: raises an integer overflow, which rolls the whole batch back. */
export const ABORT = "abs(-9223372036854775808)";
const rankSql = (expression: string) => `(CASE ${expression} WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2 ELSE 3 END)`;

function grantRoleOf(value: unknown, field: string): GrantRole {
  if (!(GRANT_ROLES as readonly unknown[]).includes(value)) throw badRequest(`${field}: viewer, commenter or editor`);
  return value as GrantRole;
}

function principalKindOf(value: unknown): PrincipalKind {
  if (!(PRINCIPAL_KINDS as readonly unknown[]).includes(value)) throw notFound();
  return value as PrincipalKind;
}

function principalIdOf(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw notFound();
  return value;
}

function pathPrincipal(value: string | undefined): string {
  try {
    return principalIdOf(decodeURIComponent(value ?? ""));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw notFound();
  }
}

function emailOf(value: unknown, field: string): string {
  if (typeof value !== "string") throw badRequest(`${field}: expected a string`);
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw badRequest(`${field}: not an email address`);
  return email;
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

function limitReached(what: string): HttpError {
  return new HttpError(409, "share_limit", what);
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
 * Remove bidi controls and zero-width characters, and turn other control
 * characters into spaces: the note is shown to the owner as plain text.
 */
export function cleanNote(note: string): string {
  let out = "";
  for (const char of note) {
    const code = char.codePointAt(0) ?? 0;
    const invisible =
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff;
    if (invisible) continue;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
  }
  return out.trim();
}

// ---------------------------------------------------------------- the plan

interface Plan {
  ctx: Context;
  db: D1Database;
  access: ArtifactAccess;
  /** The artifact as policy sees it: `org_id` is the governing organization. */
  artifact: ArtifactRow;
  policy: PublicPolicy | null;
  at: string;
  statements: D1PreparedStatement[];
  purge: Set<string>;
  /** Whether anything widens access, which takedown and policy changes refuse. */
  widening: boolean;
  /** Current grants, `kind:id` to role, updated as the plan goes. */
  grants: Map<string, GrantRole>;
  openInvites: Set<string>;
  invitesThisHour: number | null;
  /** Invite links minted by this plan, by invite id. Shown once. */
  links: Map<string, string>;
}

/** The share-only access: the caller must be able to share (owner role). */
async function newPlan(ctx: Context, artifactId = parseArtifactId(ctx.params[0])): Promise<Plan> {
  const access = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "owner");
  requireAgentAllowed(ctx, access.policy);
  return planFor(ctx, access);
}

async function planFor(ctx: Context, access: ArtifactAccess): Promise<Plan> {
  const db = primary(ctx.env);
  const artifact = { ...access.artifact, org_id: access.governingOrg };
  const [grants, invites] = await db.batch([
    db.prepare("SELECT principal_kind, principal_id, role FROM artifact_grants WHERE artifact_id = ?1").bind(artifact.id),
    db
      .prepare(
        "SELECT email_lower FROM artifact_email_invites WHERE artifact_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2",
      )
      .bind(artifact.id, iso(ctx.now)),
  ]);
  return {
    ctx,
    db,
    access,
    artifact,
    policy: access.policy,
    at: iso(ctx.now),
    statements: [],
    purge: new Set(),
    widening: false,
    grants: new Map(
      ((grants?.results ?? []) as { principal_kind: string; principal_id: string; role: GrantRole }[]).map((row) => [
        `${row.principal_kind}:${row.principal_id}`,
        row.role,
      ]),
    ),
    openInvites: new Set(((invites?.results ?? []) as { email_lower: string }[]).map((row) => row.email_lower)),
    invitesThisHour: null,
    links: new Map(),
  };
}

function widen(plan: Plan): void {
  requireNoTakedown(plan.artifact);
  // An agent never widens access on its own, whatever the policy: the
  // person approves each widening in Bridge's card (A6).
  if (agentOf(plan.ctx) !== null && !agentApproved(plan.ctx)) {
    throw new HttpError(403, "policy_agent_publish_needs_approval", "Approve this sharing change in Bridge.");
  }
  plan.widening = true;
}

/**
 * Write the plan: the guard, the changes, and (when widening) a cap check
 * after them, as one batch. A failed guard or cap rolls everything back.
 */
async function commit(plan: Plan): Promise<void> {
  if (plan.statements.length === 0) return;
  const { db, artifact, access } = plan;
  const guard = db
    .prepare(
      `SELECT CASE WHEN EXISTS (
           SELECT 1 FROM artifacts WHERE id = ?1 AND deleted_at IS NULL AND grant_epoch = ?2 AND (?3 = 0 OR takedown_at IS NULL))
         AND (?3 = 0 OR ?4 IS NULL OR (SELECT policy_epoch FROM organizations WHERE id = ?4) = ?5)
       THEN 1 ELSE ${ABORT} END`,
    )
    .bind(artifact.id, access.artifact.grant_epoch, plan.widening ? 1 : 0, access.governingOrg, access.policyEpoch ?? 0);
  const caps = db
    .prepare(
      `SELECT CASE WHEN (SELECT count(*) FROM artifact_grants WHERE artifact_id = ?1) <= ?2
         AND (SELECT count(*) FROM artifact_email_invites
              WHERE artifact_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3) <= ?4
       THEN 1 ELSE ${ABORT} END`,
    )
    .bind(artifact.id, SHARE_LIMITS.maxGrants, plan.at, SHARE_LIMITS.maxOpenInvites);
  try {
    await db.batch([guard, ...plan.statements, ...(plan.widening ? [caps] : [])]);
  } catch (error) {
    if (/integer overflow/i.test(String(error))) {
      throw new HttpError(409, "artifact_changed", "Sharing changed meanwhile. Try again.");
    }
    throw error;
  }
  await enqueuePurge(plan.ctx.env, [...plan.purge]);
  // An editor this change removed or lowered loses the page's live lane now (A7).
  await recheckLive(plan.ctx.env, artifact.page_id, "share_changed");
}

async function respond(plan: Plan, status = 200): Promise<Response> {
  const { ctx } = plan;
  const access = await reread(ctx.env, ctx, plan.artifact.id);
  return json(status, { artifact: await artifactView(ctx.env, access, { now: ctx.now, freshInviteLinks: plan.links }) });
}

/**
 * An audit row for one grant change, written before the change so `before`
 * is the stored role, read in SQL. Nothing is written when the role would not
 * change.
 */
function grantAudit(plan: Plan, kind: PrincipalKind, principalId: string, after: GrantRole | null, extra: Record<string, unknown> = {}) {
  const { db, artifact, ctx } = plan;
  return db
    .prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, ?3, ?4,
         CASE WHEN ?8 IS NULL THEN 'artifact.unshare' WHEN g.role IS NULL THEN 'artifact.share' ELSE 'artifact.role_change' END,
         'artifact', ?5,
         json_patch(json_object('principal_kind', ?6, 'principal_id', ?7, 'before', g.role, 'after', ?8), ?10), ?9
       FROM (SELECT (SELECT role FROM artifact_grants WHERE artifact_id = ?5 AND principal_kind = ?6 AND principal_id = ?7) AS role) g
       WHERE g.role IS NOT ?8`,
    )
    .bind(newAuditId(), artifact.org_id, ctx.caller.personId, ctx.deviceId, artifact.id, kind, principalId, after, plan.at, JSON.stringify(extra));
}

/**
 * Whether `principal` is someone this artifact may be shared with, or the
 * generic 404. Inside an organization: its members, its live teams, the
 * organization itself. Outside one: a person the sharer already shares a
 * team or organization with, who already holds a grant here, or who accepted
 * an invite from the sharer; a team or organization the sharer belongs to.
 * A person id alone never finds a stranger.
 */
async function requirePrincipal(plan: Plan, kind: PrincipalKind, principalId: string): Promise<void> {
  const { db, artifact } = plan;
  const sharer = plan.ctx.caller.personId;
  const orgId = artifact.org_id;
  if (kind === "person") {
    // D1 refuses a statement bound with more values than it uses, so each
    // shape binds exactly its own.
    const known = await (orgId !== null
      ? db
          .prepare(
            `SELECT 1 AS ok FROM memberships m JOIN owners o ON o.id = m.owner_id
             WHERE m.person_id = ?1 AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL`,
          )
          .bind(principalId, orgId)
      : db
          .prepare(
            `SELECT 1 AS ok FROM persons p WHERE p.id = ?1 AND (
               EXISTS (SELECT 1 FROM memberships a JOIN memberships b ON b.owner_id = a.owner_id JOIN owners o ON o.id = a.owner_id
                       WHERE a.person_id = ?1 AND b.person_id = ?2 AND o.kind IN ('team', 'org') AND o.deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = ?3 AND g.principal_kind = 'person' AND g.principal_id = ?1)
               OR EXISTS (SELECT 1 FROM artifact_email_invites i WHERE i.invited_by = ?2 AND i.accepted_by = ?1))`,
          )
          .bind(principalId, sharer, artifact.id)
    ).first();
    if (!known) throw notFound();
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

/** Add or change one grant. A lower role than the stored one is narrowing, which always goes through. */
async function planGrant(
  plan: Plan,
  kind: PrincipalKind,
  principalId: string,
  role: GrantRole,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const key = `${kind}:${principalId}`;
  const existing = plan.grants.get(key) ?? null;
  if (existing === role) return;
  const narrowing = existing !== null && RANK[role] < RANK[existing];
  if (!narrowing) {
    requireAudience(plan.policy, AUDIENCE[kind]);
    widen(plan);
    await requirePrincipal(plan, kind, principalId);
    if (existing === null && plan.grants.size >= SHARE_LIMITS.maxGrants) throw limitReached("grants");
  }
  const { db, artifact, ctx, at } = plan;
  plan.statements.push(
    grantAudit(plan, kind, principalId, role, extra),
    // A lower role than the stored one, read in SQL, bumps the epoch.
    db
      .prepare(
        `UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND EXISTS (
           SELECT 1 FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?3 AND principal_id = ?4
             AND ${rankSql("role")} > ${rankSql("?5")})`,
      )
      .bind(artifact.id, at, kind, principalId, role),
    db
      .prepare(
        `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (artifact_id, principal_kind, principal_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by
         WHERE artifact_grants.role IS NOT excluded.role`,
      )
      .bind(artifact.id, kind, principalId, role, ctx.caller.personId, at),
  );
  plan.grants.set(key, role);
  if (narrowing) plan.purge.add(`a:${artifact.id}`);
}

/** Remove one grant; a grant that is not there is a no-op. */
function planRemove(plan: Plan, kind: PrincipalKind, principalId: string): void {
  const key = `${kind}:${principalId}`;
  if (!plan.grants.has(key)) return;
  const { db, artifact, at } = plan;
  plan.statements.push(
    grantAudit(plan, kind, principalId, null),
    db
      .prepare(
        `UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND EXISTS (
           SELECT 1 FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?3 AND principal_id = ?4)`,
      )
      .bind(artifact.id, at, kind, principalId),
    db
      .prepare("DELETE FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = ?2 AND principal_id = ?3")
      .bind(artifact.id, kind, principalId),
  );
  plan.grants.delete(key);
  plan.purge.add(`a:${artifact.id}`);
}

/**
 * Share with an address. One that WorkOS verified for a member of the
 * governing organization becomes a direct grant; any other address gets a
 * single-artifact invite (which policy may refuse). `persons.email`, which a
 * device declares for itself, is never consulted.
 */
async function planInvite(plan: Plan, email: string, role: GrantRole): Promise<void> {
  requireAudience(plan.policy, "people");
  widen(plan);
  const { db, artifact, ctx, at } = plan;
  if (artifact.org_id !== null) {
    const verified = await findVerifiedWorkosUser(ctx.env, email);
    if (verified && (await inOrganization(db, verified.id, artifact.org_id))) {
      plan.statements.push(
        db.prepare("UPDATE persons SET verified_email = ?2 WHERE id = ?1 AND verified_email IS NOT ?2").bind(verified.id, verified.email),
      );
      await planGrant(plan, "person", verified.id, role);
      return;
    }
    if (!plan.policy?.artifact_people_outside_org) throw policyRefused("policy_people_outside_org");
  }
  if (!plan.openInvites.has(email) && plan.openInvites.size >= SHARE_LIMITS.maxOpenInvites) throw limitReached("invites");
  if (plan.invitesThisHour === null) {
    const recent = await db
      .prepare("SELECT count(*) AS n FROM artifact_email_invites WHERE invited_by = ?1 AND created_at > ?2")
      .bind(ctx.caller.personId, iso(ctx.now - HOUR_MS))
      .first<{ n: number }>();
    plan.invitesThisHour = recent?.n ?? 0;
  }
  if (plan.invitesThisHour >= SHARE_LIMITS.invitesPerHour) throw new HttpError(429, "rate_limited", "invites");
  plan.invitesThisHour += 1;
  const token = newInviteToken();
  const id = newArtifactScopedId("ainv");
  plan.statements.push(
    // A newer invite to the same address replaces the open one.
    db
      .prepare(
        `UPDATE artifact_email_invites SET revoked_at = ?3
         WHERE artifact_id = ?1 AND email_lower = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(artifact.id, email, at),
    db
      .prepare(
        `INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(id, artifact.id, email, role, await tokenHash(token), ctx.caller.personId, iso(ctx.now + INVITE_TTL_MS), at),
    auditArtifact(db, artifact, "artifact.invite_create", ctx, { invite_id: id, email, role }),
  );
  plan.openInvites.add(email);
  plan.links.set(id, `${pagesOrigin(ctx.env)}/i/${token}`);
}

/** Revoke one open invite; one that is not open is a no-op here. */
function planRevokeInvite(plan: Plan, inviteId: string): void {
  const { db, artifact, ctx, at } = plan;
  plan.statements.push(
    db
      .prepare(
        `UPDATE artifact_email_invites SET revoked_at = ?3
         WHERE id = ?1 AND artifact_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(inviteId, artifact.id, at),
    auditArtifact(db, artifact, "artifact.invite_revoke", ctx, { invite_id: inviteId }, true),
  );
}

type Settings = Record<"share_latest" | "allow_viewer_history" | "allow_viewer_shared_storage", boolean>;

/** Owner settings. Turning viewer history or shared storage off is narrowing. */
function planSettings(plan: Plan, wanted: Partial<Settings>): void {
  const { db, artifact, ctx, at } = plan;
  const settings: Settings = {
    share_latest: artifact.share_latest === 1,
    allow_viewer_history: artifact.allow_viewer_history === 1,
    allow_viewer_shared_storage: artifact.allow_viewer_shared_storage === 1,
  };
  const next: Settings = { ...settings, ...wanted };
  if (JSON.stringify(next) === JSON.stringify(settings)) return;
  const widening =
    (next.allow_viewer_history && !settings.allow_viewer_history) ||
    (next.allow_viewer_shared_storage && !settings.allow_viewer_shared_storage);
  if (widening) {
    requireArtifactsOn(plan.policy);
    widen(plan);
  }
  const narrowing =
    (settings.allow_viewer_history && !next.allow_viewer_history) ||
    (settings.allow_viewer_shared_storage && !next.allow_viewer_shared_storage);
  plan.statements.push(
    db
      .prepare(
        `UPDATE artifacts SET share_latest = ?2, allow_viewer_history = ?3, allow_viewer_shared_storage = ?4,
           grant_epoch = grant_epoch + ?5, updated_at = ?6 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifact.id, next.share_latest ? 1 : 0, next.allow_viewer_history ? 1 : 0, next.allow_viewer_shared_storage ? 1 : 0, narrowing ? 1 : 0, at),
    auditArtifact(db, artifact, "artifact.share", ctx, { settings: { before: settings, after: next } }),
  );
  if (narrowing) plan.purge.add(`a:${artifact.id}`);
}

/** The public link on (a new token) or off. */
async function planLink(plan: Plan, wanted: "viewer" | null): Promise<void> {
  const { db, artifact, ctx, at } = plan;
  if (wanted === "viewer" && artifact.public_link_role === null) {
    requireAudience(plan.policy, "public_link");
    widen(plan);
    if (!tokenKeyReady(ctx.env)) throw new HttpError(503, "artifacts_unavailable");
    const token = newPublicToken();
    plan.statements.push(
      db
        .prepare(
          `UPDATE artifacts SET public_link_role = 'viewer', public_token_hash = ?2, public_token_ciphertext = ?3,
             public_token_created_at = ?4, updated_at = ?4 WHERE id = ?1 AND deleted_at IS NULL AND public_link_role IS NULL`,
        )
        .bind(artifact.id, await tokenHash(token), await sealPublicToken(ctx.env, artifact.id, token), at),
      auditArtifact(db, artifact, "artifact.link_create", ctx, { public_link_role: { before: null, after: "viewer" } }, true),
    );
  } else if (wanted === null && artifact.public_link_role !== null) {
    plan.statements.push(...linkOffStatements(db, artifact, ctx, at));
    for (const tag of artifactPurgeTags(artifact)) plan.purge.add(tag);
  }
}

/** Clear the public link and its token, bump the epoch, and audit it. */
function linkOffStatements(db: D1Database, artifact: ArtifactRow, ctx: Context, at: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL AND public_link_role IS NOT NULL`,
      )
      .bind(artifact.id, at),
    auditArtifact(db, artifact, "artifact.link_disable", ctx, { public_link_role: { before: artifact.public_link_role, after: null } }, true),
  ];
}

// ---------------------------------------------------------------- one share, one batch

const SETTING_KEYS = ["share_latest", "allow_viewer_history", "allow_viewer_shared_storage"] as const;

function listOf(body: Record<string, unknown>, key: string): unknown[] {
  if (!(key in body)) return [];
  if (!Array.isArray(body[key])) throw badRequest(`body.${key}: expected a list`);
  return body[key] as unknown[];
}

function settingsOf(body: Record<string, unknown>): Partial<Settings> {
  const wanted: Partial<Settings> = {};
  for (const key of SETTING_KEYS) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "boolean") throw badRequest(`body.${key}: expected a boolean`);
    wanted[key] = body[key] as boolean;
  }
  return wanted;
}

function linkOf(body: Record<string, unknown>): "viewer" | null | undefined {
  if (!("public_link_role" in body)) return undefined;
  if (body.public_link_role !== null && body.public_link_role !== "viewer") throw badRequest("body.public_link_role: viewer or null");
  return body.public_link_role as "viewer" | null;
}

/**
 * POST /v1/artifacts/:id/share: every change of one share, all or nothing.
 * `{remove_grants?, revoke_invites?, grants?, invites?, public_link_role?,
 * share_latest?, allow_viewer_history?, allow_viewer_shared_storage?}`,
 * applied in that order. Invite links minted here come back once, on their
 * invites.
 */
export async function shareHandler(ctx: Context): Promise<Response> {
  const body = strictObject(
    await readJson(ctx.request),
    ["remove_grants", "revoke_invites", "grants", "invites", "public_link_role", ...SETTING_KEYS],
    "body",
  );
  const removals = listOf(body, "remove_grants").map((item, index) => {
    const entry = strictObject(item, ["principal_kind", "principal_id"], `body.remove_grants[${index}]`);
    return { kind: principalKindOf(entry.principal_kind), id: principalIdOf(entry.principal_id) };
  });
  const revokes = listOf(body, "revoke_invites").map((item) => {
    if (typeof item !== "string" || !INVITE_ID.test(item)) throw notFound();
    return item;
  });
  const grants = listOf(body, "grants").map((item, index) => {
    const entry = strictObject(item, ["principal_kind", "principal_id", "role"], `body.grants[${index}]`);
    return {
      kind: principalKindOf(entry.principal_kind),
      id: principalIdOf(entry.principal_id),
      role: grantRoleOf(entry.role, `body.grants[${index}].role`),
    };
  });
  const invites = listOf(body, "invites").map((item, index) => {
    const entry = strictObject(item, ["email", "role"], `body.invites[${index}]`);
    return { email: emailOf(entry.email, `body.invites[${index}].email`), role: grantRoleOf(entry.role, `body.invites[${index}].role`) };
  });
  if (removals.length + revokes.length + grants.length + invites.length > SHARE_LIMITS.maxChanges) {
    throw badRequest(`body: at most ${SHARE_LIMITS.maxChanges} changes`);
  }
  const settings = settingsOf(body);
  const link = linkOf(body);
  const plan = await newPlan(ctx);
  // Invites through `/share` count like `/invites`; a change without them
  // (a link off, a grant removed) is never limited.
  if (invites.length > 0) await rateLimit(ctx.env.RL_INVITE, "RL_INVITE", `person:${ctx.caller.personId}`);
  for (const removal of removals) planRemove(plan, removal.kind, removal.id);
  for (const inviteId of revokes) planRevokeInvite(plan, inviteId);
  for (const change of grants) await planGrant(plan, change.kind, change.id, change.role);
  for (const invite of invites) await planInvite(plan, invite.email, invite.role);
  planSettings(plan, settings);
  if (link !== undefined) await planLink(plan, link);
  await commit(plan);
  return respond(plan);
}

// ---------------------------------------------------------------- single-change routes

/** PATCH /v1/artifacts/:id: owner settings and the public link. Grants are never touched here. */
export async function patchArtifactHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request), [...SETTING_KEYS, "public_link_role"], "body");
  const settings = settingsOf(body);
  const link = linkOf(body);
  const plan = await newPlan(ctx);
  planSettings(plan, settings);
  if (link !== undefined) await planLink(plan, link);
  await commit(plan);
  return respond(plan);
}

/** POST /v1/artifacts/:id/link:reset: a new public token; the old link stops working. */
export async function resetLinkHandler(ctx: Context): Promise<Response> {
  const plan = await newPlan(ctx);
  const { artifact, db } = plan;
  if (artifact.public_link_role === null || artifact.public_token_hash === null) {
    throw new HttpError(409, "public_link_off", "Turn the public link on before resetting it.");
  }
  requireAudience(plan.policy, "public_link");
  // A new link reaches no one new, so an agent may reset it without the
  // card; it still counts as widening for takedown and policy.
  requireNoTakedown(plan.artifact);
  plan.widening = true;
  if (!tokenKeyReady(ctx.env)) throw new HttpError(503, "artifacts_unavailable");
  const token = newPublicToken();
  plan.statements.push(
    db
      .prepare(
        `UPDATE artifacts SET public_token_hash = ?3, public_token_ciphertext = ?4, public_token_created_at = ?5,
           grant_epoch = grant_epoch + 1, updated_at = ?5 WHERE id = ?1 AND deleted_at IS NULL AND public_token_hash = ?2`,
      )
      .bind(artifact.id, artifact.public_token_hash, await tokenHash(token), await sealPublicToken(ctx.env, artifact.id, token), plan.at),
    auditArtifact(db, artifact, "artifact.link_reset", ctx, {}, true),
  );
  for (const tag of artifactPurgeTags(artifact)) plan.purge.add(tag);
  await commit(plan);
  return respond(plan);
}

/** A link card image: a PNG of at most this many bytes. */
export const OG_IMAGE_MAX_BYTES = 500 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SHA256 = /^[0-9a-f]{64}$/;

export const ogImageKey = (artifactId: string, sha256: string) => `artifacts/${artifactId}/og/${sha256}.png`;

/**
 * PUT /v1/artifacts/:id/og/:sha256 (A10): the public link's preview image.
 * Only someone who may share the page sets it, only while the public link is
 * on; the image it replaces is queued for deletion.
 */
export async function putOgImageHandler(ctx: Context): Promise<Response> {
  const sha256 = ctx.params[1] ?? "";
  if (!SHA256.test(sha256)) throw notFound();
  const plan = await newPlan(ctx);
  const { artifact, db } = plan;
  if (artifact.public_link_role === null || artifact.public_token_hash === null) {
    throw new HttpError(409, "public_link_off", "Turn the public link on before adding its preview image.");
  }
  // Gated like a link reset: org policy must allow public links, and the
  // commit re-checks takedown and the policy epoch.
  requireAudience(plan.policy, "public_link");
  requireNoTakedown(artifact);
  plan.widening = true;
  if (artifact.og_image_hash === sha256) return respond(plan);
  const bytes = await readBody(ctx.request, OG_IMAGE_MAX_BYTES);
  if (bytes.byteLength < PNG_MAGIC.length || PNG_MAGIC.some((byte, index) => bytes[index] !== byte)) throw badRequest("body: not a PNG");
  if ((await sha256Hex(bytes)) !== sha256) throw badRequest("body: does not hash to the image");
  const key = ogImageKey(artifact.id, sha256);
  await ctx.env.PAGES_BUCKET.put(key, bytes, { sha256, httpMetadata: { contentType: "image/png" } });
  // The replaced image is read in SQL at commit, so two racing uploads queue
  // each other's loser; the batch ends by unqueuing whatever is live.
  plan.statements.push(
    queueOgImage(db, artifact.id, plan.at, { except: sha256 }),
    db.prepare("UPDATE artifacts SET og_image_hash = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL").bind(artifact.id, sha256, plan.at),
    unqueueLiveOgImage(db, artifact.id),
  );
  for (const tag of artifactPurgeTags(artifact)) plan.purge.add(tag);
  try {
    await commit(plan);
  } catch (error) {
    // The bytes are in R2 but the row never pointed at them: queue them,
    // unless a live row already does (the same image, uploaded meanwhile).
    await db
      .prepare(
        `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
         SELECT ?1, ?2, 'og', 0, ?3, ?3
         WHERE NOT EXISTS (SELECT 1 FROM artifacts WHERE id = ?4 AND deleted_at IS NULL AND og_image_hash = ?5)
         ON CONFLICT (r2_key) DO NOTHING`,
      )
      .bind(key, artifact.owner_id, plan.at, artifact.id, sha256)
      .run()
      .catch(() => {});
    throw error;
  }
  return respond(plan);
}

/** PUT /v1/artifacts/:id/grants/:kind/:principal `{role}`: add or change one grant. */
export async function putGrantHandler(ctx: Context): Promise<Response> {
  const kind = principalKindOf(ctx.params[1]);
  const principalId = pathPrincipal(ctx.params[2]);
  const body = strictObject(await readJson(ctx.request), ["role"], "body");
  const role = grantRoleOf(body.role, "body.role");
  const plan = await newPlan(ctx);
  await planGrant(plan, kind, principalId, role);
  await commit(plan);
  return respond(plan);
}

/** DELETE /v1/artifacts/:id/grants/:kind/:principal: remove one grant. */
export async function deleteGrantHandler(ctx: Context): Promise<Response> {
  const kind = principalKindOf(ctx.params[1]);
  const principalId = pathPrincipal(ctx.params[2]);
  const plan = await newPlan(ctx);
  planRemove(plan, kind, principalId);
  await commit(plan);
  return respond(plan);
}

/**
 * POST /v1/artifacts/:id/invites `{email, role}`. A verified member of the
 * governing organization is granted directly; anyone else gets a
 * single-artifact invite that never makes them a member. Inviting the same
 * address again replaces the open invite with a new link.
 */
export async function createInviteHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request), ["email", "role"], "body");
  const email = emailOf(body.email, "body.email");
  const role = grantRoleOf(body.role, "body.role");
  const plan = await newPlan(ctx);
  await planInvite(plan, email, role);
  await commit(plan);
  return respond(plan, plan.links.size > 0 ? 201 : 200);
}

/** DELETE /v1/artifacts/:id/invites/:invite_id: the invite stops working. */
export async function revokeInviteHandler(ctx: Context): Promise<Response> {
  const inviteId = ctx.params[1] ?? "";
  if (!INVITE_ID.test(inviteId)) throw notFound();
  const plan = await newPlan(ctx);
  const open = await plan.db
    .prepare("SELECT 1 AS ok FROM artifact_email_invites WHERE id = ?1 AND artifact_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL")
    .bind(inviteId, plan.artifact.id)
    .first();
  if (!open) throw notFound();
  planRevokeInvite(plan, inviteId);
  await commit(plan);
  return respond(plan);
}

// ---------------------------------------------------------------- accepting an invite

/**
 * POST /v1/artifact-invites/accept `{token}`: the signed-in person redeems an
 * invite. Their email and its verification come from WorkOS, asked before the
 * token is looked up, so a WorkOS failure answers the same for any token.
 * Every refusal is the same 404. Accepting rechecks what creating checked:
 * artifacts on, the `people` audience, outside sharing for a non-member, and
 * no takedown. It widens access, so it does not bump `grant_epoch`.
 */
export async function acceptInviteHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request), ["token"], "body");
  return json(200, await acceptInvite(ctx, body.token));
}

/** What `bridge-cloud` and `bridge-pages` both need to act on an artifact. */
export interface ActingWith extends Acting {
  env: WorkosEnv & Pick<Env, "DB">;
}

/**
 * Redeem an invite for the acting person (A3's rules; `bridge-pages` calls
 * this from `/invite/:token`). Every refusal is the same 404.
 */
export async function acceptInvite(
  ctx: ActingWith,
  token: unknown,
): Promise<{ artifact_id: string; page_id: string; role: GrantRole }> {
  if (typeof token !== "string" || !INVITE_TOKEN.test(token)) throw notFound();
  const user = await getWorkosUser(ctx.env, ctx.caller.personId);
  const db = primary(ctx.env);
  const invite = await db
    .prepare(
      `SELECT i.id, i.artifact_id, i.email_lower, i.role FROM artifact_email_invites i
       WHERE i.token_hash = ?1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?2`,
    )
    .bind(await tokenHash(token), iso(ctx.now))
    .first<{ id: string; artifact_id: string; email_lower: string; role: GrantRole }>();
  if (!invite || !user || !user.email_verified || user.email.toLowerCase() !== invite.email_lower) throw notFound();
  const loaded = await loadGoverned(db, invite.artifact_id);
  if (!loaded || loaded.artifact.takedown_at !== null) throw notFound();
  const { policy, governingOrg } = loaded;
  if (policy && (policy.artifacts === "off" || !policy.artifact_audiences.includes("people"))) throw notFound();
  if (governingOrg !== null && !policy?.artifact_people_outside_org && !(await inOrganization(db, ctx.caller.personId, governingOrg))) {
    throw notFound();
  }
  const artifact = { ...loaded.artifact, org_id: governingOrg };
  const at = iso(ctx.now);
  const [, stamped] = await db.batch([
    // The same guard as a share: no takedown or policy change since the checks.
    db
      .prepare(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM artifacts WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL)
           AND (?2 IS NULL OR (SELECT policy_epoch FROM organizations WHERE id = ?2) = ?3) THEN 1 ELSE ${ABORT} END`,
      )
      .bind(artifact.id, governingOrg, loaded.policyEpoch ?? 0),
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
           WHEN ${rankSql("excluded.role")} > ${rankSql("artifact_grants.role")} THEN excluded.role ELSE artifact_grants.role END`,
      )
      .bind(artifact.id, ctx.caller.personId, invite.role, at, invite.id),
    auditArtifact(db, artifact, "artifact.invite_accept", ctx, { invite_id: invite.id, role: invite.role }, true),
    db.prepare("UPDATE persons SET verified_email = ?2 WHERE id = ?1 AND verified_email IS NOT ?2").bind(ctx.caller.personId, invite.email_lower),
  ]).catch((error: unknown) => {
    if (/integer overflow/i.test(String(error))) throw notFound();
    throw error;
  });
  if ((stamped?.meta.changes ?? 0) === 0) throw notFound();
  return { artifact_id: artifact.id, page_id: artifact.page_id, role: invite.role };
}

// ---------------------------------------------------------------- access requests

/**
 * POST /v1/artifacts/:id/access-requests `{role?, note?}`: a member of the
 * artifact's organization who cannot open it asks its owner. Anyone else,
 * and any artifact outside an organization, gets the generic 404. One pending
 * request per person; a denied person waits `denyCooldownMs`; each person
 * files at most `requestsPerHour`. The request is audited.
 */
export async function requestAccessHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  return json(202, await requestAccess(ctx, artifactId, await readJson(ctx.request)));
}

/**
 * File an access request for the acting person (A3's rules; `bridge-pages`
 * calls this from the viewer's Request access button).
 */
export async function requestAccess(
  ctx: ActingWith,
  artifactId: string,
  raw: unknown,
): Promise<{ request: { id: string; role: GrantRole; status: "pending" } }> {
  const body = strictObject(raw, ["role", "note"], "body");
  const role = body.role === undefined ? "viewer" : grantRoleOf(body.role, "body.role");
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > NOTE_MAX)) {
    throw badRequest(`body.note: at most ${NOTE_MAX} characters`);
  }
  const note = typeof body.note === "string" ? cleanNote(body.note) : "";
  const db = primary(ctx.env);
  const loaded = await loadGoverned(db, artifactId);
  if (!loaded || loaded.artifact.takedown_at !== null || loaded.governingOrg === null) throw notFound();
  const orgId = loaded.governingOrg;
  if (!(await inOrganization(db, ctx.caller.personId, orgId))) throw notFound();
  if (loaded.policy?.artifacts === "off") throw notFound();
  const roleNow = highest(
    inheritedRole(await ownerAccess(db, ctx.caller.personId, loaded.artifact.owner_id)),
    await grantRole(db, artifactId, ctx.caller.personId),
  );
  if (atLeast(roleNow, "viewer")) throw new HttpError(409, "already_has_access");
  const limits = await db
    .prepare(
      `SELECT
         (SELECT count(*) FROM artifact_access_requests WHERE requester_person_id = ?2 AND created_at > ?3) AS recent,
         (SELECT count(*) FROM artifact_access_requests
          WHERE artifact_id = ?1 AND requester_person_id = ?2 AND status = 'denied' AND decided_at > ?4) AS denied`,
    )
    .bind(artifactId, ctx.caller.personId, iso(ctx.now - HOUR_MS), iso(ctx.now - SHARE_LIMITS.denyCooldownMs))
    .first<{ recent: number; denied: number }>();
  if ((limits?.denied ?? 0) > 0 || (limits?.recent ?? 0) >= SHARE_LIMITS.requestsPerHour) {
    throw new HttpError(429, "rate_limited", "access_requests");
  }
  // The address the owner sees is the one WorkOS verified, when it answers.
  const verified = workosConfigured(ctx.env) ? await getWorkosUser(ctx.env, ctx.caller.personId).catch(() => null) : null;
  const artifact = { ...loaded.artifact, org_id: orgId };
  const id = newArtifactScopedId("areq");
  const at = iso(ctx.now);
  await db.batch([
    db
      .prepare("DELETE FROM artifact_access_requests WHERE artifact_id = ?1 AND status <> 'pending' AND decided_at < ?2")
      .bind(artifactId, iso(ctx.now - SHARE_LIMITS.decidedRetentionMs)),
    ...(verified?.email_verified
      ? [
          db
            .prepare("UPDATE persons SET verified_email = ?2 WHERE id = ?1 AND verified_email IS NOT ?2")
            .bind(ctx.caller.personId, verified.email.toLowerCase()),
        ]
      : []),
    db
      .prepare(
        `INSERT INTO artifact_access_requests (id, artifact_id, requester_person_id, requested_role, note, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6) ON CONFLICT DO NOTHING`,
      )
      .bind(id, artifactId, ctx.caller.personId, role, note, at),
    auditArtifact(db, artifact, "artifact.access_request", ctx, { access_request_id: id, role }, true),
  ]);
  const pending = await db
    .prepare("SELECT id, requested_role FROM artifact_access_requests WHERE artifact_id = ?1 AND requester_person_id = ?2 AND status = 'pending'")
    .bind(artifactId, ctx.caller.personId)
    .first<{ id: string; requested_role: GrantRole }>();
  return { request: { id: pending?.id ?? id, role: pending?.requested_role ?? role, status: "pending" } };
}

/** GET /v1/artifacts/:id/access-requests: owner only. */
export async function listAccessRequestsHandler(ctx: Context): Promise<Response> {
  const access = await artifactAccess(ctx.env, ctx.caller.personId, parseArtifactId(ctx.params[0]), "owner");
  const view = await artifactView(ctx.env, access, { now: ctx.now });
  return json(200, { requests: view.access_requests });
}

/**
 * POST /v1/artifacts/:id/access-requests/:req_id:decide `{decision, role?}`.
 * Approving grants `role`, or `viewer` when none is given (never simply what
 * the requester asked for), after the same checks as any share, including
 * that the requester is still a member. A requester who left is answered
 * like a missing request and their request is closed. Both decisions are
 * audited.
 */
export async function decideAccessRequestHandler(ctx: Context): Promise<Response> {
  const requestId = ctx.params[1] ?? "";
  if (!ACCESS_REQUEST_ID.test(requestId)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["decision", "role"], "body");
  if (body.decision !== "approve" && body.decision !== "deny") throw badRequest("body.decision: approve or deny");
  const role = body.role === undefined ? "viewer" : grantRoleOf(body.role, "body.role");
  const plan = await newPlan(ctx);
  const { db, artifact, at } = plan;
  const request = await db
    .prepare("SELECT requester_person_id FROM artifact_access_requests WHERE id = ?1 AND artifact_id = ?2 AND status = 'pending'")
    .bind(requestId, artifact.id)
    .first<{ requester_person_id: string }>();
  if (!request) throw notFound();
  const requester = request.requester_person_id;
  const stillMember = artifact.org_id !== null && (await inOrganization(db, requester, artifact.org_id));
  const close = (status: "approved" | "denied") =>
    db
      .prepare("UPDATE artifact_access_requests SET status = ?4, decided_by = ?2, decided_at = ?3 WHERE id = ?1 AND status = 'pending'")
      .bind(requestId, ctx.caller.personId, at, status);
  if (body.decision === "deny" || !stillMember) {
    plan.statements.push(
      close("denied"),
      auditArtifact(db, artifact, "artifact.access_deny", ctx, { access_request_id: requestId, requester, ...(stillMember ? {} : { reason: "left_organization" }) }, true),
    );
    await commit(plan);
    if (!stillMember) throw notFound();
    return respond(plan);
  }
  const existing = plan.grants.get(`person:${requester}`) ?? null;
  plan.statements.push(close("approved"));
  // A higher grant they already hold stays.
  if (existing === null || RANK[existing] < RANK[role]) {
    await planGrant(plan, "person", requester, role, { access_request_id: requestId });
  }
  await commit(plan);
  return respond(plan);
}
