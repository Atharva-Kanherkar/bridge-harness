import { WorkerEntrypoint } from "cloudflare:workers";
import type { Membership, Standing } from "../../shared/cloud-projects/rights";
import { getOrgAccess } from "./directory";
import type { Env } from "./env";
import { cloudPart, publicPolicy, teamCloud } from "./policy";

/**
 * What the cloud projects Worker asks this one. Only a service binding of
 * this Cloudflare account reaches it: no address on the internet does.
 */
export class CloudAccess extends WorkerEntrypoint<Env> {
  /** A person's role and teams in an organization with its choices, or null when they are not in it. */
  async membership(person: string, orgId: string): Promise<Membership | null> {
    const access = await getOrgAccess(this.env.DB, person, orgId);
    if (!access) return null;
    const { results } = await this.env.DB.prepare(
      `SELECT o.id, m.role,
              (SELECT parent.id FROM owners parent
               WHERE parent.id = o.parent_owner_id AND parent.kind = 'team' AND parent.deleted_at IS NULL) AS parent
       FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind = 'team' AND o.deleted_at IS NULL
       ORDER BY o.id`,
    )
      .bind(person, orgId)
      .all<{ id: string; role: string; parent: string | null }>();
    const teams: Standing["teams"] = results.map(({ id, role, parent }) => ({ id, parent, admin: role === "team_admin" }));
    const role = access.role === "org_owner" || access.role === "org_admin" ? access.role : "member";
    const named = new Set(teams.flatMap(({ id, parent }) => (parent ? [id, parent] : [id])));
    return {
      standing: { person, role, teams },
      rules: {
        ...cloudPart(publicPolicy(access.org.policy)),
        teams: Object.fromEntries([...named].map((id) => [id, teamCloud(access.org.policy, id)])),
      },
    };
  }
}
