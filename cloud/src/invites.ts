import type { InvitingOrg, PendingInvite } from "./directory";
import type { Env } from "./env";
import { listWorkosOrgMemberships, readWorkosInvitation } from "./workos";

/**
 * Where an invitation stands for one person, as WorkOS says:
 * - `joined`: they accepted it and hold an active membership in the organization.
 * - `pending` or `revoked`: WorkOS's own state.
 * - `other`: expired, accepted by someone else, or accepted by someone who has since left.
 */
export type InviteStanding = "joined" | "pending" | "revoked" | "other";

export async function inviteStanding(
  env: Env,
  org: InvitingOrg,
  invite: PendingInvite,
  personId: string,
): Promise<InviteStanding> {
  const invitation = await readWorkosInvitation(env, invite.invitation_id, org.workosOrganizationId);
  if (invitation?.state === "pending" || invitation?.state === "revoked") return invitation.state;
  if (invitation?.state !== "accepted" || invitation.accepted_user_id !== personId) return "other";
  const memberships = await listWorkosOrgMemberships(env, personId, org.workosOrganizationId);
  const active = memberships.some(
    (m) => m.user_id === personId && m.organization_id === org.workosOrganizationId && m.status === "active",
  );
  return active ? "joined" : "other";
}
