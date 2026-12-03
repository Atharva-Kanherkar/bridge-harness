import {
  addMembership,
  changeMembershipRole,
  countMembers,
  countOrgOwners,
  createOrganization,
  createTeamChecked,
  ensurePerson,
  getMemberRole,
  getOrgAccess,
  getOrgPolicy,
  getOrgWorkosId,
  getPerson,
  getPersonalOwnerId,
  leaveOwnerMembership,
  listChildTeams,
  listOrgTeams,
  listOrgsWithPendingInvites,
  listOwnerMembers,
  markTeamsDeleted,
  ownerAccess,
  recordPendingInvite,
  recordShareAudit,
  removeMembership,
  removePendingInvites,
  updateTeam,
  type Actor,
  type OrgAccess,
  type OwnerAccess,
  type Role,
} from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import type { Context } from "./routes";
import {
  ORG_ID,
  OWNER_ID,
  parseCascadeQuery,
  parseChangeRoleInput,
  parseCreateOrgInput,
  parseCreateTeamInput,
  parseInviteInput,
  parseShareRecordInput,
  parseUpdateTeamInput,
  readJson,
  strictQuery,
} from "./validate";
import {
  createWorkosOrgMembership,
  createWorkosOrganization,
  deleteWorkosOrgMembership,
  listWorkosOrgMemberships,
  sendWorkosInvitation,
  workosConfigured,
} from "./workos";

const iso = (ms: number) => new Date(ms).toISOString();
const ORG_ADMIN_ROLES: readonly Role[] = ["org_owner", "org_admin"];

function storeFor(env: Env, ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

function actorOf(ctx: Context): Actor {
  return { personId: ctx.caller.personId, deviceId: ctx.deviceId };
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

function requireOrgAdmin(role: Role | null): void {
  if (!role || !ORG_ADMIN_ROLES.includes(role)) {
    throw new HttpError(403, "role_required");
  }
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

/**
 * Called during `GET /v1/me`: if WorkOS is configured and any organization has
 * pending invitations, verify with WorkOS whether this caller now has an active
 * organization membership and grant their org (and optional team) memberships
 * in D1. Never trusts any client-supplied claim alone.
 */
export async function reconcileInvitesOnMe(ctx: Context): Promise<void> {
  if (!workosConfigured(ctx.env)) return;
  const orgs = await listOrgsWithPendingInvites(ctx.env.DB);
  if (orgs.length === 0) return;
  const person = await getPerson(ctx.env.DB, ctx.caller.personId);
  const callerEmail = person?.email?.trim().toLowerCase() ?? null;
  const now = iso(ctx.now);

  for (const org of orgs) {
    const invites = org.policy.pending_invites ?? [];
    if (invites.length === 0) continue;
    // Narrow by email when known; if the person hasn't sent display hints yet,
    // still verify against WorkOS because WorkOS user_id + org_id is authoritative.
    const matching = callerEmail
      ? invites.filter((inv) => inv.email === callerEmail)
      : invites;
    if (matching.length === 0) continue;

    let active = false;
    try {
      const memberships = await listWorkosOrgMemberships(
        ctx.env,
        ctx.caller.personId,
        org.workosOrganizationId,
      );
      active = memberships.some(
        (m) =>
          m.user_id === ctx.caller.personId &&
          m.organization_id === org.workosOrganizationId &&
          m.status === "active",
      );
    } catch {
      continue;
    }
    if (!active) continue;

    // Apply all matching invites (if email wasn't known, only apply if a single
    // pending invite exists for this org so we don't consume someone else's).
    const toApply = callerEmail ? matching : matching.length === 1 ? matching : [];
    const consumedIds: string[] = [];
    for (const invite of toApply) {
      const actor: Actor = { personId: invite.invited_by, deviceId: null };
      await addMembership(
        ctx.env.DB,
        {
          ownerId: org.orgOwnerId,
          personId: ctx.caller.personId,
          role: invite.role,
          source: "manual",
        },
        actor,
        now,
      );
      if (invite.team_owner_id) {
        await addMembership(
          ctx.env.DB,
          {
            ownerId: invite.team_owner_id,
            personId: ctx.caller.personId,
            role: invite.team_role,
            source: "manual",
          },
          actor,
          now,
        );
      }
      consumedIds.push(invite.invitation_id);
    }
    if (consumedIds.length > 0) {
      await removePendingInvites(ctx.env.DB, org.orgId, consumedIds);
    }
  }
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

/** POST /v1/organizations/:org_id/teams */
export async function createTeamHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAccess(ctx);
  requireOrgAdmin(access.role);
  const input = parseCreateTeamInput(await readJson(ctx.request));
  const parentOwnerId = input.parent_owner_id ?? access.orgOwnerId;
  const result = await createTeamChecked(
    ctx.env.DB,
    {
      orgId: access.org.id,
      parentOwnerId,
      name: input.name,
      shareRequiresApproval: input.share_requires_approval,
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
  const updated = await updateTeam(
    ctx.env.DB,
    {
      orgId: orgAccess.org.id,
      teamOwnerId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.share_requires_approval !== undefined
        ? { shareRequiresApproval: input.share_requires_approval }
        : {}),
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
      currentPolicy: orgAccess.org.policy,
    },
    actorOf(ctx),
    now,
  );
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
      currentPolicy: access.org.policy,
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
    await changeMembershipRole(
      ctx.env.DB,
      { ownerId: access.owner.id, personId: targetPersonId, fromRole: currentRole, toRole: nextRole },
      actorOf(ctx),
      iso(ctx.now),
    );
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
    { ownerId: access.owner.id, personId: targetPersonId },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!removed) throw notFound();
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

  const left = await leaveOwnerMembership(
    ctx.env.DB,
    { ownerId: access.owner.id, personId: ctx.caller.personId },
    actorOf(ctx),
    iso(ctx.now),
  );
  if (!left) throw notFound();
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
  const requiresApproval = policy.team_share_approval?.[target.owner.id] === true;
  if (requiresApproval && !target.canWrite) {
    throw new HttpError(
      403,
      "approval_required",
      "Sharing to this team requires a team admin.",
    );
  }

  const input = parseShareRecordInput(await readJson(ctx.request));
  const sourceOwnerId =
    input.source_owner_id ?? (await getPersonalOwnerId(ctx.env.DB, ctx.caller.personId));
  if (!sourceOwnerId) throw notFound();

  const sourceAccess = await ownerAccess(ctx.env.DB, ctx.caller.personId, sourceOwnerId);
  if (!sourceAccess || sourceAccess.owner.kind !== "person") {
    throw notFound();
  }

  const sourceRecord = await storeFor(ctx.env, sourceOwnerId).get(
    input.collection,
    input.record_id,
  );
  if (!sourceRecord || "gone" in sourceRecord || sourceRecord.payload_json === null) {
    throw new HttpError(404, "record_not_found");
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
  const copiedPayload = {
    ...(parsedPayload as Record<string, unknown>),
    shared_from: {
      owner_id: sourceOwnerId,
      record_id: sourceRecord.id,
      person_id: ctx.caller.personId,
    },
  };

  const now = iso(ctx.now);
  const results = await storeFor(ctx.env, target.owner.id).push(
    { personId: ctx.caller.personId, deviceId: ctx.deviceId, audit: null },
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

  await recordShareAudit(
    ctx.env.DB,
    {
      orgId: target.owner.org_id,
      teamOwnerId: target.owner.id,
      collection: sourceRecord.collection,
      recordId: sharedId,
      sourceOwnerId,
      sourceRecordId: sourceRecord.id,
    },
    actorOf(ctx),
    now,
  );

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
