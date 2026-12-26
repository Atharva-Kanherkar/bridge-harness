import {
  deleteArtifactHandler,
  deleteVersionHandler,
  ensureArtifactHandler,
  getArtifactHandler,
  getVersionHandler,
  pageArtifactHandler,
  listVersionsHandler,
  nameVersionHandler,
  putVersionHandler,
  setCurrentHandler,
  unpublishArtifactHandler,
} from "./artifacts";
import { readStorageHandler, writeStorageHandler, deleteStorageHandler, snapshotStorageHandler } from "./page-storage";
import {
  acceptInviteHandler,
  createInviteHandler,
  decideAccessRequestHandler,
  deleteGrantHandler,
  listAccessRequestsHandler,
  patchArtifactHandler,
  putGrantHandler,
  requestAccessHandler,
  putOgImageHandler,
  resetLinkHandler,
  revokeInviteHandler,
  shareHandler,
} from "./artifact-share";
import { commitAssetHandler, getAssetHandler, presignAssetHandler } from "./assets-presign";
import { purgePeople } from "./artifact-tokens";
import { listArtifactsHandler, resolveLinkHandler } from "./artifact-list";
import { auditExportHandler, auditListHandler } from "./audit";
import type { Caller } from "./auth";
import {
  countMembers,
  deviceView,
  ensurePerson,
  ensurePersonAndOwner,
  getPerson,
  listDevices,
  listOwners,
  markOwnerDeleted,
  ownerAccess,
  registerDevice,
  revokeDevice,
  type AgentStamp,
  type Device,
  type OwnerAccess,
} from "./directory";
import {
  createPairing,
  deleteCompanion,
  deletePhone,
  getPhone,
  hubForPerson,
  listCompanions,
  pairPhone,
  postEvents,
  putPhoneTokens,
  type PublicContext,
} from "./companion";
import {
  addTeamMemberHandler,
  adminPortalHandler,
  changeRoleHandler,
  createOrgHandler,
  createTeamHandler,
  deleteTeamHandler,
  getPolicyHandler,
  inviteMemberHandler,
  listPeopleHandler,
  signInStatusHandler,
  leaveOwnerHandler,
  listInvitationsHandler,
  listMembersHandler,
  listTeamsHandler,
  lockRecordHandler,
  reconcileInvitesOnMe,
  removeForbiddenRecordsHandler,
  removeMemberHandler,
  renameOrgHandler,
  resendInvitationHandler,
  revokeInvitationHandler,
  shareRecordHandler,
  updatePolicyHandler,
  updateTeamHandler,
} from "./orgs";
import {
  listOrgArtifactsHandler,
  listOrgReportsHandler,
  orgClearTakedownHandler,
  orgDeleteHandler,
  orgTakedownHandler,
  orgUnpublishHandler,
  resolveOrgReportHandler,
} from "./org-artifacts";
import type { Env } from "./env";
import type { ChangeResult, Page } from "./owner-store";
import {
  addCommentHandler,
  anchorCommentHandler,
  claimDispatchHandler,
  deleteCommentHandler,
  dispatchCommentHandler,
  editCommentHandler,
  finishDispatchHandler,
  heartbeatDispatchHandler,
  listCommentsHandler,
  listDispatchesHandler,
  resolveCommentHandler,
} from "./page-comments";
import { liveSocketHandler, pageChangesHandler, pageStateHandler, pullUpdatesHandler, pushUpdatesHandler } from "./pages";
import { policyRefusal } from "./policy";
import {
  changeSeatHandler,
  createSeatHandler,
  detectedSeatsHandler,
  endSeatHandler,
  importSeatsHandler,
  listSeatsHandler,
  seatCostHandler,
  seatRoiHandler,
} from "./seats";
import { createIngestKeyHandler, listIngestKeysHandler, revokeIngestKeyHandler } from "./ingest-keys";
import { otlpLogsHandler, otlpMetricsHandler } from "./otlp/route";
import { archiveBudgetHandler, createBudgetHandler, listBudgetsHandler, myBudgetHandler, updateBudgetHandler } from "./budget-routes";
import { findingSettingsHandler, listFindingsHandler, updateFindingHandler, updateFindingSettingsHandler } from "./finding-routes";
import {
  getInsightHandler,
  insightContextHandler,
  insightSettingsHandler,
  listInsightsHandler,
  postInsightHandler,
  updateInsightSettingsHandler,
} from "./insight-routes";
import {
  approveDecisionHandler,
  decisionSettingsHandler,
  dismissDecisionHandler,
  holdDecisionHandler,
  listDecisionsHandler,
  myDecisionsHandler,
  requestDecisionHandler,
  runDecisionsHandler,
  updateDecisionSettingsHandler,
  withdrawDecisionHandler,
} from "./decision-routes";
import {
  createPlaybookHandler,
  dismissPlaybookHandler,
  draftPlaybookHandler,
  playbookContextHandler,
  getPlaybookHandler,
  listPlaybooksHandler,
  myPlaybooksHandler,
  proposePlaybookHandler,
  publishPlaybookHandler,
  retirePlaybookHandler,
  keepPlaybookHandler,
  playbookResultsHandler,
  reviewPlaybookHandler,
  withdrawPlaybookHandler,
} from "./playbook-routes";
import { telemetryEraseHandler, telemetryExportHandler, telemetryPersonDeleteHandler } from "./telemetry-admin";
import { ingestTelemetryHandler } from "./telemetry-ingest";
import {
  telemetryAccessHandler,
  telemetryOverviewHandler,
  telemetryPeopleHandler,
  telemetryPersonHandler,
  telemetryQueryHandler,
  telemetryRepositoriesHandler,
  outcomesHandler,
  telemetryRepositoryDetailHandler,
  telemetryRepositoryUsageHandler,
  telemetrySearchHandler,
  telemetrySessionEventsHandler,
  telemetrySessionHandler,
  telemetrySessionsHandler,
  telemetrySessionTextHandler,
  telemetryTeamsHandler,
  telemetryTeamUsageDetailHandler,
  telemetryTeamUsageHandler,
} from "./telemetry-read";
import { workosWebhook } from "./webhooks";
import { getSkillHandler, listSkillsHandler, publishSkillHandler, removeSkillHandler, updateSkillHandler } from "./skills";
import {
  addedThemeHandler,
  approveThemeHandler,
  changeThemeHandler,
  myThemesHandler,
  opsThemeHandler,
  ownerListHandler,
  ownerThemeHandler,
  publicListHandler,
  publicThemeHandler,
  rejectThemeHandler,
  removeThemeHandler,
  reportThemeHandler,
  restoreThemeHandler,
  submitThemeHandler,
  themeReportsHandler,
  waitingThemesHandler,
  withdrawThemeHandler,
} from "./theme-lists";
import { getThemePictureHandler, putThemePictureHandler } from "./theme-pictures";
import { mintPageTokenHandler, revokePageTokenHandler, type PageToken } from "./page-tokens";
import { badRequest, HttpError, json, notFound } from "./http";
import {
  DEVICE_ID,
  isReservedCollection,
  LIMITS,
  OWNER_ID,
  parseDeviceInput,
  parseProfileHeader,
  parsePushInput,
  queryInt,
  readJson,
  refusalFor,
  RESERVED_COLLECTIONS,
  strictQuery,
  type Refusal,
} from "./validate";
import { listReportsHandler, resolveReportHandler } from "./ops-reports";

