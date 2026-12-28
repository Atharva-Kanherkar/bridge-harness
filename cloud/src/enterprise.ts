import type { AuditAction } from "./audit";
import type { OffboardTarget } from "./offboard-artifacts";
import {
  acceptInviteStatements,
  addMembershipStatements,
  auditStatement,
  newAuditId,
  newOwnerId,
  type AuditActor,
  bumpAuthzEpoch,
  bumpMembersAuthzEpoch,
  getOrgPolicy,
} from "./directory";
import type { Env } from "./env";
import { HttpError } from "./http";
import { inviteStanding } from "./invites";
import type { WorkosEvent } from "./webhooks";
import { getWorkosUser, listWorkosOrgMemberships, listWorkosUserIdsByEmail } from "./workos";

/**
 * What a WorkOS event does to the directory, worked out before anything is
 * written. `webhooks.ts` writes `statements` in one D1 batch together with the
 * event's audit row, then runs the wipes.
 */
export interface EventPlan {
  /** The Bridge organization the event is about. */
  orgId: string;
  statements: D1PreparedStatement[];
  /** Extra fields for the event's audit row. Ids only, never an email or name. */
  detail: Record<string, unknown>;
  /** Owners whose records go once the batch is written (managed offboarding). */
  wipeOwnerIds?: string[];
  /** People whose paired phones go with their data. */
  wipePersonIds?: string[];
  /** Someone who left: their shared pages are settled before any wipe. */
  offboard?: OffboardTarget;
}

const WORKOS_ORG = /^org_[A-Za-z0-9_]{1,100}$/;
/** A person id as tokens carry it (`sub`); WorkOS user ids look like `user_01H...`. */
const WORKOS_USER = /^[A-Za-z0-9_]{1,255}$/;
const DIRECTORY_GROUP = /^[A-Za-z0-9_]{1,128}$/;
const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,253}$/;
const MAX_TEAM_NAME = 100;

/** A change the company's directory or identity provider made, not a person. */
const DIRECTORY: AuditActor = { personId: null, deviceId: null };
const DOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface BridgeOrg {
  id: string;
  orgOwnerId: string;
}

