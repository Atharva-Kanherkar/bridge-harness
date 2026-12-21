import { ABORT } from "./artifact-share";
import { enqueuePurge, purgePeople } from "./artifact-tokens";
import { artifactPurgeTags, room, type ArtifactRow } from "./artifacts";
import { assetKey } from "./assets-presign";
import { iso } from "./bytes";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { runBatched, softDeleteArtifact } from "./org-artifacts";
import { primary } from "./page-access";
import { recheckLive } from "./pages";

/**
 * A11 part 4: shared pages when someone leaves an organization. Runs after
 * the directory batch in `webhooks.ts`, and again from the event's marker on
 * a repeated delivery, so every step only does what is still left:
 *
 * - everyone: their person grants and open invites on the organization's
 *   pages go, and their open tickets are rechecked;
 * - a guest: their own pages stay; only grants to this organization or its
 *   teams go;
 * - a managed employee: their own pages shared with a team or the
 *   organization move to that team (exactly one) or to the organization's
 *   owner, images first; the rest are soft-deleted.
 *
 * It runs before their owner is wiped, so a failure leaves everything to
 * retry.
 */

export interface OffboardTarget {
  orgId: string;
  personId: string;
  managed: boolean;
  /** The person's own owners inside the organization (managed only). */
  ownerIds: string[];
}

/** For the event's marker, so a repeated delivery can finish the work. */
export function offboardDetail(target: OffboardTarget): Record<string, unknown> {
  return { org_id: target.orgId, person_id: target.personId, managed: target.managed, owner_ids: target.ownerIds };
}

export function parseOffboard(value: unknown): OffboardTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.org_id !== "string" || typeof raw.person_id !== "string" || typeof raw.managed !== "boolean") return null;
  const ownerIds = Array.isArray(raw.owner_ids) ? raw.owner_ids.filter((id): id is string => typeof id === "string") : [];
  return { orgId: raw.org_id, personId: raw.person_id, managed: raw.managed, ownerIds };
}

/** Pages governed by the organization: their owner's organization, else the artifact's. */
const GOVERNED = "coalesce((SELECT ow.org_id FROM owners ow WHERE ow.id = a.owner_id), a.org_id)";

type Touched = Pick<ArtifactRow, "id" | "page_id" | "public_token_hash">;

export async function offboardArtifacts(env: Env, target: OffboardTarget, now: number): Promise<void> {
  const touched = new Map<string, Touched>();
  for (const row of await removeAccess(env, target, now)) touched.set(row.id, row);
  if (target.managed) {
    await transferOrDelete(env, target, now);
  } else {
    for (const row of await removeGuestShares(env, target, now)) touched.set(row.id, row);
  }
  await settleTransfers(env, target);
  for (const artifact of touched.values()) {
    await enqueuePurge(env, artifactPurgeTags(artifact));
    await recheckLive(env, artifact.page_id, "access_ended");
  }
  await purgePeople(env, [target.personId]);
}

/** Their person grants and the invites they sent, on the organization's pages. */
async function removeAccess(env: Env, target: OffboardTarget, now: number): Promise<Touched[]> {
  const db = primary(env);
  const at = iso(now);
  const { results: granted } = await db
    .prepare(
      `SELECT a.id, a.page_id, a.public_token_hash FROM artifact_grants g JOIN artifacts a ON a.id = g.artifact_id
       WHERE g.principal_kind = 'person' AND g.principal_id = ?1 AND ${GOVERNED} = ?2`,
    )
    .bind(target.personId, target.orgId)
    .all<Touched>();
  const { results: invites } = await db
    .prepare(
      `SELECT i.id, i.artifact_id FROM artifact_email_invites i JOIN artifacts a ON a.id = i.artifact_id
       WHERE i.invited_by = ?1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND ${GOVERNED} = ?2`,
    )
    .bind(target.personId, target.orgId)
    .all<{ id: string; artifact_id: string }>();
  const statements: D1PreparedStatement[] = [];
  for (const artifact of granted) {
    statements.push(
      db
        .prepare(
          `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           SELECT ?1, ?2, NULL, NULL, 'artifact.unshare', 'artifact', ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM artifact_grants WHERE artifact_id = ?3 AND principal_kind = 'person' AND principal_id = ?6)`,
        )
        .bind(newAuditId(), target.orgId, artifact.id, JSON.stringify({ principal_kind: "person", principal_id: target.personId, source: "offboard" }), at, target.personId),
      db
        .prepare(
          `UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?2
           WHERE id = ?1 AND EXISTS (SELECT 1 FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = 'person' AND principal_id = ?3)`,
        )
        .bind(artifact.id, at, target.personId),
      db.prepare("DELETE FROM artifact_grants WHERE artifact_id = ?1 AND principal_kind = 'person' AND principal_id = ?2").bind(artifact.id, target.personId),
    );
  }
  for (const invite of invites) {
    statements.push(
      db
        .prepare(
          `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           SELECT ?1, ?2, NULL, NULL, 'artifact.invite_revoke', 'artifact', ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM artifact_email_invites WHERE id = ?6 AND revoked_at IS NULL AND accepted_at IS NULL)`,
        )
        .bind(newAuditId(), target.orgId, invite.artifact_id, JSON.stringify({ invite_id: invite.id, source: "offboard" }), at, invite.id),
      db
        .prepare("UPDATE artifact_email_invites SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL AND accepted_at IS NULL")
        .bind(invite.id, at),
    );
  }
  await runBatched(db, statements);
  return granted;
}

