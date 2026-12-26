import { ownerAccess, parsePolicy, type OwnerAccess } from "./directory";
import type { Env } from "./env";
import { HttpError, notFound } from "./http";
import { policyRefusal, publicPolicy, type ArtifactAudience, type PublicPolicy } from "./policy";

/**
 * Who may do what with a synced page or its artifact. Design in
 * `docs/artifacts.md` (D5): the union of the role the page's space gives and
 * the artifact's direct grants, highest role winning. Every answer that
 * decides access reads the primary (`first-primary`), so a lagging replica
 * can never answer a revoked grant.
 */

export type PageRole = "viewer" | "commenter" | "editor" | "owner";
const RANK: Record<PageRole, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

export function atLeast(role: PageRole | null, needed: PageRole): boolean {
  return role !== null && RANK[role] >= RANK[needed];
}

export function highest(a: PageRole | null, b: PageRole | null): PageRole | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/** The D1 handle every access decision uses: the primary, never a replica. */
export function primary(env: Pick<Env, "DB">): D1Database {
  const db = env.DB as D1Database & { withSession?: (constraint: string) => unknown };
  return (db.withSession ? db.withSession("first-primary") : db) as D1Database;
}

/**
 * The role an owner's space gives the person. Unlike `ownerAccess().canWrite`
 * (for `OwnerStore` records), a plain team member edits the team's pages.
 */
export function inheritedRole(access: OwnerAccess | null): PageRole | null {
  if (!access) return null;
  const orgAdmin = access.orgRole === "org_owner" || access.orgRole === "org_admin";
  switch (access.owner.kind) {
    case "person":
      return access.role !== null ? "owner" : null;
    case "team":
      if (access.role === "team_admin" || orgAdmin) return "owner";
      return access.role !== null ? "editor" : null;
    case "org":
      if (orgAdmin) return "owner";
      return access.role !== null ? "viewer" : null;
  }
}

/**
 * Whether a grant still counts under the policy of the organization that
 * governs its artifact. Narrowing a policy revokes nothing in D1: it is
 * enforced here, on every read, so it takes effect at once for any number of
 * artifacts, and allowing the audience again restores the grants (#1459:
 * "cleanly reversible"). An ungoverned artifact's grants always count.
 */
export function grantCounts(
  policy: Pick<PublicPolicy, "artifacts" | "artifact_audiences" | "artifact_people_outside_org"> | null,
  kind: string,
  memberOfGoverningOrg: boolean,
): boolean {
  if (policy === null) return true;
  if (policy.artifacts === "off") return false;
  const audience: ArtifactAudience = kind === "person" ? "people" : kind === "team" ? "team" : "organization";
  if (!policy.artifact_audiences.includes(audience)) return false;
  return kind !== "person" || memberOfGoverningOrg || policy.artifact_people_outside_org;
}

/** Whether a public link resolves under the governing organization's policy now (A4 reads this too). */
export function linkCounts(policy: Pick<PublicPolicy, "artifacts" | "artifact_audiences"> | null): boolean {
  return policy === null || (policy.artifacts === "on" && policy.artifact_audiences.includes("public_link"));
}

/**
 * The highest direct grant on a live artifact the person holds, directly or
 * through a team or organization, counting only grants the governing
 * organization's policy still allows. One query. Grants on a taken-down
 * artifact do not count; `includeTakenDown` counts them only so a caller can
 * name the takedown to a grantee (the web gate), never to grant access.
 */
export async function grantRole(db: D1Database, artifactId: string, personId: string, { includeTakenDown = false } = {}): Promise<PageRole | null> {
  const rows = await db
    .prepare(
      `SELECT g.principal_kind, g.role, org.policy AS policy, coalesce(ow.org_id, a.org_id) AS governing_org,
         EXISTS (SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = ?2 AND o.kind = 'org' AND o.org_id = coalesce(ow.org_id, a.org_id) AND o.deleted_at IS NULL) AS member
       FROM artifact_grants g JOIN artifacts a ON a.id = g.artifact_id
       LEFT JOIN owners ow ON ow.id = a.owner_id
       LEFT JOIN organizations org ON org.id = coalesce(ow.org_id, a.org_id)
       WHERE a.id = ?1 AND a.deleted_at IS NULL AND (?3 = 1 OR a.takedown_at IS NULL) AND (
         (g.principal_kind = 'person' AND g.principal_id = ?2)
         OR (g.principal_kind = 'team' AND EXISTS (
           SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.owner_id = g.principal_id AND m.person_id = ?2 AND o.kind = 'team' AND o.deleted_at IS NULL))
         OR (g.principal_kind = 'organization' AND EXISTS (
           SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE o.kind = 'org' AND o.org_id = g.principal_id AND m.person_id = ?2 AND o.deleted_at IS NULL))
       )`,
    )
    .bind(artifactId, personId, includeTakenDown ? 1 : 0)
    .all<{ principal_kind: string; role: PageRole; policy: string | null; governing_org: string | null; member: number }>();
  let best: PageRole | null = null;
  for (const row of rows.results) {
    const policy = row.governing_org === null ? null : publicPolicy(parsePolicy(row.policy));
    if (grantCounts(policy, row.principal_kind, row.member === 1)) best = highest(best, row.role);
  }
  return best;
}

