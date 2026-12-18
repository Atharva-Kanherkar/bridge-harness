import { getOrgAccess } from "./directory";
import { publicPolicy, type PublicPolicy, type TelemetryLevel } from "./policy";

export type TotalsVisibility = PublicPolicy["telemetry_member_visibility"];

export type TelemetryScope = "org" | { teams: string[] } | "self" | "none";

export interface TelemetryAccess {
  orgId: string;
  selfId: string;
  scope: TelemetryScope;
  content: boolean;
  totals: TotalsVisibility;
  people: string[] | null;
  summed: string[] | null;
  teams: string[] | null;
  teamsOpen: boolean;
  level: TelemetryLevel;
}

const ORG_ADMIN = new Set(["org_owner", "org_admin"]);

function noAccess(orgId: string, selfId: string, level: TelemetryLevel): TelemetryAccess {
  return { ...onlySelf(orgId, selfId, level), scope: "none", people: [], summed: [] };
}

function onlySelf(orgId: string, selfId: string, level: TelemetryLevel, totals: TotalsVisibility = "own"): TelemetryAccess {
  return { orgId, selfId, scope: "self", content: false, totals, people: [selfId], summed: [selfId], teams: [], teamsOpen: false, level };
}

async function ids(statement: D1PreparedStatement): Promise<string[]> {
  const { results } = await statement.all<{ id: string }>();
  return results.map((row) => row.id);
}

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
    return confirmedSelf ? onlySelf(orgId, personId, level) : noAccess(orgId, personId, level);
  }
}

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

export function mayReadContent(access: TelemetryAccess, personId: string): boolean {
  return inScope(access, personId) && (personId === access.selfId || access.content);
}

export function inScope(access: TelemetryAccess, personId: string): boolean {
  return access.people === null || access.people.includes(personId);
}

export function accessView(access: TelemetryAccess) {
  return { scope: access.scope, content: access.content, totals: access.totals, self_id: access.selfId, level: access.level };
}
