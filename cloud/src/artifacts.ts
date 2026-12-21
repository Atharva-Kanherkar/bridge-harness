import { recheckLive } from "./pages";
import { newArtifactId, ARTIFACT_ID } from "./artifact-ids";
import { iso, sha256Hex } from "./bytes";
import type { AuditAction } from "./audit";
import { newAuditId, ownerAccess, parsePolicy } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import {
  atLeast,
  getCloudPage,
  grantCounts,
  grantRole,
  linkCounts,
  highest,
  inheritedRole,
  primary,
  type PageRole,
} from "./page-access";
import { ACTOR, parsePageId } from "./pages";
import { ROOM_LIMITS, type RemovedVersion, type VersionRow } from "./page-room";
import type { Context } from "./routes";
import { enqueuePurge, openPublicToken } from "./artifact-tokens";
import { publicPolicy, type PublicPolicy } from "./policy";
import { queryInt, readBody, readJson, strictObject, strictQuery } from "./validate";
import { rateLimit } from "./rate-limit";
import { recordEvent } from "./artifact-events";
import { currentUsage, ensureUsageRow, QuotaExceededError, releaseOwnerBytes, reserveOwnerBytes, resolveOwnerQuota } from "./quotas";

/**
 * Published artifacts and their versions (A2). A version is a deterministic
 * JSON bundle the Mac builds (`notes/publish.rs`), stored immutably in R2 under
 * the artifact's own prefix and listed in the page's `PageRoom`. D1 holds the
 * pointer (`current_version`) and the bookkeeping. Design in
 * `docs/artifacts.md` (D3) and issue #1458.
 */

export const VERSION_LIMITS = {
  maxBundleBytes: 10 * 1024 * 1024,
  maxTitleChars: 120,
  maxSummaryChars: 200,
  maxNameChars: 120,
  maxListLimit: 200,
  /** `share_latest` publishes at most once a minute per artifact. */
  autoPublishIntervalMs: 60_000,
} as const;

const HASH = /^[0-9a-f]{64}$/;

export interface ArtifactRow {
  id: string;
  page_id: string;
  owner_id: string;
  org_id: string | null;
  published_title: string;
  published_summary: string;
  current_version: string | null;
  current_version_room_seq: number;
  pinned_version: string | null;
  og_image_hash: string | null;
  share_latest: number;
  allow_viewer_history: number;
  allow_viewer_shared_storage: number;
  public_link_role: string | null;
  public_token_hash: string | null;
  public_token_ciphertext: string | null;
  grant_epoch: number;
  takedown_at: string | null;
  takedown_by: string | null;
  takedown_reason: string | null;
  last_published_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ArtifactAccess {
  artifact: ArtifactRow;
  role: PageRole;
  inherited: PageRole | null;
  ownerKind: "person" | "team" | "org";
  /** The organization that governs it now (see `governingOrg`), its policy and policy epoch; null when none does. */
  governingOrg: string | null;
  policy: PublicPolicy | null;
  policyEpoch: number | null;
}

/** An artifact with what governs it, in one read. */
interface GovernedArtifact {
  artifact: ArtifactRow;
  ownerKind: "person" | "team" | "org";
  governingOrg: string | null;
  policy: PublicPolicy | null;
  policyEpoch: number | null;
}

export async function loadGoverned(db: D1Database, artifactId: string): Promise<GovernedArtifact | null> {
  const row = await db
    .prepare(
      `SELECT a.*, ow.kind AS g_owner_kind, coalesce(ow.org_id, a.org_id) AS g_org, org.policy AS g_policy, org.policy_epoch AS g_policy_epoch
       FROM artifacts a LEFT JOIN owners ow ON ow.id = a.owner_id
       LEFT JOIN organizations org ON org.id = coalesce(ow.org_id, a.org_id)
       WHERE a.id = ?1 AND a.deleted_at IS NULL`,
    )
    .bind(artifactId)
    .first<ArtifactRow & { g_owner_kind: "person" | "team" | "org" | null; g_org: string | null; g_policy: string | null; g_policy_epoch: number | null }>();
  if (!row) return null;
  const { g_owner_kind, g_org, g_policy, g_policy_epoch, ...artifact } = row;
  return {
    artifact,
    ownerKind: g_owner_kind ?? "person",
    governingOrg: g_org,
    policy: g_org === null ? null : publicPolicy(parsePolicy(g_policy)),
    policyEpoch: g_org === null ? null : (g_policy_epoch ?? 0),
  };
}

export const artifactPrefix = (artifactId: string) => `artifacts/${artifactId}/`;
const versionKey = (artifactId: string, hash: string) => `${artifactPrefix(artifactId)}versions/${hash}.json`;

/** In a publish's UPDATE (title ?4, summary ?5): drop the image when either changes. */
const RETIRE_OG_SQL = "og_image_hash = CASE WHEN published_title IS ?4 AND published_summary IS ?5 THEN og_image_hash ELSE NULL END";
const OG_KEY_SQL = "'artifacts/' || id || '/og/' || og_image_hash || '.png'";

/**
 * Queue the artifact's current preview image, read in SQL so a write that
 * landed after the row was loaded is never missed. `except` keeps an image
 * that is staying; `ifRetitled` queues only when the published title or
 * summary is about to change.
 */
export function queueOgImage(
  db: D1Database,
  artifactId: string,
  at: string,
  options: { except?: string; ifRetitled?: { title: string | null; summary: string | null } } = {},
): D1PreparedStatement {
  const retitled = options.ifRetitled ? "AND (published_title IS NOT ?4 OR published_summary IS NOT ?5)" : "";
  return db
    .prepare(
      `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
       SELECT ${OG_KEY_SQL}, owner_id, 'og', 0, ?2, ?2 FROM artifacts
       WHERE id = ?1 AND og_image_hash IS NOT NULL AND og_image_hash IS NOT ?3 ${retitled}
       ON CONFLICT (r2_key) DO NOTHING`,
    )
    .bind(artifactId, at, options.except ?? null, ...(options.ifRetitled ? [options.ifRetitled.title, options.ifRetitled.summary] : []));
}

/** Never leave the live preview image queued: the last statement of any batch that queues one. */
export function unqueueLiveOgImage(db: D1Database, artifactId: string): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM r2_gc_queue WHERE r2_key =
         (SELECT ${OG_KEY_SQL} FROM artifacts WHERE id = ?1 AND deleted_at IS NULL AND og_image_hash IS NOT NULL)`,
    )
    .bind(artifactId);
}

export async function getArtifact(db: D1Database, artifactId: string): Promise<ArtifactRow | null> {
  return db.prepare("SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL").bind(artifactId).first<ArtifactRow>();
}

export function parseArtifactId(raw: string | undefined): string {
  let id: string;
  try {
    id = decodeURIComponent(raw ?? "");
  } catch {
    throw notFound();
  }
  if (!ARTIFACT_ID.test(id)) throw notFound();
  return id;
}

/**
 * The caller's role on an artifact, or a 404 identical for a missing
 * artifact and one the caller may not see.
 */
export async function artifactAccess(env: Env, personId: string, artifactId: string, needed: PageRole): Promise<ArtifactAccess> {
  const access = await accessOf(env, personId, artifactId);
  if (!access || access.role === null || !atLeast(access.role, needed)) throw notFound();
  return { ...access, role: access.role };
}

/** A live artifact with what governs it and the caller's role on it, null when they have none. Null when it is gone. */
export async function accessOf(
  env: Env,
  personId: string,
  artifactId: string,
): Promise<(Omit<ArtifactAccess, "role"> & { role: PageRole | null }) | null> {
  const db = primary(env);
  const loaded = await loadGoverned(db, artifactId);
  if (!loaded) return null;
  const owner = await ownerAccess(db, personId, loaded.artifact.owner_id);
  const inherited = inheritedRole(owner);
  // Grants count only as far as the governing policy allows them now.
  const role = highest(inherited, await grantRole(db, artifactId, personId));
  return { ...loaded, role, inherited };
}

export function room(env: Env, pageId: string) {
  return env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));
}

/** Who acts, as an audit row records it. A web viewer has no device. */
export interface Acting {
  caller: { personId: string };
  deviceId: string | null;
  now: number;
}

export function auditArtifact(
  db: D1Database,
  artifact: Pick<ArtifactRow, "id" | "org_id">,
  action: AuditAction,
  ctx: Acting,
  detail: Record<string, unknown>,
  /** In a batch: write the row only if the statement before it changed a row. */
  onlyIfChanged = false,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'artifact', ?6, ?7, ?8${onlyIfChanged ? " WHERE changes() > 0" : ""}`,
    )
    .bind(newAuditId(), artifact.org_id, ctx.caller.personId, ctx.deviceId, action, artifact.id, JSON.stringify(detail), iso(ctx.now));
}

