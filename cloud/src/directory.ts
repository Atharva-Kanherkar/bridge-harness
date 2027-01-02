import type { AuditAction } from "./audit";
import { badRequest } from "./http";
import {
  effectiveTelemetry,
  publicPolicy,
  teamShareNeedsAdmin,
  teamCloud,
  teamTelemetryCeiling,
  type EffectiveTelemetry,
  type PublicPolicy,
  type TelemetryLevel,
} from "./policy";
import type { TeamChoices } from "../../shared/cloud-projects/rights";
import type { DisplayHints, TeamCloudPatch } from "./validate";

/**
 * Directory reads and writes in D1. Access is decided here, by membership,
 * on every request: no query reaches an owner's records except through a
 * membership row for the calling person.
 */

export interface Person {
  id: string;
  email: string | null;
  name: string | null;
  avatar_url: string | null;
  managed_org_id: string | null;
  created_at: string;
}

export interface OwnerView {
  id: string;
  kind: "person" | "team" | "org";
  name: string;
  org_id: string | null;
  role: "org_owner" | "org_admin" | "team_admin" | "member";
  parent_owner_id?: string;
  workos_organization_id?: string;
  /** On `org` owners: the organization's policy, so devices learn it each pass. */
  policy?: PublicPolicy;
  /**
   * On `org` owners: what the organization records of the calling person's
   * agent work, after their teams' ceilings. Level 0 for a guest.
   */
  telemetry?: EffectiveTelemetry;
}