/**
 * A guest keeps their own pages. Only what they shared with this
 * organization or its teams goes.
 */
async function removeGuestShares(env: Env, target: OffboardTarget, now: number): Promise<Touched[]> {
  const db = primary(env);
  const at = iso(now);
  const { results } = await db
    .prepare(
      `SELECT DISTINCT a.id, a.page_id, a.public_token_hash
       FROM artifacts a
       JOIN owners own ON own.id = a.owner_id AND own.kind = 'person' AND own.org_id IS NOT ?2
       JOIN memberships m ON m.owner_id = own.id AND m.person_id = ?1
       JOIN artifact_grants g ON g.artifact_id = a.id
       LEFT JOIN owners t ON g.principal_kind = 'team' AND t.id = g.principal_id
       WHERE a.deleted_at IS NULL
         AND ((g.principal_kind = 'organization' AND g.principal_id = ?2) OR (g.principal_kind = 'team' AND t.org_id = ?2))`,
    )
    .bind(target.personId, target.orgId)
    .all<Touched>();
  const statements: D1PreparedStatement[] = [];
  const orgShares = `artifact_id = ?1 AND ((principal_kind = 'organization' AND principal_id = ?2)
    OR (principal_kind = 'team' AND principal_id IN (SELECT id FROM owners WHERE kind = 'team' AND org_id = ?2)))`;
  for (const artifact of results) {
    statements.push(
      db
        .prepare(
          `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           SELECT ?3, ?2, NULL, NULL, 'artifact.unshare', 'artifact', ?1, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM artifact_grants WHERE ${orgShares})`,
        )
        .bind(artifact.id, target.orgId, newAuditId(), JSON.stringify({ principal_kind: "organization", principal_id: target.orgId, source: "offboard" }), at),
      db
        .prepare(`UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?3 WHERE id = ?1 AND EXISTS (SELECT 1 FROM artifact_grants WHERE ${orgShares})`)
        .bind(artifact.id, target.orgId, at),
      db.prepare(`DELETE FROM artifact_grants WHERE ${orgShares}`).bind(artifact.id, target.orgId),
    );
  }
  await runBatched(db, statements);
  return results;
}

/** Where a managed employee's page goes: a team shared with alone, else the organization's owner, else nowhere. */
async function destination(db: D1Database, artifactId: string, orgId: string, orgOwnerId: string): Promise<string | null> {
  const { results } = await db
    .prepare(
      `SELECT g.principal_kind, g.principal_id FROM artifact_grants g
       LEFT JOIN owners t ON g.principal_kind = 'team' AND t.id = g.principal_id
       WHERE g.artifact_id = ?1 AND (
         (g.principal_kind = 'organization' AND g.principal_id = ?2)
         OR (g.principal_kind = 'team' AND t.kind = 'team' AND t.org_id = ?2 AND t.deleted_at IS NULL))`,
    )
    .bind(artifactId, orgId)
    .all<{ principal_kind: string; principal_id: string }>();
  if (results.length === 0) return null;
  const teams = results.filter((row) => row.principal_kind === "team");
  if (teams.length === 1 && results.length === 1) return teams[0]?.principal_id ?? orgOwnerId;
  return orgOwnerId;
}

async function transferOrDelete(env: Env, target: OffboardTarget, now: number): Promise<void> {
  if (target.ownerIds.length === 0) return;
  const db = primary(env);
  const orgOwner = await db
    .prepare("SELECT id FROM owners WHERE kind = 'org' AND org_id = ?1 AND deleted_at IS NULL")
    .bind(target.orgId)
    .first<{ id: string }>();
  if (!orgOwner) throw new Error("org_owner_missing");
  const { results } = await db
    .prepare("SELECT * FROM artifacts WHERE owner_id IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL ORDER BY id")
    .bind(JSON.stringify(target.ownerIds))
    .all<ArtifactRow>();
  for (const artifact of results) {
    const to = await destination(db, artifact.id, target.orgId, orgOwner.id);
    if (to === null) {
      await softDeleteArtifact(
        env,
        { ...artifact, org_id: target.orgId },
        { action: "artifact.delete", actorPersonId: null, deviceId: null, detail: { source: "offboard", person_id: target.personId } },
        now,
      );
    } else {
      await transfer(env, target, artifact, to, now);
    }
  }
}

/**
 * Move one page: copy the images it uses to the new owner, then in one batch
 * repoint the artifact, the page and its image rows, move its usage, and
 * write `artifact.transfer`. The room follows in `settleTransfers`.
 */
