import { getOrgAccess } from "./directory";
import { publicPolicy, type PublicPolicy, type TelemetryLevel } from "./policy";

/**
 * Who may read what of an organization's agent telemetry (#1428). Every
 * telemetry read route asks this one function and passes what it returns into
 * the store query; nothing is filtered after the fact.
 *
 * Roles decide, with two policy switches (#1425): org owners and admins see
 * the whole organization; a team admin sees their teams and every team inside
 * them; a member the organization manages sees themselves, and the totals
 * `telemetry_member_visibility` allows, with nobody else named. A guest sees
 * nothing. A person always sees their own data, content included.
 */

export type TotalsVisibility = PublicPolicy["telemetry_member_visibility"];

/** Whose rows a read may name: `org`, a team subtree, the caller, or nobody. */
export type TelemetryScope = "org" | { teams: string[] } | "self" | "none";

export interface TelemetryAccess {
  orgId: string;
  selfId: string;
  scope: TelemetryScope;
  /** Whether the content of others in scope may be read. The caller's own always may. */
  content: boolean;
  totals: TotalsVisibility;
  /** People whose rows may be listed or opened by id; `null` is everyone. */
  people: string[] | null;
  /** People whose rows the overview may add up; `null` is everyone. */
  summed: string[] | null;
  /** Teams whose totals may be read; `null` is every team, `[]` none. */
  teams: string[] | null;
  /** Whether the teams list is open to the caller at all. */
  teamsOpen: boolean;
  /** The organization's capture level, so an empty read can say why. */
  level: TelemetryLevel;
}

const ORG_ADMIN = new Set(["org_owner", "org_admin"]);

/** Nothing at all, for guests or callers whose eligibility could not be verified. */
function noAccess(orgId: string, selfId: string, level: TelemetryLevel): TelemetryAccess {
  return { ...onlySelf(orgId, selfId, level), scope: "none", people: [], summed: [] };
}

/** Nothing of anyone else, for a caller whose directory reads failed or who is a member. */
function onlySelf(orgId: string, selfId: string, level: TelemetryLevel, totals: TotalsVisibility = "own"): TelemetryAccess {
  return { orgId, selfId, scope: "self", content: false, totals, people: [selfId], summed: [selfId], teams: [], teamsOpen: false, level };
}

async function ids(statement: D1PreparedStatement): Promise<string[]> {
  const { results } = await statement.all<{ id: string }>();
  return results.map((row) => row.id);
}