export interface Device {
  id: string;
  person_id: string;
  name: string;
  platform: string;
  session_id: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

/** A device as the API shows it: no owner id, no session id. */
export type DeviceView = Omit<Device, "person_id" | "session_id">;

/** How often `last_seen_at` is refreshed at most. */
const LAST_SEEN_INTERVAL_MS = 5 * 60 * 1000;

/** How long a browser sign-in nobody uses stays in the person's device list. */
const IDLE_WEB_DEVICE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Rule 3: an owner inside an organization is visible only to a person who is
 * also a member of that organization's own owner. `?1` is the person.
 */
/** Owner `o` is live and, when it sits in an organization, `person` is still one of that organization's members. */
const visibleOwner = (person: string) => `
  o.deleted_at IS NULL
  AND (
    o.org_id IS NULL
    OR EXISTS (
      SELECT 1 FROM memberships om
      JOIN owners oo ON oo.id = om.owner_id
      JOIN organizations org ON org.id = oo.org_id
      WHERE om.person_id = ${person} AND oo.kind = 'org' AND oo.org_id = o.org_id
        AND oo.deleted_at IS NULL AND org.deleted_at IS NULL
    )
  )`;
const VISIBLE_OWNER = visibleOwner("?1");

export function newOwnerId(): string {
  return `own_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function newOrgId(): string {
  return `org_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Upsert the person and, on their first call, give them a personal owner with
 * them as its only member. D1 runs a batch as one transaction and serializes
 * writes, so two first calls at once still create exactly one owner.
 */
export async function ensurePersonAndOwner(
  db: D1Database,
  personId: string,
  hints: DisplayHints | null,
  now: string,
): Promise<void> {
  const ownerId = newOwnerId();
  await db.batch([
    upsertPerson(db, personId, hints, now),
    db
      .prepare(
        // A person the organization manages gets their own space inside it.
        `INSERT INTO owners (id, kind, name, org_id, created_at)
         SELECT ?1, 'person', 'Personal', (SELECT managed_org_id FROM persons WHERE id = ?3), ?2
         WHERE NOT EXISTS (
           SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = ?3 AND o.kind = 'person' AND o.deleted_at IS NULL
         )`,
      )
      .bind(ownerId, now, personId),
    db
      .prepare(
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at)
         SELECT ?1, ?2, 'member', 'manual', ?3
         WHERE EXISTS (SELECT 1 FROM owners WHERE id = ?1)`,
      )
      .bind(ownerId, personId, now),
  ]);
}

/** Hints overwrite only the fields they carry. */
function upsertPerson(
  db: D1Database,
  personId: string,
  hints: DisplayHints | null,
  now: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO persons (id, email, name, avatar_url, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (id) DO UPDATE SET
         email = coalesce(excluded.email, persons.email),
         name = coalesce(excluded.name, persons.name),
         avatar_url = coalesce(excluded.avatar_url, persons.avatar_url)`,
    )
    .bind(personId, hints?.email ?? null, hints?.name ?? null, hints?.avatar_url ?? null, now);
}

export async function ensurePerson(db: D1Database, personId: string, now: string): Promise<void> {
  await db
    .prepare("INSERT INTO persons (id, created_at) VALUES (?1, ?2) ON CONFLICT (id) DO NOTHING")
    .bind(personId, now)
    .run();
}

export async function getPerson(db: D1Database, personId: string): Promise<Person | null> {
  return db
    .prepare(
      "SELECT id, email, name, avatar_url, managed_org_id, created_at FROM persons WHERE id = ?1",
    )
    .bind(personId)
    .first<Person>();
}

export async function listOwners(db: D1Database, personId: string): Promise<OwnerView[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.kind, o.name, o.org_id, m.role, o.parent_owner_id, org.workos_organization_id,
              org.policy,
              (SELECT p.managed_org_id FROM persons p WHERE p.id = ?1) AS managed_org_id,
              (SELECT parent.kind FROM owners parent WHERE parent.id = o.parent_owner_id) AS parent_kind
       FROM memberships m
       JOIN owners o ON o.id = m.owner_id
       LEFT JOIN organizations org ON org.id = o.org_id
       WHERE m.person_id = ?1 AND ${VISIBLE_OWNER}
       ORDER BY o.created_at, o.id`,
    )
    .bind(personId)
    .all<
      Omit<OwnerView, "parent_owner_id" | "workos_organization_id" | "policy" | "telemetry"> & {
        parent_owner_id: string | null;
        workos_organization_id: string | null;
        policy: string | null;
        managed_org_id: string | null;
        parent_kind: string | null;
      }
    >();
  // Each organization's teams this person is in, with the teams those sit in:
  // a parent team's ceiling covers its sub-teams.
  const teamsByOrg = new Map<string, Set<string>>();
  for (const row of results) {
    if (row.kind !== "team" || !row.org_id) continue;
    const teams = teamsByOrg.get(row.org_id) ?? new Set<string>();
    teams.add(row.id);
    if (row.parent_owner_id && row.parent_kind === "team") teams.add(row.parent_owner_id);
    teamsByOrg.set(row.org_id, teams);
  }
  return results.map((row) => {
    const view: OwnerView = {
      id: row.id,
      kind: row.kind,
      name: row.name,
      org_id: row.org_id,
      role: row.role,
    };
    if (row.parent_owner_id) view.parent_owner_id = row.parent_owner_id;
    if (row.kind === "org" && row.workos_organization_id) {
      view.workos_organization_id = row.workos_organization_id;
    }
    if (row.kind === "org") {
      const stored = parsePolicy(row.policy);
      view.policy = publicPolicy(stored);
      if (row.org_id) {
        view.telemetry = effectiveTelemetry(
          stored,
          teamsByOrg.get(row.org_id) ?? [],
          row.managed_org_id === row.org_id,
        );
      }
    }
    return view;
  });
}

/**
 * Whose telemetry a batch is, from the directory alone (#1424 rule 4): the
 * organization that manages the person, its stored policy, and the person's
 * teams in it with the teams those sit in. Null when no live organization
 * manages the person or they are no longer one of its members, the same
 * people `/v1/me` tells Off.
 */
export interface TelemetrySource {
  orgId: string;
  policy: OrgPolicy;
  teamIds: string[];
}

export async function telemetrySource(db: D1Database, personId: string): Promise<TelemetrySource | null> {
  const org = await db
    .prepare(
      `SELECT p.managed_org_id AS org_id, org.policy
       FROM persons p
       JOIN organizations org ON org.id = p.managed_org_id AND org.deleted_at IS NULL
       JOIN owners o ON o.org_id = org.id AND o.kind = 'org'
       JOIN memberships m ON m.owner_id = o.id AND m.person_id = p.id
       WHERE p.id = ?1 AND ${VISIBLE_OWNER}`,
    )
    .bind(personId)
    .first<{ org_id: string; policy: string | null }>();
  if (!org) return null;
  const { results } = await db
    .prepare(
      `SELECT o.id, o.parent_owner_id,
              (SELECT parent.kind FROM owners parent
               WHERE parent.id = o.parent_owner_id AND parent.deleted_at IS NULL) AS parent_kind
       FROM memberships m
       JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind = 'team' AND ${VISIBLE_OWNER}`,
    )
    .bind(personId, org.org_id)
    .all<{ id: string; parent_owner_id: string | null; parent_kind: string | null }>();
  const teamIds = new Set<string>();
  for (const row of results) {
    teamIds.add(row.id);
    if (row.parent_owner_id && row.parent_kind === "team") teamIds.add(row.parent_owner_id);
  }
  return { orgId: org.org_id, policy: parsePolicy(org.policy), teamIds: [...teamIds].toSorted() };
}

/** People one `telemetrySources` query pair takes, so its JSON parameter stays small. */
const SOURCES_AT_ONCE = 500;

/**
 * `telemetrySource` for many people at once: one D1 batch per 500 people
 * however many there are, so a request naming a thousand people stays far
 * under the Worker's limit on D1 queries. People with no source are absent.
 */
export async function telemetrySources(db: D1Database, personIds: readonly string[]): Promise<Map<string, TelemetrySource>> {
  const sources = new Map<string, TelemetrySource>();
  const unique = [...new Set(personIds)];
  for (let start = 0; start < unique.length; start += SOURCES_AT_ONCE) {
    const ids = JSON.stringify(unique.slice(start, start + SOURCES_AT_ONCE));
    const [orgs, teams] = await db.batch([
      db
        .prepare(
          `SELECT p.id AS person_id, p.managed_org_id AS org_id, org.policy
           FROM persons p
           JOIN organizations org ON org.id = p.managed_org_id AND org.deleted_at IS NULL
           JOIN owners o ON o.org_id = org.id AND o.kind = 'org'
           JOIN memberships m ON m.owner_id = o.id AND m.person_id = p.id
           WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${visibleOwner("p.id")}`,
        )
        .bind(ids),
      db
        .prepare(
          `SELECT m.person_id, o.id, o.parent_owner_id,
                  (SELECT parent.kind FROM owners parent
                   WHERE parent.id = o.parent_owner_id AND parent.deleted_at IS NULL) AS parent_kind
           FROM memberships m
           JOIN persons p ON p.id = m.person_id
           JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id IN (SELECT value FROM json_each(?1)) AND o.org_id = p.managed_org_id AND o.kind = 'team'
             AND ${visibleOwner("m.person_id")}`,
        )
        .bind(ids),
    ]);
    const teamIds = new Map<string, Set<string>>();
    for (const row of (teams?.results ?? []) as { person_id: string; id: string; parent_owner_id: string | null; parent_kind: string | null }[]) {
      const mine = teamIds.get(row.person_id) ?? new Set<string>();
      mine.add(row.id);
      if (row.parent_owner_id && row.parent_kind === "team") mine.add(row.parent_owner_id);
      teamIds.set(row.person_id, mine);
    }
    for (const row of (orgs?.results ?? []) as { person_id: string; org_id: string; policy: string | null }[]) {
      sources.set(row.person_id, {
        orgId: row.org_id,
        policy: parsePolicy(row.policy),
        teamIds: [...(teamIds.get(row.person_id) ?? [])].toSorted(),
      });
    }
  }
  return sources;
}

export type Role = OwnerView["role"];
const ORG_ADMIN_ROLES: readonly Role[] = ["org_owner", "org_admin"];

/** What a person may do with one owner. */
export interface OwnerAccess {
  owner: {
    id: string;
    kind: "person" | "team" | "org";
    name: string;
    org_id: string | null;
    parent_owner_id: string | null;
  };
  /** Their own membership in this owner; null when they reach it as an org admin. */
  role: Role | null;
  /** Their membership role in the owner's organization, if any. */
  orgRole: Role | null;
  /** May push to it. Reading is implied: no access at all is null. */
  canWrite: boolean;
  /** The policy of the organization the owner sits in; null outside one. */
  policy: PublicPolicy | null;
}

/**
 * The owner if the person may use it, else null, which callers answer with
 * 404. Rule 4, on every request:
 *
 * - a member reads the owner they belong to;
 * - an organization's `org_owner` and `org_admin` also read its org owner
 *   and every team in it, but never a person's own owner (rule 5);
 * - a personal owner is written by its member, an org owner by its
 *   `org_owner` and `org_admin`, a team by its `team_admin` and the
 *   organization's `org_owner` and `org_admin`. A plain member only reads a
 *   team or organization.
 */
export async function ownerAccess(
  db: D1Database,
  personId: string,
  ownerId: string,
): Promise<OwnerAccess | null> {
  const row = await db
    .prepare(
      `SELECT o.id, o.kind, o.name, o.org_id, o.parent_owner_id,
         (SELECT m.role FROM memberships m WHERE m.owner_id = o.id AND m.person_id = ?1) AS role,
         (SELECT om.role FROM memberships om JOIN owners oo ON oo.id = om.owner_id
          WHERE om.person_id = ?1 AND oo.kind = 'org' AND oo.org_id = o.org_id
            AND oo.deleted_at IS NULL) AS org_role,
         (SELECT org.policy FROM organizations org WHERE org.id = o.org_id) AS org_policy
       FROM owners o
       WHERE o.id = ?2 AND ${VISIBLE_OWNER}`,
    )
    .bind(personId, ownerId)
    .first<{
      id: string;
      kind: "person" | "team" | "org";
      name: string;
      org_id: string | null;
      parent_owner_id: string | null;
      role: Role | null;
      org_role: Role | null;
      org_policy: string | null;
    }>();
  if (!row) return null;
  const { role, org_role: orgRole, org_policy: orgPolicy, ...owner } = row;
  const orgAdmin = orgRole !== null && ORG_ADMIN_ROLES.includes(orgRole) && owner.kind !== "person";
  if (role === null && !orgAdmin) return null;
  const canWrite =
    owner.kind === "person"
      ? role !== null
      : owner.kind === "org"
        ? orgAdmin
        : role === "team_admin" || orgAdmin;
  const policy = owner.org_id === null ? null : publicPolicy(parsePolicy(orgPolicy));
  return { owner, role, orgRole, canWrite, policy };
}

// ---------------------------------------------------------------- org mode

/** Who made a change, for its audit row. */
/**
 * A change an agent proposed in a Bridge chat and the person approved there.
 * The person is still the actor; this only says where it came from.
 */
export interface AgentStamp {
  via: "bridge-org";
  chatId: string;
}

export interface Actor {
  personId: string;
  deviceId: string | null;
  agent?: AgentStamp | null;
}

/** An actor as an audit row holds it: no person for a change the directory made. */
export interface AuditActor {
  personId: string | null;
  deviceId: string | null;
  agent?: AgentStamp | null;
}

const CHAT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * The agent stamp a request carries (`x-bridge-via: bridge-org` and
 * `x-bridge-chat`), or null for a person's own change. A malformed stamp is
 * refused rather than dropped, so an audit row never claims less than was sent.
 */
export function agentStampOf(request: Request): AgentStamp | null {
  const via = request.headers.get("x-bridge-via");
  const chat = request.headers.get("x-bridge-chat");
  if (via === null && chat === null) return null;
  if (via !== "bridge-org") throw badRequest("x-bridge-via: bridge-org");
  if (chat === null || !CHAT_ID.test(chat)) throw badRequest("x-bridge-chat: a chat id");
  return { via, chatId: chat };
}

/** An audit row's detail with the agent stamp, when the change came through one. */
export function stampedDetail(detail: Record<string, unknown>, actor: AuditActor): Record<string, unknown> {
  return actor.agent ? { ...detail, via: actor.agent.via, chat_id: actor.agent.chatId } : detail;
}

export function newAuditId(): string {
  return `aud_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * An audit row for `targetId`, an owner, taking its `org_id` from the owner.
 * `onlyIf` is SQL that decides, inside the same batch, whether the change it
 * records happened; it sees the row the previous statement wrote.
 */
export function auditStatement(
  db: D1Database,
  event: { action: AuditAction; targetId: string; detail: Record<string, unknown> },
  actor: AuditActor,
  now: string,
  onlyIf: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_events
         (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, o.org_id, ?2, ?3, ?4, 'owner', o.id, ?5, ?6
       FROM owners o WHERE o.id = ?7 AND ${onlyIf}`,
    )
    .bind(
      newAuditId(),
      actor.personId,
      actor.deviceId,
      event.action,
      JSON.stringify(stampedDetail(event.detail, actor)),
      now,
      event.targetId,
    );
}

/**
 * Make a team under `parentOwnerId`, which must be the org owner or a live
 * team of `orgId`. The team takes its `org_id` from the parent, so a team
 * never sits in a different organization from its parent (rule 3). Null
 * when the parent does not qualify; nothing is written then.
 */
export async function createTeam(
  db: D1Database,
  input: {
    orgId: string;
    parentOwnerId: string;
    name: string;
    directoryGroupId?: string | null;
    shareRequiresApproval?: boolean;
    /** The team's own telemetry ceiling; absent or null follows the organization. */
    telemetryLevel?: TelemetryLevel | null;
  },
  actor: Actor,
  now: string,
): Promise<string | null> {
  const id = newOwnerId();
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO owners (id, kind, name, org_id, parent_owner_id, directory_group_id, created_at)
         SELECT ?1, 'team', ?2, p.org_id, p.id, ?3, ?4
         FROM owners p JOIN organizations org ON org.id = p.org_id
         WHERE p.id = ?5 AND p.org_id = ?6 AND p.kind IN ('org', 'team')
           AND p.deleted_at IS NULL AND org.deleted_at IS NULL`,
      )
      .bind(id, input.name, input.directoryGroupId ?? null, now, input.parentOwnerId, input.orgId),
    auditStatement(
      db,
      { action: "team.create", targetId: id, detail: { parent_owner_id: input.parentOwnerId } },
      actor,
      now,
      "changes() = 1",
    ),
    ...(input.shareRequiresApproval !== undefined
      ? [patchTeamApproval(db, input.orgId, id, input.shareRequiresApproval)]
      : []),
    ...(input.telemetryLevel !== undefined && input.telemetryLevel !== null
      ? teamTelemetryStatements(db, input.orgId, id, null, input.telemetryLevel, actor, now)
      : []),
  ]);
  return inserted?.meta.changes === 1 ? id : null;
}

/**
 * Set or clear a team's telemetry ceiling, with its `policy.telemetry_changed`
 * row. `null` removes it (JSON merge patch), so the team follows the
 * organization again.
 */
function teamTelemetryStatements(
  db: D1Database,
  orgId: string,
  teamOwnerId: string,
  before: TelemetryLevel | null,
  after: TelemetryLevel | null,
  actor: Actor,
  now: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE organizations SET policy = json_set(policy, '$.team_telemetry_level',
           json_patch(COALESCE(json_extract(policy, '$.team_telemetry_level'), '{}'), ?3))
         WHERE id = ?1 AND deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM owners WHERE id = ?2 AND org_id = ?1 AND deleted_at IS NULL)`,
      )
      .bind(orgId, teamOwnerId, JSON.stringify({ [teamOwnerId]: after })),
    auditStatement(
      db,
      { action: "policy.telemetry_changed", targetId: teamOwnerId, detail: { team_owner_id: teamOwnerId, before, after } },
      actor,
      now,
      "changes() = 1",
    ),
  ];
}

/** Set or clear a team's own choices for its cloud projects, with the `team.cloud_change` row that says so. */
function teamCloudStatements(
  db: D1Database,
  orgId: string,
  teamOwnerId: string,
  patch: TeamCloudPatch,
  before: TeamChoices,
  after: TeamChoices,
  actor: Actor,
  now: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE organizations SET policy = json_patch(policy, ?3)
         WHERE id = ?1 AND deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM owners WHERE id = ?2 AND org_id = ?1 AND deleted_at IS NULL)`,
      )
      .bind(orgId, teamOwnerId, JSON.stringify({ team_cloud: { [teamOwnerId]: patch } })),
    auditStatement(
      db,
      { action: "team.cloud_change", targetId: teamOwnerId, detail: { before, after } },
      actor,
      now,
      "changes() = 1",
    ),
  ];
}

