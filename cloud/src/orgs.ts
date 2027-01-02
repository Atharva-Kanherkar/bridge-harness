import {
  acceptPendingInvite,
  addMembership,
  auditInviteResent,
  auditStatement,
  changeMembershipRole,
  countMembers,
  countOrgOwners,
  createOrganization,
  createTeamChecked,
  dropPendingInvite,
  ensurePerson,
  getMemberRole,
  getMembershipSource,
  getOrgAccess,
  getOrgPolicy,
  getOrgWorkosId,
  getPersonalOwnerId,
  listChildTeams,
  listOrgDomains,
  listOrgPeople,
  listOrgTeams,
  inviteLookup,
  listPendingInvitesTo,
  isDirectoryTeam,
  listOwnerMembers,
  managedHere,
  markTeamsDeleted,
  newAuditId,
  ownerAccess,
  parsePolicy,
  recordPendingInvite,
  rememberVerifiedEmail,
  removeMembership,
  renameOrganization,
  updateTeam,
  type Actor,
  type OrgAccess,
  type OrgPolicy,
  type OwnerAccess,
  type PendingInvite,
  type Role,
} from "./directory";
import { offboardArtifacts } from "./offboard-artifacts";
import type { Env } from "./env";
import {
  nonTelemetryPart,
  policyRefusal,
  policyRestricts,
  publicPolicy,
  samePolicy,
  teamShareNeedsAdmin,
  telemetryPart,
  type TelemetryLevel,
  artifactPart,
  cloudPart,
  teamCloud,
  retentionShortened,
} from "./policy";
import { isLooser, LEVEL_KEYS } from "../../shared/cloud-projects/rights";
import { badRequest, HttpError, json, notFound } from "./http";
import { enqueuePurge, purgePeople } from "./artifact-tokens";
import type { Context } from "./routes";
import {
  INVITATION_ID,
  ORG_ID,
  OWNER_ID,
  parseAddTeamMemberInput,
  parseAdminPortalInput,
  parseCascadeQuery,
  parseChangeRoleInput,
  parseCreateOrgInput,
  parseCreateTeamInput,
  parseInviteInput,
  parsePolicyExpected,
  parsePolicyPatch,
  parseShareRecordInput,
  parseUpdateTeamInput,
  isReservedCollection,
  readJson,
  strictQuery,
  validRecordRef,
  withoutWorkflowGrants,
  type TeamCloudPatch,
} from "./validate";
import {
  createWorkosOrgMembership,
  createWorkosOrganization,
  renameWorkosOrganization,
  resendWorkosInvitation,
  revokeWorkosInvitation,
  workosInvitationState,
  deleteWorkosOrgMembership,
  generateWorkosPortalLink,
  listWorkosOrgMemberships,
  listWorkosConnections,
  listWorkosDirectories,
  sendWorkosInvitation,
  getWorkosUser,
  workosConfigured,
} from "./workos";
import { inviteStanding } from "./invites";

const iso = (ms: number) => new Date(ms).toISOString();
export const ORG_ADMIN_ROLES: readonly Role[] = ["org_owner", "org_admin"];

function storeFor(env: Env, ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

function actorOf(ctx: Context): Actor {
  return { personId: ctx.caller.personId, deviceId: ctx.deviceId, agent: ctx.agent ?? null };
}

async function requireOrgAccess(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  return access;
}

async function requireOwnerAccess(ctx: Context): Promise<OwnerAccess> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!access) throw notFound();
  return access;
}

/**
 * The organization, for its org owner or org admin. Anyone else, a team admin
 * or a member included, gets 404, as for the audit log: these lists are the
 * admin console's, not theirs to know about.
 */
export async function requireOrgAdminView(ctx: Context): Promise<OrgAccess> {
  const access = await requireOrgAccess(ctx);
  if (!ORG_ADMIN_ROLES.includes(access.role)) throw notFound();
  return access;
}

function requireOrgAdmin(role: Role | null): void {
  if (!role || !ORG_ADMIN_ROLES.includes(role)) {
    throw new HttpError(403, "role_required");
  }
}

/** A team may record less than its organization, never more. */
function refuseRaisedTeamLevel(policy: OrgPolicy, level: TelemetryLevel | null): void {
  if (level !== null && level > publicPolicy(policy).telemetry_level) {
    throw new HttpError(
      400,
      "team_level_above_org",
      "body.telemetry_level: a team cannot record more than its organization",
    );
  }
}

/** A team may be stricter than its organization in the cloud, never looser. */
function refuseLooserTeam(policy: OrgPolicy, patch: TeamCloudPatch): void {
  const org = publicPolicy(policy);
  for (const key of LEVEL_KEYS) {
    const level = patch[key];
    if (level && isLooser(level, org[key])) {
      throw new HttpError(400, "team_choice_looser", `body.cloud.${key}: a team cannot allow more than its organization`);
    }
  }
}

/** Whether `patch` lets a team's members do more than the team's own choices do now. */
function loosensTeam(policy: OrgPolicy, teamOwnerId: string, patch: TeamCloudPatch): boolean {
  const now = teamCloud(policy, teamOwnerId);
  return LEVEL_KEYS.some((key) => patch[key] !== undefined && isLooser(patch[key] ?? "everyone", now[key] ?? "everyone"));
}

/** Every team named for the first time is a live team of the organization. */
async function requireTeams(db: D1Database, orgId: string, teamIds: string[]): Promise<void> {
  if (teamIds.length === 0) return;
  const found = await db
    .prepare(
      `SELECT count(*) AS n FROM owners
       WHERE org_id = ?1 AND kind = 'team' AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?2))`,
    )
    .bind(orgId, JSON.stringify(teamIds))
    .first<{ n: number }>();
  if (found?.n !== teamIds.length) throw badRequest("body.cloud_use_teams: not a team of this organization");
}