export interface Context {
  request: Request;
  env: Env;
  url: URL;
  /** Path segments captured by the route pattern. */
  params: string[];
  caller: Caller;
  deviceId: string;
  /** The calling device's row; null when it has not registered yet. */
  device: Device | null;
  now: number;
  /** The page token this call came with (A6); null for a WorkOS token. */
  pageToken?: PageToken | null;
  /** Validated agent stamp (`x-bridge-via` + `x-bridge-chat`), or null. */
  agent?: AgentStamp | null;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  pattern: RegExp;
  /** The template logged in place of the path, which carries ids. */
  name: string;
  /** `registered`: the device header must name one of the caller's devices. */
  device: "any" | "registered";
  /** A page token (A6) may call it, for its own page, instead of a WorkOS token. */
  pageToken?: true;
  /** An edge rate limit, keyed by the signed-in person or the artifact in the path (A12). */
  limit?: { name: "RL_INVITE" | "RL_TOKEN_MINT"; key: "person" };
  handle: (ctx: Context) => Promise<Response>;
}

/**
 * A route a paired phone calls. No WorkOS token and no device header: the
 * handler checks the pairing code or the phone's credential itself.
 */
export interface PublicRoute {
  method: "GET" | "POST" | "PUT" | "DELETE";
  pattern: RegExp;
  name: string;
  public: true;
  /** Answers the plain 404 to a wrong method too, so its path is never confirmed (the ops routes). */
  hidden?: true;
  handle: (ctx: PublicContext) => Promise<Response>;
}

const iso = (ms: number) => new Date(ms).toISOString();

function storeFor(env: Env, ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

/**
 * What the caller may do with the owner in the path, or the same 404 a
 * nonexistent id gets, so someone with no access cannot tell the owner
 * exists. Checked before any storage is touched.
 */
async function accessOwner(ctx: Context): Promise<OwnerAccess> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!access) throw notFound();
  return access;
}

async function getMe(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const hints = parseProfileHeader(ctx.request.headers.get("x-bridge-profile"));
  const { DB } = ctx.env;
  const personId = ctx.caller.personId;
  await ensurePersonAndOwner(DB, personId, hints, iso(ctx.now));
  await reconcileInvitesOnMe(ctx);
  const [person, owners, devices] = await Promise.all([
    getPerson(DB, personId),
    listOwners(DB, personId),
    listDevices(DB, personId),
  ]);
  return json(200, { person, owners, devices });
}

async function postDevice(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const input = parseDeviceInput(await readJson(ctx.request));
  // A device registers itself. The header check already refused an id that is
  // revoked or someone else's, so this closes the way around it.
  if (input.id !== ctx.deviceId) throw badRequest("body.id: must match X-Bridge-Device");
  const { DB } = ctx.env;
  await ensurePerson(DB, ctx.caller.personId, iso(ctx.now));
  const outcome = await registerDevice(
    DB,
    ctx.caller.personId,
    ctx.caller.sessionId,
    input,
    iso(ctx.now),
  );
  switch (outcome.kind) {
    case "created":
      return json(201, { device: deviceView(outcome.device) });
    case "updated":
      return json(200, { device: deviceView(outcome.device) });
    case "taken":
      throw new HttpError(409, "device_taken");
    case "revoked":
      throw new HttpError(409, "device_revoked");
  }
}

async function getDevices(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  return json(200, { devices: await listDevices(ctx.env.DB, ctx.caller.personId) });
}

async function deleteDevice(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const deviceId = ctx.params[0] ?? "";
  if (!DEVICE_ID.test(deviceId)) throw notFound();
  const device = await revokeDevice(ctx.env.DB, ctx.caller.personId, deviceId, iso(ctx.now));
  if (!device) throw notFound();
  // Web tickets on the revoked sign-in end with their next request, not in 30 s.
  await purgePeople(ctx.env, [ctx.caller.personId]);
  return json(200, { device: deviceView(device) });
}

