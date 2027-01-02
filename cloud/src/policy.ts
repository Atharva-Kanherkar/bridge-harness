import {
  LEVEL_KEYS,
  LEVELS,
  OPEN_POLICY,
  USES,
  type CloudPolicy,
  type Level,
  type LevelKey,
  type TeamChoices,
} from "../../shared/cloud-projects/rights";
import { parseSite } from "../../shared/cloud-projects/site";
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
export interface PublicPolicy extends CloudPolicy {
  version: 1;
  /** Collections that may sync into governed owners; `null` allows all. */
  collections_allowed: string[] | null;
  /** `off` keeps `memory` out of a managed person's own owner. */
  about_me_memory: "allowed" | "off";
  /** `off` keeps everything out of a managed person's own owner. */
  personal_sync: "allowed" | "off";
  /** Default for teams that have no `share_requires_approval` of their own. */
  share_needs_team_admin: boolean;
  /** How much of a managed person's agent work is recorded. Off by default. */
  telemetry_level: TelemetryLevel;
  /** Repositories levels 2 to 4 apply in; `null` is every one. Level 1 is never scoped. */
  telemetry_scope: TelemetryScope;
  /** What a member may see beyond their own usage. */
  telemetry_member_visibility: "own" | "team_totals" | "org_totals";
  /** Who may read prompts and transcripts. */
  telemetry_content_readers: "org_admins" | "org_and_team_admins";
  /** Days recorded telemetry is kept. */
  telemetry_retention_days: number;
  /** Whether a person may delete their own recorded agent work (#1436). Off by default. */
  telemetry_self_delete: boolean;
  /** `off` refuses creating, sharing, publishing and web reads of artifacts. */
  artifacts: "on" | "off";
  /** Who an artifact may be shared with beyond its own space. */
  artifact_audiences: ArtifactAudience[];
  /** Whether an artifact may invite an email outside the organization. */
  artifact_people_outside_org: boolean;
  /** When an agent's publish asks first: `ask` asks only when it widens. */
  artifact_agent_publish: "ask" | "always_ask" | "allowed" | "off";
  /** Agent comments on artifacts (A8). */
  artifact_agent_comments: "off" | "owner_approve" | "page_only";
  /** Days a private artifact is kept after its last change; `null` keeps it (A11). */
  artifact_retention_days_private: number | null;
  /** Days a shared artifact is kept after its last change; `null` keeps it (A11). */
  artifact_retention_days_shared: number | null;
}

export const ARTIFACT_RETENTION = { min: 7, max: 3650 } as const;
export const ARTIFACT_RETENTION_KEYS = ["artifact_retention_days_private", "artifact_retention_days_shared"] as const;

/** A stored retention: in range, else `null` (keep). */
function storedRetention(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= ARTIFACT_RETENTION.min && raw <= ARTIFACT_RETENTION.max ? raw : null;
}

/** Whether `after` keeps artifacts for less time than `before`; `null` is forever. */
export function retentionShortened(before: number | null, after: number | null): boolean {
  if (after === null || !Number.isFinite(after)) return false;
  return before === null || after < before;
}

export type ArtifactAudience = "people" | "team" | "organization" | "public_link";
export const ARTIFACT_AUDIENCES: readonly ArtifactAudience[] = ["people", "team", "organization", "public_link"];
/** An organization's default: everything inside it, nothing outside. */
export const DEFAULT_ARTIFACT_AUDIENCES: readonly ArtifactAudience[] = ["people", "team", "organization"];

/** The artifact keys; a change to any bumps `organizations.policy_epoch`. */
export const ARTIFACT_KEYS = [
  "artifacts",
  "artifact_audiences",
  "artifact_people_outside_org",
  "artifact_agent_publish",
  "artifact_agent_comments",
] as const;

/**
 * 0 Off, 1 Usage, 2 Activity, 3 Prompts, 4 Transcripts. Each level records
 * everything the one below it does.
 */
export type TelemetryLevel = 0 | 1 | 2 | 3 | 4;
export const TELEMETRY_LEVELS: readonly TelemetryLevel[] = [0, 1, 2, 3, 4];

export interface TelemetryScope {
  /** `owner/name` globs, lowercased; `null` is every repository. */
  repositories: string[] | null;
}

export const TELEMETRY_RETENTION = { min: 30, max: 730, default: 180 } as const;
/** Most repository globs a scope takes. */
export const MAX_SCOPE_REPOSITORIES = 50;
/** One side of a repository glob: GitHub's owner and name characters, plus `*`. */
export const REPOSITORY_GLOB_SIDE = /^[a-z0-9._*-]{1,100}$/;

/** Who may do what in cloud projects; what each means is `shared/cloud-projects/rights.ts`. */
export const CLOUD_KEYS = ["cloud_use", "cloud_use_teams", ...LEVEL_KEYS, "cloud_personal_keys", "cloud_blocked_sites"] as const;

