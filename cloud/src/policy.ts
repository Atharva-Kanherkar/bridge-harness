import type { OrgPolicy } from "./directory";

export interface PublicPolicy {
  version: 1;
  collections_allowed: string[] | null;
  about_me_memory: "allowed" | "off";
  personal_sync: "allowed" | "off";
  share_needs_team_admin: boolean;
  telemetry_level: TelemetryLevel;
  telemetry_scope: TelemetryScope;
  telemetry_member_visibility: "own" | "team_totals" | "org_totals";
  telemetry_content_readers: "org_admins" | "org_and_team_admins";
  telemetry_retention_days: number;
  telemetry_self_delete: boolean;
  artifacts: "on" | "off";
  artifact_audiences: ArtifactAudience[];
  artifact_people_outside_org: boolean;
  artifact_agent_publish: "ask" | "always_ask" | "allowed" | "off";
  artifact_agent_comments: "off" | "owner_approve" | "page_only";
}

export type ArtifactAudience = "people" | "team" | "organization" | "public_link";
export const ARTIFACT_AUDIENCES: readonly ArtifactAudience[] = ["people", "team", "organization", "public_link"];
export const DEFAULT_ARTIFACT_AUDIENCES: readonly ArtifactAudience[] = ["people", "team", "organization"];

export const ARTIFACT_KEYS = [
  "artifacts",
  "artifact_audiences",
  "artifact_people_outside_org",
  "artifact_agent_publish",
  "artifact_agent_comments",
] as const;

export type TelemetryLevel = 0 | 1 | 2 | 3 | 4;
export const TELEMETRY_LEVELS: readonly TelemetryLevel[] = [0, 1, 2, 3, 4];

export interface TelemetryScope {
  repositories: string[] | null;
}

export const TELEMETRY_RETENTION = { min: 30, max: 730, default: 180 } as const;
export const MAX_SCOPE_REPOSITORIES = 50;
export const REPOSITORY_GLOB_SIDE = /^[a-z0-9._*-]{1,100}$/;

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
] as const;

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

export function isRepositoryGlob(value: string): boolean {
  const sides = value.split("/");
  return (
    sides.length === 2 &&
    sides.every((side) => REPOSITORY_GLOB_SIDE.test(side)) &&
    !value.includes("**")
  );
}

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

function storedAudiences(raw: unknown): ArtifactAudience[] {
  if (raw === undefined) return [...DEFAULT_ARTIFACT_AUDIENCES];
  if (!Array.isArray(raw) || !raw.every((item) => (ARTIFACT_AUDIENCES as readonly unknown[]).includes(item))) return [];
  return ARTIFACT_AUDIENCES.filter((audience) => raw.includes(audience));
}

function storedChoice<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, narrowest: T): T {
  if (raw === undefined) return fallback;
  return (allowed as readonly unknown[]).includes(raw) ? (raw as T) : narrowest;
}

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
  };
}

export function artifactPart(policy: PublicPolicy): Pick<PublicPolicy, (typeof ARTIFACT_KEYS)[number]> {
  return Object.fromEntries(ARTIFACT_KEYS.map((key) => [key, policy[key]])) as Pick<
    PublicPolicy,
    (typeof ARTIFACT_KEYS)[number]
  >;
}

export function telemetryPart(policy: PublicPolicy): Pick<PublicPolicy, TelemetryKey> {
  return Object.fromEntries(TELEMETRY_KEYS.map((key) => [key, policy[key]])) as Pick<PublicPolicy, TelemetryKey>;
}

export function nonTelemetryPart(policy: PublicPolicy): Omit<PublicPolicy, TelemetryKey> {
  const out: Record<string, unknown> = { ...policy };
  for (const key of TELEMETRY_KEYS) delete out[key];
  return out as Omit<PublicPolicy, TelemetryKey>;
}

export function teamTelemetryCeiling(stored: OrgPolicy, teamOwnerId: string): TelemetryLevel | null {
  const own = stored.team_telemetry_level?.[teamOwnerId];
  return isTelemetryLevel(own) ? own : null;
}

export interface EffectiveTelemetry {
  level: TelemetryLevel;
  repositories: string[] | null;
}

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

export function teamShareNeedsAdmin(stored: OrgPolicy, teamOwnerId: string): boolean {
  const own = stored.team_share_approval?.[teamOwnerId];
  return typeof own === "boolean" ? own : publicPolicy(stored).share_needs_team_admin;
}

export type PolicyRefusal = "policy_personal_sync" | "policy_collections_allowed" | "policy_about_me_memory";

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

export function policyRestricts(policy: PublicPolicy, kind: "person" | "team" | "org"): boolean {
  if (policy.collections_allowed) return true;
  return kind === "person" && (policy.personal_sync === "off" || policy.about_me_memory === "off");
}