async function transfer(env: Env, target: OffboardTarget, artifact: ArtifactRow, to: string, now: number): Promise<void> {
  const db = primary(env);
  const from = artifact.owner_id;
  const pageRoom = room(env, artifact.page_id);
  const usage = (await pageRoom.ownerUsage(from)) ?? { snapshot_bytes: 0, bundle_bytes: 0 };
  const refs = (await pageRoom.imageRefs(from)) ?? [];
  const { results: images } = await db
    .prepare(
      `SELECT oa.sha256, oa.mime, oa.size_bytes, oa.uploaded_by FROM owner_assets oa
       WHERE oa.owner_id = ?1 AND oa.status = 'committed'
         AND NOT EXISTS (SELECT 1 FROM owner_assets t WHERE t.owner_id = ?2 AND t.sha256 = oa.sha256)
         AND (oa.sha256 IN (SELECT sha256 FROM artifact_assets WHERE artifact_id = ?3)
           OR substr(oa.sha256, 1, 16) IN (SELECT value FROM json_each(?4)))`,
    )
    .bind(from, to, artifact.id, JSON.stringify(refs))
    .all<{ sha256: string; mime: string; size_bytes: number; uploaded_by: string }>();
  const copied: typeof images = [];
  for (const image of images) {
    const object = await env.PAGES_BUCKET.get(assetKey(from, image.sha256));
    if (!object) continue;
    await env.PAGES_BUCKET.put(assetKey(to, image.sha256), await object.arrayBuffer(), { httpMetadata: object.httpMetadata });
    copied.push(image);
  }
  const at = iso(now);
  const assetBytes = copied.reduce((sum, image) => sum + image.size_bytes, 0);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM artifacts WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL) THEN 1 ELSE ${ABORT} END`)
      .bind(artifact.id, from),
    ...copied.map((image) =>
      db
        .prepare(
          `INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at)
           VALUES (?1, ?2, ?3, ?4, 'committed', ?5, NULL, ?6) ON CONFLICT (owner_id, sha256) DO NOTHING`,
        )
        .bind(to, image.sha256, image.mime, image.size_bytes, image.uploaded_by, at),
    ),
    db.prepare("UPDATE artifact_assets SET owner_id = ?2 WHERE artifact_id = ?1").bind(artifact.id, to),
    db.prepare("UPDATE artifacts SET owner_id = ?2, grant_epoch = grant_epoch + 1, updated_at = ?3 WHERE id = ?1").bind(artifact.id, to, at),
    db.prepare("UPDATE cloud_pages SET owner_id = ?2 WHERE page_id = ?1 AND owner_id = ?3").bind(artifact.page_id, to, from),
    db
      .prepare(
        `UPDATE owner_usage SET artifact_count = max(0, artifact_count - 1), bundle_bytes = max(0, bundle_bytes - ?2),
           snapshot_bytes = max(0, snapshot_bytes - ?3), updated_at = ?4 WHERE owner_id = ?1`,
      )
      .bind(from, usage.bundle_bytes, usage.snapshot_bytes, at),
    db
      .prepare(
        `INSERT INTO owner_usage (owner_id, artifact_count, asset_bytes, bundle_bytes, snapshot_bytes, updated_at)
         VALUES (?1, 1, ?2, ?3, ?4, ?5)
         ON CONFLICT (owner_id) DO UPDATE SET artifact_count = artifact_count + 1, asset_bytes = asset_bytes + ?2,
           bundle_bytes = bundle_bytes + ?3, snapshot_bytes = snapshot_bytes + ?4, updated_at = ?5`,
      )
      .bind(to, assetBytes, usage.bundle_bytes, usage.snapshot_bytes, at),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, NULL, NULL, 'artifact.transfer', 'artifact', ?3, ?4, ?5)`,
      )
      .bind(
        newAuditId(),
        target.orgId,
        artifact.id,
        JSON.stringify({ page_id: artifact.page_id, from_owner_id: from, to_owner_id: to, person_id: target.personId, images: copied.length }),
        at,
      ),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    // Moved or deleted since it was read: nothing left to do here.
    if (!(error instanceof Error && /integer overflow/.test(error.message))) throw error;
  }
}

/**
 * Point each moved page's room at its new owner, from the transfer audit
 * rows, so a repeated delivery finishes a room a failed first try left.
 */
async function settleTransfers(env: Env, target: OffboardTarget): Promise<void> {
  const { results } = await primary(env)
    .prepare(
      `SELECT e.detail, a.id, a.page_id, a.public_token_hash FROM audit_events e JOIN artifacts a ON a.id = e.target_id
       WHERE e.action = 'artifact.transfer' AND e.org_id = ?1 AND json_extract(e.detail, '$.person_id') = ?2`,
    )
    .bind(target.orgId, target.personId)
    .all<Touched & { detail: string }>();
  for (const row of results) {
    const detail = JSON.parse(row.detail) as { from_owner_id?: string; to_owner_id?: string };
    if (!detail.from_owner_id || !detail.to_owner_id) continue;
    await room(env, row.page_id).transferOwner(detail.from_owner_id, detail.to_owner_id);
    await recheckLive(env, row.page_id, "owner_changed");
    await enqueuePurge(env, artifactPurgeTags(row));
  }
}
