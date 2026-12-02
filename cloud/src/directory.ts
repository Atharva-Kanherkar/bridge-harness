import type { DisplayHints } from "./validate";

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

/**
 * Rule 3: an owner inside an organization is visible only to a person who is
 * also a member of that organization's own owner. `?1` is the person.
 */
const VISIBLE_OWNER = `
  o.deleted_at IS NULL
  AND (
    o.org_id IS NULL
    OR EXISTS (
      SELECT 1 FROM memberships om
      JOIN owners oo ON oo.id = om.owner_id
      JOIN organizations org ON org.id = oo.org_id
      WHERE om.person_id = ?1 AND oo.kind = 'org' AND oo.org_id = o.org_id
        AND oo.deleted_at IS NULL AND org.deleted_at IS NULL
    )
  )`;

export function newOwnerId(): string {
  return `own_${crypto.randomUUID().replace(/-/g, "")}`;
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
        `INSERT INTO owners (id, kind, name, org_id, created_at)
         SELECT ?1, 'person', 'Personal', NULL, ?2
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
      `SELECT o.id, o.kind, o.name, o.org_id, m.role
       FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND ${VISIBLE_OWNER}
       ORDER BY o.created_at, o.id`,
    )
    .bind(personId)
    .all<OwnerView>();
  return results;
}

export type Role = OwnerView["role"];
const ORG_ADMIN_ROLES: readonly Role[] = ["org_owner", "org_admin"];

/** What a person may do with one owner. */
export interface OwnerAccess {
  owner: Omit<OwnerView, "role">;
  /** Their own membership in this owner; null when they reach it as an org admin. */
  role: Role | null;
  /** May push to it. Reading is implied: no access at all is null. */
  canWrite: boolean;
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
      `SELECT o.id, o.kind, o.name, o.org_id,
         (SELECT m.role FROM memberships m WHERE m.owner_id = o.id AND m.person_id = ?1) AS role,
         (SELECT om.role FROM memberships om JOIN owners oo ON oo.id = om.owner_id
          WHERE om.person_id = ?1 AND oo.kind = 'org' AND oo.org_id = o.org_id
            AND oo.deleted_at IS NULL) AS org_role
       FROM owners o
       WHERE o.id = ?2 AND ${VISIBLE_OWNER}`,
    )
    .bind(personId, ownerId)
    .first<Omit<OwnerView, "role"> & { role: Role | null; org_role: Role | null }>();
  if (!row) return null;
  const { role, org_role: orgRole, ...owner } = row;
  const orgAdmin = orgRole !== null && ORG_ADMIN_ROLES.includes(orgRole) && owner.kind !== "person";
  if (role === null && !orgAdmin) return null;
  const canWrite =
    owner.kind === "person"
      ? role !== null
      : owner.kind === "org"
        ? orgAdmin
        : role === "team_admin" || orgAdmin;
  return { owner, role, canWrite };
}

// ---------------------------------------------------------------- org mode

/** Who made a change, for its audit row. */
export interface Actor {
  personId: string;
  deviceId: string | null;
}

export function newAuditId(): string {
  return `aud_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * An audit row for `targetId`, an owner, taking its `org_id` from the owner.
 * `onlyIf` is SQL that decides, inside the same batch, whether the change it
 * records happened; it sees the row the previous statement wrote.
 */
function auditStatement(
  db: D1Database,
  event: { action: string; targetId: string; detail: Record<string, unknown> },
  actor: Actor,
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
      JSON.stringify(event.detail),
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
  input: { orgId: string; parentOwnerId: string; name: string; directoryGroupId?: string | null },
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
      "1 = 1",
    ),
  ]);
  return inserted?.meta.changes === 1 ? id : null;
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
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at)
         SELECT o.id, ?2, ?3, ?4, ?5
         FROM owners o JOIN organizations org ON org.id = o.org_id
         WHERE o.id = ?1 AND o.deleted_at IS NULL AND org.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM persons WHERE id = ?2)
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
      .bind(input.ownerId, input.personId, input.role, input.source, now),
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
  ]);
  return inserted?.meta.changes === 1;
}

/**
 * End a person's membership in an organization or team owner. Leaving the
 * organization also ends their memberships in its teams, which need it
 * (rule 3). Their next request for any of those owners is a 404. False when
 * there was no such membership.
 */
export async function removeMembership(
  db: D1Database,
  input: { ownerId: string; personId: string },
  actor: Actor,
  now: string,
): Promise<boolean> {
  const [removed] = await db.batch([
    db
      .prepare(
        `DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2
           AND owner_id IN (SELECT id FROM owners WHERE kind IN ('org', 'team'))`,
      )
      .bind(input.ownerId, input.personId),
    auditStatement(
      db,
      { action: "membership.remove", targetId: input.ownerId, detail: { person_id: input.personId } },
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
    db.prepare("DELETE FROM memberships WHERE owner_id = ?1").bind(ownerId),
  ]);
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

/** Revoke one of the person's devices. Idempotent; null when it is not theirs. */
export async function revokeDevice(
  db: D1Database,
  personId: string,
  deviceId: string,
  now: string,
): Promise<Device | null> {
  return db
    .prepare(
      `UPDATE devices SET revoked_at = coalesce(revoked_at, ?3)
       WHERE id = ?1 AND person_id = ?2
       RETURNING ${DEVICE_COLUMNS}`,
    )
    .bind(deviceId, personId, now)
    .first<Device>();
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