/** The keys a `PATCH` may change. */
export const POLICY_KEYS = [
  "collections_allowed",
  "about_me_memory",
  "personal_sync",
  "share_needs_team_admin",
  "telemetry_level",
  "telemetry_scope",
  "telemetry_member_visibility",
  "telemetry_content_readers",
  "telemetry_retention_days",
  "telemetry_self_delete",
  ...ARTIFACT_KEYS,
  ...ARTIFACT_RETENTION_KEYS,
  ...CLOUD_KEYS,
] as const;

/** The keys that govern agent telemetry; a change to any is audited as `policy.telemetry_changed`. */
export const TELEMETRY_KEYS = [
  "telemetry_level",
  "telemetry_scope",
  "telemetry_member_visibility",
  "telemetry_content_readers",
  "telemetry_retention_days",
  "telemetry_self_delete",
] as const satisfies readonly (typeof POLICY_KEYS)[number][];

export type TelemetryKey = (typeof TELEMETRY_KEYS)[number];

export type PolicyPatch = Partial<Omit<PublicPolicy, "version">>;

function isTelemetryLevel(value: unknown): value is TelemetryLevel {
  return typeof value === "number" && (TELEMETRY_LEVELS as readonly number[]).includes(value);
}

/** A glob is `owner/name`: one `/`, each side 1 to 100 allowed characters, no `**`. */
export function isRepositoryGlob(value: string): boolean {
  const sides = value.split("/");
  return (
    sides.length === 2 &&
    sides.every((side) => REPOSITORY_GLOB_SIDE.test(side)) &&
    !value.includes("**")
  );
}

/**
 * The stored scope. Absent is every repository, the default; anything stored
 * that is not a valid scope reads as no repository, so a damaged value never
 * widens what is recorded.
 */
function storedScope(raw: unknown): TelemetryScope {
  if (raw === undefined) return { repositories: null };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { repositories: [] };
  const list = (raw as { repositories?: unknown }).repositories;
  if (list === null) return { repositories: null };
  if (
    Array.isArray(list) &&
    list.length <= MAX_SCOPE_REPOSITORIES &&
    list.every((glob) => typeof glob === "string" && isRepositoryGlob(glob))
  ) {
    return { repositories: [...list] };
  }
  return { repositories: [] };
}

/**
 * A stored artifact key: absent reads as its default, anything malformed as
 * its narrowest value, so a damaged policy never widens who sees a page.
 */
function storedAudiences(raw: unknown): ArtifactAudience[] {
  if (raw === undefined) return [...DEFAULT_ARTIFACT_AUDIENCES];
  if (!Array.isArray(raw) || !raw.every((item) => (ARTIFACT_AUDIENCES as readonly unknown[]).includes(item))) return [];
  return ARTIFACT_AUDIENCES.filter((audience) => raw.includes(audience));
}

function storedChoice<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, narrowest: T): T {
  if (raw === undefined) return fallback;
  return (allowed as readonly unknown[]).includes(raw) ? (raw as T) : narrowest;
}

/** A stored list, or `damaged` when it is not a list of strings `valid` takes. */
function storedList(raw: unknown, valid: (item: string) => boolean, damaged: string[]): string[] {
  if (raw === undefined) return [];
  return Array.isArray(raw) && raw.every((item) => typeof item === "string" && valid(item)) ? [...raw] : damaged;
}

/** The stored choices for cloud projects: absent is open, and a damaged value is the strictest. */
function storedCloud(stored: OrgPolicy): CloudPolicy {
  return {
    cloud_use: storedChoice(stored.cloud_use, USES, OPEN_POLICY.cloud_use, "nobody"),
    cloud_use_teams: storedList(stored.cloud_use_teams, () => true, []),
    ...(Object.fromEntries(
      LEVEL_KEYS.map((key) => [key, storedChoice(stored[key], LEVELS, OPEN_POLICY[key], "admins")]),
    ) as Record<LevelKey, Level>),
    cloud_personal_keys: storedChoice(stored.cloud_personal_keys, ["on", "off"], OPEN_POLICY.cloud_personal_keys, "off"),
    cloud_blocked_sites: storedList(stored.cloud_blocked_sites, (site) => site === "*" || parseSite(site) === site, ["*"]),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A team's own choices for its cloud projects. A damaged value is the strictest. */
export function teamCloud(stored: OrgPolicy, teamOwnerId: string): TeamChoices {
  const teams = stored.team_cloud ?? {};
  const own = isObject(teams) ? (teams[teamOwnerId] ?? {}) : null;
  const out: TeamChoices = {};
  for (const key of LEVEL_KEYS) {
    if (!isObject(own)) out[key] = "admins";
    else if (own[key] !== undefined) out[key] = storedChoice(own[key], LEVELS, "admins", "admins");
  }
  return out;
}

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
    telemetry_level: isTelemetryLevel(stored.telemetry_level) ? stored.telemetry_level : 0,
    telemetry_scope: storedScope(stored.telemetry_scope),
    telemetry_member_visibility:
      stored.telemetry_member_visibility === "team_totals" || stored.telemetry_member_visibility === "org_totals"
        ? stored.telemetry_member_visibility
        : "own",
    telemetry_content_readers:
      stored.telemetry_content_readers === "org_and_team_admins" ? "org_and_team_admins" : "org_admins",
    telemetry_retention_days:
      Number.isInteger(stored.telemetry_retention_days) &&
      (stored.telemetry_retention_days as number) >= TELEMETRY_RETENTION.min &&
      (stored.telemetry_retention_days as number) <= TELEMETRY_RETENTION.max
        ? (stored.telemetry_retention_days as number)
        : TELEMETRY_RETENTION.default,
    telemetry_self_delete: stored.telemetry_self_delete === true,
    artifacts: storedChoice(stored.artifacts, ["on", "off"], "on", "off"),
    artifact_audiences: storedAudiences(stored.artifact_audiences),
    artifact_people_outside_org: stored.artifact_people_outside_org === true,
    artifact_agent_publish: storedChoice(
      stored.artifact_agent_publish,
      ["ask", "always_ask", "allowed", "off"],
      "ask",
      "off",
    ),
    artifact_agent_comments: storedChoice(
      stored.artifact_agent_comments,
      ["off", "owner_approve", "page_only"],
      "owner_approve",
      "off",
    ),
    artifact_retention_days_private: storedRetention(stored.artifact_retention_days_private),
    artifact_retention_days_shared: storedRetention(stored.artifact_retention_days_shared),
    ...storedCloud(stored),
  };
}