/** The roles each kind of owner takes. A personal owner has one member, made on first sign-in. */
const ROLES_FOR: Record<"org" | "team", readonly Role[]> = {
  org: ["org_owner", "org_admin", "member"],
  team: ["team_admin", "member"],
};

/**
 * Add a person to an organization or team owner. A team membership needs a
 * membership in the team's organization (rule 3), and the role must fit the
 * owner. False when refused or already a member; nothing is written then.
 */
export async function addMembership(
  db: D1Database,
  input: { ownerId: string; personId: string; role: Role; source: "manual" | "directory" },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const [inserted] = await db.batch(addMembershipStatements(db, input, actor, now));
  return inserted?.meta.changes === 1;
}

export function addMembershipStatements(
  db: D1Database,
  input: { ownerId: string; personId: string; role: Role; source: "manual" | "directory" },
  actor: AuditActor,
  now: string,
  invitationId?: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at)
         SELECT o.id, ?2, ?3, ?4, ?5
         FROM owners o JOIN organizations org ON org.id = o.org_id
         WHERE o.id = ?1 AND o.deleted_at IS NULL AND org.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM persons WHERE id = ?2)
           AND (?6 IS NULL OR EXISTS (
             SELECT 1 FROM json_each(org.policy, '$.pending_invites')
             WHERE json_extract(value, '$.invitation_id') = ?6))
           AND (
             (o.kind = 'org' AND ?3 IN (${ROLES_FOR.org.map((r) => `'${r}'`).join(", ")}))
             OR (o.kind = 'team' AND ?3 IN (${ROLES_FOR.team.map((r) => `'${r}'`).join(", ")})
               AND EXISTS (
                 SELECT 1 FROM memberships om JOIN owners oo ON oo.id = om.owner_id
                 WHERE om.person_id = ?2 AND oo.kind = 'org' AND oo.org_id = o.org_id
                   AND oo.deleted_at IS NULL))
           )
         ON CONFLICT (owner_id, person_id) DO NOTHING`,
      )
      .bind(input.ownerId, input.personId, input.role, input.source, now, invitationId ?? null),
    auditStatement(
      db,
      {
        action: "membership.add",
        targetId: input.ownerId,
        detail: { person_id: input.personId, role: input.role, source: input.source },
      },
      actor,
      now,
      "changes() = 1",
    ),
  ];
}

/**
 * End a person's membership in an organization or team owner. Leaving the
 * organization also ends their memberships in its teams, which need it
 * (rule 3). Their next request for any of those owners is a 404. False when
 * there was no such membership.
 */
/**
 * Bump `persons.authz_epoch` so viewer tickets and page sockets minted before
 * a narrowing change are refused. Runs only when the statement before it in
 * the batch changed a row.
 */
export function bumpAuthzEpoch(db: D1Database, personId: string): D1PreparedStatement {
  return db.prepare("UPDATE persons SET authz_epoch = authz_epoch + 1 WHERE id = ?1 AND changes() > 0").bind(personId);
}

/** Bump every member of an owner that is about to lose them all. */
export function bumpMembersAuthzEpoch(db: D1Database, ownerId: string): D1PreparedStatement {
  return db
    .prepare("UPDATE persons SET authz_epoch = authz_epoch + 1 WHERE id IN (SELECT person_id FROM memberships WHERE owner_id = ?1)")
    .bind(ownerId);
}

export async function removeMembership(
  db: D1Database,
  input: { ownerId: string; personId: string; expectedRole?: Role; leave?: boolean },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const [removed] = await db.batch([
    db
      .prepare(
        `DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2
           AND owner_id IN (SELECT id FROM owners WHERE kind IN ('org', 'team') AND deleted_at IS NULL)
           AND (?3 IS NULL OR role = ?3)
           AND (role <> 'org_owner' OR EXISTS (
             SELECT 1 FROM memberships WHERE owner_id = ?1 AND person_id <> ?2 AND role = 'org_owner'
           ))`,
      )
      .bind(input.ownerId, input.personId, input.expectedRole ?? null),
    bumpAuthzEpoch(db, input.personId),
    auditStatement(
      db,
      { action: input.leave ? "membership.leave" : "membership.remove", targetId: input.ownerId, detail: { person_id: input.personId } },
      actor,
      now,
      "changes() = 1",
    ),
    db
      .prepare(
        `DELETE FROM memberships WHERE person_id = ?2 AND owner_id IN (
           SELECT t.id FROM owners t JOIN owners org ON org.org_id = t.org_id
           WHERE org.id = ?1 AND org.kind = 'org' AND t.kind = 'team')
         AND NOT EXISTS (SELECT 1 FROM memberships WHERE owner_id = ?1 AND person_id = ?2)`,
      )
      .bind(input.ownerId, input.personId),
  ]);
  return removed?.meta.changes === 1;
}

export async function countMembers(db: D1Database, ownerId: string): Promise<number> {
  const row = await db
    .prepare("SELECT count(*) AS n FROM memberships WHERE owner_id = ?1")
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * The owner is gone as a whole: mark it deleted and drop its memberships, so
 * no one is served it again. Its records were wiped before this runs.
 */
export async function markOwnerDeleted(db: D1Database, ownerId: string, now: string): Promise<void> {
  await db.batch([
    db.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL").bind(ownerId, now),
    bumpMembersAuthzEpoch(db, ownerId),
    db.prepare("DELETE FROM memberships WHERE owner_id = ?1").bind(ownerId),
  ]);
}

export interface PendingInvite {
  invitation_id: string;
  email: string;
  role: "org_admin" | "member";
  team_owner_id: string | null;
  team_role: "team_admin" | "member";
  invited_by: string;
  created_at: string;
}

export interface OrgPolicy {
  pending_invites?: PendingInvite[];
  team_share_approval?: Record<string, boolean>;
  /** Each team's own telemetry ceiling (`0..4`); absent follows the organization. */
  team_telemetry_level?: Record<string, number>;
  /** Each team's stricter choices for its cloud projects (`teamCloud`). */
  team_cloud?: unknown;
  [key: string]: unknown;
}

export function parsePolicy(raw: string | null | undefined): OrgPolicy {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as OrgPolicy;
    }
  } catch {
    // Fall back to empty policy.
  }
  return {};
}

export interface OrganizationView {
  id: string;
  name: string;
  workos_organization_id: string | null;
  created_at: string;
}

export interface OrgAccess {
  org: OrganizationView & { policy: OrgPolicy };
  orgOwnerId: string;
  role: Role;
}

export async function getOrgAccess(
  db: D1Database,
  personId: string,
  orgId: string,
): Promise<OrgAccess | null> {
  const row = await db
    .prepare(
      `SELECT org.id, org.name, org.workos_organization_id, org.policy, org.created_at,
              oo.id AS org_owner_id, m.role
       FROM organizations org
       JOIN owners oo ON oo.org_id = org.id AND oo.kind = 'org' AND oo.deleted_at IS NULL
       JOIN memberships m ON m.owner_id = oo.id AND m.person_id = ?1
       WHERE org.id = ?2 AND org.deleted_at IS NULL`,
    )
    .bind(personId, orgId)
    .first<{
      id: string;
      name: string;
      workos_organization_id: string | null;
      policy: string;
      created_at: string;
      org_owner_id: string;
      role: Role;
    }>();
  if (!row) return null;
  return {
    org: {
      id: row.id,
      name: row.name,
      workos_organization_id: row.workos_organization_id,
      policy: parsePolicy(row.policy),
      created_at: row.created_at,
    },
    orgOwnerId: row.org_owner_id,
    role: row.role,
  };
}

/**
 * What an organization starts with, where that is not the default an absent
 * key reads as: members see its totals, with nobody named. It is stored, not
 * made the default, so no organization already running starts sharing more
 * than its admins chose.
 */
const NEW_ORG_POLICY: OrgPolicy = { telemetry_member_visibility: "org_totals" };

export async function createOrganization(
  db: D1Database,
  input: { name: string; workosOrganizationId: string },
  actor: Actor,
  now: string,
): Promise<{ organization: OrganizationView; owner: OwnerView }> {
  const orgId = newOrgId();
  const orgOwnerId = newOwnerId();
  await db.batch([
    db
      .prepare(
        `INSERT INTO organizations (id, name, workos_organization_id, policy, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(orgId, input.name, input.workosOrganizationId, JSON.stringify(NEW_ORG_POLICY), now),
    db
      .prepare(
        `INSERT INTO owners (id, kind, name, org_id, created_at)
         VALUES (?1, 'org', ?2, ?3, ?4)`,
      )
      .bind(orgOwnerId, input.name, orgId, now),
    db
      .prepare(
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at)
         VALUES (?1, ?2, 'org_owner', 'manual', ?3)`,
      )
      .bind(orgOwnerId, actor.personId, now),
    db
      .prepare(
        `INSERT INTO audit_events
           (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, ?3, ?4, 'organization.create', 'organization', ?2, ?5, ?6)`,
      )
      .bind(
        newAuditId(),
        orgId,
        actor.personId,
        actor.deviceId,
        JSON.stringify(stampedDetail({ owner_id: orgOwnerId }, actor)),
        now,
      ),
  ]);
  return {
    organization: {
      id: orgId,
      name: input.name,
      workos_organization_id: input.workosOrganizationId,
      created_at: now,
    },
    owner: {
      id: orgOwnerId,
      kind: "org",
      name: input.name,
      org_id: orgId,
      role: "org_owner",
      workos_organization_id: input.workosOrganizationId,
    },
  };
}

export interface TeamView {
  id: string;
  name: string;
  org_id: string;
  parent_owner_id: string;
  share_requires_approval: boolean;
  /** The team's own telemetry ceiling; `null` follows the organization. */
  telemetry_level: TelemetryLevel | null;
  /** The team's own choices for its cloud projects, each at least as strict as the organization's. */
  cloud: TeamChoices;
  /** A directory group owns it: renames, deletions and invites go through the identity provider. */
  directory_managed: boolean;
  created_at: string;
}

export async function listOrgTeams(db: D1Database, orgId: string, policy: OrgPolicy): Promise<TeamView[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, org_id, parent_owner_id, directory_group_id, created_at
       FROM owners
       WHERE org_id = ?1 AND kind = 'team' AND deleted_at IS NULL
       ORDER BY created_at, id`,
    )
    .bind(orgId)
    .all<{
      id: string;
      name: string;
      org_id: string;
      parent_owner_id: string;
      directory_group_id: string | null;
      created_at: string;
    }>();
  return results.map(({ directory_group_id, ...row }) => ({
    ...row,
    share_requires_approval: teamShareNeedsAdmin(policy, row.id),
    telemetry_level: teamTelemetryCeiling(policy, row.id),
    cloud: teamCloud(policy, row.id),
    directory_managed: directory_group_id !== null,
  }));
}

