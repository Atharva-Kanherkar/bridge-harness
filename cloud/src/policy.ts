import type { OrgPolicy } from "./directory";

/**
 * An organization's policy as admins set it and devices read it. It is
 * stored in `organizations.policy` beside internal keys (`pending_invites`,
 * `team_share_approval`) that are never shown or overwritten through it.
 *
 * It governs the owners inside the organization: the org owner, its teams,
 * and the personal owner of each person it manages. A guest's own owner has
 * no `org_id` and is never governed. A missing key reads as its default,
 * which allows everything.
 */
export interface PublicPolicy {
  version: 1;
  /** Collections that may sync into governed owners; `null` allows all. */
  collections_allowed: string[] | null;
  /** `off` keeps `memory` out of a managed person's own owner. */
  about_me_memory: "allowed" | "off";
  /** `off` keeps everything out of a managed person's own owner. */
  personal_sync: "allowed" | "off";
  /** Default for teams that have no `share_requires_approval` of their own. */
  share_needs_team_admin: boolean;
}

/** The keys a `PATCH` may change. */
export const POLICY_KEYS = [
  "collections_allowed",
  "about_me_memory",
  "personal_sync",
  "share_needs_team_admin",
] as const;

export type PolicyPatch = Partial<Omit<PublicPolicy, "version">>;

/** The public view of a stored policy, every default filled in. */
export function publicPolicy(stored: OrgPolicy): PublicPolicy {
  const allowed = stored.collections_allowed;
  return {
    version: 1,
    collections_allowed:
      Array.isArray(allowed) && allowed.every((name) => typeof name === "string") ? [...allowed] : null,
    about_me_memory: stored.about_me_memory === "off" ? "off" : "allowed",
    personal_sync: stored.personal_sync === "off" ? "off" : "allowed",
    share_needs_team_admin: stored.share_needs_team_admin === true,
  };
}

export function samePolicy(a: PublicPolicy, b: PublicPolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Whether sharing into a team needs its team admin: the team's own setting
 * when it has one, else the organization's default.
 */
export function teamShareNeedsAdmin(stored: OrgPolicy, teamOwnerId: string): boolean {
  const own = stored.team_share_approval?.[teamOwnerId];
  return typeof own === "boolean" ? own : publicPolicy(stored).share_needs_team_admin;
}