const directoryTeam = () =>
  new HttpError(409, "directory_managed", "This team comes from your company's directory. Change it there.");
const directoryMembership = () =>
  new HttpError(
    409,
    "directory_managed",
    "This membership comes from your company's directory or sign-in. Change it there.",
  );

/**
 * A membership the company's directory or SSO owns: one made by the
 * directory, or a managed person's place in the organization that manages
 * them. Hand edits to it are refused; WorkOS changes it.
 */
async function refuseDirectoryMembership(db: D1Database, ownerId: string, personId: string): Promise<void> {
  if ((await getMembershipSource(db, ownerId, personId)) === "directory") throw directoryMembership();
  if (await managedHere(db, ownerId, personId)) throw directoryMembership();
}

/** Best-effort WorkOS org membership removal when a person leaves or is removed from an org. */
async function removeWorkosOrgMembershipIfConfigured(
  env: Env,
  orgId: string | null,
  personId: string,
): Promise<void> {
  if (!orgId || !workosConfigured(env)) return;
  const workosOrgId = await getOrgWorkosId(env.DB, orgId);
  if (!workosOrgId) return;
  try {
    const memberships = await listWorkosOrgMemberships(env, personId, workosOrgId);
    for (const membership of memberships) {
      await deleteWorkosOrgMembership(env, membership.id);
    }
  } catch {
    // D1 membership already ended and decides all data access immediately.
  }
}

/** Invitations to one address `/v1/me` checks with WorkOS per call; any more wait for a later call. */
export const ME_INVITES_PER_CALL = 10;

/**
 * Called during `GET /v1/me`: apply any invitation sent to the caller's
 * address that WorkOS says the caller accepted, granting their org (and
 * optional team) membership in D1. The WorkOS webhook normally did this when
 * they accepted (`planJoin` in `enterprise.ts`); this covers a delivery that
 * never came.
 *
 * Only invitations to the caller's own address are looked at, so callers
 * nobody invited ask WorkOS nothing however many invitations other
 * organizations have pending (#1539). The address is the one WorkOS verified,
 * kept in `persons.verified_email` after the first read, never the
 * `x-bridge-profile` hint. It only narrows the search: an invitation is
 * applied only when WorkOS says this user accepted it and holds an active
 * membership in that organization. One WorkOS revoked is dropped; an expired
 * one stays listed so an admin can send it again.
 */
export async function reconcileInvitesOnMe(ctx: Context): Promise<void> {
  if (!workosConfigured(ctx.env)) return;
  const db = ctx.env.DB;
  const personId = ctx.caller.personId;
  const lookup = await inviteLookup(db, personId);
  if (!lookup.anyPending) return;
  const email = lookup.verifiedEmail ?? (await verifiedAddress(ctx));
  if (!email) return;
  const candidates = await listPendingInvitesTo(db, email, ME_INVITES_PER_CALL);
  if (candidates.length === 0) return;
  const now = iso(ctx.now);

  await Promise.all(candidates.map(async ({ org, invite }) => {
    try {
      const standing = await inviteStanding(ctx.env, org, invite, personId);
      if (standing === "revoked") {
        await dropPendingInvite(
          db,
          { orgId: org.orgId, invitationId: invite.invitation_id, action: null },
          { personId: ctx.caller.personId, deviceId: ctx.deviceId },
          now,
        );
        return;
      }
      if (standing === "joined") await acceptPendingInvite(db, org, invite, personId, now);
    } catch {
      // WorkOS did not answer: the next `/v1/me` asks again.
    }
  }));
}

/**
 * The caller's address as WorkOS holds it, lower case, kept when WorkOS
 * verified it. Null when WorkOS does not answer or has no address.
 */
async function verifiedAddress(ctx: Context): Promise<string | null> {
  let user;
  try {
    user = await getWorkosUser(ctx.env, ctx.caller.personId);
  } catch {
    return null;
  }
  if (!user) return null;
  const email = user.email.trim().toLowerCase();
  if (user.email_verified) await rememberVerifiedEmail(ctx.env.DB, ctx.caller.personId, email);
  return email;
}

/** POST /v1/organizations */
export async function createOrgHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const input = parseCreateOrgInput(await readJson(ctx.request));
  const now = iso(ctx.now);
  await ensurePerson(ctx.env.DB, ctx.caller.personId, now);

  const workosOrg = await createWorkosOrganization(ctx.env, input.name);
  await createWorkosOrgMembership(ctx.env, {
    userId: ctx.caller.personId,
    organizationId: workosOrg.id,
  });

  const created = await createOrganization(
    ctx.env.DB,
    { name: input.name, workosOrganizationId: workosOrg.id },
    actorOf(ctx),
    now,
  );
  return json(201, created);
}

/** GET /v1/organizations/:org_id/teams */
export async function listTeamsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  const teams = await listOrgTeams(ctx.env.DB, access.org.id, access.org.policy);
  return json(200, { teams });
}

/** GET /v1/organizations/:org_id/policy: any member. */
export async function getPolicyHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  return json(200, { policy: publicPolicy(access.org.policy) });
}

/**
 * PATCH /v1/organizations/:org_id/policy: org owner or org admin. Turning
 * `telemetry_self_delete` on or off, or shortening `telemetry_retention_days`,
 * is the org owner's alone (403 `role_required`). Writes only the public
 * keys, and only when one changes. A change to the sync keys
 * writes one `policy.update` row and a change to the telemetry keys one
 * `policy.telemetry_changed` row, each holding only its own keys' before and
 * after. The write is conditional on the stored policy being the one read, so
 * each row's `before` is always what was replaced; a concurrent write retries.
 */