export type CreateTeamResult =
  | { kind: "created"; team: TeamView }
  | { kind: "invalid_parent" | "nesting_limit" };

/**
 * Create a team with the 1-level nesting limit enforced: parent must be the
 * organization owner, or a team whose own parent is the organization owner.
 */
export async function createTeamChecked(
  db: D1Database,
  input: {
    orgId: string;
    parentOwnerId: string;
    name: string;
    /** Absent: the team follows the organization's default. */
    shareRequiresApproval: boolean | undefined;
    telemetryLevel?: TelemetryLevel | null;
    currentPolicy: OrgPolicy;
  },
  actor: Actor,
  now: string,
): Promise<CreateTeamResult> {
  const parent = await db
    .prepare(
      `SELECT o.id, o.kind, o.org_id, o.parent_owner_id,
              (SELECT gp.kind FROM owners gp WHERE gp.id = o.parent_owner_id AND gp.deleted_at IS NULL) AS grandparent_kind
       FROM owners o
       WHERE o.id = ?1 AND o.org_id = ?2 AND o.deleted_at IS NULL`,
    )
    .bind(input.parentOwnerId, input.orgId)
    .first<{
      id: string;
      kind: string;
      org_id: string;
      parent_owner_id: string | null;
      grandparent_kind: string | null;
    }>();
  if (!parent || (parent.kind !== "org" && parent.kind !== "team")) {
    return { kind: "invalid_parent" };
  }
  if (parent.kind === "team" && parent.grandparent_kind !== "org") {
    return { kind: "nesting_limit" };
  }
  const teamId = await createTeam(
    db,
    {
      orgId: input.orgId, parentOwnerId: input.parentOwnerId, name: input.name,
      shareRequiresApproval: input.shareRequiresApproval,
      telemetryLevel: input.telemetryLevel ?? null,
    },
    actor,
    now,
  );
  if (!teamId) return { kind: "invalid_parent" };
  return {
    kind: "created",
    team: {
      id: teamId,
      name: input.name,
      org_id: input.orgId,
      parent_owner_id: input.parentOwnerId,
      share_requires_approval:
        input.shareRequiresApproval ?? publicPolicy(input.currentPolicy).share_needs_team_admin,
      telemetry_level: input.telemetryLevel ?? null,
      cloud: {},
      directory_managed: false,
      created_at: now,
    },
  };
}

