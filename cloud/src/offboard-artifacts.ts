import { ABORT } from "./artifact-share";
import { enqueuePurge, purgePeople } from "./artifact-tokens";
import { artifactPurgeTags, room, type ArtifactRow } from "./artifacts";
import { assetKey } from "./assets-presign";
import { iso } from "./bytes";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { softDeleteArtifact } from "./org-artifacts";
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
  /**
   * When the person left (the event's first handling). Every change is
   * bounded by it, so a replay never removes a grant, invite or share made
   * after a re-add, and this event's audit rows are found by it.
   */
  at: string;
}

/** For the event's marker, so a repeated delivery can finish the work. */
export function offboardDetail(target: OffboardTarget): Record<string, unknown> {
  return { org_id: target.orgId, person_id: target.personId, managed: target.managed, owner_ids: target.ownerIds, at: target.at };
}

export function parseOffboard(value: unknown): OffboardTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.org_id !== "string" || typeof raw.person_id !== "string" || typeof raw.managed !== "boolean" || typeof raw.at !== "string") {
    return null;
  }
  const ownerIds = Array.isArray(raw.owner_ids) ? raw.owner_ids.filter((id): id is string => typeof id === "string") : [];
  return { orgId: raw.org_id, personId: raw.person_id, managed: raw.managed, ownerIds, at: raw.at };
}

/** Pages governed by the organization: their owner's organization, else the artifact's. */
const GOVERNED = "coalesce((SELECT ow.org_id FROM owners ow WHERE ow.id = a.owner_id), a.org_id)";

type Touched = Pick<ArtifactRow, "id" | "page_id" | "public_token_hash">;

export async function offboardArtifacts(env: Env, target: OffboardTarget): Promise<void> {
  await removeAccess(env, target);
  if (!target.managed) await removeGuestShares(env, target);
  await settleAccess(env, target);
  if (target.managed && target.ownerIds.length > 0) {
    await transferOrDelete(env, target, Date.parse(target.at));
    await settleTransfers(env, target);
  }
}

/**
 * Purge and recheck every page this event unshared, from its audit rows
 * (`audit_events (org_id, at)` is indexed), then the person's tickets. A
 * retry after a failure anywhere later runs this again.
 */
async function settleAccess(env: Env, target: OffboardTarget): Promise<void> {
  const { results } = await primary(env)
    .prepare(
      `SELECT DISTINCT a.id, a.page_id, a.public_token_hash FROM audit_events e JOIN artifacts a ON a.id = e.target_id
       WHERE e.org_id = ?1 AND e.at = ?2 AND e.action IN ('artifact.unshare', 'artifact.invite_revoke')
         AND json_extract(e.detail, '$.source') = 'offboard' AND json_extract(e.detail, '$.person_id') = ?3`,
    )
    .bind(target.orgId, target.at, target.personId)
    .all<Touched>();
  for (const artifact of results) {
    await enqueuePurge(env, artifactPurgeTags(artifact));
    await recheckLive(env, artifact.page_id, "access_ended");
  }
  await purgePeople(env, [target.personId]);
}

/**
 * Statements that remove every grant `from` selects (alias `g`, binds `?1`
 * person, `?2` organization, `?3` time): one `artifact.unshare` row per grant naming its
 * real principal, the epoch bump, the delete. `?3` is the event's time. Set-based, so one batch holds
 * them whatever the count and nothing is split across D1 transactions.
 */