/** The teams this person administers in the organization, with every team inside them. */
function adminSubtree(db: D1Database, orgId: string, personId: string): Promise<string[]> {
  return ids(
    db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT o.id FROM owners o JOIN memberships m ON m.owner_id = o.id
           WHERE o.org_id = ?1 AND o.kind = 'team' AND o.deleted_at IS NULL
             AND m.person_id = ?2 AND m.role = 'team_admin'
           UNION
           SELECT child.id FROM owners child JOIN tree ON child.parent_owner_id = tree.id
           WHERE child.org_id = ?1 AND child.kind = 'team' AND child.deleted_at IS NULL
         )
         SELECT id FROM tree ORDER BY id`,
      )
      .bind(orgId, personId),
  );
}

/** The teams this person is in, directly, in the organization. */
function ownTeams(db: D1Database, orgId: string, personId: string): Promise<string[]> {
  return ids(
    db
      .prepare(
        `SELECT o.id FROM owners o JOIN memberships m ON m.owner_id = o.id
         WHERE o.org_id = ?1 AND o.kind = 'team' AND o.deleted_at IS NULL AND m.person_id = ?2
         ORDER BY o.id`,
      )
      .bind(orgId, personId),
  );
}

/**
 * The teams whose people include this person: their own, and every team those
 * sit in, for a team counts everyone in the teams inside it (`teamSubtree`).
 */
export function teamsAround(db: D1Database, orgId: string, personId: string): Promise<string[]> {
  return ids(
    db
      .prepare(
        `WITH RECURSIVE up(id, parent) AS (
           SELECT o.id, o.parent_owner_id FROM owners o JOIN memberships m ON m.owner_id = o.id
           WHERE o.org_id = ?1 AND o.kind = 'team' AND o.deleted_at IS NULL AND m.person_id = ?2
           UNION
           SELECT outer_team.id, outer_team.parent_owner_id FROM owners outer_team JOIN up ON outer_team.id = up.parent
           WHERE outer_team.org_id = ?1 AND outer_team.kind = 'team' AND outer_team.deleted_at IS NULL
         )
         SELECT id FROM up ORDER BY id`,
      )
      .bind(orgId, personId),
  );
}

/** Everyone in these teams who is still a member of the organization. */
function peopleIn(db: D1Database, orgId: string, teamIds: string[]): Promise<string[]> {
  if (teamIds.length === 0) return Promise.resolve([]);
  return ids(
    db
      .prepare(
        `SELECT DISTINCT m.person_id AS id
         FROM memberships m
         JOIN owners oo ON oo.org_id = ?1 AND oo.kind = 'org' AND oo.deleted_at IS NULL
         JOIN memberships om ON om.owner_id = oo.id AND om.person_id = m.person_id
         WHERE m.owner_id IN (SELECT value FROM json_each(?2))
         ORDER BY m.person_id`,
      )
      .bind(orgId, JSON.stringify(teamIds)),
  );
}

const union = (...lists: string[][]): string[] => [...new Set(lists.flat())].toSorted();

/**
 * What `personId` may read of `orgId`'s telemetry. Null when they are not in
 * the organization or it does not exist. A failed directory read never grants
 * wider access than already proven: `self` once managed status or team admin
 * ownership is verified, otherwise `none`.
 */
export async function telemetryAccess(db: D1Database, personId: string, orgId: string): Promise<TelemetryAccess | null> {
  const access = await getOrgAccess(db, personId, orgId);
  if (!access) return null;
  const policy = publicPolicy(access.org.policy);
  const level = policy.telemetry_level;
  if (ORG_ADMIN.has(access.role)) {
    return {
      orgId,
      selfId: personId,
      scope: "org",
      content: true,
      totals: "org_totals",
      people: null,
      summed: null,
      teams: null,
      teamsOpen: true,
      level,
    };
  }
  const totals = policy.telemetry_member_visibility;
  let confirmedSelf = false;
  try {
    const managed = await db
      .prepare("SELECT managed_org_id FROM persons WHERE id = ?1")
      .bind(personId)
      .first<{ managed_org_id: string | null }>();
    confirmedSelf = managed?.managed_org_id === orgId;
    const subtree = await adminSubtree(db, orgId, personId);
    if (subtree.length > 0) confirmedSelf = true;
    const mine = totals === "own" ? [] : await ownTeams(db, orgId, personId);
    const mates = totals === "team_totals" ? await peopleIn(db, orgId, mine) : [];
    if (subtree.length > 0) {
      const people = union(await peopleIn(db, orgId, subtree), [personId]);
      return {
        orgId,
        selfId: personId,
        scope: { teams: subtree },
        content: policy.telemetry_content_readers === "org_and_team_admins",
        totals,
        people,
        summed: totals === "org_totals" ? null : union(people, mates),
        teams: union(subtree, mine),
        teamsOpen: true,
        level,
      };
    }
    if (!confirmedSelf) {
      return noAccess(orgId, personId, level);
    }
    return {
      ...onlySelf(orgId, personId, level, totals),
      summed: totals === "org_totals" ? null : union(mates, [personId]),
      teams: mine,
      teamsOpen: totals !== "own",
    };
  } catch {
    // Fail narrow: self only if already proven eligible, never wider for a guest.
    return confirmedSelf ? onlySelf(orgId, personId, level) : noAccess(orgId, personId, level);
  }
}

/**
 * A team of the organization with every team inside it, and the people in
 * them by today's directory (#1429's team filter). Null when the id is not a
 * live team of this organization.
 */
export async function teamSubtree(
  db: D1Database,
  orgId: string,
  teamId: string,
): Promise<{ teams: string[]; people: string[] } | null> {
  const teams = await ids(
    db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM owners WHERE id = ?2 AND org_id = ?1 AND kind = 'team' AND deleted_at IS NULL
           UNION
           SELECT child.id FROM owners child JOIN tree ON child.parent_owner_id = tree.id
           WHERE child.org_id = ?1 AND child.kind = 'team' AND child.deleted_at IS NULL
         )
         SELECT id FROM tree ORDER BY id`,
      )
      .bind(orgId, teamId),
  );
  return teams.length === 0 ? null : { teams, people: await peopleIn(db, orgId, teams) };
}

/** Whether the caller may see the content of `personId`'s work. */
export function mayReadContent(access: TelemetryAccess, personId: string): boolean {
  return inScope(access, personId) && (personId === access.selfId || access.content);
}

/** Whether `personId` is someone the caller may name. */
export function inScope(access: TelemetryAccess, personId: string): boolean {
  return access.people === null || access.people.includes(personId);
}

/** Whether the caller runs telemetry here and so sees people by name: an org owner or admin, or a team admin. */
export const runsTelemetry = (access: TelemetryAccess): boolean => access.scope === "org" || typeof access.scope === "object";

/**
 * The people whose work a figure may add up when it names nobody: everyone in
 * scope for a caller who runs telemetry, and for a member themselves plus
 * whoever the organization's shared totals cover. `null` is everyone.
 */
export const countedPeople = (access: TelemetryAccess): string[] | null => (runsTelemetry(access) ? access.people : access.summed);

/** The teams whose rows the caller may open; `null` is every one. A member's are their own, once totals are shared. */
export const openTeams = (access: TelemetryAccess): string[] | null =>
  access.scope === "org" ? null : typeof access.scope === "object" ? access.scope.teams : (access.teams ?? []);

/** The access as the console reads it. */
export function accessView(access: TelemetryAccess) {
  return { scope: access.scope, content: access.content, totals: access.totals, self_id: access.selfId, level: access.level };
}