export async function updatePolicyHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const patch = parsePolicyPatch(await readJson(ctx.request));
  const expected = parsePolicyExpected(ctx.request.headers.get("x-bridge-if-policy"));
  const db = ctx.env.DB;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stored = await db
      .prepare("SELECT policy FROM organizations WHERE id = ?1 AND deleted_at IS NULL")
      .bind(access.org.id)
      .first<{ policy: string }>();
    if (!stored) throw notFound();
    const before = publicPolicy(parsePolicy(stored.policy));
    if (expected && !samePolicy(before, { ...before, ...expected })) {
      throw new HttpError(409, "policy_moved", "The policy changed before this approval was applied.");
    }
    const after = { ...before, ...patch };
    if (samePolicy(before, after)) return json(200, { policy: before });
    await requireTeams(db, access.org.id, after.cloud_use_teams.filter((id) => !before.cloud_use_teams.includes(id)));
    // Who may delete telemetry, and how soon it goes, are the org owner's to widen (#1436).
    // So is how soon artifacts expire (A11).
    const ownerOnly =
      after.telemetry_self_delete !== before.telemetry_self_delete ||
      after.telemetry_retention_days < before.telemetry_retention_days ||
      retentionShortened(before.artifact_retention_days_private, after.artifact_retention_days_private) ||
      retentionShortened(before.artifact_retention_days_shared, after.artifact_retention_days_shared);
    if (ownerOnly && access.role !== "org_owner") throw new HttpError(403, "role_required");
    const audits: { action: "policy.update" | "policy.telemetry_changed"; before: object; after: object }[] = [];
    const [syncBefore, syncAfter] = [nonTelemetryPart(before), nonTelemetryPart(after)];
    if (JSON.stringify(syncBefore) !== JSON.stringify(syncAfter)) {
      audits.push({ action: "policy.update", before: syncBefore, after: syncAfter });
    }
    // Any artifact key bumps `policy_epoch`, so open viewer tickets recheck.
    const artifactsChanged = JSON.stringify(artifactPart(before)) !== JSON.stringify(artifactPart(after));
    const [telemetryBefore, telemetryAfter] = [telemetryPart(before), telemetryPart(after)];
    if (JSON.stringify(telemetryBefore) !== JSON.stringify(telemetryAfter)) {
      audits.push({ action: "policy.telemetry_changed", before: telemetryBefore, after: telemetryAfter });
    }
    const [updated] = await db.batch([
      db
        .prepare(
          `UPDATE organizations SET policy = json_set(json_patch(policy, ?21),
             '$.version', 1,
             '$.collections_allowed', json(?3),
             '$.about_me_memory', ?4,
             '$.personal_sync', ?5,
             '$.share_needs_team_admin', json(?6),
             '$.telemetry_level', ?7,
             '$.telemetry_scope', json(?8),
             '$.telemetry_member_visibility', ?9,
             '$.telemetry_content_readers', ?10,
             '$.telemetry_retention_days', ?11,
             '$.artifacts', ?12,
             '$.artifact_audiences', json(?13),
             '$.artifact_people_outside_org', json(?14),
             '$.artifact_agent_publish', ?15,
             '$.artifact_agent_comments', ?16,
             '$.telemetry_self_delete', json(?18),
             '$.artifact_retention_days_private', json(?19),
             '$.artifact_retention_days_shared', json(?20)),
             policy_epoch = policy_epoch + ?17
           WHERE id = ?1 AND deleted_at IS NULL AND policy = ?2`,
        )
        .bind(
          access.org.id,
          stored.policy,
          JSON.stringify(after.collections_allowed),
          after.about_me_memory,
          after.personal_sync,
          JSON.stringify(after.share_needs_team_admin),
          after.telemetry_level,
          JSON.stringify(after.telemetry_scope),
          after.telemetry_member_visibility,
          after.telemetry_content_readers,
          after.telemetry_retention_days,
          after.artifacts,
          JSON.stringify(after.artifact_audiences),
          JSON.stringify(after.artifact_people_outside_org),
          after.artifact_agent_publish,
          after.artifact_agent_comments,
          artifactsChanged ? 1 : 0,
          JSON.stringify(after.telemetry_self_delete),
          JSON.stringify(after.artifact_retention_days_private),
          JSON.stringify(after.artifact_retention_days_shared),
          JSON.stringify(cloudPart(after)),
        ),
      // Each row is written only if the statement before it wrote: the
      // update, then the first row.
      ...audits.map(({ action, before: was, after: now }) =>
        auditStatement(
          db,
          { action, targetId: access.orgOwnerId, detail: { before: was, after: now } },
          actorOf(ctx),
          iso(ctx.now),
          "changes() = 1",
        ),
      ),
    ]);
    if (updated?.meta.changes === 1) {
      // Cached public pages of a switched-off organization go at once, not
      // when their 30 s run out.
      // Private viewers' tickets recheck on any narrowing, not only on a switch-off.
      const narrowed =
        (before.artifacts === "on" && after.artifacts === "off") ||
        before.artifact_audiences.some((audience) => !after.artifact_audiences.includes(audience)) ||
        (before.artifact_people_outside_org && !after.artifact_people_outside_org);
      if (narrowed) await enqueuePurge(ctx.env, [`org:${access.org.id}`]);
      return json(200, { policy: after });
    }
  }
  throw new HttpError(409, "policy_changed", "The policy changed while saving. Try again.");
}

/**
 * POST /v1/owners/:owner_id/records/:collection/:record_id/lock (and
 * /unlock). Only an organization's own records lock, only by its org owner
 * or org admin. A locked record refuses every push, theirs included, until
 * it is unlocked.
 */
