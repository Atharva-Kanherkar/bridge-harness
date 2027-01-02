/**
 * Who may do what in cloud projects. The server decides with `can`, and the app and the
 * console draw their buttons with it. `docs/cloud-rights.md` is this table for people.
 *
 * GitHub comes first and is not decided here: no answer opens a repository GitHub refuses.
 */

export const ACTIONS = [
  /** Start a chat on a project, or go on with one. */
  "use",
  /** Set a project up, or change its setup. */
  "setup",
  "add_key",
  /** Give a shared key another value. */
  "replace_key",
  "remove_key",
  "allow_site",
  "make_group",
  "larger_computer",
  "personal_key",
  /** Lock a project's setup, or unlock it. */
  "lock",
  /** Remove a project or a group. */
  "remove",
] as const;
export type Action = (typeof ACTIONS)[number];

/** `ask`: an admin has to say yes first. `no`: only an admin may do it, or nobody. */
export type Answer = "yes" | "ask" | "no";

/** From the loosest to the strictest. */
export const LEVELS = ["everyone", "ask", "admins"] as const;
export type Level = (typeof LEVELS)[number];

/** The choices a team may make stricter for its own projects. */
export const LEVEL_KEYS = ["cloud_setup", "cloud_keys", "cloud_sites", "cloud_groups", "cloud_large_computers"] as const;
export type LevelKey = (typeof LEVEL_KEYS)[number];
export type TeamChoices = Partial<Record<LevelKey, Level>>;

export const USES = ["everyone", "teams", "nobody"] as const;

/** What an organization chose, as its members read it. */
export interface CloudPolicy extends Record<LevelKey, Level> {
  cloud_use: (typeof USES)[number];
  /** Who may use cloud when `cloud_use` is `teams`: these teams and the teams inside them. */
  cloud_use_teams: string[];
  cloud_personal_keys: "on" | "off";
  /** Host names no project may open, with everything below them. `*` is every website. */
  cloud_blocked_sites: string[];
}

/** What an organization that never chose anything has. */
export const OPEN_POLICY: Readonly<CloudPolicy> = {
  cloud_use: "everyone",
  cloud_use_teams: [],
  cloud_setup: "everyone",
  cloud_keys: "everyone",
  cloud_sites: "everyone",
  cloud_groups: "everyone",
  cloud_large_computers: "everyone",
  cloud_personal_keys: "on",
  cloud_blocked_sites: [],
};

export interface CloudRules extends CloudPolicy {
  /** The stricter choices of teams, by team id. */
  teams: Record<string, TeamChoices>;
}

/** A person in one organization. */
export interface Standing {
  person: string;
  role: "org_owner" | "org_admin" | "member";
  /** The teams they are in. `parent` is the team this one is inside, if any. */
  teams: { id: string; parent: string | null; admin: boolean }[];
}

/** All that `can` needs to know about a person in an organization. */
export interface Membership {
  standing: Standing;
  /** With the choices of the person's own teams and the teams those are inside. */
  rules: CloudRules;
}

/** What the action is about. Leave out what does not apply. */
export interface Resource {
  /** The team a project or group belongs to. */
  team?: string | null;
  /** Who made the project or group, or added the key. */
  madeBy?: string | null;
  /** An admin locked the project's setup. */
  locked?: boolean;
  /** The website to allow, as `parseSite` returns it. */
  site?: string;
}

const KEY_OF = {
  setup: "cloud_setup",
  add_key: "cloud_keys",
  replace_key: "cloud_keys",
  allow_site: "cloud_sites",
  make_group: "cloud_groups",
  larger_computer: "cloud_large_computers",
} as const satisfies Partial<Record<Action, LevelKey>>;

/** How strict a level is. One this build does not know counts as the strictest. */
const strictness = (level: Level): number => (LEVELS.includes(level) ? LEVELS.indexOf(level) : LEVELS.length - 1);

/** Whether `level` allows more than `than`. */
export const isLooser = (level: Level, than: Level): boolean => strictness(level) < strictness(than);

const strictest = (levels: Level[]): Level => levels.reduce((kept, level) => (isLooser(kept, level) ? level : kept));

/** Whether allowing `site` would open something on the blocked list. */
export function isBlocked(blocked: readonly string[], site: string): boolean {
  const below = site.startsWith("*.");
  const host = below ? site.slice(2) : site;
  return blocked.some(entry => entry === "*" || host === entry || host.endsWith(`.${entry}`) || (below && entry.endsWith(`.${host}`)));
}

function mayUse({ role, teams }: Standing, { cloud_use, cloud_use_teams }: CloudPolicy): boolean {
  if (cloud_use === "everyone") return true;
  if (cloud_use !== "teams") return false;
  return role !== "member" || teams.some(({ id, parent }) => cloud_use_teams.includes(id) || (parent !== null && cloud_use_teams.includes(parent)));
}

/** Whether this person may do `action`. `standing` is null for someone who is not in the organization. */
export function can(standing: Standing | null, action: Action, resource: Resource, rules: CloudRules): Answer {
  if (!standing) return "no";
  if ((action === "remove" || action === "remove_key") && resource.madeBy === standing.person) return "yes";

  const team = resource.team ? standing.teams.find(({ id }) => id === resource.team) : undefined;
  if (resource.team && !team && standing.role === "member") return "no";
  const admin = standing.role !== "member" || team?.admin === true;
  const level = (key: LevelKey) => strictest([rules[key], ...[team?.id, team?.parent].map(id => (id && rules.teams[id]?.[key]) || "everyone")]);

  if (action === "lock") return admin ? "yes" : "no";
  if (action === "remove") return admin ? "yes" : "ask";
  if (action === "remove_key") return admin ? "yes" : level("cloud_keys") === "admins" ? "no" : "ask";

  if (!mayUse(standing, rules)) return "no";
  if (action === "use") return "yes";
  if (action === "personal_key") return rules.cloud_personal_keys === "on" ? "yes" : "no";
  if (action === "allow_site" && resource.site && isBlocked(rules.cloud_blocked_sites, resource.site)) return "no";
  if (admin) return "yes";
  const chosen = action === "setup" && resource.locked ? "admins" : level(KEY_OF[action]);
  if (action === "replace_key" && resource.madeBy !== standing.person && chosen === "everyone") return "ask";
  return chosen === "everyone" ? "yes" : chosen === "ask" ? "ask" : "no";
}