/**
 * Set a team's own `share_requires_approval`. `false` is kept, not removed:
 * it is the team's own answer and outranks the organization's default.
 */
function patchTeamApproval(db: D1Database, orgId: string, teamOwnerId: string, required: boolean): D1PreparedStatement {
  return db.prepare(
    `UPDATE organizations SET policy = json_set(policy, '$.team_share_approval',
       json_patch(COALESCE(json_extract(policy, '$.team_share_approval'), '{}'), ?3))
     WHERE id = ?1 AND deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM owners WHERE id = ?2 AND org_id = ?1 AND deleted_at IS NULL)`,
  ).bind(orgId, teamOwnerId, JSON.stringify({ [teamOwnerId]: required }));
}

export async function updateTeam(
  db: D1Database,
  input: {
    orgId: string;
    teamOwnerId: string;
    name?: string;
    shareRequiresApproval?: boolean;
    /** `null` clears the ceiling. */
    telemetryLevel?: TelemetryLevel | null;
    /** `null` clears a choice. */
    cloud?: TeamCloudPatch;
    currentPolicy: OrgPolicy;
  },
  actor: Actor,
  now: string,
): Promise<TeamView | null> {
  const existing = await db
    .prepare(
      `SELECT id, name, org_id, parent_owner_id, directory_group_id, created_at
       FROM owners
       WHERE id = ?1 AND org_id = ?2 AND kind = 'team' AND deleted_at IS NULL`,
    )
    .bind(input.teamOwnerId, input.orgId)
    .first<{
      id: string;
      name: string;
      org_id: string;
      parent_owner_id: string;
      directory_group_id: string | null;
      created_at: string;
    }>();
  if (!existing) return null;

  const nextName = input.name ?? existing.name;
  const currentApproval = teamShareNeedsAdmin(input.currentPolicy, existing.id);
  const nextApproval = input.shareRequiresApproval ?? currentApproval;
  const currentCeiling = teamTelemetryCeiling(input.currentPolicy, existing.id);
  const nextCeiling = input.telemetryLevel === undefined ? currentCeiling : input.telemetryLevel;

  const statements: D1PreparedStatement[] = [];
  if (input.name !== undefined) {
    statements.push(
      db
        .prepare("UPDATE owners SET name = ?2 WHERE id = ?1 AND deleted_at IS NULL")
        .bind(existing.id, nextName),
    );
  }
  if (input.shareRequiresApproval !== undefined) {
    statements.push(patchTeamApproval(db, input.orgId, existing.id, nextApproval));
  }
  if (input.name !== undefined || input.shareRequiresApproval !== undefined) {
    statements.push(
      auditStatement(
        db,
        {
          action: input.name !== undefined && input.shareRequiresApproval === undefined ? "team.rename" : "team.update",
          targetId: existing.id,
          detail: {
            ...(input.name !== undefined ? { renamed: true } : {}),
            ...(input.shareRequiresApproval !== undefined
              ? { share_requires_approval: nextApproval }
              : {}),
          },
        },
        actor,
        now,
        "1 = 1",
      ),
    );
  }
  if (nextCeiling !== currentCeiling) {
    statements.push(...teamTelemetryStatements(db, input.orgId, existing.id, currentCeiling, nextCeiling, actor, now));
  }
  const currentCloud = teamCloud(input.currentPolicy, existing.id);
  const nextCloud = Object.fromEntries(
    Object.entries({ ...currentCloud, ...input.cloud }).filter(([, level]) => level !== null),
  ) as TeamChoices;
  if (input.cloud && JSON.stringify(nextCloud) !== JSON.stringify(currentCloud)) {
    statements.push(...teamCloudStatements(db, input.orgId, existing.id, input.cloud, currentCloud, nextCloud, actor, now));
  }
  if (statements.length > 0) await db.batch(statements);
  return {
    id: existing.id,
    name: nextName,
    org_id: existing.org_id,
    parent_owner_id: existing.parent_owner_id,
    share_requires_approval: nextApproval,
    telemetry_level: nextCeiling,
    cloud: nextCloud,
    directory_managed: existing.directory_group_id !== null,
    created_at: existing.created_at,
  };
}