export async function lockRecordHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const target = await requireOwnerAccess(ctx);
  let collection: string;
  let recordId: string;
  try {
    collection = decodeURIComponent(ctx.params[1] ?? "");
    recordId = decodeURIComponent(ctx.params[2] ?? "");
  } catch {
    throw notFound();
  }
  if (!validRecordRef(collection, recordId)) throw notFound();
  if (isReservedCollection(collection)) {
    throw new HttpError(400, "reserved_collection", "This kind of record has its own routes.");
  }
  const { owner } = target;
  if (owner.kind !== "org" || owner.org_id === null) {
    throw new HttpError(403, "lock_org_only", "Only an organization's own records can be locked.");
  }
  if (!target.canWrite) throw new HttpError(403, "role_required");
  const result = await storeFor(ctx.env, owner.id).setLocked(
    { personId: ctx.caller.personId, deviceId: ctx.deviceId, audit: { orgId: owner.org_id, ownerId: owner.id } },
    collection,
    recordId,
    ctx.params[3] === "lock",
    iso(ctx.now),
  );
  if (!result || "gone" in result) throw new HttpError(404, "record_not_found");
  return json(200, { record: result.record });
}

/** Owners whose stores `remove_records` asks at once. */
const REMOVE_CONCURRENCY = 8;

/**
 * POST /v1/organizations/:org_id/policy/remove_records: org owner or org
 * admin. Setting a policy deletes nothing; this tombstones the live records
 * the current policy forbids in every owner it governs (the org owner, its
 * teams, and its managed people's own owners), then writes one
 * `policy.remove_records` row with the counts.
 */
export async function removeForbiddenRecordsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const policy = publicPolicy(access.org.policy);
  const { results: owners } = await ctx.env.DB.prepare(
    "SELECT id, kind FROM owners WHERE org_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id",
  )
    .bind(access.org.id)
    .all<{ id: string; kind: "person" | "team" | "org" }>();
  const now = iso(ctx.now);
  const writer = { personId: ctx.caller.personId, deviceId: ctx.deviceId, audit: null };
  const targets = owners.filter((owner) => policyRestricts(policy, owner.kind));
  const removed: Record<string, number> = {};
  for (let start = 0; start < targets.length; start += REMOVE_CONCURRENCY) {
    const counts = await Promise.all(
      targets
        .slice(start, start + REMOVE_CONCURRENCY)
        .map((owner) => storeFor(ctx.env, owner.id).removeForbidden(writer, policy, owner.kind, now)),
    );
    for (const count of counts) {
      if ("gone" in count) continue;
      for (const [collection, n] of Object.entries(count)) removed[collection] = (removed[collection] ?? 0) + n;
    }
  }
  await auditStatement(
    ctx.env.DB,
    { action: "policy.remove_records", targetId: access.orgOwnerId, detail: { removed, policy } },
    actorOf(ctx),
    now,
    "1 = 1",
  ).run();
  return json(200, { removed });
}

/** POST /v1/organizations/:org_id/teams */
export async function createTeamHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const input = parseCreateTeamInput(await readJson(ctx.request));
  if (input.telemetry_level !== undefined) refuseRaisedTeamLevel(access.org.policy, input.telemetry_level);
  const parentOwnerId = input.parent_owner_id ?? access.orgOwnerId;
  if (await isDirectoryTeam(ctx.env.DB, parentOwnerId)) throw directoryTeam();
  const result = await createTeamChecked(
    ctx.env.DB,
    {
      orgId: access.org.id,
      parentOwnerId,
      name: input.name,
      shareRequiresApproval: input.share_requires_approval,
      telemetryLevel: input.telemetry_level ?? null,
      currentPolicy: access.org.policy,
    },
    actorOf(ctx),
    iso(ctx.now),
  );
  switch (result.kind) {
    case "created":
      return json(201, { team: result.team });
    case "nesting_limit":
      throw new HttpError(
        400,
        "team_nesting_limit",
        "Teams can nest at most one level inside another team.",
      );
    case "invalid_parent":
      throw badRequest("body.parent_owner_id: parent does not exist in this organization");
  }
}

/** PATCH /v1/organizations/:org_id/teams/:team_owner_id */
export async function updateTeamHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const orgAccess = await requireOrgAccess(ctx);
  const teamOwnerId = ctx.params[1] ?? "";
  if (!OWNER_ID.test(teamOwnerId)) throw notFound();

  const teamAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, teamOwnerId);
  if (!teamAccess || teamAccess.owner.kind !== "team" || teamAccess.owner.org_id !== orgAccess.org.id) {
    throw notFound();
  }
  if (!teamAccess.canWrite) throw new HttpError(403, "role_required");
  const input = parseUpdateTeamInput(await readJson(ctx.request));
  // The ceiling is the organization's to set, never a team admin's.
  if (input.telemetry_level !== undefined) {
    requireOrgAdmin(orgAccess.role);
    refuseRaisedTeamLevel(orgAccess.org.policy, input.telemetry_level);
  }
  // A team admin may be stricter, but not take back what an organization admin decided.
  if (input.cloud) {
    if (loosensTeam(orgAccess.org.policy, teamOwnerId, input.cloud)) requireOrgAdmin(orgAccess.role);
    refuseLooserTeam(orgAccess.org.policy, input.cloud);
  }
  // A directory team's name and sharing come from the identity provider; how
  // much it records, and what it allows in the cloud, are still set here.
  const directoryOwned = input.name !== undefined || input.share_requires_approval !== undefined;
  if (directoryOwned && (await isDirectoryTeam(ctx.env.DB, teamOwnerId))) throw directoryTeam();

  const updated = await updateTeam(
    ctx.env.DB,
    {
      orgId: orgAccess.org.id,
      teamOwnerId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.share_requires_approval !== undefined
        ? { shareRequiresApproval: input.share_requires_approval }
        : {}),
      ...(input.telemetry_level !== undefined ? { telemetryLevel: input.telemetry_level } : {}),
      ...(input.cloud ? { cloud: input.cloud } : {}),
      currentPolicy: orgAccess.org.policy,
    },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!updated) throw notFound();
  return json(200, { team: updated });
}

