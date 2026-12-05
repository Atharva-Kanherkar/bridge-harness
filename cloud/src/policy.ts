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
  /** How long Factory evidence (verifier logs, screenshots) is kept: 30, 90 or 365 days. */
  evidence_retention_days: EvidenceRetentionDays;
}

export const EVIDENCE_RETENTION_CHOICES = [30, 90, 365] as const;
export type EvidenceRetentionDays = (typeof EVIDENCE_RETENTION_CHOICES)[number];
export const DEFAULT_EVIDENCE_RETENTION_DAYS: EvidenceRetentionDays = 30;

export function isEvidenceRetention(value: unknown): value is EvidenceRetentionDays {
  return EVIDENCE_RETENTION_CHOICES.includes(value as EvidenceRetentionDays);
}

/** The keys a `PATCH` may change. */
export const POLICY_KEYS = [
  "collections_allowed",
  "about_me_memory",
  "personal_sync",
  "share_needs_team_admin",
  "evidence_retention_days",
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
    evidence_retention_days: isEvidenceRetention(stored.evidence_retention_days)
      ? stored.evidence_retention_days
      : DEFAULT_EVIDENCE_RETENTION_DAYS,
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

/** Why a policy keeps a change out of an owner. */
export type PolicyRefusal = "policy_personal_sync" | "policy_collections_allowed" | "policy_about_me_memory";

/**
 * Whether `policy` keeps `collection` out of an owner of `kind` inside the
 * organization. Pass `null` for an owner outside any organization (a guest's
 * own owner): nothing is refused. A personal owner inside an organization is
 * a managed person's own owner.
 */
export function policyRefusal(
  policy: PublicPolicy | null,
  kind: "person" | "team" | "org",
  collection: string,
): PolicyRefusal | null {
  if (!policy) return null;
  const personal = kind === "person";
  if (personal && policy.personal_sync === "off") return "policy_personal_sync";
  if (policy.collections_allowed && !policy.collections_allowed.includes(collection)) {
    return "policy_collections_allowed";
  }
  if (personal && collection === "memory" && policy.about_me_memory === "off") return "policy_about_me_memory";
  return null;
}

/** Whether `policy` could keep anything at all out of an owner of `kind`. */
export function policyRestricts(policy: PublicPolicy, kind: "person" | "team" | "org"): boolean {
  if (policy.collections_allowed) return true;
  return kind === "person" && (policy.personal_sync === "off" || policy.about_me_memory === "off");
}
