import { iso } from "./bytes";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { enqueuePurge } from "./artifact-tokens";
import { artifactPurgeTags, type ArtifactRow } from "./artifacts";
import { recheckLive } from "./pages";

/**
 * Take an artifact down (A12 operator triage; A11's console reuses it). The
 * link stops opening for everyone, its cached copies are purged, live
 * sockets are rechecked, and publishing refuses (`takedown_active`) until a
 * takedown is cleared. `by` is a person id, or null for the operator.
 * Answers false when it was already down or is gone.
 */
export async function takedownArtifact(
  env: Env,
  artifact: Pick<ArtifactRow, "id" | "org_id" | "page_id" | "public_token_hash">,
  by: { personId: string | null; label: string },
  reason: string,
  now: number,
  detail: Record<string, string> = {},
): Promise<boolean> {
  const at = iso(now);
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      // The public link goes too: clearing a takedown never brings it back (A11).
      `UPDATE artifacts SET takedown_at = ?2, takedown_by = ?3, takedown_reason = ?4,
         public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL, public_token_created_at = NULL,
         grant_epoch = grant_epoch + 1, updated_at = ?2
       WHERE id = ?1 AND deleted_at IS NULL AND takedown_at IS NULL`,
    ).bind(artifact.id, at, by.personId, reason),
    env.DB.prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, ?3, NULL, 'artifact.takedown', 'artifact', ?4, ?5, ?6 WHERE changes() > 0`,
    ).bind(newAuditId(), artifact.org_id, by.personId, artifact.id, JSON.stringify({ by: by.label, reason, ...detail }), at),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) return false;
  await enqueuePurge(env, artifactPurgeTags(artifact));
  await recheckLive(env, artifact.page_id, "artifact_taken_down");
  return true;
}