export async function listChildTeams(
  db: D1Database,
  orgId: string,
  parentOwnerId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT id FROM owners
       WHERE org_id = ?1 AND parent_owner_id = ?2 AND kind = 'team' AND deleted_at IS NULL
       ORDER BY id`,
    )
    .bind(orgId, parentOwnerId)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}

export async function markTeamsDeleted(
  db: D1Database,
  input: {
    orgId: string;
    teamOwnerId: string;
    deletedOwnerIds: string[];
    cascade: boolean;
  },
  actor: Actor,
  now: string,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const ownerId of input.deletedOwnerIds) {
    statements.push(
      db
        .prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL")
        .bind(ownerId, now),
      bumpMembersAuthzEpoch(db, ownerId),
      db.prepare("DELETE FROM memberships WHERE owner_id = ?1").bind(ownerId),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE organizations SET policy = json_set(
           policy,
           '$.team_share_approval', json_patch(COALESCE(json_extract(policy, '$.team_share_approval'), '{}'), ?2),
           '$.team_telemetry_level', json_patch(COALESCE(json_extract(policy, '$.team_telemetry_level'), '{}'), ?2),
           '$.team_cloud', json_patch(COALESCE(json_extract(policy, '$.team_cloud'), '{}'), ?2),
           '$.cloud_use_teams', (
             SELECT json_group_array(chosen.value) FROM json_each(policy, '$.cloud_use_teams') chosen
             WHERE NOT EXISTS (SELECT 1 FROM json_each(?2) teams WHERE teams.key = chosen.value)
           ),
           '$.pending_invites', (
             SELECT json_group_array(json(invites.value)) FROM json_each(policy, '$.pending_invites') invites
             WHERE NOT EXISTS (SELECT 1 FROM json_each(?2) teams WHERE teams.key = json_extract(invites.value, '$.team_owner_id'))
           )
         ) WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(input.orgId, JSON.stringify(Object.fromEntries(input.deletedOwnerIds.map(id => [id, null])))),
    db
      .prepare(
        `INSERT INTO audit_events
           (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, ?3, ?4, 'team.delete', 'owner', ?5, ?6, ?7)`,
      )
      .bind(
        newAuditId(),
        input.orgId,
        actor.personId,
        actor.deviceId,
        input.teamOwnerId,
        JSON.stringify(stampedDetail({ cascade: input.cascade, deleted_owner_ids: input.deletedOwnerIds }, actor)),
        now,
      ),
  );
  await db.batch(statements);
}

export interface MemberView {
  person_id: string;
  email: string | null;
  name: string | null;
  avatar_url: string | null;
  role: Role;
  source: string;
  created_at: string;
}

export async function listOwnerMembers(db: D1Database, ownerId: string): Promise<MemberView[]> {
  const { results } = await db
    .prepare(
      `SELECT m.person_id, p.email, p.name, p.avatar_url, m.role, m.source, m.created_at
       FROM memberships m
       JOIN persons p ON p.id = m.person_id
       WHERE m.owner_id = ?1
       ORDER BY m.created_at, m.person_id`,
    )
    .bind(ownerId)
    .all<MemberView>();
  return results;
}

export interface PersonView {
  person_id: string;
  email: string | null;
  name: string | null;
  role: Role;
  source: string;
  /**
   * The organization manages this person through its directory or SSO. Their
   * removal is refused (`409 directory_managed`); their role is not.
   */
  managed: boolean;
  /** The directory owns this membership: role changes and removal are refused. */
  directory_managed: boolean;
  created_at: string;
  teams: { owner_id: string; name: string; role: Role; source: string; directory_managed: boolean }[];
}

/**
 * Every member of an organization's own owner, with their memberships in its
 * live teams, in two reads. For the org owner and org admins, who can already
 * read each of these lists one owner at a time.
 */
export async function listOrgPeople(db: D1Database, orgId: string, orgOwnerId: string): Promise<PersonView[]> {
  const [people, teams] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT m.person_id, p.email, p.name, m.role, m.source, m.created_at,
                p.managed_org_id IS NOT NULL AND p.managed_org_id = ?2 AS managed
         FROM memberships m
         JOIN persons p ON p.id = m.person_id
         WHERE m.owner_id = ?1
         ORDER BY m.created_at, m.person_id`,
      )
      .bind(orgOwnerId, orgId),
    db
      .prepare(
        `SELECT m.person_id, o.id AS owner_id, o.name, m.role, m.source
         FROM memberships m
         JOIN owners o ON o.id = m.owner_id
         WHERE o.org_id = ?1 AND o.kind = 'team' AND o.deleted_at IS NULL
         ORDER BY o.created_at, o.id`,
      )
      .bind(orgId),
  ]);
  const byPerson = new Map<string, PersonView["teams"]>();
  for (const row of (teams?.results ?? []) as { person_id: string; owner_id: string; name: string; role: Role; source: string }[]) {
    const list = byPerson.get(row.person_id) ?? [];
    list.push({
      owner_id: row.owner_id,
      name: row.name,
      role: row.role,
      source: row.source,
      directory_managed: row.source === "directory",
    });
    byPerson.set(row.person_id, list);
  }
  const rows = (people?.results ?? []) as (Omit<PersonView, "managed" | "directory_managed" | "teams"> & {
    managed: number;
  })[];
  // The same rule `refuseDirectoryMembership` applies in `orgs.ts`.
  return rows.map((row) => ({
    ...row,
    managed: row.managed === 1,
    directory_managed: row.source === "directory",
    teams: byPerson.get(row.person_id) ?? [],
  }));
}

/** An organization's domains, verified or not. */
export async function listOrgDomains(db: D1Database, orgId: string): Promise<{ domain: string; verified: boolean }[]> {
  const { results } = await db
    .prepare("SELECT domain, verified_at FROM organization_domains WHERE org_id = ?1 ORDER BY domain")
    .bind(orgId)
    .all<{ domain: string; verified_at: string | null }>();
  return results.map((row) => ({ domain: row.domain, verified: row.verified_at !== null }));
}

export async function getMemberRole(
  db: D1Database,
  ownerId: string,
  personId: string,
): Promise<Role | null> {
  const row = await db
    .prepare("SELECT role FROM memberships WHERE owner_id = ?1 AND person_id = ?2")
    .bind(ownerId, personId)
    .first<{ role: Role }>();
  return row?.role ?? null;
}