/**
 * The organization that governs an owner's artifacts now: the owner's own
 * `org_id`, which moves when a person becomes managed, else the one the
 * artifact was made in. Null only for a person no organization manages.
 */
export async function governingOrg(db: D1Database, ownerId: string, recorded: string | null): Promise<string | null> {
  const row = await db.prepare("SELECT org_id FROM owners WHERE id = ?1").bind(ownerId).first<{ org_id: string | null }>();
  return row?.org_id ?? recorded;
}

/** An artifact as policy sees it: `org_id` is its governing organization. */
export async function governed<T extends Pick<ArtifactRow, "owner_id" | "org_id">>(db: D1Database, artifact: T): Promise<T> {
  return { ...artifact, org_id: await governingOrg(db, artifact.owner_id, artifact.org_id) };
}

/** The policy of the organization that governs an artifact; null when none does. */
export async function artifactPolicy(db: D1Database, orgId: string | null): Promise<PublicPolicy | null> {
  if (orgId === null) return null;
  const row = await db.prepare("SELECT policy FROM organizations WHERE id = ?1").bind(orgId).first<{ policy: string | null }>();
  return publicPolicy(parsePolicy(row?.policy));
}

/** Refuse when the organization turned artifacts off. Narrowing actions stay allowed. */
export function requireArtifactsOn(policy: PublicPolicy | null): void {
  if (policy && policy.artifacts === "off") throw new HttpError(403, "policy_artifacts_off");
}

/** The harness a call is made for (A6), from `x-bridge-agent`; null for a person's own call. */
export function agentOf(ctx: Context): string | null {
  const agent = ctx.request.headers.get("x-bridge-agent");
  return agent === null ? null : agent.trim().toLowerCase() || "agent";
}

/** Whether the person approved this agent call in Bridge's card (`x-bridge-agent-approved: 1`). */
export function agentApproved(ctx: Context): boolean {
  return ctx.request.headers.get("x-bridge-agent-approved") === "1";
}

/**
 * Hold an agent's call to the organization's `artifact_agent_publish` (A6):
 * `off` refuses it, `always_ask` refuses it unless the person approved it in
 * the card. A person's own call, and an artifact no organization governs,
 * pass. The header is the Mac's word for who is acting: it keeps an honest
 * Bridge inside policy, it does not stop a person's own scripted client.
 */
export function requireAgentAllowed(ctx: Context, policy: PublicPolicy | null): void {
  if (agentOf(ctx) === null || policy === null) return;
  if (policy.artifact_agent_publish === "off") {
    throw new HttpError(403, "policy_agent_publish_off", "Your organization does not let agents publish or share pages.");
  }
  if (policy.artifact_agent_publish === "always_ask" && !agentApproved(ctx)) {
    throw new HttpError(403, "policy_agent_publish_needs_approval", "Your organization asks you to approve each agent publish or share.");
  }
}