/** The live Bridge organization linked to a WorkOS organization id. */
export async function orgForWorkos(db: D1Database, workosOrgId: unknown): Promise<BridgeOrg | null> {
  if (typeof workosOrgId !== "string" || !WORKOS_ORG.test(workosOrgId)) return null;
  const row = await db
    .prepare(
      `SELECT org.id, oo.id AS org_owner_id
       FROM organizations org
       JOIN owners oo ON oo.org_id = org.id AND oo.kind = 'org' AND oo.deleted_at IS NULL
       WHERE org.workos_organization_id = ?1 AND org.deleted_at IS NULL`,
    )
    .bind(workosOrgId)
    .first<{ id: string; org_owner_id: string }>();
  return row ? { id: row.id, orgOwnerId: row.org_owner_id } : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------- domains

/**
 * `organization_domain.*`: the only writer of `organization_domains`. A
 * domain counts as verified only while WorkOS says `verified`, and one that
 * another organization already verified is never taken.
 */
async function planDomain(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const domain =
    event.event === "organization_domain.verification_failed"
      ? object(event.data.organization_domain)
      : event.data;
  if (!domain) return "ignored";
  const org = await orgForWorkos(env.DB, domain.organization_id);
  const name = typeof domain.domain === "string" ? domain.domain.trim().toLowerCase() : "";
  if (!org || !DOMAIN.test(name)) return "ignored";

  if (event.event === "organization_domain.deleted") {
    return {
      orgId: org.id,
      statements: [
        env.DB.prepare("DELETE FROM organization_domains WHERE org_id = ?1 AND domain = ?2").bind(org.id, name),
      ],
      detail: { domain: name, state: "deleted" },
    };
  }
  const verified = domain.state === "verified" && event.event !== "organization_domain.verification_failed";
  return {
    orgId: org.id,
    statements: [
      env.DB.prepare(
        `INSERT INTO organization_domains (org_id, domain, verified_at)
         SELECT ?1, ?2, ?3
         WHERE ?3 IS NULL OR NOT EXISTS (
           SELECT 1 FROM organization_domains
           WHERE domain = ?2 AND org_id <> ?1 AND verified_at IS NOT NULL)
         ON CONFLICT (org_id, domain) DO UPDATE SET verified_at = excluded.verified_at`,
      ).bind(org.id, name, verified ? now : null),
    ],
    detail: { domain: name, state: verified ? "verified" : "unverified" },
  };
}

// ---------------------------------------------------------------- order

/** Whether an event gives a person access in the organization or takes it away. */
type Effect = "add" | "remove";

/**
 * WorkOS can deliver out of order, so an event about a person's access that
 * is older (by its own `created_at`) than an applied event with the opposite
 * effect is recorded and ignored:
 *
 * - a team add yields to a newer removal from that team, or a newer offboarding;
 * - a team removal yields to a newer add to that team;
 * - being managed yields to a newer offboarding;
 * - offboarding yields to anything newer that gave access back (a team add,
 *   being managed). A newer removal never hides an older offboarding.
 *
 * `teamId` is the team for a team event, null for the organization as a whole.
 */
async function superseded(
  db: D1Database,
  org: BridgeOrg,
  personId: string,
  teamId: string | null,
  effect: Effect,
  createdAt: string | null,
): Promise<boolean> {
  if (!createdAt) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM audit_events
       WHERE org_id = ?1 AND action = 'directory.event'
         AND json_extract(detail, '$.person_id') = ?2
         AND json_extract(detail, '$.created_at') > ?3
         AND (
           (?4 IS NOT NULL AND json_extract(detail, '$.owner_id') = ?4 AND json_extract(detail, '$.effect') <> ?5)
           OR (?5 = 'add' AND json_extract(detail, '$.owner_id') = ?6 AND json_extract(detail, '$.effect') = 'remove')
           OR (?4 IS NULL AND ?5 = 'remove' AND json_extract(detail, '$.effect') = 'add')
         )
       LIMIT 1`,
    )
    .bind(org.id, personId, createdAt, teamId, effect, org.orgOwnerId)
    .first<{ hit: number }>();
  return row !== null;
}

/** Recorded without an effect, so it never makes another event stale. */
function stalePlan(org: BridgeOrg, personId: string, ownerId: string): EventPlan {
  return { orgId: org.id, statements: [], detail: { person_id: personId, owner_id: ownerId, stale: true } };
}

// ---------------------------------------------------------------- people

/**
 * Statements that make `personId` managed by `org`: their person row, the
 * organization as their manager unless another one already is, their own
 * owner moved inside it, and an org membership from the directory unless
 * they already have one (which is kept as it is).
 */
function manageStatements(db: D1Database, org: BridgeOrg, personId: string, now: string): D1PreparedStatement[] {
  return [
    db.prepare("INSERT INTO persons (id, created_at) VALUES (?1, ?2) ON CONFLICT (id) DO NOTHING").bind(personId, now),
    db
      .prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1 AND managed_org_id IS NULL")
      .bind(personId, org.id),
    db
      .prepare(
        `INSERT INTO audit_events
           (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         SELECT ?1, ?2, NULL, NULL, 'person.manage', 'person', ?3, '{}', ?4 WHERE changes() = 1`,
      )
      .bind(newAuditId(), org.id, personId, now),
    db
      .prepare(
        `UPDATE owners SET org_id = ?2
         WHERE kind = 'person' AND org_id IS NULL AND deleted_at IS NULL
           AND id IN (SELECT owner_id FROM memberships WHERE person_id = ?1)
           AND EXISTS (SELECT 1 FROM persons WHERE id = ?1 AND managed_org_id = ?2)`,
      )
      .bind(personId, org.id),
    ...addMembershipStatements(
      db,
      { ownerId: org.orgOwnerId, personId, role: "member", source: "directory" },
      DIRECTORY,
      now,
    ),
  ];
}

async function managedBy(db: D1Database, personId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT managed_org_id FROM persons WHERE id = ?1")
    .bind(personId)
    .first<{ managed_org_id: string | null }>();
  return row?.managed_org_id ?? null;
}

async function inOrg(db: D1Database, org: BridgeOrg, personId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM persons p WHERE p.id = ?1 AND (p.managed_org_id = ?2 OR EXISTS (
         SELECT 1 FROM memberships m JOIN owners o ON o.id = m.owner_id
         WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind IN ('org', 'team')))`,
    )
    .bind(personId, org.id)
    .first<{ hit: number }>();
  return row !== null;
}

/**
 * An audit row per row of `where`, for offboarding. `?1` is the person, `?2`
 * the organization and `?3` the time; every other piece is a constant here.
 */
function auditEach(action: AuditAction, targetKind: string, target: string, where: string, detailSql: string): string {
  return `INSERT INTO audit_events
       (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
     SELECT 'aud_' || lower(hex(randomblob(16))), ?2, NULL, NULL, '${action}', '${targetKind}', ${target}, ${detailSql}, ?3
     ${where}`;
}

/**
 * Offboarding, one batch: every membership in the organization goes, with an
 * audit row each. A person the organization manages also loses their devices
 * and the cloud copy of their own owner, and is no longer managed. A guest's
 * own owner and devices are not the organization's to touch.
 */
async function planOffboard(
  env: Env,
  org: BridgeOrg,
  personId: string,
  createdAt: string | null,
  now: string,
): Promise<EventPlan | "ignored"> {
  const db = env.DB;
  const detail = { person_id: personId, owner_id: org.orgOwnerId, effect: "remove" };
  if (await superseded(db, org, personId, null, "remove", createdAt)) return stalePlan(org, personId, org.orgOwnerId);
  // Not in the organization (yet): nothing to remove, but the event is kept,
  // so an older add that arrives after it stays out.
  if (!(await inOrg(db, org, personId))) return { orgId: org.id, statements: [], detail };
  const managed = (await managedBy(db, personId)) === org.id;
  const ownOwners = managed
    ? (
        await db
          .prepare(
            `SELECT o.id FROM owners o JOIN memberships m ON m.owner_id = o.id
             WHERE m.person_id = ?1 AND o.kind = 'person' AND o.org_id = ?2 AND o.deleted_at IS NULL`,
          )
          .bind(personId, org.id)
          .all<{ id: string }>()
      ).results.map((row) => row.id)
    : [];

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        auditEach(
          "membership.remove",
          "owner",
          "m.owner_id",
          `FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind IN ('org', 'team')`,
          "json_object('person_id', ?1, 'role', m.role, 'source', 'directory')",
        ),
      )
      .bind(personId, org.id, now),
    db
      .prepare(
        `DELETE FROM memberships WHERE person_id = ?1 AND owner_id IN (
           SELECT id FROM owners WHERE org_id = ?2 AND kind IN ('org', 'team'))`,
      )
      .bind(personId, org.id),
    // Offboarding always narrows: tickets and sockets minted before it end.
    db.prepare("UPDATE persons SET authz_epoch = authz_epoch + 1 WHERE id = ?1").bind(personId),
  ];
  if (managed) {
    statements.push(
      db
        .prepare(
          auditEach(
            "device.revoke",
            "device",
            "d.id",
            "FROM devices d WHERE d.person_id = ?1 AND d.revoked_at IS NULL",
            "json_object('person_id', ?1, 'source', 'directory')",
          ),
        )
        .bind(personId, org.id, now),
      db
        .prepare("UPDATE devices SET revoked_at = ?2 WHERE person_id = ?1 AND revoked_at IS NULL")
        .bind(personId, now),
    );
    for (const ownerId of ownOwners) {
      statements.push(
        db
          .prepare(
            `INSERT INTO audit_events
               (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
             VALUES (?1, ?2, NULL, NULL, 'owner.delete', 'owner', ?3, json_object('person_id', ?4), ?5)`,
          )
          .bind(newAuditId(), org.id, ownerId, personId, now),
        db.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL").bind(ownerId, now),
        bumpMembersAuthzEpoch(db, ownerId),
        db.prepare("DELETE FROM memberships WHERE owner_id = ?1").bind(ownerId),
      );
    }
    statements.push(
      db
        .prepare("UPDATE persons SET managed_org_id = NULL WHERE id = ?1 AND managed_org_id = ?2")
        .bind(personId, org.id),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO audit_events
           (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, NULL, NULL, 'person.offboard', 'person', ?3, json_object('managed', ?4), ?5)`,
      )
      .bind(newAuditId(), org.id, personId, managed ? 1 : 0, now),
  );
  return {
    orgId: org.id,
    statements,
    detail,
    wipeOwnerIds: ownOwners,
    wipePersonIds: managed ? [personId] : [],
    offboard: { orgId: org.id, personId, managed, ownerIds: ownOwners, at: now },
  };
}

async function planManage(
  env: Env,
  org: BridgeOrg,
  personId: string,
  createdAt: string | null,
  now: string,
): Promise<EventPlan> {
  if (await superseded(env.DB, org, personId, null, "add", createdAt)) {
    return stalePlan(org, personId, org.orgOwnerId);
  }
  return {
    orgId: org.id,
    statements: manageStatements(env.DB, org, personId, now),
    detail: { person_id: personId, owner_id: org.orgOwnerId, effect: "add" },
  };
}

// ---------------------------------------------------------------- groups

interface DirectoryGroup {
  id: string;
  name: string;
}

function directoryGroup(value: unknown): DirectoryGroup | null {
  const group = object(value);
  if (!group || typeof group.id !== "string" || !DIRECTORY_GROUP.test(group.id)) return null;
  const raw = typeof group.name === "string" ? group.name.trim() : "";
  const name = raw.length > 0 ? raw.slice(0, MAX_TEAM_NAME) : "Directory group";
  return { id: group.id, name };
}

async function teamForGroup(db: D1Database, org: BridgeOrg, groupId: string) {
  return db
    .prepare(
      `SELECT id, name FROM owners
       WHERE org_id = ?1 AND kind = 'team' AND directory_group_id = ?2 AND deleted_at IS NULL`,
    )
    .bind(org.id, groupId)
    .first<{ id: string; name: string }>();
}

/**
 * The team a directory group maps to: the live one, or statements that make
 * it under the organization owner. The insert is guarded, so two events about
 * the same new group in one batch, or in a race, never make two teams.
 */
async function teamStatements(
  db: D1Database,
  org: BridgeOrg,
  group: DirectoryGroup,
  now: string,
): Promise<{ teamId: string; created: boolean; renamed: boolean; statements: D1PreparedStatement[] }> {
  const existing = await teamForGroup(db, org, group.id);
  if (existing) {
    if (existing.name === group.name) return { teamId: existing.id, created: false, renamed: false, statements: [] };
    return {
      teamId: existing.id,
      created: false,
      renamed: true,
      statements: [
        db.prepare("UPDATE owners SET name = ?2 WHERE id = ?1 AND deleted_at IS NULL").bind(existing.id, group.name),
        auditStatement(
          db,
          { action: "team.rename", targetId: existing.id, detail: { source: "directory" } },
          DIRECTORY,
          now,
          "changes() = 1",
        ),
      ],
    };
  }
  const teamId = newOwnerId();
  return {
    teamId,
    created: true,
    renamed: false,
    statements: [
      db
        .prepare(
          `INSERT INTO owners (id, kind, name, org_id, parent_owner_id, directory_group_id, created_at)
           SELECT ?1, 'team', ?2, ?3, ?4, ?5, ?6
           WHERE NOT EXISTS (
             SELECT 1 FROM owners WHERE org_id = ?3 AND directory_group_id = ?5 AND deleted_at IS NULL)`,
        )
        .bind(teamId, group.name, org.id, org.orgOwnerId, group.id, now),
      auditStatement(
        db,
        {
          action: "team.create",
          targetId: teamId,
          detail: { parent_owner_id: org.orgOwnerId, source: "directory" },
        },
        DIRECTORY,
        now,
        "changes() = 1",
      ),
    ],
  };
}

async function planGroup(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const org = await orgForWorkos(env.DB, event.data.organization_id);
  const group = directoryGroup(event.data);
  if (!org || !group) return "ignored";

  if (event.event === "dsync.group.deleted") {
    const team = await teamForGroup(env.DB, org, group.id);
    if (!team) return { orgId: org.id, statements: [], detail: { group_id: group.id } };
    // Archived, not emptied: the company keeps the team's records. Only an
    // admin's cascade delete tombstones them.
    return {
      orgId: org.id,
      statements: [
        env.DB.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL").bind(team.id, now),
        bumpMembersAuthzEpoch(env.DB, team.id),
        env.DB.prepare("DELETE FROM memberships WHERE owner_id = ?1").bind(team.id),
        env.DB.prepare(
          `INSERT INTO audit_events
             (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           VALUES (?1, ?2, NULL, NULL, 'team.archive', 'owner', ?3, '{"source":"directory"}', ?4)`,
        ).bind(newAuditId(), org.id, team.id, now),
      ],
      detail: { group_id: group.id, owner_id: team.id },
    };
  }

  const team = await teamStatements(env.DB, org, group, now);
  return { orgId: org.id, statements: team.statements, detail: { group_id: group.id, owner_id: team.teamId } };
}

// ---------------------------------------------------------------- users

function directoryEmail(value: unknown): string | null {
  const user = object(value);
  const email = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
  return EMAIL.test(email) ? email : null;
}

/**
 * The AuthKit user a directory user is. Directory events carry no AuthKit
 * id, so the directory's email names the user, and that user only counts
 * once WorkOS lists them with an active membership in the same organization:
 * a personal account that shares the email is never pulled in.
 */
async function provisionedPerson(env: Env, workosOrgId: string, email: string): Promise<string | null> {
  for (const userId of await listWorkosUserIdsByEmail(env, email)) {
    const memberships = await listWorkosOrgMemberships(env, userId, workosOrgId);
    if (memberships.some((m) => m.user_id === userId && m.organization_id === workosOrgId && m.status === "active")) {
      return userId;
    }
  }
  return null;
}

/**
 * For removals: the AuthKit user with that email, preferring one Bridge
 * already has in the organization. A removal only ever takes access away in
 * that organization, so a looser match cannot grant anything.
 */
async function knownPerson(env: Env, org: BridgeOrg, email: string): Promise<string | null> {
  const ids = await listWorkosUserIdsByEmail(env, email);
  for (const userId of ids) {
    if (await inOrg(env.DB, org, userId)) return userId;
  }
  return ids[0] ?? null;
}

async function planGroupUser(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const group = directoryGroup(event.data.group);
  const user = object(event.data.user);
  const workosOrgId = object(event.data.group)?.organization_id ?? user?.organization_id;
  const org = await orgForWorkos(env.DB, workosOrgId);
  const email = directoryEmail(user);
  if (!org || !group || !email || typeof workosOrgId !== "string") return "ignored";

  if (event.event === "dsync.group.user_removed") {
    const team = await teamForGroup(env.DB, org, group.id);
    const personId = team ? await knownPerson(env, org, email) : null;
    if (!team || !personId) return "ignored";
    if (await superseded(env.DB, org, personId, team.id, "remove", event.created_at)) {
      return stalePlan(org, personId, team.id);
    }
    return {
      orgId: org.id,
      statements: [
        env.DB.prepare(
          "DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2 AND source = 'directory'",
        ).bind(team.id, personId),
        bumpAuthzEpoch(env.DB, personId),
        auditStatement(
          env.DB,
          { action: "membership.remove", targetId: team.id, detail: { person_id: personId, source: "directory" } },
          DIRECTORY,
          now,
          "changes() = 1",
        ),
      ],
      detail: { person_id: personId, owner_id: team.id, group_id: group.id, effect: "remove" },
    };
  }

  const personId = await provisionedPerson(env, workosOrgId, email);
  // Not an AuthKit user in this organization yet: WorkOS retries the delivery.
  if (!personId) throw new HttpError(503, "person_unknown");
  const team = await teamStatements(env.DB, org, group, now);
  if (await superseded(env.DB, org, personId, team.teamId, "add", event.created_at)) {
    return stalePlan(org, personId, team.teamId);
  }
  return {
    orgId: org.id,
    statements: [
      ...team.statements,
      ...manageStatements(env.DB, org, personId, now),
      ...addMembershipStatements(
        env.DB,
        { ownerId: team.teamId, personId, role: "member", source: "directory" },
        DIRECTORY,
        now,
      ),
    ],
    detail: { person_id: personId, owner_id: team.teamId, group_id: group.id, effect: "add" },
  };
}

/** `dsync.user.updated` to any state but active, and `dsync.user.deleted`. */
async function planDirectoryUser(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  if (event.event === "dsync.user.updated" && event.data.state === "active") return "ignored";
  const org = await orgForWorkos(env.DB, event.data.organization_id);
  const email = directoryEmail(event.data);
  if (!org || !email) return "ignored";
  const personId = await knownPerson(env, org, email);
  if (!personId) return "ignored";
  return planOffboard(env, org, personId, event.created_at, now);
}

/** How long after a membership event WorkOS may still call its invitation pending. */
const INVITE_SETTLE_MS = 10 * 60 * 1000;

/**
 * Someone who accepted an invitation joins now, before they open Bridge. The
 * event only says who to look at: an invitation is applied when it went to
 * their WorkOS address and WorkOS says they accepted it. When WorkOS still
 * calls it pending, a recent event is refused so WorkOS delivers it again.
 */
async function planJoin(
  env: Env,
  org: BridgeOrg,
  workosOrganizationId: string,
  personId: string,
  createdAt: string | null,
  now: string,
): Promise<EventPlan | "ignored"> {
  const pending = (await getOrgPolicy(env.DB, org.id)).pending_invites ?? [];
  if (pending.length === 0) return "ignored";
  const user = await getWorkosUser(env, personId);
  if (!user) return "ignored";
  const email = user.email.trim().toLowerCase();
  const inviting = { orgId: org.id, orgOwnerId: org.orgOwnerId, workosOrganizationId };
  const joined = [];
  let unsettled = false;
  for (const invite of pending.filter((item) => item.email.toLowerCase() === email)) {
    const standing = await inviteStanding(env, inviting, invite, personId);
    if (standing === "joined") joined.push(invite);
    if (standing === "pending") unsettled = true;
  }
  if (joined.length === 0) {
    const recent = createdAt !== null && Date.parse(now) - Date.parse(createdAt) < INVITE_SETTLE_MS;
    if (unsettled && recent) throw new HttpError(503, "invitation_pending");
    return "ignored";
  }
  return {
    orgId: org.id,
    statements: [
      // They may have no Bridge account yet; their first `/v1/me` adds their own space.
      env.DB
        .prepare(
          `INSERT INTO persons (id, email, verified_email, created_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (id) DO UPDATE SET
             email = coalesce(persons.email, excluded.email),
             verified_email = coalesce(excluded.verified_email, persons.verified_email)`,
        )
        .bind(personId, email, user.email_verified ? email : null, now),
      ...joined.flatMap((invite) => acceptInviteStatements(env.DB, inviting, invite, personId, now)),
    ],
    detail: { person_id: personId, owner_id: org.orgOwnerId, effect: "add" },
  };
}

/** AuthKit's own view: `organization_membership.*` carries the user id. */
async function planMembership(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const org = await orgForWorkos(env.DB, event.data.organization_id);
  const personId = event.data.user_id;
  if (!org || typeof personId !== "string" || !WORKOS_USER.test(personId)) return "ignored";
  if (event.event === "organization_membership.deleted" || event.data.status === "inactive") {
    return planOffboard(env, org, personId, event.created_at, now);
  }
  if (event.data.status === "active" && event.data.directory_managed === true) {
    return planManage(env, org, personId, event.created_at, now);
  }
  if (event.data.status === "active" && typeof event.data.organization_id === "string") {
    return planJoin(env, org, event.data.organization_id, personId, event.created_at, now);
  }
  return "ignored";
}

/** A sign-in through the organization's SSO connection makes the person managed. */
async function planSso(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const sso = object(event.data.sso);
  const personId = event.data.user_id;
  if (event.data.status !== "succeeded" || typeof personId !== "string" || !WORKOS_USER.test(personId)) {
    return "ignored";
  }
  const org = await orgForWorkos(env.DB, sso?.organization_id);
  if (!org) return "ignored";
  return planManage(env, org, personId, event.created_at, now);
}

// ---------------------------------------------------------------- dispatch

const DOMAIN_EVENTS = new Set([
  "organization_domain.created",
  "organization_domain.updated",
  "organization_domain.verified",
  "organization_domain.verification_failed",
  "organization_domain.deleted",
]);

const GROUP_EVENTS = new Set(["dsync.group.created", "dsync.group.updated", "dsync.group.deleted"]);
const GROUP_USER_EVENTS = new Set(["dsync.group.user_added", "dsync.group.user_removed"]);
const USER_EVENTS = new Set(["dsync.user.updated", "dsync.user.deleted"]);
const MEMBERSHIP_EVENTS = new Set([
  "organization_membership.created",
  "organization_membership.updated",
  "organization_membership.deleted",
]);

/** The plan for one verified event, or `ignored` for one Bridge does not act on. */
export async function planEvent(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  if (DOMAIN_EVENTS.has(event.event)) return planDomain(env, event, now);
  if (GROUP_EVENTS.has(event.event)) return planGroup(env, event, now);
  if (GROUP_USER_EVENTS.has(event.event)) return planGroupUser(env, event, now);
  if (USER_EVENTS.has(event.event)) return planDirectoryUser(env, event, now);
  if (MEMBERSHIP_EVENTS.has(event.event)) return planMembership(env, event, now);
  if (event.event === "authentication.sso_succeeded") return planSso(env, event, now);
  return "ignored";
}