export async function countOrgOwners(db: D1Database, orgOwnerId: string): Promise<number> {
  const row = await db
    .prepare("SELECT count(*) AS n FROM memberships WHERE owner_id = ?1 AND role = 'org_owner'")
    .bind(orgOwnerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function changeMembershipRole(
  db: D1Database,
  input: { ownerId: string; personId: string; fromRole: Role; toRole: Role },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE memberships SET role = ?3
         WHERE owner_id = ?1 AND person_id = ?2 AND role = ?4
           AND (role <> 'org_owner' OR EXISTS (
             SELECT 1 FROM memberships WHERE owner_id = ?1 AND person_id <> ?2 AND role = 'org_owner'
           ))
           AND owner_id IN (SELECT id FROM owners WHERE kind IN ('org', 'team') AND deleted_at IS NULL)`,
      )
      .bind(input.ownerId, input.personId, input.toRole, input.fromRole),
    bumpAuthzEpoch(db, input.personId),
    auditStatement(
      db,
      {
        action: "membership.role_change",
        targetId: input.ownerId,
        detail: { person_id: input.personId, from_role: input.fromRole, to_role: input.toRole },
      },
      actor,
      now,
      "changes() = 1",
    ),
  ]);
  return updated?.meta.changes === 1;
}

export async function recordPendingInvite(
  db: D1Database,
  input: { orgId: string; invite: PendingInvite },
  actor: Actor,
  now: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE organizations SET policy = json_insert(
           json_set(policy, '$.pending_invites', (
             SELECT json_group_array(json(value)) FROM json_each(policy, '$.pending_invites')
             WHERE json_extract(value, '$.email') <> ?3 OR json_extract(value, '$.team_owner_id') IS NOT ?4
           )),
           '$.pending_invites[#]', json(?2)
         ) WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(input.orgId, JSON.stringify(input.invite), input.invite.email, input.invite.team_owner_id),
    db
      .prepare(
        `INSERT INTO audit_events
           (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, ?3, ?4, 'invitation.create', 'organization', ?2, ?5, ?6)`,
      )
      .bind(
        newAuditId(),
        input.orgId,
        actor.personId,
        actor.deviceId,
        JSON.stringify(
          stampedDetail(
            {
              invitation_id: input.invite.invitation_id,
              role: input.invite.role,
              team_owner_id: input.invite.team_owner_id,
              team_role: input.invite.team_owner_id ? input.invite.team_role : null,
            },
            actor,
          ),
        ),
        now,
      ),
  ]);
}

/**
 * An audit row about the organization itself. `onlyIf` decides, inside the
 * same batch, whether the change it records happened.
 */
function orgAuditStatement(
  db: D1Database,
  event: { orgId: string; action: AuditAction; detail: Record<string, unknown> },
  actor: Actor,
  now: string,
  onlyIf = "1 = 1",
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_events
         (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'organization', ?2, ?6, ?7 WHERE ${onlyIf}`,
    )
    .bind(
      newAuditId(),
      event.orgId,
      actor.personId,
      actor.deviceId,
      event.action,
      JSON.stringify(stampedDetail(event.detail, actor)),
      now,
    );
}

/**
 * Take one invitation off the organization's pending list, with an audit row
 * when `action` is given. False when it was not pending there.
 */
export async function dropPendingInvite(
  db: D1Database,
  input: { orgId: string; invitationId: string; action: "invitation.revoke" | null },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const statements = [
    db
      .prepare(
        `UPDATE organizations
         SET policy = json_set(policy, '$.pending_invites', (
           SELECT json_group_array(json(value)) FROM json_each(policy, '$.pending_invites')
           WHERE json_extract(value, '$.invitation_id') <> ?2
         ))
         WHERE id = ?1 AND deleted_at IS NULL AND EXISTS (
           SELECT 1 FROM json_each(policy, '$.pending_invites')
           WHERE json_extract(value, '$.invitation_id') = ?2)`,
      )
      .bind(input.orgId, input.invitationId),
  ];
  if (input.action) {
    statements.push(
      orgAuditStatement(db, { orgId: input.orgId, action: input.action, detail: { invitation_id: input.invitationId } }, actor, now, "changes() = 1"),
    );
  }
  const [dropped] = await db.batch(statements);
  return dropped?.meta.changes === 1;
}

/** An invitation's email went out again. */
export async function auditInviteResent(db: D1Database, orgId: string, invitationId: string, actor: Actor, now: string): Promise<void> {
  await orgAuditStatement(db, { orgId, action: "invitation.resend", detail: { invitation_id: invitationId } }, actor, now).run();
}

/** The organization and its own owner take `name`. False when the organization is gone. */
export async function renameOrganization(
  db: D1Database,
  input: { orgId: string; name: string },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const [renamed] = await db.batch([
    db.prepare("UPDATE organizations SET name = ?2 WHERE id = ?1 AND deleted_at IS NULL").bind(input.orgId, input.name),
    orgAuditStatement(db, { orgId: input.orgId, action: "organization.rename", detail: { renamed: true } }, actor, now, "changes() = 1"),
    db
      .prepare("UPDATE owners SET name = ?2 WHERE org_id = ?1 AND kind = 'org' AND deleted_at IS NULL")
      .bind(input.orgId, input.name),
  ]);
  return renamed?.meta.changes === 1;
}

/** The organization an invitation was sent from. */
export interface InvitingOrg {
  orgId: string;
  orgOwnerId: string;
  workosOrganizationId: string;
}

/**
 * The address WorkOS verified for this person, if Bridge Cloud has seen it,
 * and whether any organization has an invitation pending at all. `/v1/me`
 * reads this first, so a Cloud with no pending invitations asks WorkOS
 * nothing.
 */
export async function inviteLookup(
  db: D1Database,
  personId: string,
): Promise<{ verifiedEmail: string | null; anyPending: boolean }> {
  const row = await db
    .prepare(
      `SELECT (SELECT verified_email FROM persons WHERE id = ?1) AS verified_email,
         EXISTS (
           SELECT 1 FROM organizations
           WHERE deleted_at IS NULL AND workos_organization_id IS NOT NULL
             AND json_array_length(policy, '$.pending_invites') > 0
         ) AS any_pending`,
    )
    .bind(personId)
    .first<{ verified_email: string | null; any_pending: number }>();
  return { verifiedEmail: row?.verified_email ?? null, anyPending: row?.any_pending === 1 };
}

/** Keep the address WorkOS verified for this person. */
export async function rememberVerifiedEmail(db: D1Database, personId: string, email: string): Promise<void> {
  await db
    .prepare("UPDATE persons SET verified_email = ?2 WHERE id = ?1 AND verified_email IS NOT ?2")
    .bind(personId, email)
    .run();
}

/**
 * Invitations pending in any organization that were sent to `email`, newest
 * first, at most `limit`. The address only narrows which invitations to ask
 * WorkOS about; WorkOS still has to say this person accepted one.
 */
export async function listPendingInvitesTo(
  db: D1Database,
  email: string,
  limit: number,
): Promise<{ org: InvitingOrg; invite: PendingInvite }[]> {
  const { results } = await db
    .prepare(
      `SELECT org.id AS org_id, oo.id AS org_owner_id, org.workos_organization_id, invite.value AS invite
       FROM organizations org
       JOIN owners oo ON oo.org_id = org.id AND oo.kind = 'org' AND oo.deleted_at IS NULL
       JOIN json_each(org.policy, '$.pending_invites') invite
       WHERE org.deleted_at IS NULL
         AND org.workos_organization_id IS NOT NULL
         AND lower(json_extract(invite.value, '$.email')) = lower(?1)
       ORDER BY json_extract(invite.value, '$.created_at') DESC
       LIMIT ?2`,
    )
    .bind(email, limit)
    .all<{ org_id: string; org_owner_id: string; workos_organization_id: string; invite: string }>();
  return results.map((row) => ({
    org: { orgId: row.org_id, orgOwnerId: row.org_owner_id, workosOrganizationId: row.workos_organization_id },
    invite: JSON.parse(row.invite) as PendingInvite,
  }));
}

/**
 * Statements that apply and consume the exact verified invitation, for one
 * batch. They do nothing once the invitation is gone.
 */
export function acceptInviteStatements(
  db: D1Database,
  org: InvitingOrg,
  invite: PendingInvite,
  personId: string,
  now: string,
): D1PreparedStatement[] {
  const actor: Actor = { personId: invite.invited_by, deviceId: null };
  const statements = addMembershipStatements(
    db,
    { ownerId: org.orgOwnerId, personId, role: invite.role, source: "manual" },
    actor, now, invite.invitation_id,
  );
  if (invite.team_owner_id) {
    statements.push(...addMembershipStatements(
      db,
      { ownerId: invite.team_owner_id, personId, role: invite.team_role, source: "manual" },
      actor, now, invite.invitation_id,
    ));
  }
  statements.push(db.prepare(
    `UPDATE organizations
     SET policy = json_set(policy, '$.pending_invites', (
       SELECT json_group_array(json(value)) FROM json_each(policy, '$.pending_invites')
       WHERE json_extract(value, '$.invitation_id') <> ?2
     ))
     WHERE id = ?1 AND deleted_at IS NULL`,
  ).bind(org.orgId, invite.invitation_id));
  return statements;
}

/** Apply and consume the exact verified invitation in one transaction. */
export async function acceptPendingInvite(
  db: D1Database,
  org: InvitingOrg,
  invite: PendingInvite,
  personId: string,
  now: string,
): Promise<void> {
  await db.batch(acceptInviteStatements(db, org, invite, personId, now));
}

export async function getOrgWorkosId(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT workos_organization_id FROM organizations WHERE id = ?1 AND deleted_at IS NULL")
    .bind(orgId)
    .first<{ workos_organization_id: string | null }>();
  return row?.workos_organization_id ?? null;
}

export async function getOrgPolicy(db: D1Database, orgId: string): Promise<OrgPolicy> {
  const row = await db
    .prepare("SELECT policy FROM organizations WHERE id = ?1 AND deleted_at IS NULL")
    .bind(orgId)
    .first<{ policy: string }>();
  return parsePolicy(row?.policy);
}

export async function getPersonalOwnerId(db: D1Database, personId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT o.id FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.kind = 'person' AND o.deleted_at IS NULL
       ORDER BY o.created_at, o.id LIMIT 1`,
    )
    .bind(personId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

// ---------------------------------------------------------------- devices

const DEVICE_COLUMNS = "id, person_id, name, platform, session_id, last_seen_at, revoked_at";

export function deviceView(device: Device): DeviceView {
  const { person_id: _personId, session_id: _sessionId, ...view } = device;
  return view;
}

/**
 * True when the WorkOS session last used by a revoked device is calling. The
 * device id is the client's to choose; the session is not, so a revoked
 * laptop cannot come back under a new id with the same sign-in.
 */
export async function sessionRevoked(db: D1Database, sessionId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS hit FROM devices WHERE session_id = ?1 AND revoked_at IS NOT NULL LIMIT 1")
    .bind(sessionId)
    .first<{ hit: number }>();
  return row !== null;
}

export async function getDevice(db: D1Database, deviceId: string): Promise<Device | null> {
  return db
    .prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?1`)
    .bind(deviceId)
    .first<Device>();
}