/** Purge tags for an artifact and its public link (the first 16 hex of the token hash). */
export function artifactPurgeTags(artifact: Pick<ArtifactRow, "id" | "public_token_hash">): string[] {
  return [`a:${artifact.id}`, ...(artifact.public_token_hash ? [`pt:${artifact.public_token_hash.slice(0, 16)}`] : [])];
}

// ---------------------------------------------------------------- views

export function pagesOrigin(env: Env): string {
  return env.PAGES_ORIGIN ?? "https://bridge-pages.agentclash.dev";
}

/** At most this many pending access requests are listed, newest first. */
export const LISTED_REQUESTS = 50;

/**
 * The artifact as the caller may see it. `freshInviteLinks` are invite links
 * minted by the call answering now; no other read returns an invite link,
 * since invite tokens are stored only hashed.
 */
export async function artifactView(
  env: Env,
  access: ArtifactAccess,
  options: { now?: number; freshInviteLinks?: ReadonlyMap<string, string> } = {},
): Promise<Record<string, unknown>> {
  const { artifact, role, inherited, ownerKind, policy } = access;
  const orgNow = access.governingOrg;
  const now = options.now ?? Date.now();
  const db = primary(env);
  const canShare = role === "owner";
  // A grant's name comes from the directory: a person's name or the address
  // WorkOS verified (never the address a device declared), a team's or an
  // organization's name. A principal gone from it keeps its id. A grant the
  // governing policy no longer allows is listed as suspended.
  const grants = await db
    .prepare(
      `SELECT g.principal_kind, g.principal_id, g.role, g.granted_at,
         CASE g.principal_kind
           WHEN 'person' THEN (SELECT coalesce(nullif(p.name, ''), p.verified_email) FROM persons p WHERE p.id = g.principal_id)
           WHEN 'team' THEN (SELECT o.name FROM owners o WHERE o.id = g.principal_id)
           ELSE (SELECT org.name FROM organizations org WHERE org.id = g.principal_id)
         END AS display_name,
         CASE g.principal_kind WHEN 'person' THEN (SELECT p.verified_email FROM persons p WHERE p.id = g.principal_id) END AS email,
         (g.principal_kind = 'person' AND ?2 IS NOT NULL AND EXISTS (
           SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = g.principal_id AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL)) AS member
       FROM artifact_grants g WHERE g.artifact_id = ?1 ORDER BY g.granted_at, g.principal_kind, g.principal_id`,
    )
    .bind(artifact.id, orgNow)
    .all<{
      principal_kind: string;
      principal_id: string;
      role: string;
      granted_at: string;
      display_name: string | null;
      email: string | null;
      member: number;
    }>();
  const counted = grants.results.map(({ member, ...grant }) => ({
    ...grant,
    display_name: grant.display_name ?? grant.principal_id,
    suspended: !grantCounts(policy, grant.principal_kind, member === 1),
  }));
  const invites = canShare
    ? await db
        .prepare(
          `SELECT id, email_lower AS email, role, expires_at, created_at FROM artifact_email_invites
           WHERE artifact_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2 ORDER BY created_at`,
        )
        .bind(artifact.id, iso(now))
        .all<{ id: string; email: string; role: string; expires_at: string; created_at: string }>()
    : { results: [] };
  const pendingInvites = invites.results.map((invite) => ({ ...invite, invite_url: options.freshInviteLinks?.get(invite.id) ?? null }));
  // What the governing organization allows, so the owner's dialog can say why
  // an option is off. Null for a person no organization manages.
  const sharingPolicy =
    canShare && policy
      ? { artifacts: policy.artifacts, audiences: policy.artifact_audiences, people_outside_org: policy.artifact_people_outside_org }
      : null;
  // Colleagues asking the owner for access: only people still in the
  // governing organization, newest first, at most LISTED_REQUESTS.
  const accessRequests =
    canShare && orgNow !== null
      ? (
          await db
            .prepare(
              `SELECT r.id, r.requester_person_id AS person_id,
                 coalesce(nullif(p.name, ''), p.verified_email, r.requester_person_id) AS display_name,
                 p.verified_email AS email, r.requested_role AS role, r.note, r.created_at
               FROM artifact_access_requests r LEFT JOIN persons p ON p.id = r.requester_person_id
               WHERE r.artifact_id = ?1 AND r.status = 'pending' AND EXISTS (
                 SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
                 WHERE m.person_id = r.requester_person_id AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL)
               ORDER BY r.created_at DESC LIMIT ?3`,
            )
            .bind(artifact.id, orgNow, LISTED_REQUESTS)
            .all<{ id: string; person_id: string; display_name: string; email: string | null; role: string; note: string; created_at: string }>()
        ).results
      : [];
  // The public URL goes only to those who may share it, opened per read so
  // D1 never holds the token in the clear. An envelope under the previous key
  // is stored again under the current one.
  let publicUrl: string | null = null;
  if (canShare && artifact.public_link_role && artifact.public_token_ciphertext) {
    const opened = await openPublicToken(env, artifact.id, artifact.public_token_ciphertext).catch(() => null);
    if (opened) {
      publicUrl = `${pagesOrigin(env)}/p/${opened.token}`;
      if (opened.resealed) {
        await db
          .prepare("UPDATE artifacts SET public_token_ciphertext = ?3 WHERE id = ?1 AND public_token_ciphertext = ?2")
          .bind(artifact.id, artifact.public_token_ciphertext, opened.resealed)
          .run();
      }
    }
  }
  const linkSuspended = artifact.public_link_role !== null && !linkCounts(policy);
  const live = counted.filter((grant) => !grant.suspended);
  const visibility =
    artifact.public_link_role && !linkSuspended
      ? "public"
      : ownerKind === "org" || live.some((grant) => grant.principal_kind === "organization")
        ? "organization"
        : ownerKind === "team" || live.length > 0 || invites.results.length > 0
          ? "shared"
          : "private";
  return {
    id: artifact.id,
    page_id: artifact.page_id,
    owner_id: artifact.owner_id,
    owner_kind: ownerKind,
    // The organization that governs it now, which moves with a managed owner.
    org_id: orgNow,
    title: artifact.published_title,
    summary: artifact.published_summary,
    visibility,
    grants: canShare ? counted : [],
    pending_invites: pendingInvites,
    access_requests: accessRequests,
    sharing_policy: sharingPolicy,
    inherited_role: inherited,
    public_link_role: artifact.public_link_role,
    public_link_suspended: linkSuspended,
    links: {
      web_url: `${pagesOrigin(env)}/a/${artifact.id}`,
      app_url: `bridge://a/${artifact.id}`,
      public_url: publicUrl,
      embed_url: publicUrl ? `${publicUrl}/embed` : null,
    },
    current_version: artifact.current_version,
    current_version_room_seq: artifact.current_version_room_seq,
    pinned_version: artifact.pinned_version,
    share_latest: artifact.share_latest === 1,
    allow_viewer_history: artifact.allow_viewer_history === 1,
    allow_viewer_shared_storage: artifact.allow_viewer_shared_storage === 1,
    grant_epoch: artifact.grant_epoch,
    takedown: artifact.takedown_at
      ? { at: artifact.takedown_at, by: artifact.takedown_by ?? "", reason: artifact.takedown_reason ?? "" }
      : null,
    last_published_at: artifact.last_published_at,
    created_at: artifact.created_at,
    updated_at: artifact.updated_at,
    viewer_role: role,
  };
}

