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
  /** Locked Bridge Factory rules every governed run merges as its `lockedOrg` layer. */
  factory: FactoryPolicy;
}

/** Autonomy tiers, lowest first. */
export const FACTORY_TIERS = ["l0", "l1", "l2", "l3", "l4"] as const;
export type FactoryTier = (typeof FACTORY_TIERS)[number];

/**
 * `organizations.policy.factory`. The desktop reads exactly these keys
 * (`bridge-core` `factory::org_policy`, which refuses a run on any other),
 * so a new key here needs a desktop that knows it first. A `null` or `false`
 * sets no rule.
 */
export interface FactoryPolicy {
  /** The highest autonomy tier any run may ask for. */
  max_tier: FactoryTier | null;
  ci_required: boolean;
  /** The verifier must come from another model family than the builder. */
  cross_family_verification: boolean;
  require_human_blueprint_approval: boolean;
  /** `false` keeps consumer subscriptions (Claude Max, ChatGPT Plus) out of runs and runners. */
  allow_consumer_subscriptions: boolean | null;
  max_budget_usd_cents: number | null;
  max_parallel_tasks: number | null;
  /** Model provider ids runs may route to; `null` allows all. */
  allowed_providers: string[] | null;
}

export const FACTORY_POLICY_KEYS = [
  "max_tier",
  "ci_required",
  "cross_family_verification",
  "require_human_blueprint_approval",
  "allow_consumer_subscriptions",
  "max_budget_usd_cents",
  "max_parallel_tasks",
  "allowed_providers",
] as const satisfies readonly (keyof FactoryPolicy)[];

export const MAX_FACTORY_BUDGET_USD_CENTS = 100_000_000;
export const MAX_FACTORY_PARALLEL_TASKS = 64;
export const MAX_FACTORY_PROVIDERS = 32;
export const FACTORY_PROVIDER = /^[a-z0-9._-]{1,64}$/;

function isTier(value: unknown): value is FactoryTier {
  return FACTORY_TIERS.includes(value as FactoryTier);
}

function boundedInt(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
}

/** The public view of stored Factory rules, every default filled in. */
export function factoryPolicy(stored: unknown): FactoryPolicy {
  const raw = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const providers = raw.allowed_providers;
  return {
    max_tier: isTier(raw.max_tier) ? raw.max_tier : null,
    ci_required: raw.ci_required === true,
    cross_family_verification: raw.cross_family_verification === true,
    require_human_blueprint_approval: raw.require_human_blueprint_approval === true,
    allow_consumer_subscriptions:
      typeof raw.allow_consumer_subscriptions === "boolean" ? raw.allow_consumer_subscriptions : null,
    max_budget_usd_cents: boundedInt(raw.max_budget_usd_cents, MAX_FACTORY_BUDGET_USD_CENTS),
    max_parallel_tasks: boundedInt(raw.max_parallel_tasks, MAX_FACTORY_PARALLEL_TASKS),
    allowed_providers:
      Array.isArray(providers) && providers.every((id) => typeof id === "string" && FACTORY_PROVIDER.test(id))
        ? [...providers]
        : null,
  };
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
  "factory",
] as const;

export type PolicyPatch = Partial<Omit<PublicPolicy, "version" | "factory">> & { factory?: Partial<FactoryPolicy> };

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
    factory: factoryPolicy(stored.factory),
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