export async function listDevices(db: D1Database, personId: string): Promise<DeviceView[]> {
  const { results } = await db
    .prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE person_id = ?1 ORDER BY id`)
    .bind(personId)
    .all<Device>();
  return results.map(deviceView);
}

export type RegisterOutcome =
  | { kind: "created" | "updated"; device: Device }
  | { kind: "taken" | "revoked" };

/** Idempotent on id. A device bound to another person, or revoked, is refused. */
export async function registerDevice(
  db: D1Database,
  personId: string,
  sessionId: string,
  input: { id: string; name: string; platform: string },
  now: string,
): Promise<RegisterOutcome> {
  const inserted = await db
    .prepare(
      `INSERT INTO devices (id, person_id, name, platform, session_id, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(input.id, personId, input.name, input.platform, sessionId, now)
    .run();
  if (inserted.meta.changes === 1) {
    if (input.platform === "web") await forgetIdleWebDevices(db, personId, now);
    const device = await getDevice(db, input.id);
    if (device) return { kind: "created", device };
  }
  const existing = await getDevice(db, input.id);
  if (!existing || existing.person_id !== personId) return { kind: "taken" };
  if (existing.revoked_at !== null) return { kind: "revoked" };
  await db
    .prepare(
      `UPDATE devices SET name = ?3, platform = ?4, session_id = ?5, last_seen_at = ?6
       WHERE id = ?1 AND person_id = ?2 AND revoked_at IS NULL`,
    )
    .bind(input.id, personId, input.name, input.platform, sessionId, now)
    .run();
  const device = await getDevice(db, input.id);
  if (!device || device.revoked_at !== null) return { kind: "revoked" };
  return { kind: "updated", device };
}

/**
 * The web console is a new device in every tab, and a closed tab says nothing,
 * so a new one clears the person's idle ones. They are deleted, not revoked:
 * revoking also blocks the WorkOS session, which a newer tab may share. A
 * revoked row stays, because it is what keeps its session out. A tab still
 * open after that long registers again when it is reloaded.
 */
async function forgetIdleWebDevices(db: D1Database, personId: string, now: string): Promise<void> {
  await db
    .prepare(
      `DELETE FROM devices
       WHERE person_id = ?1 AND platform = 'web' AND revoked_at IS NULL AND last_seen_at < ?2`,
    )
    .bind(personId, new Date(Date.parse(now) - IDLE_WEB_DEVICE_MS).toISOString())
    .run();
}

/** Revoke one of the person's devices. Idempotent; null when it is not theirs. */
export async function revokeDevice(
  db: D1Database,
  personId: string,
  deviceId: string,
  now: string,
): Promise<Device | null> {
  const [revoked] = await db.batch<Device>([
    db
      .prepare(
        `UPDATE devices SET revoked_at = coalesce(revoked_at, ?3)
         WHERE id = ?1 AND person_id = ?2
         RETURNING ${DEVICE_COLUMNS}`,
      )
      .bind(deviceId, personId, now),
    bumpAuthzEpoch(db, personId),
  ]);
  return revoked?.results[0] ?? null;
}

/**
 * Refresh `last_seen_at` when it is older than the interval, and record the
 * session when the device is used under a new one (signed out and back in),
 * so revoking the device ends the session it actually holds.
 */
export async function touchDevice(
  db: D1Database,
  device: Device,
  sessionId: string,
  nowMs: number,
): Promise<void> {
  const threshold = new Date(nowMs - LAST_SEEN_INTERVAL_MS).toISOString();
  const fresh = device.last_seen_at !== null && device.last_seen_at >= threshold;
  if (fresh && device.session_id === sessionId) return;
  await db
    .prepare("UPDATE devices SET last_seen_at = ?2, session_id = ?3 WHERE id = ?1 AND revoked_at IS NULL")
    .bind(device.id, new Date(nowMs).toISOString(), sessionId)
    .run();
}

// ---------------------------------------------------------------- directory-owned

/** Where a membership came from, or null when there is none. */
export async function getMembershipSource(
  db: D1Database,
  ownerId: string,
  personId: string,
): Promise<"manual" | "directory" | null> {
  const row = await db
    .prepare("SELECT source FROM memberships WHERE owner_id = ?1 AND person_id = ?2")
    .bind(ownerId, personId)
    .first<{ source: "manual" | "directory" }>();
  return row?.source ?? null;
}

/** A live team that a directory group maps to. */
export async function isDirectoryTeam(db: D1Database, ownerId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT directory_group_id FROM owners WHERE id = ?1 AND kind = 'team' AND deleted_at IS NULL")
    .bind(ownerId)
    .first<{ directory_group_id: string | null }>();
  return typeof row?.directory_group_id === "string";
}

/**
 * True when `personId` is managed by the organization whose org owner is
 * `ownerId`: their membership there belongs to the company's directory or
 * sign-in, whatever its source says.
 */
export async function managedHere(db: D1Database, ownerId: string, personId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM persons p JOIN owners o ON o.org_id = p.managed_org_id
       WHERE p.id = ?1 AND o.id = ?2 AND o.kind = 'org'`,
    )
    .bind(personId, ownerId)
    .first<{ hit: number }>();
  return row !== null;
}