function versionView(version: VersionRow, artifact: ArtifactRow): Record<string, unknown> {
  return {
    hash: version.hash,
    room_seq: version.room_seq,
    size_bytes: version.size_bytes,
    og_image_hash: version.og_image_hash,
    name: version.name,
    author_person_id: version.author_person_id,
    actor: version.actor,
    created_at: version.created_at,
    is_current: artifact.current_version === version.hash,
    is_pinned: artifact.pinned_version === version.hash,
  };
}

export async function reread(env: Env, ctx: Context, artifactId: string): Promise<ArtifactAccess> {
  return artifactAccess(env, ctx.caller.personId, artifactId, "viewer");
}

// ---------------------------------------------------------------- bookkeeping

/** D1 statements that release removed versions: image refs, bundle bytes, and delayed R2 cleanup. */
export function releaseStatements(db: D1Database, artifact: ArtifactRow, removed: RemovedVersion[], now: number): D1PreparedStatement[] {
  const at = iso(now);
  const statements: D1PreparedStatement[] = [];
  for (const version of removed) {
    for (const sha of version.images) {
      // Each row takes exactly one of the two: the last reference goes, any other drops by one.
      statements.push(
        db.prepare("DELETE FROM artifact_assets WHERE artifact_id = ? AND sha256 = ? AND ref_count = 1").bind(artifact.id, sha),
        db
          .prepare("UPDATE artifact_assets SET ref_count = ref_count - 1 WHERE artifact_id = ? AND sha256 = ?")
          .bind(artifact.id, sha),
      );
    }
    statements.push(
      db
        .prepare("UPDATE owner_usage SET bundle_bytes = max(0, bundle_bytes - ?2), updated_at = ?3 WHERE owner_id = ?1")
        .bind(artifact.owner_id, version.size_bytes, at),
      db
        .prepare(
          `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
           VALUES (?1, ?2, 'version', ?3, ?4, ?5) ON CONFLICT (r2_key) DO NOTHING`,
        )
        .bind(version.r2_key, artifact.owner_id, version.size_bytes, iso(now + ROOM_LIMITS.versionGraceMs), at),
    );
  }
  return statements;
}

// ---------------------------------------------------------------- handlers

/** POST /v1/pages/:page_id/artifact: the page's artifact, made on first call. Editors only. */
export async function ensureArtifactHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const db = primary(ctx.env);
  const page = await getCloudPage(db, pageId);
  if (!page) throw notFound();
  const existing = await db.prepare("SELECT id FROM artifacts WHERE page_id = ? AND deleted_at IS NULL").bind(pageId).first<{ id: string }>();
  if (existing) {
    const access = await artifactAccess(ctx.env, ctx.caller.personId, existing.id, "editor");
    requireAgentAllowed(ctx, access.policy);
    return json(200, { artifact: await artifactView(ctx.env, access) });
  }
  const owner = await ownerAccess(db, ctx.caller.personId, page.owner_id);
  if (!atLeast(inheritedRole(owner), "editor")) throw notFound();
  // A takedown outlives the artifact: deleting it and making a new one on the
  // same page would otherwise mint a fresh link past the operator.
  const takenDown = await db.prepare("SELECT 1 AS down FROM artifacts WHERE page_id = ? AND takedown_at IS NOT NULL LIMIT 1").bind(pageId).first();
  if (takenDown) throw new HttpError(403, "takedown_active");
  const policy = await artifactPolicy(db, await governingOrg(db, page.owner_id, page.org_id));
  requireArtifactsOn(policy);
  requireAgentAllowed(ctx, policy);
  const id = newArtifactId();
  const at = iso(ctx.now);
  const created = { id, org_id: page.org_id };
  // The unique live-per-page index settles a race: the loser's insert is skipped.
  // A new link shares the latest version: an edit reaches it without another
  // Publish. Pinning a version, or turning it off, freezes the link.
  // The quota gates the INSERT directly inside the same batch, so a parallel
  // burst never leaves more artifacts than the limit and no ghost row is written.
  const quota = await resolveOwnerQuota(db, page.owner_id);
  const results = await db.batch([
    ensureUsageRow(db, page.owner_id, at),
    db
      .prepare(
        `INSERT INTO artifacts (id, page_id, owner_id, org_id, created_by, created_at, updated_at, share_latest)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, 1
         WHERE (SELECT artifact_count FROM owner_usage WHERE owner_id = ?3) + 1 <= ?7
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, pageId, page.owner_id, page.org_id, ctx.caller.personId, at, quota.maxArtifacts),
    db
      .prepare(
        `UPDATE owner_usage SET artifact_count = artifact_count + 1, updated_at = ?2
         WHERE owner_id = ?1 AND EXISTS (SELECT 1 FROM artifacts WHERE id = ?3)`,
      )
      .bind(page.owner_id, at, id),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, 'artifact.create', 'artifact', ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM artifacts WHERE id = ?5)`,
      )
      .bind(newAuditId(), created.org_id, ctx.caller.personId, ctx.deviceId, id, JSON.stringify({ page_id: pageId }), at),
  ]);
  const inserted = (results[1]?.meta.changes ?? 0) > 0;
  const winner = inserted
    ? id
    : (await db.prepare("SELECT id FROM artifacts WHERE page_id = ? AND deleted_at IS NULL").bind(pageId).first<{ id: string }>())?.id;
  if (!winner) {
    const used = await currentUsage(db, page.owner_id);
    if (used.artifacts >= quota.maxArtifacts) {
      throw new QuotaExceededError("artifacts", quota.maxArtifacts, used.artifacts, quota.ownerKind);
    }
    throw notFound();
  }
  const access = await artifactAccess(ctx.env, ctx.caller.personId, winner, "editor");
  return json(winner === id ? 201 : 200, { artifact: await artifactView(ctx.env, access) });
}