export interface CloudPage {
  page_id: string;
  owner_id: string;
  org_id: string | null;
  created_by: string;
  created_at: string;
}

export async function getCloudPage(db: D1Database, pageId: string): Promise<CloudPage | null> {
  return db
    .prepare("SELECT page_id, owner_id, org_id, created_by, created_at FROM cloud_pages WHERE page_id = ? AND deleted_at IS NULL")
    .bind(pageId)
    .first<CloudPage>();
}

export interface PageAccess {
  page: CloudPage;
  owner: OwnerAccess | null;
  role: PageRole;
  artifactId: string | null;
}

/** The live artifact on a page, if there is one. */
export async function artifactIdForPage(db: D1Database, pageId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT id FROM artifacts WHERE page_id = ? AND deleted_at IS NULL")
    .bind(pageId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * The caller's access to a registered page, or a 404 that never says whether
 * the page exists. `needed` is the lowest role that may go on.
 */
export async function pageAccess(env: Env, personId: string, pageId: string, needed: PageRole): Promise<PageAccess> {
  const db = primary(env);
  const page = await getCloudPage(db, pageId);
  if (!page) throw notFound();
  const owner = await ownerAccess(db, personId, page.owner_id);
  const artifactId = await artifactIdForPage(db, pageId);
  const granted = artifactId ? await grantRole(db, artifactId, personId) : null;
  const role = highest(inheritedRole(owner), granted);
  if (role === null || !atLeast(role, needed)) throw notFound();
  return { page, owner, role, artifactId };
}

/** Refuse notes sync where the owner's organization keeps notes out (`collections_allowed`, `personal_sync`). */
export function notesPolicyCheck(owner: OwnerAccess | null): void {
  if (!owner) return;
  const refusal = policyRefusal(owner.policy, owner.owner.kind, "notes");
  if (refusal) throw new HttpError(403, refusal);
}

/** Like `notesPolicyCheck`, but still loads the owning organization's policy for external direct grantees. */
export async function enforceNotesPolicy(db: D1Database, access: Pick<PageAccess, "page" | "owner">): Promise<void> {
  if (access.owner) {
    notesPolicyCheck(access.owner);
    return;
  }
  if (!access.page.org_id) return;
  const row = await db
    .prepare(
      `SELECT o.kind, org.policy FROM owners o
       LEFT JOIN organizations org ON org.id = o.org_id
       WHERE o.id = ?1`,
    )
    .bind(access.page.owner_id)
    .first<{ kind: "person" | "team" | "org"; policy: string | null }>();
  if (!row) return;
  const refusal = policyRefusal(publicPolicy(parsePolicy(row.policy)), row.kind, "notes");
  if (refusal) throw new HttpError(403, refusal);
}

/**
 * Register `pageId` to `ownerId` on its first push, or confirm it already
 * belongs there. The insert never overwrites, and the row is read back, so two
 * racing first pushes for different owners leave exactly one winner and the
 * loser gets a 404.
 */
export async function registerPage(
  env: Env,
  personId: string,
  pageId: string,
  ownerId: string,
  now: string,
): Promise<{ page: CloudPage; owner: OwnerAccess }> {
  const db = primary(env);
  const owner = await ownerAccess(db, personId, ownerId);
  if (!owner || !atLeast(inheritedRole(owner), "editor")) throw notFound();
  notesPolicyCheck(owner);
  await db
    .prepare(
      `INSERT INTO cloud_pages (page_id, owner_id, org_id, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (page_id) DO NOTHING`,
    )
    .bind(pageId, ownerId, owner.owner.org_id, personId, now)
    .run();
  const page = await getCloudPage(db, pageId);
  if (!page || page.owner_id !== ownerId) throw notFound();
  return { page, owner };
}