/** DELETE /v1/organizations/:org_id/teams/:team_owner_id?cascade=true|false */
export async function deleteTeamHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["cascade"]);
  const cascade = parseCascadeQuery(query.get("cascade"));
  const orgAccess = await requireOrgAccess(ctx);
  requireOrgAdmin(orgAccess.role);

  const teamOwnerId = ctx.params[1] ?? "";
  if (!OWNER_ID.test(teamOwnerId)) throw notFound();
  const teamAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, teamOwnerId);
  if (!teamAccess || teamAccess.owner.kind !== "team" || teamAccess.owner.org_id !== orgAccess.org.id) {
    throw notFound();
  }
  if (await isDirectoryTeam(ctx.env.DB, teamOwnerId)) throw directoryTeam();

  const childTeams = await listChildTeams(ctx.env.DB, orgAccess.org.id, teamOwnerId);
  const memberCount = await countMembers(ctx.env.DB, teamOwnerId);
  if (!cascade && (childTeams.length > 0 || memberCount > 0)) {
    throw new HttpError(
      409,
      "team_not_empty",
      "Team has child teams or members. Empty it first or pass cascade=true.",
    );
  }

  const now = iso(ctx.now);
  const allTeamIds = [teamOwnerId, ...childTeams];
  // Read before the delete empties them: these people's viewer tickets recheck.
  const members = await ctx.env.DB
    .prepare(`SELECT DISTINCT person_id FROM memberships WHERE owner_id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(allTeamIds))
    .all<{ person_id: string }>();
  if (cascade) {
    const writer = { personId: ctx.caller.personId, deviceId: ctx.deviceId, audit: null };
    for (const id of allTeamIds) {
      await storeFor(ctx.env, id).tombstoneAll(writer, now);
    }
  }
  await markTeamsDeleted(
    ctx.env.DB,
    {
      orgId: orgAccess.org.id,
      teamOwnerId,
      deletedOwnerIds: allTeamIds,
      cascade,
    },
    actorOf(ctx),
    now,
  );
  await purgePeople(ctx.env, members.results.map((row) => row.person_id));
  return json(200, { deleted: true, deleted_owner_ids: allTeamIds });
}

/** GET /v1/owners/:owner_id/members */
export async function listMembersHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOwnerAccess(ctx);
  const members = await listOwnerMembers(ctx.env.DB, access.owner.id);
  return json(200, { members });
}

/** POST /v1/organizations/:org_id/invitations */
export async function inviteMemberHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const input = parseInviteInput(await readJson(ctx.request));

  if (input.team_owner_id) {
    const teamAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, input.team_owner_id);
    if (!teamAccess || teamAccess.owner.kind !== "team" || teamAccess.owner.org_id !== access.org.id) {
      throw badRequest("body.team_owner_id: team does not exist in this organization");
    }
    if (await isDirectoryTeam(ctx.env.DB, input.team_owner_id)) throw directoryTeam();
  }
  if (!access.org.workos_organization_id) {
    throw new HttpError(503, "workos_unavailable");
  }

  const invitation = await sendWorkosInvitation(ctx.env, {
    email: input.email,
    organizationId: access.org.workos_organization_id,
    inviterUserId: ctx.caller.personId,
  });
  const now = iso(ctx.now);
  await recordPendingInvite(
    ctx.env.DB,
    {
      orgId: access.org.id,
      invite: {
        invitation_id: invitation.id,
        email: input.email,
        role: input.role,
        team_owner_id: input.team_owner_id,
        team_role: input.team_role,
        invited_by: ctx.caller.personId,
        created_at: now,
      },
    },
    actorOf(ctx),
    now,
  );
  return json(201, {
    invitation: {
      id: invitation.id,
      email: invitation.email,
      state: invitation.state,
      accept_invitation_url: invitation.accept_invitation_url,
      role: input.role,
      team_owner_id: input.team_owner_id,
      team_role: input.team_owner_id ? input.team_role : null,
    },
  });
}

async function handleMembershipConflict(ctx: Context, access: OwnerAccess, personId: string): Promise<never> {
  const role = await getMemberRole(ctx.env.DB, access.owner.id, personId);
  if (!role) throw notFound();
  if (role === "org_owner" && (await countOrgOwners(ctx.env.DB, access.owner.id)) <= 1) {
    throw new HttpError(409, "last_org_owner", "Transfer organization ownership first.");
  }
  throw new HttpError(409, "membership_changed", "The membership changed. Reload and try again.");
}

/** PATCH /v1/owners/:owner_id/members/:person_id */
export async function changeRoleHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOwnerAccess(ctx);
  if (access.owner.kind === "person") throw new HttpError(403, "not_managed");
  if (!access.canWrite) throw new HttpError(403, "role_required");

  const targetPersonId = decodeURIComponent(ctx.params[1] ?? "");
  if (!targetPersonId) throw notFound();
  const { role: nextRole } = parseChangeRoleInput(await readJson(ctx.request));

  const validRoles: readonly Role[] =
    access.owner.kind === "org" ? ["org_owner", "org_admin", "member"] : ["team_admin", "member"];
  if (!validRoles.includes(nextRole)) {
    throw badRequest(`body.role: not allowed for ${access.owner.kind} owner`);
  }

  const currentRole = await getMemberRole(ctx.env.DB, access.owner.id, targetPersonId);
  if (!currentRole) throw notFound();
  if ((await getMembershipSource(ctx.env.DB, access.owner.id, targetPersonId)) === "directory") {
    throw directoryMembership();
  }

  if (access.owner.kind === "org") {
    // Only an org_owner may grant or revoke org_owner.
    if ((currentRole === "org_owner" || nextRole === "org_owner") && access.orgRole !== "org_owner") {
      throw new HttpError(403, "role_required");
    }
    if (currentRole === "org_owner" && nextRole !== "org_owner") {
      if ((await countOrgOwners(ctx.env.DB, access.owner.id)) <= 1) {
        throw new HttpError(409, "last_org_owner", "Cannot demote the sole organization owner.");
      }
    }
  }

  if (currentRole !== nextRole) {
    const changed = await changeMembershipRole(
      ctx.env.DB,
      { ownerId: access.owner.id, personId: targetPersonId, fromRole: currentRole, toRole: nextRole },
      actorOf(ctx),
      iso(ctx.now),
    );
    if (!changed) await handleMembershipConflict(ctx, access, targetPersonId);
    await purgePeople(ctx.env, [targetPersonId]);
  }
  return json(200, { member: { owner_id: access.owner.id, person_id: targetPersonId, role: nextRole } });
}

/** DELETE /v1/owners/:owner_id/members/:person_id */
export async function removeMemberHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOwnerAccess(ctx);
  if (access.owner.kind === "person") throw new HttpError(403, "not_managed");
  if (!access.canWrite) throw new HttpError(403, "role_required");

  const targetPersonId = decodeURIComponent(ctx.params[1] ?? "");
  if (!targetPersonId) throw notFound();
  const currentRole = await getMemberRole(ctx.env.DB, access.owner.id, targetPersonId);
  if (!currentRole) throw notFound();
  await refuseDirectoryMembership(ctx.env.DB, access.owner.id, targetPersonId);

  if (access.owner.kind === "org") {
    if (currentRole === "org_owner" && access.orgRole !== "org_owner") {
      throw new HttpError(403, "role_required");
    }
    if (currentRole === "org_owner" && (await countOrgOwners(ctx.env.DB, access.owner.id)) <= 1) {
      throw new HttpError(409, "last_org_owner", "Cannot remove the sole organization owner.");
    }
  }

  const removed = await removeMembership(
    ctx.env.DB,
    { ownerId: access.owner.id, personId: targetPersonId, expectedRole: currentRole },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!removed) await handleMembershipConflict(ctx, access, targetPersonId);
  if (access.owner.kind === "org" && access.owner.org_id) {
    await offboardArtifacts(ctx.env, { orgId: access.owner.org_id, personId: targetPersonId, managed: false, ownerIds: [], at: iso(ctx.now) });
  }
  await purgePeople(ctx.env, [targetPersonId]);
  if (access.owner.kind === "org") {
    await removeWorkosOrgMembershipIfConfigured(ctx.env, access.owner.org_id, targetPersonId);
  }
  return json(200, { removed: true, owner_id: access.owner.id, person_id: targetPersonId });
}

/** POST /v1/owners/:owner_id/leave */
export async function leaveOwnerHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOwnerAccess(ctx);
  if (access.owner.kind === "person") throw new HttpError(403, "not_leavable");
  if (access.role === null) throw notFound();
  await refuseDirectoryMembership(ctx.env.DB, access.owner.id, ctx.caller.personId);

  if (
    access.owner.kind === "org" &&
    access.role === "org_owner" &&
    (await countOrgOwners(ctx.env.DB, access.owner.id)) <= 1
  ) {
    throw new HttpError(
      409,
      "last_org_owner",
      "Transfer organization ownership before leaving.",
    );
  }

  const left = await removeMembership(
    ctx.env.DB,
    { ownerId: access.owner.id, personId: ctx.caller.personId, expectedRole: access.role, leave: true },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!left) await handleMembershipConflict(ctx, access, ctx.caller.personId);
  if (access.owner.kind === "org" && access.owner.org_id) {
    await offboardArtifacts(ctx.env, { orgId: access.owner.org_id, personId: ctx.caller.personId, managed: false, ownerIds: [], at: iso(ctx.now) });
  }
  await purgePeople(ctx.env, [ctx.caller.personId]);
  if (access.owner.kind === "org") {
    await removeWorkosOrgMembershipIfConfigured(ctx.env, access.owner.org_id, ctx.caller.personId);
  }
  return json(200, { left: true, owner_id: access.owner.id });
}

/**
 * POST /v1/owners/:team_owner_id/records:share
 * Copies one live record from the caller's personal owner into the team owner
 * under a new id with `updated_by_person` and `shared_from` in its payload.
 */
export async function shareRecordHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const target = await requireOwnerAccess(ctx);
  if (target.owner.kind !== "team" || !target.owner.org_id) {
    throw new HttpError(400, "not_a_team", "Records can only be shared to a team.");
  }

  const policy = await getOrgPolicy(ctx.env.DB, target.owner.org_id);
  const requiresApproval = teamShareNeedsAdmin(policy, target.owner.id);
  if (requiresApproval && !target.canWrite) {
    throw new HttpError(
      403,
      "approval_required",
      "Sharing to this team requires a team admin.",
    );
  }

  const input = parseShareRecordInput(await readJson(ctx.request));
  // A skill is published to a team through its own route, never copied.
  if (isReservedCollection(input.collection)) {
    throw new HttpError(400, "reserved_collection", "Publish a skill to a team from the Skills page.");
  }
  // A team's workflow is edited and removed only by its writers, so only a
  // writer may share one there: nobody is left holding a copy they cannot
  // change or take back.
  if (input.collection === "workflow" && !target.canWrite) {
    throw new HttpError(403, "role_required", "Only people who can edit this team's workflows can share with it.");
  }
  if (policyRefusal(target.policy, target.owner.kind, input.collection)) {
    throw new HttpError(
      403,
      "policy_collections_allowed",
      "Your organization does not allow sharing this kind of record.",
    );
  }
  const sourceOwnerId =
    input.source_owner_id ?? (await getPersonalOwnerId(ctx.env.DB, ctx.caller.personId));
  if (!sourceOwnerId) throw notFound();

  const sourceAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, sourceOwnerId);
  if (!sourceAccess || sourceAccess.owner.kind !== "person") {
    throw notFound();
  }
  const sourceRefusal = policyRefusal(sourceAccess.policy, sourceAccess.owner.kind, input.collection);
  if (sourceRefusal) {
    throw new HttpError(
      403,
      sourceRefusal,
      "Your organization does not allow sharing this record from your personal space.",
    );
  }

  const sourceRecord = await storeFor(ctx.env, sourceOwnerId).get(
    input.collection,
    input.record_id,
  );
  if (!sourceRecord || "gone" in sourceRecord || sourceRecord.payload_json === null) {
    throw new HttpError(404, "record_not_found");
  }

  if (input.source_rev !== null && sourceRecord.rev !== input.source_rev) {
    throw new HttpError(409, "source_changed", "The source record changed before it could be shared.");
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(sourceRecord.payload_json);
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
  if (typeof parsedPayload !== "object" || parsedPayload === null || Array.isArray(parsedPayload)) {
    throw new HttpError(400, "invalid_payload");
  }

  const sharedId = `shr_${crypto.randomUUID().replace(/-/g, "")}`;
  // A personal workflow carries its person's "Always allow" grants; a team
  // copy must carry none, so they are stripped here. The owner store refuses
  // any that get past this (T3).
  const sourcePayload = parsedPayload as Record<string, unknown>;
  const copiedPayload = {
    ...(sourceRecord.collection === "workflow" ? withoutWorkflowGrants(sourcePayload) : sourcePayload),
    shared_from: {
      owner_id: sourceOwnerId,
      record_id: sourceRecord.id,
      person_id: ctx.caller.personId,
    },
  };

  const now = iso(ctx.now);
  const results = await storeFor(ctx.env, target.owner.id).push(
    {
      personId: ctx.caller.personId,
      deviceId: ctx.deviceId,
      audit: {
        orgId: target.owner.org_id,
        ownerId: target.owner.id,
        share: { sourceOwnerId, sourceRecordId: sourceRecord.id },
      },
    },
    [
      {
        collection: sourceRecord.collection,
        id: sharedId,
        scope_key: sourceRecord.scope_key,
        schema_version: sourceRecord.schema_version,
        payload: copiedPayload,
        base_rev: 0,
        deleted: false,
      },
    ],
    now,
  );
  if (!Array.isArray(results)) throw notFound();
  const applied = results[0];
  if (!applied || applied.status !== "applied") {
    const reason = applied && "reason" in applied ? applied.reason : "share_failed";
    throw new HttpError(400, reason);
  }

  return json(201, {
    record: {
      owner_id: target.owner.id,
      collection: applied.collection,
      id: applied.id,
      scope_key: sourceRecord.scope_key,
      rev: applied.rev,
      seq: applied.seq,
    },
  });
}

/**
 * POST /v1/organizations/:org_id/admin_portal
 * A WorkOS Admin Portal link where the company's IT team sets up SSO, the
 * directory or domain verification. The link is answered once, never stored,
 * and its audit row holds only the intent.
 */
export async function adminPortalHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const { intent } = parseAdminPortalInput(await readJson(ctx.request));
  if (!access.org.workos_organization_id) throw new HttpError(503, "workos_unavailable");
  const link = await generateWorkosPortalLink(ctx.env, access.org.workos_organization_id, intent);
  await ctx.env.DB.prepare(
    `INSERT INTO audit_events
       (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
     VALUES (?1, ?2, ?3, ?4, 'admin_portal.link', 'organization', ?2, json_object('intent', ?5), ?6)`,
  )
    .bind(newAuditId(), access.org.id, ctx.caller.personId, ctx.deviceId, intent, iso(ctx.now))
    .run();
  return json(200, { link, expires_in_seconds: 300 });
}

/**
 * GET /v1/organizations/:org_id/people: who is in the organization, for any
 * member: names, emails, roles and teams. How each got here and who manages
 * them (`source`, `managed`, `directory_managed`, `created_at`) is for the
 * owners and admins who act on it.
 */
export async function listPeopleHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  const people = await listOrgPeople(ctx.env.DB, access.org.id, access.orgOwnerId);
  if (ORG_ADMIN_ROLES.includes(access.role)) return json(200, { people });
  return json(200, {
    people: people.map((person) => ({
      person_id: person.person_id,
      email: person.email,
      name: person.name,
      role: person.role,
      teams: person.teams.map((team) => ({ owner_id: team.owner_id, name: team.name, role: team.role })),
    })),
  });
}

/**
 * GET /v1/organizations/:org_id/sign_in: domains from the directory, and the
 * SSO connections and directories WorkOS has for the organization. When
 * WorkOS is not set up both are null; when one call fails, that one is null.
 * The domains always answer.
 */
export async function signInStatusHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminView(ctx);
  const domains = await listOrgDomains(ctx.env.DB, access.org.id);
  const workosOrg = access.org.workos_organization_id;
  let connections = null;
  let directories = null;
  if (workosOrg && workosConfigured(ctx.env)) {
    // Asked for apart, so one failing call leaves the other list standing.
    const [found, synced] = await Promise.allSettled([
      listWorkosConnections(ctx.env, workosOrg),
      listWorkosDirectories(ctx.env, workosOrg),
    ]);
    connections = found.status === "fulfilled" ? found.value : null;
    directories = synced.status === "fulfilled" ? synced.value : null;
  }
  return json(200, { domains, connections, directories });
}

/** PATCH /v1/organizations/:org_id: rename, in WorkOS first, whose invitation emails carry the name. */
export async function renameOrgHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const { name } = parseCreateOrgInput(await readJson(ctx.request));
  if (access.org.workos_organization_id) {
    await renameWorkosOrganization(ctx.env, access.org.workos_organization_id, name);
  }
  if (!(await renameOrganization(ctx.env.DB, { orgId: access.org.id, name }, actorOf(ctx), iso(ctx.now)))) {
    throw notFound();
  }
  return json(200, { organization: { id: access.org.id, name } });
}

const notInOrg = () =>
  new HttpError(400, "not_in_organization", "Only people in the organization can join its teams.");

/**
 * POST /v1/organizations/:org_id/teams/:team_owner_id/members: someone
 * already in the organization joins one of its teams. Whoever can write the
 * team may add to it, as they may change roles in it and remove from it.
 */
export async function addTeamMemberHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const orgAccess = await requireOrgAccess(ctx);
  const teamOwnerId = ctx.params[1] ?? "";
  if (!OWNER_ID.test(teamOwnerId)) throw notFound();
  const teamAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, teamOwnerId);
  if (!teamAccess || teamAccess.owner.kind !== "team" || teamAccess.owner.org_id !== orgAccess.org.id) {
    throw notFound();
  }
  if (!teamAccess.canWrite) throw new HttpError(403, "role_required");
  if (await isDirectoryTeam(ctx.env.DB, teamOwnerId)) throw directoryTeam();

  const input = parseAddTeamMemberInput(await readJson(ctx.request));
  if (!(await getMemberRole(ctx.env.DB, orgAccess.orgOwnerId, input.person_id))) throw notInOrg();
  if (await getMemberRole(ctx.env.DB, teamOwnerId, input.person_id)) throw new HttpError(409, "already_member");

  const added = await addMembership(
    ctx.env.DB,
    { ownerId: teamOwnerId, personId: input.person_id, role: input.role, source: "manual" },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!added) {
    // They left the organization, or joined the team, since the checks.
    if (await getMemberRole(ctx.env.DB, teamOwnerId, input.person_id)) throw new HttpError(409, "already_member");
    throw notInOrg();
  }
  return json(201, { member: { owner_id: teamOwnerId, person_id: input.person_id, role: input.role } });
}

/** GET /v1/organizations/:org_id/invitations: the pending ones, newest first. */
export async function listInvitationsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminView(ctx);
  const teams = new Map(
    (await listOrgTeams(ctx.env.DB, access.org.id, access.org.policy)).map((team) => [team.id, team.name]),
  );
  const invitations = (access.org.policy.pending_invites ?? [])
    .map((invite) => {
      const teamName = invite.team_owner_id ? (teams.get(invite.team_owner_id) ?? null) : null;
      return {
        id: invite.invitation_id,
        email: invite.email,
        role: invite.role,
        team_owner_id: teamName === null ? null : invite.team_owner_id,
        team_name: teamName,
        team_role: teamName === null ? null : invite.team_role,
        invited_by: invite.invited_by,
        created_at: invite.created_at,
      };
    })
    .toSorted((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return json(200, { invitations });
}

/** The pending invitation in the path, for an org owner or org admin. */
async function requirePendingInvite(ctx: Context): Promise<{ access: OrgAccess; invite: PendingInvite; workosOrgId: string }> {
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const invitationId = ctx.params[1] ?? "";
  const invite = INVITATION_ID.test(invitationId)
    ? access.org.policy.pending_invites?.find((item) => item.invitation_id === invitationId)
    : undefined;
  if (!invite) throw new HttpError(404, "invitation_not_found");
  const workosOrgId = access.org.workos_organization_id;
  if (!workosOrgId) throw new HttpError(503, "workos_unavailable");
  return { access, invite, workosOrgId };
}

/** What WorkOS says of an invitation it just refused to act on; null when it cannot say. */
async function refusedInviteState(ctx: Context, invitationId: string, workosOrgId: string): Promise<string | null> {
  try {
    return await workosInvitationState(ctx.env, invitationId, workosOrgId);
  } catch {
    return null;
  }
}

const inviteAccepted = () =>
  new HttpError(409, "invitation_accepted", "They already accepted. They join the next time they open Bridge.");

/** DELETE /v1/organizations/:org_id/invitations/:invitation_id */
export async function revokeInvitationHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, invite, workosOrgId } = await requirePendingInvite(ctx);
  try {
    await revokeWorkosInvitation(ctx.env, invite.invitation_id);
  } catch (failure) {
    const state = await refusedInviteState(ctx, invite.invitation_id, workosOrgId);
    // Accepted: it stays pending, so their next sign-in still lets them in.
    if (state === "accepted") throw inviteAccepted();
    if (state !== "revoked" && state !== "expired") throw failure;
  }
  await dropPendingInvite(
    ctx.env.DB,
    { orgId: access.org.id, invitationId: invite.invitation_id, action: "invitation.revoke" },
    actorOf(ctx),
    iso(ctx.now),
  );
  return json(200, { revoked: true, invitation_id: invite.invitation_id });
}

/**
 * POST /v1/organizations/:org_id/invitations/:invitation_id/resend. WorkOS
 * only resends a pending invitation, so an expired one is replaced by a new
 * one with the same role and team.
 */
export async function resendInvitationHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, invite, workosOrgId } = await requirePendingInvite(ctx);
  const now = iso(ctx.now);
  try {
    await resendWorkosInvitation(ctx.env, invite.invitation_id);
  } catch (failure) {
    const state = await refusedInviteState(ctx, invite.invitation_id, workosOrgId);
    if (state === "accepted") throw inviteAccepted();
    if (state === "revoked") {
      await dropPendingInvite(ctx.env.DB, { orgId: access.org.id, invitationId: invite.invitation_id, action: null }, actorOf(ctx), now);
      throw new HttpError(404, "invitation_not_found");
    }
    if (state !== "expired") throw failure;
    const fresh = await sendWorkosInvitation(ctx.env, {
      email: invite.email,
      organizationId: workosOrgId,
      inviterUserId: ctx.caller.personId,
    });
    // Same email and team: this replaces the expired entry.
    await recordPendingInvite(
      ctx.env.DB,
      { orgId: access.org.id, invite: { ...invite, invitation_id: fresh.id, invited_by: ctx.caller.personId, created_at: now } },
      actorOf(ctx),
      now,
    );
    return json(200, { invitation: { id: fresh.id, email: invite.email } });
  }
  await auditInviteResent(ctx.env.DB, access.org.id, invite.invitation_id, actorOf(ctx), now);
  return json(200, { invitation: { id: invite.invitation_id, email: invite.email } });
}