/** GET /v1/pages/:id/artifact: the page's live artifact, for an install that did not publish it. 404 when none. */
export async function pageArtifactHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const existing = await primary(ctx.env)
    .prepare("SELECT id FROM artifacts WHERE page_id = ? AND deleted_at IS NULL")
    .bind(pageId)
    .first<{ id: string }>();
  if (!existing) throw notFound();
  const access = await artifactAccess(ctx.env, ctx.caller.personId, existing.id, "viewer");
  return json(200, { artifact: await artifactView(ctx.env, access) });
}

/** GET /v1/artifacts/:id */
export async function getArtifactHandler(ctx: Context): Promise<Response> {
  const access = await artifactAccess(ctx.env, ctx.caller.personId, parseArtifactId(ctx.params[0]), "viewer");
  return json(200, { artifact: await artifactView(ctx.env, access) });
}

/** POST /v1/artifacts/:id/unpublish: take the link down; versions stay for the owner. */
export async function unpublishArtifactHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const { artifact, policy } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "owner");
  requireAgentAllowed(ctx, policy);
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts SET current_version = NULL, pinned_version = NULL, share_latest = 0,
           public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifactId, at),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, 'artifact.unpublish', 'artifact', ?5, ?6, ?7 WHERE changes() > 0`,
      )
      .bind(newAuditId(), artifact.org_id, ctx.caller.personId, ctx.deviceId, artifact.id, JSON.stringify({ before: artifact.current_version }), at),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) throw notFound();
  await enqueuePurge(ctx.env, artifactPurgeTags(artifact));
  return json(200, { artifact: await artifactView(ctx.env, await reread(ctx.env, ctx, artifactId)) });
}

/** DELETE /v1/artifacts/:id: soft delete and release this artifact's recorded versions from its room. */
export async function deleteArtifactHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const { artifact, policy } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "owner");
  requireAgentAllowed(ctx, policy);
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const auditId = newAuditId();
  const [, deleted] = await db.batch([
    // Read in SQL inside the batch: an image set after the row was loaded is queued too.
    queueOgImage(db, artifactId, at),
    db
      .prepare(
        `UPDATE artifacts SET deleted_at = ?2, public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(artifactId, at),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, 'artifact.delete', 'artifact', ?5, ?6, ?7 WHERE changes() > 0`,
      )
      .bind(auditId, artifact.org_id, ctx.caller.personId, ctx.deviceId, artifact.id, JSON.stringify({ page_id: artifact.page_id }), at),
    db
      .prepare(
        `UPDATE owner_usage SET artifact_count = max(0, artifact_count - 1), updated_at = ?2
         WHERE owner_id = ?1 AND EXISTS (SELECT 1 FROM audit_events WHERE id = ?3)`,
      )
      .bind(artifact.owner_id, at, auditId),
  ]);
  if ((deleted?.meta.changes ?? 0) === 0) throw notFound();
  await enqueuePurge(ctx.env, artifactPurgeTags(artifact));
  await recheckLive(ctx.env, artifact.page_id, "artifact_deleted");
  const removed = await room(ctx.env, artifact.page_id).clearVersions(artifact.owner_id, artifactPrefix(artifactId));
  if (removed.length > 0) await db.batch(releaseStatements(db, artifact, removed, ctx.now));
  return json(200, { ok: true });
}

/** Control characters become spaces, so they never reach a title, summary or name. */
export function withoutControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : char;
  }
  return out.trim();
}

function headerText(request: Request, name: string, max: number): string | null {
  const raw = request.headers.get(name);
  if (raw === null) return null;
  let text: string;
  try {
    text = decodeURIComponent(raw);
  } catch {
    throw badRequest(`${name}: not percent-encoded UTF-8`);
  }
  text = withoutControls(text);
  if ([...text].length > max) throw badRequest(`${name}: too long`);
  return text;
}

/** The image hashes a bundle lists, checked for shape. */
function bundleImages(bytes: Uint8Array): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw badRequest("body: not a JSON bundle");
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { schema?: unknown }).schema !== 1) {
    throw badRequest("body.schema: expected 1");
  }
  const images = (parsed as { images?: unknown }).images;
  if (images === undefined) return [];
  if (!Array.isArray(images)) throw badRequest("body.images: expected a list");
  return images.map((image, index) => {
    const sha = (image as { sha256?: unknown } | null)?.sha256;
    if (typeof sha !== "string" || !HASH.test(sha)) throw badRequest(`body.images[${index}].sha256: invalid`);
    return sha;
  });
}

/** PUT /v1/artifacts/:id/versions/:hash: upload a bundle. Idempotent per hash. */
export async function putVersionHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const hash = ctx.params[1] ?? "";
  if (!HASH.test(hash)) throw notFound();
  const access = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "editor");
  // Counted only for someone who may publish here, so a stranger who knows
  // the id cannot use up the artifact's publish budget.
  await rateLimit(ctx.env.RL_PUBLISH, "RL_PUBLISH", `art:${artifactId}`);
  const { artifact } = access;
  if (artifact.takedown_at) throw new HttpError(403, "takedown_active");
  requireArtifactsOn(access.policy);
  requireAgentAllowed(ctx, access.policy);
  const rawRoomSeq = ctx.request.headers.get("x-bridge-room-seq") ?? "0";
  const roomSeq = /^\d+$/.test(rawRoomSeq) ? Number(rawRoomSeq) : Number.NaN;
  if (!Number.isSafeInteger(roomSeq) || roomSeq < 0) throw badRequest("x-bridge-room-seq: invalid");
  const agent = agentOf(ctx);
  const actor = agent !== null ? `agent:${agent}` : (ctx.request.headers.get("x-bridge-actor") ?? "person");
  if (!ACTOR.test(actor)) throw badRequest(agent !== null ? "x-bridge-agent: invalid" : "x-bridge-actor: invalid");
  const title = headerText(ctx.request, "x-bridge-title", VERSION_LIMITS.maxTitleChars) ?? "";
  const summary = headerText(ctx.request, "x-bridge-summary", VERSION_LIMITS.maxSummaryChars) ?? "";
  const name = headerText(ctx.request, "x-bridge-version-name", VERSION_LIMITS.maxNameChars) || null;
  const bytes = await readBody(ctx.request, VERSION_LIMITS.maxBundleBytes);
  if ((await sha256Hex(bytes)) !== hash) throw badRequest("body: does not hash to the version");
  const images = [...new Set(bundleImages(bytes))];
  const db = primary(ctx.env);
  for (let offset = 0; offset < images.length; offset += 90) {
    const slice = images.slice(offset, offset + 90);
    const placeholders = slice.map((_, i) => `?${i + 2}`).join(", ");
    const committed = await db
      .prepare(`SELECT count(*) AS n FROM owner_assets WHERE owner_id = ?1 AND status = 'committed' AND sha256 IN (${placeholders})`)
      .bind(artifact.owner_id, ...slice)
      .first<{ n: number }>();
    if ((committed?.n ?? 0) !== slice.length) throw new HttpError(409, "images_not_committed");
  }
  const prefix = artifactPrefix(artifactId);
  const key = versionKey(artifactId, hash);
  const pageRoom = room(ctx.env, artifact.page_id);
  // Idempotent fast path: an already-recorded version succeeds even at or over quota.
  const existing = await pageRoom.getVersion(artifact.owner_id, prefix, hash);
  if (existing) {
    return json(200, { created: false, version: versionView(existing, artifact) });
  }
  const at = iso(ctx.now);
  // Reserved before anything reaches R2; given back when a racing publish
  // already recorded it or when recording is confirmed not to have committed.
  await reserveOwnerBytes(db, artifact.owner_id, "bundle_bytes", bytes.byteLength, at);
  let putSucceeded = false;
  let recorded: { created: boolean; version: VersionRow } | null;
  try {
    await ctx.env.PAGES_BUCKET.put(key, bytes, {
      sha256: hash,
      httpMetadata: { contentType: "application/json" },
      customMetadata: { title, summary },
    });
    putSucceeded = true;
    recorded = await pageRoom.recordVersion(artifact.owner_id, prefix, {
      hash,
      roomSeq,
      r2Key: key,
      sizeBytes: bytes.byteLength,
      name,
      authorPersonId: ctx.caller.personId,
      actor,
      createdAt: at,
      images,
    });
  } catch (error) {
    let committedInRoom = false;
    if (putSucceeded) {
      try {
        committedInRoom = (await pageRoom.getVersion(artifact.owner_id, prefix, hash)) !== null;
      } catch {
        // Unknown room state: keep reservation rather than risk double-decrement on later delete.
        committedInRoom = true;
      }
    }
    if (!committedInRoom) {
      try {
        await releaseOwnerBytes(db, artifact.owner_id, "bundle_bytes", bytes.byteLength, at);
      } catch {
        // Keep the original error.
      }
      if (putSucceeded) {
        try {
          await db
            .prepare(
              `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
               VALUES (?1, ?2, 'version', ?3, ?4, ?5) ON CONFLICT (r2_key) DO NOTHING`,
            )
            .bind(key, artifact.owner_id, bytes.byteLength, iso(ctx.now + ROOM_LIMITS.versionGraceMs), at)
            .run();
        } catch {
          // Best-effort cleanup queue; keep the original error.
        }
      }
    }
    throw error;
  }
  if (!recorded) {
    await releaseOwnerBytes(db, artifact.owner_id, "bundle_bytes", bytes.byteLength, at);
    await db
      .prepare(
        `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
         VALUES (?1, ?2, 'version', ?3, ?4, ?5) ON CONFLICT (r2_key) DO NOTHING`,
      )
      .bind(key, artifact.owner_id, bytes.byteLength, iso(ctx.now + ROOM_LIMITS.versionGraceMs), at)
      .run();
    throw notFound();
  }
  if (!recorded.created) await releaseOwnerBytes(db, artifact.owner_id, "bundle_bytes", bytes.byteLength, at);
  if (recorded.created) {
    await db.batch([
      db.prepare("DELETE FROM r2_gc_queue WHERE r2_key = ?1").bind(key),
      ...images.map((sha) =>
        db
          .prepare(
            `INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?1, ?2, ?3, 1)
             ON CONFLICT (artifact_id, sha256) DO UPDATE SET ref_count = ref_count + 1`,
          )
          .bind(artifactId, sha, artifact.owner_id),
      ),
    ]);
  }
  if (recorded.created) recordEvent(ctx.env, "bundle_publish", { owner: artifact.owner_id, org: artifact.org_id, status: 201, bytesIn: bytes.byteLength });
  return json(recorded.created ? 201 : 200, { created: recorded.created, version: versionView(recorded.version, artifact) });
}

/** GET /v1/artifacts/:id/versions */
export async function listVersionsHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const query = strictQuery(ctx.url, ["cursor", "limit"]);
  const limit = Math.max(1, Math.min(queryInt(query.get("limit"), 50, "limit"), VERSION_LIMITS.maxListLimit));
  const cursor = query.get("cursor") ?? null;
  if (cursor !== null && !/^[0-9TZ:.-]{24}\|[0-9a-f]{64}$/.test(cursor)) throw badRequest("cursor: invalid");
  const { artifact, role } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "viewer");
  const prefix = artifactPrefix(artifactId);
  const history = atLeast(role, "editor") || artifact.allow_viewer_history === 1;
  if (!history) {
    if (cursor !== null || !artifact.current_version) return json(200, { versions: [], next_cursor: null });
    const current = await room(ctx.env, artifact.page_id).getVersion(artifact.owner_id, prefix, artifact.current_version);
    return json(200, { versions: current ? [versionView(current, artifact)] : [], next_cursor: null });
  }
  const listed = await room(ctx.env, artifact.page_id).listVersions(artifact.owner_id, prefix, limit, cursor);
  return json(200, { versions: listed.versions.map((version) => versionView(version, artifact)), next_cursor: listed.next });
}

/** GET /v1/artifacts/:id/versions/:hash: a bundle's bytes, for restore and duplicate. */
export async function getVersionHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const hash = ctx.params[1] ?? "";
  if (!HASH.test(hash)) throw notFound();
  const { artifact, role } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "viewer");
  const history = atLeast(role, "editor") || artifact.allow_viewer_history === 1;
  if (!history && hash !== artifact.current_version) throw notFound();
  const version = await room(ctx.env, artifact.page_id).getVersion(artifact.owner_id, artifactPrefix(artifactId), hash);
  if (!version) throw notFound();
  const object = await ctx.env.PAGES_BUCKET.get(version.r2_key);
  if (!object) throw notFound();
  return new Response(object.body, {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "private, no-store", etag: `"${hash}"` },
  });
}

/** PATCH /v1/artifacts/:id/versions/:hash: name or unname a version. */
export async function nameVersionHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const hash = ctx.params[1] ?? "";
  if (!HASH.test(hash)) throw notFound();
  const body = strictObject(await readJson(ctx.request), ["name"], "body");
  let name: string | null = null;
  if (body.name !== null) {
    if (typeof body.name !== "string") throw badRequest("body.name: expected a string or null");
    name = withoutControls(body.name) || null;
    if (name !== null && [...name].length > VERSION_LIMITS.maxNameChars) throw badRequest("body.name: too long");
  }
  const { artifact, policy } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "editor");
  requireAgentAllowed(ctx, policy);
  const version = await room(ctx.env, artifact.page_id).nameVersion(artifact.owner_id, artifactPrefix(artifactId), hash, name);
  if (!version) throw notFound();
  return json(200, { version: versionView(version, artifact) });
}

/** DELETE /v1/artifacts/:id/versions/:hash: remove a historical version, for one that leaked something. */
export async function deleteVersionHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const hash = ctx.params[1] ?? "";
  if (!HASH.test(hash)) throw notFound();
  const { artifact, policy } = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "owner");
  requireAgentAllowed(ctx, policy);
  if (hash === artifact.current_version || hash === artifact.pinned_version) throw new HttpError(409, "version_in_use");
  const pageRoom = room(ctx.env, artifact.page_id);
  const removed = await pageRoom.deleteVersion(artifact.owner_id, artifactPrefix(artifactId), hash);
  if (!removed) throw notFound();
  const db = primary(ctx.env);
  // Viewer tickets minted before the delete stop working (A4); the epoch bump also invalidates racing publishes.
  const bumped = await db
    .prepare(
      `UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?2
       WHERE id = ?1 AND deleted_at IS NULL AND current_version IS NOT ?3 AND pinned_version IS NOT ?3`,
    )
    .bind(artifactId, iso(ctx.now), hash)
    .run();
  if ((bumped.meta.changes ?? 0) === 0) {
    const live = await getArtifact(db, artifactId);
    if (live) {
      await pageRoom.restoreVersion(artifact.owner_id, removed.version, removed.images);
      throw new HttpError(409, "version_in_use");
    }
    await db.batch(releaseStatements(db, artifact, [removed], ctx.now));
    throw notFound();
  }
  await db.batch([
    ...releaseStatements(db, artifact, [removed], ctx.now),
    auditArtifact(db, artifact, "artifact.version_delete", ctx, { hash }),
  ]);
  // Viewers' cached access markers carry `a:<artifact_id>`; purging it makes
  // the epoch bump above reach open tickets at once rather than within 30 s.
  await enqueuePurge(ctx.env, [`a:${artifactId}`]);
  return json(200, { ok: true });
}

type CurrentMode = "auto" | "manual" | "pin" | "unpin";

/**
 * POST /v1/artifacts/:id/current: point the link at a version.
 *
 * - `auto` (share latest) moves forward only: `base_room_seq` must be newer
 *   than the current version's, at most once a minute, and never while pinned.
 *   An older one answers `skipped_stale` and changes nothing.
 * - `manual`, `pin` and `unpin` are compare-and-set on
 *   `expected_current_version`; a concurrent publish answers 409.
 */
export async function setCurrentHandler(ctx: Context): Promise<Response> {
  const artifactId = parseArtifactId(ctx.params[0]);
  const body = strictObject(
    await readJson(ctx.request),
    ["hash", "mode", "base_room_seq", "expected_current_version", "restore"],
    "body",
  );
  const mode = body.mode as CurrentMode;
  if (!["auto", "manual", "pin", "unpin"].includes(String(mode))) throw badRequest("body.mode: invalid");
  const hash = body.hash;
  if (mode === "unpin") {
    if (hash !== undefined && hash !== null) throw badRequest("body.hash: unexpected for unpin");
  } else if (typeof hash !== "string" || !HASH.test(hash)) {
    throw badRequest("body.hash: invalid");
  }
  const expected = body.expected_current_version ?? null;
  if (expected !== null && (typeof expected !== "string" || !HASH.test(expected))) {
    throw badRequest("body.expected_current_version: invalid");
  }
  if (body.restore !== undefined && typeof body.restore !== "boolean") {
    throw badRequest("body.restore: expected a boolean");
  }
  const restore = body.restore === true;
  const access = await artifactAccess(ctx.env, ctx.caller.personId, artifactId, "editor");
  const { artifact } = access;
  if (artifact.takedown_at) throw new HttpError(403, "takedown_active");
  const db = primary(ctx.env);
  if (mode !== "unpin") requireArtifactsOn(access.policy);
  requireAgentAllowed(ctx, access.policy);
  const at = iso(ctx.now);
  const prefix = artifactPrefix(artifactId);

  if (mode === "unpin") {
    const result = await db
      .prepare(
        `UPDATE artifacts SET pinned_version = NULL, updated_at = ?2
         WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL AND grant_epoch = ?4 AND current_version IS ?3`,
      )
      .bind(artifactId, at, expected, artifact.grant_epoch)
      .run();
    if (result.meta.changes === 0) throw new HttpError(409, "version_conflict");
    return json(200, { status: "unpinned", artifact: await artifactView(ctx.env, await reread(ctx.env, ctx, artifactId)) });
  }

  const target = hash as string;
  const version = await room(ctx.env, artifact.page_id).getVersion(artifact.owner_id, prefix, target);
  if (!version) throw notFound();
  if (mode === "auto") {
    const base = body.base_room_seq;
    if (typeof base !== "number" || !Number.isSafeInteger(base) || base < 0) throw badRequest("body.base_room_seq: invalid");
    if (artifact.share_latest !== 1 || artifact.pinned_version !== null || base <= artifact.current_version_room_seq) {
      return json(200, { status: "skipped_stale", artifact: await artifactView(ctx.env, access) });
    }
    if (target === artifact.current_version) {
      return json(200, { status: "unchanged", artifact: await artifactView(ctx.env, access) });
    }
  } else if (mode === "manual" && target === artifact.current_version && expected === artifact.current_version && artifact.pinned_version === null) {
    return json(200, { status: "unchanged", artifact: await artifactView(ctx.env, access) });
  }
  const object = await ctx.env.PAGES_BUCKET.head(version.r2_key);
  if (!object) throw notFound();
  const title = object.customMetadata?.title ?? artifact.published_title;
  const summary = object.customMetadata?.summary ?? artifact.published_summary;

  let statement: D1PreparedStatement;
  if (mode === "auto") {
    const base = body.base_room_seq as number;
    const since = iso(ctx.now - VERSION_LIMITS.autoPublishIntervalMs);
    statement = db
      .prepare(
        `UPDATE artifacts SET current_version = ?2, current_version_room_seq = ?3, ${RETIRE_OG_SQL}, published_title = ?4,
           published_summary = ?5, last_published_at = ?6, updated_at = ?6
         WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL AND grant_epoch = ?8
           AND share_latest = 1 AND pinned_version IS NULL AND current_version_room_seq < ?3
           AND (last_published_at IS NULL OR last_published_at <= ?7)`,
      )
      .bind(artifactId, target, base, title, summary, at, since, artifact.grant_epoch);
  } else {
    statement = db
      .prepare(
        `UPDATE artifacts SET current_version = ?2, current_version_room_seq = ?3, ${RETIRE_OG_SQL}, published_title = ?4,
           published_summary = ?5, last_published_at = ?6, updated_at = ?6, pinned_version = ?8
         WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL AND grant_epoch = ?9 AND current_version IS ?7`,
      )
      .bind(artifactId, target, version.room_seq, title, summary, at, expected, mode === "pin" ? target : null, artifact.grant_epoch);
  }
  const action: AuditAction = restore ? "artifact.version_restore" : "artifact.publish";
  // A new title or summary retires the preview image drawn from the old ones:
  // the link shows the default card until the owner's Bridge draws the new one.
  const [, result] = await db.batch([
    queueOgImage(db, artifactId, at, { ifRetitled: { title, summary } }),
    statement,
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'artifact', ?6, ?7, ?8 WHERE changes() > 0`,
      )
      .bind(
        newAuditId(),
        artifact.org_id,
        ctx.caller.personId,
        ctx.deviceId,
        action,
        artifactId,
        JSON.stringify({ before: artifact.current_version, after: target, mode }),
        at,
      ),
    unqueueLiveOgImage(db, artifactId),
  ]);
  if ((result?.meta.changes ?? 0) === 0) {
    if (mode === "auto") {
      return json(200, { status: "skipped_stale", artifact: await artifactView(ctx.env, await reread(ctx.env, ctx, artifactId)) });
    }
    throw new HttpError(409, "version_conflict");
  }
  const fresh = await reread(ctx.env, ctx, artifactId);
  // Retention: keep the newest unnamed versions plus current, pinned and named ones.
  const keep = [fresh.artifact.current_version, fresh.artifact.pinned_version].filter((h): h is string => h !== null);
  const removed = await room(ctx.env, artifact.page_id).pruneVersions(artifact.owner_id, prefix, keep, ROOM_LIMITS.keepUnnamedVersions);
  if (removed.length > 0) await db.batch(releaseStatements(db, fresh.artifact, removed, ctx.now));
  return json(200, {
    status: "published",
    artifact: await artifactView(ctx.env, fresh),
    version: versionView(version, fresh.artifact),
  });
}