/** Only the artifact keys of a policy. */
export function artifactPart(policy: PublicPolicy): Pick<PublicPolicy, (typeof ARTIFACT_KEYS)[number]> {
  return Object.fromEntries(ARTIFACT_KEYS.map((key) => [key, policy[key]])) as Pick<
    PublicPolicy,
    (typeof ARTIFACT_KEYS)[number]
  >;
}

/** Only the cloud keys of a policy. */
export function cloudPart(policy: PublicPolicy): CloudPolicy {
  return Object.fromEntries(CLOUD_KEYS.map((key) => [key, policy[key]])) as unknown as CloudPolicy;
}

/** Only the telemetry keys of a policy, for the audit row's before and after. */
export function telemetryPart(policy: PublicPolicy): Pick<PublicPolicy, TelemetryKey> {
  return Object.fromEntries(TELEMETRY_KEYS.map((key) => [key, policy[key]])) as Pick<PublicPolicy, TelemetryKey>;
}

/** Only the keys that are not telemetry, for the `policy.update` row. */
export function nonTelemetryPart(policy: PublicPolicy): Omit<PublicPolicy, TelemetryKey> {
  const out: Record<string, unknown> = { ...policy };
  for (const key of TELEMETRY_KEYS) delete out[key];
  return out as Omit<PublicPolicy, TelemetryKey>;
}

/**
 * A team's own telemetry ceiling: the most it records, whatever the
 * organization says. `null` when it follows the organization.
 */
export function teamTelemetryCeiling(stored: OrgPolicy, teamOwnerId: string): TelemetryLevel | null {
  const own = stored.team_telemetry_level?.[teamOwnerId];
  return isTelemetryLevel(own) ? own : null;
}

export interface EffectiveTelemetry {
  level: TelemetryLevel;
  /** Repositories levels 2 to 4 apply in; `null` is every one. */
  repositories: string[] | null;
}

/**
 * What is recorded for one person in one organization: the organization's
 * level, lowered by the ceiling of every team in `teamIds`. Callers pass the
 * person's teams and the teams those sit in, so a parent's ceiling covers its
 * sub-teams. A person the organization does not manage (a guest) is never
 * recorded.
 */
export function effectiveTelemetry(
  stored: OrgPolicy,
  teamIds: Iterable<string>,
  managed: boolean,
): EffectiveTelemetry {
  const policy = publicPolicy(stored);
  if (!managed) return { level: 0, repositories: policy.telemetry_scope.repositories };
  let level = policy.telemetry_level;
  for (const teamId of teamIds) {
    const ceiling = teamTelemetryCeiling(stored, teamId);
    if (ceiling !== null && ceiling < level) level = ceiling;
  }
  return { level, repositories: policy.telemetry_scope.repositories };
}

function sidePattern(side: string): string {
  return side
    .split("*")
    .map((part) => part.replace(/[.]/g, "\\."))
    .join("[^/]*");
}

/**
 * Whether `repository` (`owner/name`, any case) falls in `globs`. `null`
 * takes every repository; a missing repository is in no list.
 */
export function repositoryMatches(globs: readonly string[] | null, repository: string | null | undefined): boolean {
  if (globs === null) return true;
  if (!repository) return false;
  const repo = repository.toLowerCase();
  return globs.some((glob) => {
    const [owner, name] = glob.split("/");
    if (owner === undefined || name === undefined) return false;
    return new RegExp(`^${sidePattern(owner)}/${sidePattern(name)}$`).test(repo);
  });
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
