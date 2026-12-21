import { iso } from "./bytes";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { enqueuePurge } from "./artifact-tokens";
import { artifactPurgeTags, type ArtifactRow } from "./artifacts";
import { primary } from "./page-access";
import { recheckLive } from "./pages";

/**
 * Take an artifact down (A12 operator triage; A11's console reuses it). The
 * link stops opening for everyone, its cached copies are purged, grants stop
 * counting so grantees' live sockets close on the recheck, and publishing
 * refuses (`takedown_active`) until a takedown is cleared, as does making a
 * new artifact on the same page. `by` is a person id, or null for the
 * operator. `governingOrg` comes from `loadGoverned`, so the audit row lands
 * in the organization that governs the artifact now. Answers false when it
 * was already down or is gone.
 */
export async function takedownArtifact(
  env: Env,
  loaded: { artifact: Pick<ArtifactRow, "id" | "page_id" | "public_token_hash">; governingOrg: string | null },
  by: { personId: string | null; deviceId?: string | null; label: string },
  reason: string,
  now: number,
  detail: Record<string, string> = {},
  atomic: { guard?: D1PreparedStatement; after?: D1PreparedStatement[] } = {},
): Promise<boolean> {
  const { artifact, governingOrg } = loaded;
  const db = primary(env);
  const at = iso(now);
  // `guard` runs first in the same batch and aborts all of it when it fails;
  // `after` lands in the same transaction as the takedown. The public link
  // goes too: clearing a takedown never brings it back (A11).
  const guard = atomic.guard ? [atomic.guard] : [];
  const results = await db.batch([
    ...guard,
    db
      .prepare(
        `UPDATE artifacts SET takedown_at = ?2, takedown_by = ?3, takedown_reason = ?4,
           public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
           grant_epoch = grant_epoch + 1, updated_at = ?2
         WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL`,
      )
      .bind(artifact.id, at, by.personId, reason),
    db
      .prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, ?3, ?4, 'artifact.takedown', 'artifact', ?5, ?6, ?7 WHERE changes() > 0`,
      )
      .bind(newAuditId(), governingOrg, by.personId, by.deviceId ?? null, artifact.id, JSON.stringify({ by: by.label, reason, ...detail }), at),
    ...(atomic.after ?? []),
  ]);
  if ((results[guard.length]?.meta.changes ?? 0) === 0) return false;
  await enqueuePurge(env, artifactPurgeTags(artifact));
  await recheckLive(env, artifact.page_id, "artifact_taken_down");
  return true;
}