function unshareStatements(db: D1Database, from: string, target: OffboardTarget, at: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT 'aud_' || lower(hex(randomblob(16))), ?2, NULL, NULL, 'artifact.unshare', 'artifact', g.artifact_id,
           json_object('principal_kind', g.principal_kind, 'principal_id', g.principal_id, 'source', 'offboard', 'person_id', ?1), ?3
         ${from}`,
      )
      .bind(target.personId, target.orgId, at),
    db
      .prepare(`UPDATE artifacts SET grant_epoch = grant_epoch + 1, updated_at = ?3 WHERE id IN (SELECT g.artifact_id ${from})`)
      .bind(target.personId, target.orgId, at),
    db.prepare(`DELETE FROM artifact_grants WHERE rowid IN (SELECT g.rowid ${from})`).bind(target.personId, target.orgId, at),
  ];
}

/**
 * Their person grants, and the open invites they sent or that wait for their
 * verified email, on the organization's live pages.
 */
async function removeAccess(env: Env, target: OffboardTarget): Promise<void> {
  const db = primary(env);
  const at = target.at;
  const grants = `FROM artifact_grants g JOIN artifacts a ON a.id = g.artifact_id
    WHERE g.principal_kind = 'person' AND g.principal_id = ?1 AND g.granted_at <= ?3
      AND a.deleted_at IS NULL AND ${GOVERNED} = ?2`;
  const invites = `FROM artifact_email_invites i JOIN artifacts a ON a.id = i.artifact_id
    WHERE (i.invited_by = ?1 OR i.email_lower = (SELECT lower(p.verified_email) FROM persons p WHERE p.id = ?1))
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.created_at <= ?3 AND i.expires_at > ?3
      AND a.deleted_at IS NULL AND ${GOVERNED} = ?2`;
  await db.batch([
    ...unshareStatements(db, grants, target, at),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT 'aud_' || lower(hex(randomblob(16))), ?2, NULL, NULL, 'artifact.invite_revoke', 'artifact', i.artifact_id,
           json_object('invite_id', i.id, 'source', 'offboard', 'person_id', ?1), ?3
         ${invites}`,
      )
      .bind(target.personId, target.orgId, at),
    db.prepare(`UPDATE artifact_email_invites SET revoked_at = ?3 WHERE id IN (SELECT i.id ${invites})`).bind(target.personId, target.orgId, at),
  ]);
}

/**
 * A guest keeps their own pages. Only what they shared with this
 * organization or its teams goes.
 */
async function removeGuestShares(env: Env, target: OffboardTarget): Promise<void> {
  const db = primary(env);
  const shares = `FROM artifact_grants g
    JOIN artifacts a ON a.id = g.artifact_id
    JOIN owners own ON own.id = a.owner_id AND own.kind = 'person' AND own.org_id IS NOT ?2
    JOIN memberships m ON m.owner_id = own.id AND m.person_id = ?1
    LEFT JOIN owners t ON g.principal_kind = 'team' AND t.id = g.principal_id
    WHERE a.deleted_at IS NULL AND g.granted_at <= ?3
      AND ((g.principal_kind = 'organization' AND g.principal_id = ?2) OR (g.principal_kind = 'team' AND t.org_id = ?2))`;
  await db.batch(unshareStatements(db, shares, target, target.at));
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
  for (const first of results) {
    // A failed flip guard (destination deleted, or a teammate published a new
    // image) picks the destination again from fresh rows.
    for (let attempt = 0; ; attempt += 1) {
      const artifact =
        attempt === 0
          ? first
          : await db.prepare("SELECT * FROM artifacts WHERE id = ?1 AND deleted_at IS NULL").bind(first.id).first<ArtifactRow>();
      if (!artifact || !target.ownerIds.includes(artifact.owner_id)) break;
      const to = await destination(db, artifact.id, target.orgId, orgOwner.id);
      if (to === null) {
        await softDeleteArtifact(
          env,
          { ...artifact, org_id: target.orgId },
          { action: "artifact.delete", actorPersonId: null, deviceId: null, detail: { source: "offboard", person_id: target.personId } },
          now,
        );
        break;
      }
      if ((await transfer(env, target, artifact, to, now)) === "done") break;
      if (attempt >= 2) throw new Error("offboard_transfer_conflict");
    }
  }
}

/**
 * Move one page: copy the images it uses to the new owner, then in one batch
 * repoint the artifact, the page and its image rows, move its usage, and
 * write `artifact.transfer`. The room follows at once.
 */
