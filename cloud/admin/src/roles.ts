import type { Role } from "./api";

/** What decides which screens and controls someone gets in an organization. */
export interface Standing {
  role: Role;
  teamAdmin?: boolean;
}

/** Whether they run the organization: its owner or an admin. Everyone else reads. */
export const runsOrg = (org: Standing): boolean => org.role === "org_owner" || org.role === "org_admin";

/** Whether they run its telemetry, and so see people by name: an owner, an admin, or an admin of a team in it. */
export const runsUsage = (org: Standing): boolean => runsOrg(org) || org.teamAdmin === true;