/**
 * Apply a push. A change the organization's policy keeps out of this owner is
 * refused here and never reaches the store; the rest apply, and the answers
 * come back in the order the changes were sent.
 */
async function pushRecords(ctx: Context): Promise<Response> {
  const { owner, canWrite, policy } = await accessOwner(ctx);
  // The caller can see this owner, so a 404 would be a lie: their role is
  // what stops them.
  if (!canWrite) throw new HttpError(403, "role_required");
  strictQuery(ctx.url, []);
  const input = parsePushInput(await readJson(ctx.request));
  if (input.device_id !== ctx.deviceId) {
    throw badRequest("body.device_id: must match X-Bridge-Device");
  }
  // A malformed change keeps its own reason; the store would give it anyway.
  // A skill is written only through its own routes, which check its files
  // and its author; nothing reaches it through a push.
  const refusals = input.changes.map((change): Refusal | null =>
    isReservedCollection(change.collection)
      ? "reserved_collection"
      : refusalFor(change)
        ? null
        : policyRefusal(policy, owner.kind, change.collection),
  );
  const admitted = input.changes.filter((_, index) => refusals[index] === null);
  let applied: ChangeResult[] = [];
  if (admitted.length > 0) {
    const result = await storeFor(ctx.env, owner.id).push(
      {
        personId: ctx.caller.personId,
        deviceId: ctx.deviceId,
        audit: owner.org_id === null ? null : { orgId: owner.org_id, ownerId: owner.id },
      },
      admitted,
      iso(ctx.now),
    );
    if (!Array.isArray(result)) throw notFound();
    applied = result;
  }
  let next = 0;
  const results = input.changes.map((change, index): ChangeResult => {
    const reason = refusals[index];
    if (reason) return { status: "refused", collection: change.collection, id: change.id, reason };
    const answer = applied[next];
    next += 1;
    if (!answer) throw new Error("store answered fewer changes than it was sent");
    return answer;
  });
  return json(200, { results });
}

async function pullRecords(ctx: Context): Promise<Response> {
  const { owner, policy } = await accessOwner(ctx);
  const query = strictQuery(ctx.url, ["after", "limit"]);
  const after = queryInt(query.get("after"), 0, "after");
  const limit = queryInt(query.get("limit"), LIMITS.maxPullLimit, "limit");
  if (limit < 1 || limit > LIMITS.maxPullLimit) {
    throw badRequest(`limit: 1 to ${LIMITS.maxPullLimit}`);
  }
  // A managed person's own owner, with personal sync off: nothing comes down.
  if (owner.kind === "person" && policy?.personal_sync === "off") {
    return json(200, { records: [], next_after: after, has_more: false });
  }
  // Shared skills stay out of sync: a member's Mac reads them when someone
  // opens the Skills page, not every one on every pull.
  const page = await storeFor(ctx.env, owner.id).pull(after, limit, RESERVED_COLLECTIONS);
  if ("gone" in page) throw notFound();
  return json(200, null, pageJson(page));
}

/**
 * The page as JSON, each stored payload spliced in as the text it was stored
 * as. It was written by JSON.stringify, so it is valid JSON already, and a
 * full page (500 records of 64 KB) is not parsed and serialized a second time.
 */
function pageJson(page: Page): string {
  const records = page.records.map(({ payload_json, ...meta }) => {
    const head = JSON.stringify(meta);
    return `${head.slice(0, -1)},"payload":${payload_json ?? "null"}}`;
  });
  return `{"records":[${records.join(",")}],"next_after":${page.next_after},"has_more":${page.has_more}}`;
}

/**
 * Delete my cloud data. Personal owner, by its sole member, only. Records go
 * first, then the directory entry, so a failure part way leaves an owner
 * whose delete can simply be retried rather than records no one can reach.
 */
async function deleteOwner(ctx: Context): Promise<Response> {
  const { owner } = await accessOwner(ctx);
  strictQuery(ctx.url, []);
  if (owner.kind !== "person") throw new HttpError(403, "not_personal");
  // A personal owner inside an organization belongs to what the
  // organization's policy says (rule 11), which O3 decides. Until then it
  // stays.
  if (owner.org_id !== null) throw new HttpError(403, "org_managed");
  if ((await countMembers(ctx.env.DB, owner.id)) !== 1) throw new HttpError(403, "not_sole_member");
  await storeFor(ctx.env, owner.id).wipe(iso(ctx.now));
  // The person's paired phones and their last status go with their data.
  await hubForPerson(ctx.env, ctx.caller.personId).wipe();
  await markOwnerDeleted(ctx.env.DB, owner.id, iso(ctx.now));
  await purgePeople(ctx.env, [ctx.caller.personId]);
  return json(200, { deleted: true, owner_id: owner.id });
}