async function transfer(env: Env, target: OffboardTarget, artifact: ArtifactRow, to: string, now: number): Promise<"done" | "retry"> {
  const db = primary(env);
  const from = artifact.owner_id;
  const pageRoom = room(env, artifact.page_id);
  const usage = (await pageRoom.ownerUsage(from, artifact.id)) ?? { snapshot_bytes: 0, bundle_bytes: 0 };
  const refs = (await pageRoom.imageRefs(from)) ?? [];
  const { results: images } = await db
    .prepare(
      `SELECT oa.sha256, oa.mime, oa.size_bytes, oa.uploaded_by FROM owner_assets oa
       WHERE oa.owner_id = ?1 AND oa.status = 'committed'
         AND NOT EXISTS (SELECT 1 FROM owner_assets t WHERE t.owner_id = ?2 AND t.sha256 = oa.sha256 AND t.status = 'committed')
         AND (oa.sha256 IN (SELECT sha256 FROM artifact_assets WHERE artifact_id = ?3)
           OR substr(oa.sha256, 1, 16) IN (SELECT value FROM json_each(?4)))`,
    )
    .bind(from, to, artifact.id, JSON.stringify(refs))
    .all<{ sha256: string; mime: string; size_bytes: number; uploaded_by: string }>();
  const copied: typeof images = [];
  // Already broken at the source: their rows keep pointing there rather than
  // at a key that was never written.
  const missing: string[] = [];
  for (const image of images) {
    const object = await env.PAGES_BUCKET.get(assetKey(from, image.sha256));
    if (!object) {
      missing.push(image.sha256);
      continue;
    }
    // Streamed: an image can be 20 MiB.
    await env.PAGES_BUCKET.put(assetKey(to, image.sha256), object.body, { httpMetadata: object.httpMetadata });
    copied.push(image);
  }
  // Published images with no committed source row cannot be copied either.
  const { results: orphans } = await db
    .prepare(
      `SELECT aa.sha256 FROM artifact_assets aa WHERE aa.artifact_id = ?1
         AND NOT EXISTS (SELECT 1 FROM owner_assets f WHERE f.owner_id = ?2 AND f.sha256 = aa.sha256 AND f.status = 'committed')
         AND NOT EXISTS (SELECT 1 FROM owner_assets t WHERE t.owner_id = ?3 AND t.sha256 = aa.sha256 AND t.status = 'committed')`,
    )
    .bind(artifact.id, from, to)
    .all<{ sha256: string }>();
  for (const orphan of orphans) missing.push(orphan.sha256);
  const at = iso(now);
  await commitImages(db, to, copied, at);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM artifacts WHERE id = ?1 AND owner_id = ?2 AND deleted_at IS NULL)
           AND EXISTS (SELECT 1 FROM owners WHERE id = ?3 AND deleted_at IS NULL)
           AND NOT EXISTS (
             SELECT 1 FROM artifact_assets aa WHERE aa.artifact_id = ?1 AND aa.sha256 NOT IN (SELECT value FROM json_each(?4))
               AND NOT EXISTS (SELECT 1 FROM owner_assets t WHERE t.owner_id = ?3 AND t.sha256 = aa.sha256 AND t.status = 'committed'))
         THEN 1 ELSE ${ABORT} END`,
      )
      .bind(artifact.id, from, to, JSON.stringify(missing)),
    db
      .prepare("UPDATE artifact_assets SET owner_id = ?2 WHERE artifact_id = ?1 AND sha256 NOT IN (SELECT value FROM json_each(?3))")
      .bind(artifact.id, to, JSON.stringify(missing)),
    // A page made before its owner was managed has no org_id yet: the
    // organization's policies and audit log cover it from now on.
    db
      .prepare("UPDATE artifacts SET owner_id = ?2, org_id = ?4, grant_epoch = grant_epoch + 1, updated_at = ?3 WHERE id = ?1")
      .bind(artifact.id, to, at, target.orgId),
    db
      .prepare("UPDATE cloud_pages SET owner_id = ?2, org_id = ?4 WHERE page_id = ?1 AND owner_id = ?3")
      .bind(artifact.page_id, to, from, target.orgId),
    db
      .prepare(
        `UPDATE owner_usage SET artifact_count = max(0, artifact_count - 1), bundle_bytes = max(0, bundle_bytes - ?2),
           snapshot_bytes = max(0, snapshot_bytes - ?3), updated_at = ?4 WHERE owner_id = ?1`,
      )
      .bind(from, usage.bundle_bytes, usage.snapshot_bytes, at),
    db
      .prepare(
        `INSERT INTO owner_usage (owner_id, artifact_count, bundle_bytes, snapshot_bytes, updated_at)
         VALUES (?1, 1, ?2, ?3, ?4)
         ON CONFLICT (owner_id) DO UPDATE SET artifact_count = artifact_count + 1,
           bundle_bytes = bundle_bytes + ?2, snapshot_bytes = snapshot_bytes + ?3, updated_at = ?4`,
      )
      .bind(to, usage.bundle_bytes, usage.snapshot_bytes, at),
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
    // The guard failed: moved, deleted, destination gone, or a new image.
    if (!(error instanceof Error && /integer overflow/.test(error.message))) throw error;
    return "retry";
  }
  // The room follows at once, so a later page failing does not leave this one
  // answering for the old owner until the retry.
  await settleRoom(env, { ...artifact, owner_id: to }, from, to, target.orgId);
  return "done";
}

/** Image upserts per batch: three statements each, under D1's 100 per batch. */
const IMAGE_CHUNK = 30;

/**
 * Commit copied images under the new owner before the ownership flip, in
 * chunks. A pending row there (an upload in flight, or abandoned) is promoted,
 * since the bytes at that key are now the copy; `asset_bytes` grows only for a
 * row that really changed, so a racing delivery or upload never counts twice;
 * a queued R2 delete for the key is dropped.
 */
async function commitImages(
  db: D1Database,
  to: string,
  images: { sha256: string; mime: string; size_bytes: number; uploaded_by: string }[],
  at: string,
): Promise<void> {
  for (let i = 0; i < images.length; i += IMAGE_CHUNK) {
    await db.batch([
      db.prepare("INSERT INTO owner_usage (owner_id, updated_at) VALUES (?1, ?2) ON CONFLICT (owner_id) DO NOTHING").bind(to, at),
      ...images.slice(i, i + IMAGE_CHUNK).flatMap((image) => [
        db
          .prepare(
            `INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, 'committed', ?5, NULL, ?6)
             ON CONFLICT (owner_id, sha256) DO UPDATE SET mime = excluded.mime, size_bytes = excluded.size_bytes,
               status = 'committed', uploaded_by = excluded.uploaded_by, expires_at = NULL
             WHERE owner_assets.status = 'pending'`,
          )
          .bind(to, image.sha256, image.mime, image.size_bytes, image.uploaded_by, at),
        db
          .prepare("UPDATE owner_usage SET asset_bytes = asset_bytes + ?2, updated_at = ?3 WHERE owner_id = ?1 AND changes() > 0")
          .bind(to, image.size_bytes, at),
        db.prepare("DELETE FROM r2_gc_queue WHERE r2_key = ?1").bind(assetKey(to, image.sha256)),
      ]),
    ]);
  }
}

async function settleRoom(env: Env, artifact: Touched, from: string, to: string, orgId: string): Promise<void> {
  if (await room(env, artifact.page_id).transferOwner(from, to, orgId)) {
    await recheckLive(env, artifact.page_id, "owner_changed");
    await enqueuePurge(env, artifactPurgeTags(artifact));
  }
}

/**
 * Point each page this event moved at its new owner, from its audit rows, so
 * a repeated delivery finishes a room a failed first try left. Scoped to this
 * event (`org_id`, `at`) and the person's own owners.
 */
async function settleTransfers(env: Env, target: OffboardTarget): Promise<void> {
  const { results } = await primary(env)
    .prepare(
      `SELECT e.detail, a.id, a.page_id, a.public_token_hash FROM audit_events e JOIN artifacts a ON a.id = e.target_id
       WHERE e.org_id = ?1 AND e.at = ?2 AND e.action = 'artifact.transfer' AND a.deleted_at IS NULL
         AND json_extract(e.detail, '$.person_id') = ?3
         AND json_extract(e.detail, '$.from_owner_id') IN (SELECT value FROM json_each(?4))`,
    )
    .bind(target.orgId, target.at, target.personId, JSON.stringify(target.ownerIds))
    .all<Touched & { detail: string }>();
  for (const row of results) {
    const detail = JSON.parse(row.detail) as { from_owner_id?: string; to_owner_id?: string };
    if (detail.from_owner_id && detail.to_owner_id) await settleRoom(env, row, detail.from_owner_id, detail.to_owner_id, target.orgId);
  }
}