export const ROUTES: (Route | PublicRoute)[] = [
  { method: "GET", pattern: /^\/v1\/me$/, name: "/v1/me", device: "any", handle: getMe },
  { method: "POST", pattern: /^\/v1\/devices$/, name: "/v1/devices", device: "any", handle: postDevice },
  { method: "GET", pattern: /^\/v1\/devices$/, name: "/v1/devices", device: "any", handle: getDevices },
  {
    method: "DELETE",
    pattern: /^\/v1\/devices\/([^/]+)$/,
    name: "/v1/devices/:id",
    device: "any",
    handle: deleteDevice,
  },
  {
    method: "POST",
    pattern: /^\/v1\/owners\/([^/]+)\/records:push$/,
    name: "/v1/owners/:owner_id/records:push",
    device: "registered",
    handle: pushRecords,
  },
  {
    method: "POST",
    pattern: /^\/v1\/owners\/([^/]+)\/records:share$/,
    name: "/v1/owners/:owner_id/records:share",
    device: "registered",
    handle: shareRecordHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/owners\/([^/]+)\/records\/([^/]+)\/([^/]+)\/(lock|unlock)$/,
    name: "/v1/owners/:owner_id/records/:collection/:record_id/:lock_or_unlock",
    device: "registered",
    handle: lockRecordHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/records$/,
    name: "/v1/owners/:owner_id/records",
    device: "registered",
    handle: pullRecords,
  },
  {
    method: "POST",
    pattern: /^\/v1\/owners\/([^/]+)\/skills$/,
    name: "/v1/owners/:owner_id/skills",
    device: "registered",
    handle: publishSkillHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/skills$/,
    name: "/v1/owners/:owner_id/skills",
    device: "registered",
    handle: listSkillsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/skills\/([^/]+)$/,
    name: "/v1/owners/:owner_id/skills/:skill_id",
    device: "registered",
    handle: getSkillHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/owners\/([^/]+)\/skills\/([^/]+)$/,
    name: "/v1/owners/:owner_id/skills/:skill_id",
    device: "registered",
    handle: updateSkillHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/owners\/([^/]+)\/skills\/([^/]+)$/,
    name: "/v1/owners/:owner_id/skills/:skill_id",
    device: "registered",
    handle: removeSkillHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/themes$/,
    name: "/v1/themes",
    public: true,
    handle: publicListHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes$/,
    name: "/v1/themes",
    device: "registered",
    handle: submitThemeHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/themes\/([^/]+)$/,
    name: "/v1/themes/:id",
    public: true,
    handle: publicThemeHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/themes\/([^/]+)$/,
    name: "/v1/themes/:id",
    device: "registered",
    handle: changeThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/withdraw$/,
    name: "/v1/themes/:id/withdraw",
    device: "registered",
    handle: withdrawThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/approve$/,
    name: "/v1/themes/:id/approve",
    device: "registered",
    handle: approveThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/reject$/,
    name: "/v1/themes/:id/reject",
    device: "registered",
    handle: rejectThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/remove$/,
    name: "/v1/themes/:id/remove",
    device: "registered",
    handle: removeThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/restore$/,
    name: "/v1/themes/:id/restore",
    device: "registered",
    handle: restoreThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/added$/,
    name: "/v1/themes/:id/added",
    device: "registered",
    handle: addedThemeHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/themes\/([^/]+)\/report$/,
    name: "/v1/themes/:id/report",
    device: "registered",
    handle: reportThemeHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/me\/themes$/,
    name: "/v1/me/themes",
    device: "registered",
    handle: myThemesHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/themes$/,
    name: "/v1/owners/:owner_id/themes",
    device: "registered",
    handle: ownerListHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/themes\/waiting$/,
    name: "/v1/owners/:owner_id/themes/waiting",
    device: "registered",
    handle: waitingThemesHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/owners\/([^/]+)\/themes\/pictures\/([^/]+)$/,
    name: "/v1/owners/:owner_id/themes/pictures/:sha256",
    device: "registered",
    handle: putThemePictureHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/themes\/pictures\/([^/]+)$/,
    name: "/v1/owners/:owner_id/themes/pictures/:name",
    device: "registered",
    handle: getThemePictureHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/themes\/([^/]+)$/,
    name: "/v1/owners/:owner_id/themes/:id",
    device: "registered",
    handle: ownerThemeHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/ops\/theme-reports$/,
    name: "/v1/ops/theme-reports",
    public: true,
    hidden: true,
    handle: themeReportsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/ops\/themes\/([^/]+)$/,
    name: "/v1/ops/themes/:id",
    public: true,
    hidden: true,
    handle: opsThemeHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/members$/,
    name: "/v1/owners/:owner_id/members",
    device: "any",
    handle: listMembersHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/owners\/([^/]+)\/members\/([^/]+)$/,
    name: "/v1/owners/:owner_id/members/:person_id",
    device: "registered",
    handle: changeRoleHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/owners\/([^/]+)\/members\/([^/]+)$/,
    name: "/v1/owners/:owner_id/members/:person_id",
    device: "registered",
    handle: removeMemberHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/owners\/([^/]+)\/leave$/,
    name: "/v1/owners/:owner_id/leave",
    device: "registered",
    handle: leaveOwnerHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/owners\/([^/]+)$/,
    name: "/v1/owners/:owner_id",
    device: "registered",
    handle: deleteOwner,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations$/,
    name: "/v1/organizations",
    device: "registered",
    handle: createOrgHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/organizations\/([^/]+)$/,
    name: "/v1/organizations/:org_id",
    device: "registered",
    handle: renameOrgHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/teams$/,
    name: "/v1/organizations/:org_id/teams",
    device: "any",
    handle: listTeamsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/teams$/,
    name: "/v1/organizations/:org_id/teams",
    device: "registered",
    handle: createTeamHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/organizations\/([^/]+)\/teams\/([^/]+)$/,
    name: "/v1/organizations/:org_id/teams/:team_owner_id",
    device: "registered",
    handle: updateTeamHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/organizations\/([^/]+)\/teams\/([^/]+)$/,
    name: "/v1/organizations/:org_id/teams/:team_owner_id",
    device: "registered",
    handle: deleteTeamHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/teams\/([^/]+)\/members$/,
    name: "/v1/organizations/:org_id/teams/:team_owner_id/members",
    device: "registered",
    handle: addTeamMemberHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/admin_portal$/,
    name: "/v1/organizations/:org_id/admin_portal",
    device: "registered",
    handle: adminPortalHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/access$/,
    name: "/v1/organizations/:org_id/telemetry/access",
    device: "registered",
    handle: telemetryAccessHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/overview$/,
    name: "/v1/organizations/:org_id/telemetry/overview",
    device: "registered",
    handle: telemetryOverviewHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/people$/,
    name: "/v1/organizations/:org_id/telemetry/people",
    device: "registered",
    handle: telemetryPeopleHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/people\/([^/]+)$/,
    name: "/v1/organizations/:org_id/telemetry/people/:person_id",
    device: "registered",
    handle: telemetryPersonHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/people\/([^/]+)$/,
    name: "/v1/organizations/:org_id/telemetry/people/:person_id",
    device: "registered",
    handle: telemetryPersonDeleteHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/export$/,
    name: "/v1/organizations/:org_id/telemetry/export",
    device: "registered",
    handle: telemetryExportHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry:erase$/,
    name: "/v1/organizations/:org_id/telemetry:erase",
    device: "registered",
    handle: telemetryEraseHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifacts$/,
    name: "/v1/organizations/:org_id/artifacts",
    device: "registered",
    handle: listOrgArtifactsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifacts\/([^/]+)\/unpublish$/,
    name: "/v1/organizations/:org_id/artifacts/:id/unpublish",
    device: "registered",
    handle: orgUnpublishHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifacts\/([^/]+)\/takedown$/,
    name: "/v1/organizations/:org_id/artifacts/:id/takedown",
    device: "registered",
    handle: orgTakedownHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifacts\/([^/]+)\/takedown:clear$/,
    name: "/v1/organizations/:org_id/artifacts/:id/takedown:clear",
    device: "registered",
    handle: orgClearTakedownHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifacts\/([^/]+)$/,
    name: "/v1/organizations/:org_id/artifacts/:id",
    device: "registered",
    handle: orgDeleteHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifact-reports$/,
    name: "/v1/organizations/:org_id/artifact-reports",
    device: "registered",
    handle: listOrgReportsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/artifact-reports\/([^/]+)\/resolve$/,
    name: "/v1/organizations/:org_id/artifact-reports/:id/resolve",
    device: "registered",
    handle: resolveOrgReportHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/sessions$/,
    name: "/v1/organizations/:org_id/telemetry/sessions",
    device: "registered",
    handle: telemetrySessionsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/sessions\/([^/]+)$/,
    name: "/v1/organizations/:org_id/telemetry/sessions/:session_id",
    device: "registered",
    handle: telemetrySessionHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/sessions\/([^/]+)\/events$/,
    name: "/v1/organizations/:org_id/telemetry/sessions/:session_id/events",
    device: "registered",
    handle: telemetrySessionEventsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/sessions\/([^/]+)\/text$/,
    name: "/v1/organizations/:org_id/telemetry/sessions/:session_id/text",
    device: "registered",
    handle: telemetrySessionTextHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/search$/,
    name: "/v1/organizations/:org_id/telemetry/search",
    device: "registered",
    handle: telemetrySearchHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/query$/,
    name: "/v1/organizations/:org_id/telemetry/query",
    device: "registered",
    handle: telemetryQueryHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/teams$/,
    name: "/v1/organizations/:org_id/telemetry/teams",
    device: "registered",
    handle: telemetryTeamsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/team-usage$/,
    name: "/v1/organizations/:org_id/telemetry/team-usage",
    device: "registered",
    handle: telemetryTeamUsageHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/team-usage\/([^/]+)$/,
    name: "/v1/organizations/:org_id/telemetry/team-usage/:team_id",
    device: "registered",
    handle: telemetryTeamUsageDetailHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/repositories$/,
    name: "/v1/organizations/:org_id/telemetry/repositories",
    device: "registered",
    handle: telemetryRepositoriesHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/repository-usage$/,
    name: "/v1/organizations/:org_id/telemetry/repository-usage",
    device: "registered",
    handle: telemetryRepositoryUsageHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/repository-usage\/([^/]+)\/([^/]+)$/,
    name: "/v1/organizations/:org_id/telemetry/repository-usage/:owner/:name",
    device: "registered",
    handle: telemetryRepositoryDetailHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/outcomes$/,
    name: "/v1/organizations/:org_id/outcomes",
    device: "registered",
    handle: outcomesHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats$/,
    name: "/v1/organizations/:org_id/seats",
    device: "registered",
    handle: listSeatsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats$/,
    name: "/v1/organizations/:org_id/seats",
    device: "registered",
    handle: createSeatHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats:import$/,
    name: "/v1/organizations/:org_id/seats:import",
    device: "registered",
    handle: importSeatsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats\/detected$/,
    name: "/v1/organizations/:org_id/seats/detected",
    device: "registered",
    handle: detectedSeatsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats\/roi$/,
    name: "/v1/organizations/:org_id/seats/roi",
    device: "registered",
    handle: seatRoiHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats\/cost$/,
    name: "/v1/organizations/:org_id/seats/cost",
    device: "registered",
    handle: seatCostHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats\/([^/:]+):end$/,
    name: "/v1/organizations/:org_id/seats/:seat_id:end",
    device: "registered",
    handle: endSeatHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/seats\/([^/:]+):change$/,
    name: "/v1/organizations/:org_id/seats/:seat_id:change",
    device: "registered",
    handle: changeSeatHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/budgets$/,
    name: "/v1/organizations/:org_id/budgets",
    device: "registered",
    handle: listBudgetsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/budgets$/,
    name: "/v1/organizations/:org_id/budgets",
    device: "registered",
    handle: createBudgetHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/organizations\/([^/]+)\/budgets\/([^/:]+)$/,
    name: "/v1/organizations/:org_id/budgets/:budget_id",
    device: "registered",
    handle: updateBudgetHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/budgets\/([^/:]+):archive$/,
    name: "/v1/organizations/:org_id/budgets/:budget_id:archive",
    device: "registered",
    handle: archiveBudgetHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/findings$/,
    name: "/v1/organizations/:org_id/telemetry/findings",
    device: "registered",
    handle: listFindingsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/findings\/settings$/,
    name: "/v1/organizations/:org_id/telemetry/findings/settings",
    device: "registered",
    handle: findingSettingsHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/findings\/settings$/,
    name: "/v1/organizations/:org_id/telemetry/findings/settings",
    device: "registered",
    handle: updateFindingSettingsHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/findings\/(fnd_[0-9a-f]{32})$/,
    name: "/v1/organizations/:org_id/telemetry/findings/:finding_id",
    device: "registered",
    handle: updateFindingHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/telemetry\/insights_context$/,
    name: "/v1/organizations/:org_id/telemetry/insights_context",
    device: "registered",
    handle: insightContextHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/insights$/,
    name: "/v1/organizations/:org_id/insights",
    device: "registered",
    handle: listInsightsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/insights$/,
    name: "/v1/organizations/:org_id/insights",
    device: "registered",
    handle: postInsightHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/insights\/settings$/,
    name: "/v1/organizations/:org_id/insights/settings",
    device: "registered",
    handle: insightSettingsHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/organizations\/([^/]+)\/insights\/settings$/,
    name: "/v1/organizations/:org_id/insights/settings",
    device: "registered",
    handle: updateInsightSettingsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/insights\/(ins_[0-9a-f]{32})$/,
    name: "/v1/organizations/:org_id/insights/:insight_id",
    device: "registered",
    handle: getInsightHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions$/,
    name: "/v1/organizations/:org_id/decisions",
    device: "registered",
    handle: listDecisionsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions:run$/,
    name: "/v1/organizations/:org_id/decisions:run",
    device: "registered",
    handle: runDecisionsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/settings$/,
    name: "/v1/organizations/:org_id/decisions/settings",
    device: "registered",
    handle: decisionSettingsHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/settings$/,
    name: "/v1/organizations/:org_id/decisions/settings",
    device: "registered",
    handle: updateDecisionSettingsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/mine$/,
    name: "/v1/organizations/:org_id/decisions/mine",
    device: "registered",
    handle: myDecisionsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/requests$/,
    name: "/v1/organizations/:org_id/decisions/requests",
    device: "registered",
    handle: requestDecisionHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/([^/:]+):approve$/,
    name: "/v1/organizations/:org_id/decisions/:decision_id:approve",
    device: "registered",
    handle: approveDecisionHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/([^/:]+):hold$/,
    name: "/v1/organizations/:org_id/decisions/:decision_id:hold",
    device: "registered",
    handle: holdDecisionHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/([^/:]+):dismiss$/,
    name: "/v1/organizations/:org_id/decisions/:decision_id:dismiss",
    device: "registered",
    handle: dismissDecisionHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/decisions\/([^/:]+):withdraw$/,
    name: "/v1/organizations/:org_id/decisions/:decision_id:withdraw",
    device: "registered",
    handle: withdrawDecisionHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks$/,
    name: "/v1/organizations/:org_id/playbooks",
    device: "registered",
    handle: listPlaybooksHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks$/,
    name: "/v1/organizations/:org_id/playbooks",
    device: "registered",
    handle: createPlaybookHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/mine$/,
    name: "/v1/organizations/:org_id/playbooks/mine",
    device: "registered",
    handle: myPlaybooksHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/context$/,
    name: "/v1/organizations/:org_id/playbooks/context",
    device: "registered",
    handle: playbookContextHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/drafts$/,
    name: "/v1/organizations/:org_id/playbooks/drafts",
    device: "registered",
    handle: draftPlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/proposals$/,
    name: "/v1/organizations/:org_id/playbooks/proposals",
    device: "registered",
    handle: proposePlaybookHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/(pbk_[0-9a-f]{32})$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id",
    device: "registered",
    handle: getPlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/([^/:]+):publish$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id:publish",
    device: "registered",
    handle: publishPlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/([^/:]+):dismiss$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id:dismiss",
    device: "registered",
    handle: dismissPlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/([^/:]+):withdraw$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id:withdraw",
    device: "registered",
    handle: withdrawPlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/([^/:]+):retire$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id:retire",
    device: "registered",
    handle: retirePlaybookHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/([^/:]+):keep$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id:keep",
    device: "registered",
    handle: keepPlaybookHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/(pbk_[0-9a-f]{32})\/results$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id/results",
    device: "registered",
    handle: playbookResultsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/playbooks\/(pbk_[0-9a-f]{32})\/review$/,
    name: "/v1/organizations/:org_id/playbooks/:playbook_id/review",
    device: "registered",
    handle: reviewPlaybookHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/me\/telemetry\/budget$/,
    name: "/v1/me/telemetry/budget",
    device: "registered",
    handle: myBudgetHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/ingest-keys$/,
    name: "/v1/organizations/:org_id/ingest-keys",
    device: "registered",
    handle: listIngestKeysHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/ingest-keys$/,
    name: "/v1/organizations/:org_id/ingest-keys",
    device: "registered",
    handle: createIngestKeyHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/organizations\/([^/]+)\/ingest-keys\/([^/]+)$/,
    name: "/v1/organizations/:org_id/ingest-keys/:key_id",
    device: "registered",
    handle: revokeIngestKeyHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/telemetry:ingest$/,
    name: "/v1/telemetry:ingest",
    device: "registered",
    handle: ingestTelemetryHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/policy$/,
    name: "/v1/organizations/:org_id/policy",
    device: "any",
    handle: getPolicyHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/organizations\/([^/]+)\/policy$/,
    name: "/v1/organizations/:org_id/policy",
    device: "registered",
    handle: updatePolicyHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/policy\/remove_records$/,
    name: "/v1/organizations/:org_id/policy/remove_records",
    device: "registered",
    handle: removeForbiddenRecordsHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/audit$/,
    name: "/v1/organizations/:org_id/audit",
    device: "registered",
    handle: auditListHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/audit\/export$/,
    name: "/v1/organizations/:org_id/audit/export",
    device: "registered",
    handle: auditExportHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/people$/,
    name: "/v1/organizations/:org_id/people",
    device: "registered",
    handle: listPeopleHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/sign_in$/,
    name: "/v1/organizations/:org_id/sign_in",
    device: "registered",
    handle: signInStatusHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/invitations$/,
    name: "/v1/organizations/:org_id/invitations",
    device: "registered",
    handle: inviteMemberHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/organizations\/([^/]+)\/invitations$/,
    name: "/v1/organizations/:org_id/invitations",
    device: "registered",
    handle: listInvitationsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)\/resend$/,
    name: "/v1/organizations/:org_id/invitations/:invitation_id/resend",
    device: "registered",
    handle: resendInvitationHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)$/,
    name: "/v1/organizations/:org_id/invitations/:invitation_id",
    device: "registered",
    handle: revokeInvitationHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/companions\/pairings$/,
    name: "/v1/companions/pairings",
    device: "registered",
    handle: createPairing,
  },
  { method: "GET", pattern: /^\/v1\/companions$/, name: "/v1/companions", device: "any", handle: listCompanions },
  {
    method: "DELETE",
    pattern: /^\/v1\/companions\/([^/]+)$/,
    name: "/v1/companions/:id",
    device: "any",
    handle: deleteCompanion,
  },
  {
    method: "POST",
    pattern: /^\/v1\/companions\/events$/,
    name: "/v1/companions/events",
    device: "any",
    handle: postEvents,
  },
  // Notes sync (A1) and published artifacts (A2): docs/artifacts.md.
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/updates:push$/,
    name: "/v1/pages/:page_id/updates:push",
    device: "registered",
    pageToken: true,
    handle: pushUpdatesHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/updates$/,
    name: "/v1/pages/:page_id/updates",
    device: "registered",
    pageToken: true,
    handle: pullUpdatesHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/state\/([^/]+)$/,
    name: "/v1/pages/:page_id/state/:sha256",
    device: "registered",
    pageToken: true,
    handle: pageStateHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/storage$/,
    name: "/v1/pages/:page_id/storage",
    device: "any",
    handle: readStorageHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/pages\/([^/]+)\/storage$/,
    name: "/v1/pages/:page_id/storage",
    device: "any",
    handle: writeStorageHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/pages\/([^/]+)\/storage$/,
    name: "/v1/pages/:page_id/storage",
    device: "any",
    handle: deleteStorageHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/storage\/snapshot$/,
    name: "/v1/pages/:page_id/storage/snapshot",
    device: "any",
    handle: snapshotStorageHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/comments$/,
    name: "/v1/pages/:page_id/comments",
    device: "any",
    handle: listCommentsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/comments$/,
    name: "/v1/pages/:page_id/comments",
    device: "any",
    handle: addCommentHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/pages\/([^/]+)\/comments\/([^/]+)$/,
    name: "/v1/pages/:page_id/comments/:id",
    device: "any",
    handle: editCommentHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/pages\/([^/]+)\/comments\/([^/]+)$/,
    name: "/v1/pages/:page_id/comments/:id",
    device: "any",
    handle: deleteCommentHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/pages\/([^/]+)\/comments\/([^/]+)\/anchor$/,
    name: "/v1/pages/:page_id/comments/:id/anchor",
    device: "registered",
    handle: anchorCommentHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/comments\/([^/]+)\/resolve$/,
    name: "/v1/pages/:page_id/comments/:id/resolve",
    device: "any",
    handle: resolveCommentHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/comments\/([^/]+)\/dispatch$/,
    name: "/v1/pages/:page_id/comments/:id/dispatch",
    device: "any",
    handle: dispatchCommentHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/dispatches$/,
    name: "/v1/pages/:page_id/dispatches",
    device: "registered",
    handle: listDispatchesHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/dispatches\/([^/:]+):claim$/,
    name: "/v1/pages/:page_id/dispatches/:id:claim",
    device: "registered",
    handle: claimDispatchHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/dispatches\/([^/:]+):heartbeat$/,
    name: "/v1/pages/:page_id/dispatches/:id:heartbeat",
    device: "registered",
    handle: heartbeatDispatchHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/dispatches\/([^/:]+):finish$/,
    name: "/v1/pages/:page_id/dispatches/:id:finish",
    device: "registered",
    handle: finishDispatchHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/ws$/,
    name: "/v1/pages/:page_id/ws",
    device: "registered",
    handle: liveSocketHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/owners\/([^/]+)\/pages\/changes$/,
    name: "/v1/owners/:owner_id/pages/changes",
    device: "registered",
    handle: pageChangesHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/assets:presign$/,
    name: "/v1/pages/:page_id/assets:presign",
    device: "registered",
    pageToken: true,
    handle: presignAssetHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/assets:commit$/,
    name: "/v1/pages/:page_id/assets:commit",
    device: "registered",
    pageToken: true,
    handle: commitAssetHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/assets\/([^/]+)$/,
    name: "/v1/pages/:page_id/assets/:sha256",
    device: "registered",
    pageToken: true,
    handle: getAssetHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/tokens$/,
    name: "/v1/pages/:page_id/tokens",
    device: "registered",
    limit: { name: "RL_TOKEN_MINT", key: "person" },
    handle: mintPageTokenHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/pages\/([^/]+)\/tokens\/([^/]+)$/,
    name: "/v1/pages/:page_id/tokens/:jti",
    device: "registered",
    handle: revokePageTokenHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/pages\/([^/]+)\/artifact$/,
    name: "/v1/pages/:page_id/artifact",
    device: "registered",
    handle: ensureArtifactHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/pages\/([^/]+)\/artifact$/,
    name: "/v1/pages/:page_id/artifact",
    device: "registered",
    handle: pageArtifactHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/artifacts$/,
    name: "/v1/artifacts",
    device: "registered",
    handle: listArtifactsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts:resolve$/,
    name: "/v1/artifacts:resolve",
    device: "registered",
    handle: resolveLinkHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/artifacts\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id",
    device: "registered",
    handle: getArtifactHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/artifacts\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id",
    device: "registered",
    handle: patchArtifactHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/artifacts\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id",
    device: "registered",
    handle: deleteArtifactHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/unpublish$/,
    name: "/v1/artifacts/:artifact_id/unpublish",
    device: "registered",
    handle: unpublishArtifactHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/share$/,
    name: "/v1/artifacts/:artifact_id/share",
    device: "registered",
    handle: shareHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/link:reset$/,
    name: "/v1/artifacts/:artifact_id/link:reset",
    device: "registered",
    handle: resetLinkHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/artifacts\/([^/]+)\/og\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/og/:sha256",
    device: "registered",
    handle: putOgImageHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/artifacts\/([^/]+)\/grants\/([^/]+)\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/grants/:kind/:principal",
    device: "registered",
    handle: putGrantHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/artifacts\/([^/]+)\/grants\/([^/]+)\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/grants/:kind/:principal",
    device: "registered",
    handle: deleteGrantHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/invites$/,
    name: "/v1/artifacts/:artifact_id/invites",
    device: "registered",
    limit: { name: "RL_INVITE", key: "person" },
    handle: createInviteHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/artifacts\/([^/]+)\/invites\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/invites/:invite_id",
    device: "registered",
    handle: revokeInviteHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifact-invites\/accept$/,
    name: "/v1/artifact-invites/accept",
    device: "registered",
    limit: { name: "RL_INVITE", key: "person" },
    handle: acceptInviteHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/access-requests$/,
    name: "/v1/artifacts/:artifact_id/access-requests",
    device: "registered",
    limit: { name: "RL_INVITE", key: "person" },
    handle: requestAccessHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/artifacts\/([^/]+)\/access-requests$/,
    name: "/v1/artifacts/:artifact_id/access-requests",
    device: "registered",
    handle: listAccessRequestsHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/access-requests\/([^/]+):decide$/,
    name: "/v1/artifacts/:artifact_id/access-requests/:request_id:decide",
    device: "registered",
    handle: decideAccessRequestHandler,
  },
  {
    method: "POST",
    pattern: /^\/v1\/artifacts\/([^/]+)\/current$/,
    name: "/v1/artifacts/:artifact_id/current",
    device: "registered",
    handle: setCurrentHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/artifacts\/([^/]+)\/versions$/,
    name: "/v1/artifacts/:artifact_id/versions",
    device: "registered",
    handle: listVersionsHandler,
  },
  {
    method: "PUT",
    pattern: /^\/v1\/artifacts\/([^/]+)\/versions\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/versions/:hash",
    device: "registered",
    handle: putVersionHandler,
  },
  {
    method: "GET",
    pattern: /^\/v1\/artifacts\/([^/]+)\/versions\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/versions/:hash",
    device: "registered",
    handle: getVersionHandler,
  },
  {
    method: "PATCH",
    pattern: /^\/v1\/artifacts\/([^/]+)\/versions\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/versions/:hash",
    device: "registered",
    handle: nameVersionHandler,
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/artifacts\/([^/]+)\/versions\/([^/]+)$/,
    name: "/v1/artifacts/:artifact_id/versions/:hash",
    device: "registered",
    handle: deleteVersionHandler,
  },
  { method: "GET", pattern: /^\/v1\/ops\/artifact-reports$/, name: "/v1/ops/artifact-reports", public: true, hidden: true, handle: listReportsHandler },
  {
    method: "POST",
    pattern: /^\/v1\/ops\/artifact-reports\/([^/]+)\/resolve$/,
    name: "/v1/ops/artifact-reports/:report_id/resolve",
    public: true,
    hidden: true,
    handle: resolveReportHandler,
  },
  { method: "POST", pattern: /^\/v1\/companion\/pair$/, name: "/v1/companion/pair", public: true, handle: pairPhone },
  { method: "GET", pattern: /^\/v1\/companion$/, name: "/v1/companion", public: true, handle: getPhone },
  {
    method: "PUT",
    pattern: /^\/v1\/companion\/tokens$/,
    name: "/v1/companion/tokens",
    public: true,
    handle: putPhoneTokens,
  },
  { method: "DELETE", pattern: /^\/v1\/companion$/, name: "/v1/companion", public: true, handle: deletePhone },
  // OpenTelemetry from CI and machines without Bridge: an ingest key, not a WorkOS token (Team Dashboard 18).
  { method: "POST", pattern: /^\/v1\/otlp\/v1\/logs$/, name: "/v1/otlp/v1/logs", public: true, handle: otlpLogsHandler },
  { method: "POST", pattern: /^\/v1\/otlp\/v1\/metrics$/, name: "/v1/otlp/v1/metrics", public: true, handle: otlpMetricsHandler },
  {
    method: "POST",
    pattern: /^\/v1\/webhooks\/workos$/,
    name: "/v1/webhooks/workos",
    public: true,
    handle: workosWebhook,
  },
];
