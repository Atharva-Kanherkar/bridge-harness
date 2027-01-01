import {
  BUDGET_LIMITS,
  checkAmount,
  checkSlackUrl,
  checkThresholds,
  checkWebhookUrl,
  DEFAULT_THRESHOLDS,
  isBudgetTarget,
  monthOf,
  stateOf,
  type BudgetTarget,
} from "./budgets";
import type { BudgetRecord, BudgetStatus, ChannelInput } from "./budget-store";
import { auditStatement, getOrgAccess, telemetrySource } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import type { BudgetRefusal, OtherOrganization } from "./org-telemetry";
import { publicPolicy } from "./policy";
import type { Context } from "./routes";
import { inScope, runsTelemetry, teamsAround, type TelemetryAccess } from "./telemetry-access";
import { isOrgMember, orgStore, peopleNames, runnerStore, teamNames } from "./telemetry-read";
import { readJson, strictObject, strictQuery } from "./validate";

/**
 * Budgets and spend alerts (#1434). Org owners and admins set budgets for the
 * organization, a team or a person; a team admin sets them for people in their
 * teams and reads their teams' budgets. Anyone the organization manages reads
 * the budgets that cover them, as far as it shares totals. Guests and
 * other organizations get a 404, as for seats. Every write is an `audit_events`
 * row without a URL or secret in it.
 */

const BUDGET_ID = /^bud_[0-9a-f]{32}$/;
const CHANNEL_ID = /^ch_[0-9a-f]{12}$/;
const MAX_BUDGET_JSON_BYTES = 32 * 1024;
const NO_STORE = { "cache-control": "no-store" };

const nowIso = (ctx: Context) => new Date(ctx.now).toISOString();

function answered<R>(result: R): Exclude<R, OtherOrganization> {
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Exclude<R, OtherOrganization>;
}

function refused(refusal: BudgetRefusal): never {
  if (refusal === "not_found") throw notFound();
  if (refusal === "budget_exists") throw new HttpError(409, "budget_exists", "This already has a budget. Change it instead.");
  if (refusal === "secrets_unavailable") throw new HttpError(503, "budget_secrets_unavailable");
  throw badRequest("body.channels: a channel_id of this budget, once");
}

const isOrgAdmin = (access: TelemetryAccess) => access.scope === "org";

/** Whether the caller may create, change or archive a budget on this target. */
const mayEdit = (access: TelemetryAccess, kind: BudgetTarget, targetId: string) =>
  isOrgAdmin(access) || (runsTelemetry(access) && kind === "person" && inScope(access, targetId));

/** Whether a caller who runs telemetry has this target in scope, and so reads its budget in full. */
function mayRead(access: TelemetryAccess, kind: BudgetTarget, targetId: string): boolean {
  if (isOrgAdmin(access)) return true;
  if (kind === "person") return inScope(access, targetId);
  return kind === "team" && typeof access.scope === "object" && access.scope.teams.includes(targetId);
}

export async function orgOwnerOf(db: D1Database, orgId: string): Promise<{ id: string; name: string }> {
  const row = await db
    .prepare("SELECT o.id, org.name FROM owners o JOIN organizations org ON org.id = o.org_id WHERE o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL")
    .bind(orgId)
    .first<{ id: string; name: string }>();
  if (!row) throw notFound();
  return row;
}

async function audit(ctx: Context, orgOwnerId: string, action: "budget.create" | "budget.update" | "budget.archive", detail: Record<string, unknown>) {
  await auditStatement(ctx.env.DB, { action, targetId: orgOwnerId, detail }, { personId: ctx.caller.personId, deviceId: ctx.deviceId, agent: ctx.agent ?? null }, nowIso(ctx), "1 = 1").run();
}

/** What an audit row says about a budget: never a URL, hint or secret. */
const budgetDetail = (budget: BudgetRecord) => ({
  budget_id: budget.budget_id,
  target_kind: budget.target_kind,
  target_id: budget.target_id,
  month_microusd: budget.month_microusd,
  thresholds: budget.thresholds,
  channels: budget.channels.map((channel) => channel.kind),
});

/** What of a budget names someone; a budget the caller reads without its channels names only its target. */
type NamedBudget = Pick<BudgetRecord, "target_kind" | "target_id"> & Partial<Pick<BudgetRecord, "channels">>;

/** Names for every target and email person in `budgets`. */
async function namesFor(db: D1Database, orgId: string, orgName: string, budgets: NamedBudget[]) {
  const people = new Set<string>();
  const teams = new Set<string>();
  for (const budget of budgets) {
    if (budget.target_kind === "person") people.add(budget.target_id);
    if (budget.target_kind === "team") teams.add(budget.target_id);
    for (const channel of budget.channels ?? []) if (channel.kind === "email") for (const id of channel.people) people.add(id);
  }
  const [personNames, teamName] = await Promise.all([peopleNames(db, [...people]), teamNames(db, orgId, [...teams])]);
  const targetName = (budget: NamedBudget) =>
    budget.target_kind === "org"
      ? orgName
      : budget.target_kind === "team"
        ? (teamName.get(budget.target_id) ?? "Archived team")
        : (personNames.get(budget.target_id)?.name ?? personNames.get(budget.target_id)?.email ?? budget.target_id);
  return { targetName, people: Object.fromEntries(personNames) };
}

const KIND_ORDER: Record<BudgetTarget, number> = { org: 0, team: 1, person: 2 };

/** Who and what the caller may budget or email: members they can see, and every live team for org admins. */
export async function choicesFor(db: D1Database, orgId: string, access: TelemetryAccess) {
  const { results: members } = await db
    .prepare(
      `SELECT DISTINCT p.id, p.name, p.email FROM memberships m
       JOIN owners o ON o.id = m.owner_id AND o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL
       JOIN persons p ON p.id = m.person_id
       ORDER BY lower(COALESCE(p.name, p.email, p.id)), p.id`,
    )
    .bind(orgId)
    .all<{ id: string; name: string | null; email: string | null }>();
  const teams = isOrgAdmin(access)
    ? (
        await db
          .prepare("SELECT id, name FROM owners WHERE org_id = ?1 AND kind = 'team' AND deleted_at IS NULL ORDER BY lower(name), id")
          .bind(orgId)
          .all<{ id: string; name: string }>()
      ).results
    : [];
  return {
    people: members.filter((member) => inScope(access, member.id)).map((member) => ({ person_id: member.id, name: member.name, email: member.email })),
    teams,
  };
}

/**
 * A budget as someone it covers but who does not run it reads it: where it
 * stands, as their Mac shows it. Who is alerted, who set it and how the spend splits stay with
 * whoever manages it.
 */
const memberView = (status: BudgetStatus) => ({
  budget_id: status.budget_id,
  target_kind: status.target_kind,
  target_id: status.target_id,
  month_microusd: status.month_microusd,
  thresholds: status.thresholds,
  month: status.month,
  spent: { total_microusd: status.spent.total_microusd, unpriced_turns: status.spent.unpriced_turns },
  percent: status.percent,
  forecast_microusd: status.forecast_microusd,
  fired: status.fired,
  days: status.days,
});

/** GET /v1/organizations/:org_id/budgets */
export async function listBudgetsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store } = await orgStore(ctx);
  const runs = runsTelemetry(access);
  // Beyond what they run, a caller reads what covers them: the budgets `coveringBudgets` gives their Mac.
  const around = isOrgAdmin(access) || access.totals === "own" ? [] : await teamsAround(ctx.env.DB, orgId, access.selfId);
  const scope = isOrgAdmin(access)
    ? { org: true, teams: null, people: null }
    : {
        org: access.totals === "org_totals",
        teams: [...(typeof access.scope === "object" ? access.scope.teams : []), ...around],
        people: access.people ?? [],
      };
  const statuses = answered(await store.budgetList(orgId, ctx.now, scope)).map((status) =>
    runs && mayRead(access, status.target_kind, status.target_id) ? status : memberView(status),
  );
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  const { targetName, people } = await namesFor(ctx.env.DB, orgId, owner.name, statuses);
  const budgets = statuses
    .map((status) => ({ ...status, target_name: targetName(status), can_edit: mayEdit(access, status.target_kind, status.target_id) }))
    .toSorted(
      (a, b) =>
        KIND_ORDER[a.target_kind] - KIND_ORDER[b.target_kind] ||
        a.target_name.localeCompare(b.target_name) ||
        a.budget_id.localeCompare(b.budget_id),
    );
  const today = new Date(ctx.now).toISOString().slice(0, 10);
  const choices = runs ? await choicesFor(ctx.env.DB, orgId, access) : { people: [], teams: [] };
  return json(
    200,
    { month: monthOf(today), today, level: access.level, may_create: { org: isOrgAdmin(access), team: isOrgAdmin(access), person: runs }, budgets, people: runs ? people : {}, choices },
    undefined,
    NO_STORE,
  );
}

/** The org's members among `ids`, by one directory read. */
async function membersAmong(db: D1Database, orgId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { results } = await db
    .prepare(
      `SELECT DISTINCT m.person_id AS id FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE o.org_id = ?1 AND o.kind = 'org' AND o.deleted_at IS NULL AND m.person_id IN (SELECT value FROM json_each(?2))`,
    )
    .bind(orgId, JSON.stringify(ids))
    .all<{ id: string }>();
  return new Set(results.map((row) => row.id));
}

/** The body's channels, checked. `{channel_id}` keeps a stored channel, in a change only. */
export async function channelsOf(ctx: Context, access: TelemetryAccess, orgId: string, value: unknown, keep: boolean): Promise<ChannelInput[]> {
  if (!Array.isArray(value) || value.length > BUDGET_LIMITS.maxChannels) throw badRequest(`body.channels: at most ${BUDGET_LIMITS.maxChannels} channels`);
  const out: ChannelInput[] = [];
  const emailPeople = new Set<string>();
  for (const [index, item] of value.entries()) {
    const where = `body.channels[${index}]`;
    if (typeof item === "object" && item !== null && !Array.isArray(item) && "channel_id" in item) {
      if (!keep) throw badRequest(`${where}: a new channel (email, slack or webhook)`);
      const entry = strictObject(item, ["channel_id"], where);
      if (typeof entry.channel_id !== "string" || !CHANNEL_ID.test(entry.channel_id)) throw badRequest(`${where}.channel_id: a channel of this budget`);
      out.push({ channel_id: entry.channel_id });
      continue;
    }
    const kind = typeof item === "object" && item !== null ? (item as { kind?: unknown }).kind : undefined;
    if (kind === "email") {
      const entry = strictObject(item, ["kind", "people"], where);
      const people = entry.people;
      if (
        !Array.isArray(people) ||
        people.length < 1 ||
        people.length > BUDGET_LIMITS.maxEmailPeople ||
        people.some((id) => typeof id !== "string") ||
        new Set(people).size !== people.length
      ) {
        throw badRequest(`${where}.people: 1 to ${BUDGET_LIMITS.maxEmailPeople} different people`);
      }
      for (const id of people as string[]) emailPeople.add(id);
      out.push({ kind: "email", people: people as string[] });
    } else if (kind === "slack" || kind === "webhook") {
      const entry = strictObject(item, ["kind", "url"], where);
      const url = kind === "slack" ? checkSlackUrl(entry.url) : checkWebhookUrl(entry.url);
      if (typeof url !== "string") throw badRequest(`${where}.url: ${url.reason}`);
      out.push({ kind, url });
    } else {
      throw badRequest(`${where}.kind: one of email, slack, webhook`);
    }
  }
  const members = await membersAmong(ctx.env.DB, orgId, [...emailPeople]);
  for (const id of emailPeople) {
    if (!members.has(id) || !inScope(access, id)) throw badRequest("body.channels: email people must be members you can see");
  }
  return out;
}

/** POST /v1/organizations/:org_id/budgets */
export async function createBudgetHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store } = await runnerStore(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_BUDGET_JSON_BYTES), ["target_kind", "target_id", "month_microusd", "thresholds", "channels"], "body");
  const kind = body.target_kind;
  if (!isBudgetTarget(kind)) throw badRequest("body.target_kind: one of org, team, person");
  const targetId = body.target_id;
  if (typeof targetId !== "string" || targetId.length > 255) throw badRequest("body.target_id: an id");
  if (kind !== "person" && !isOrgAdmin(access)) throw new HttpError(403, "budget_target_forbidden", "Only org owners and admins set organization and team budgets.");
  const db = ctx.env.DB;
  if (kind === "org" && targetId !== orgId) throw badRequest("body.target_id: this organization's id");
  if (kind === "team" && !(await teamNames(db, orgId, [targetId])).has(targetId)) throw badRequest("body.target_id: a team of this organization");
  if (kind === "person" && (!(await isOrgMember(db, orgId, targetId)) || !inScope(access, targetId))) {
    throw badRequest(isOrgAdmin(access) ? "body.target_id: a member of this organization" : "body.target_id: a person in your teams");
  }
  const amount = checkAmount(body.month_microusd);
  if (typeof amount === "string") throw badRequest(`body.month_microusd: ${amount}`);
  const thresholds = body.thresholds === undefined ? DEFAULT_THRESHOLDS : checkThresholds(body.thresholds);
  if (typeof thresholds === "string") throw badRequest(`body.thresholds: ${thresholds}`);
  const channels = body.channels === undefined ? [] : await channelsOf(ctx, access, orgId, body.channels, false);
  const made = answered(
    await store.createBudget(orgId, { target_kind: kind, target_id: targetId, month_microusd: amount, thresholds, channels }, ctx.caller.personId, ctx.now),
  );
  if (typeof made === "string") refused(made);
  const owner = await orgOwnerOf(db, orgId);
  await audit(ctx, owner.id, "budget.create", budgetDetail(made.budget));
  const { targetName } = await namesFor(db, orgId, owner.name, [made.budget]);
  return json(201, { budget: { ...made.budget, target_name: targetName(made.budget), can_edit: true }, signing_secrets: made.signing_secrets }, undefined, NO_STORE);
}

/** The budget in the path, if the caller may change it: 404 when unknown, archived or out of sight, 403 when only readable. */
async function editableBudget(ctx: Context) {
  const opened = await runnerStore(ctx);
  const budgetId = ctx.params[1] ?? "";
  if (!BUDGET_ID.test(budgetId)) throw notFound();
  const budget = answered(await opened.store.budget(opened.orgId, budgetId));
  if (!budget || budget.archived_at !== null || !mayRead(opened.access, budget.target_kind, budget.target_id)) throw notFound();
  if (!mayEdit(opened.access, budget.target_kind, budget.target_id)) {
    throw new HttpError(403, "budget_target_forbidden", "Only org owners and admins change organization and team budgets.");
  }
  return { ...opened, budget };
}

/** PATCH /v1/organizations/:org_id/budgets/:budget_id */
export async function updateBudgetHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store, budget } = await editableBudget(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_BUDGET_JSON_BYTES), ["month_microusd", "thresholds", "channels"], "body");
  if (Object.keys(body).length === 0) throw badRequest("body: month_microusd, thresholds or channels");
  const patch: { month_microusd?: number; thresholds?: number[]; channels?: ChannelInput[] } = {};
  if (body.month_microusd !== undefined) {
    const amount = checkAmount(body.month_microusd);
    if (typeof amount === "string") throw badRequest(`body.month_microusd: ${amount}`);
    patch.month_microusd = amount;
  }
  if (body.thresholds !== undefined) {
    const thresholds = checkThresholds(body.thresholds);
    if (typeof thresholds === "string") throw badRequest(`body.thresholds: ${thresholds}`);
    patch.thresholds = thresholds;
  }
  if (body.channels !== undefined) patch.channels = await channelsOf(ctx, access, orgId, body.channels, true);
  const changed = answered(await store.updateBudget(orgId, budget.budget_id, patch, ctx.now));
  if (typeof changed === "string") refused(changed);
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  await audit(ctx, owner.id, "budget.update", { ...budgetDetail(changed.budget), changed: Object.keys(patch) });
  const { targetName } = await namesFor(ctx.env.DB, orgId, owner.name, [changed.budget]);
  return json(200, { budget: { ...changed.budget, target_name: targetName(changed.budget), can_edit: true }, signing_secrets: changed.signing_secrets }, undefined, NO_STORE);
}

/** POST /v1/organizations/:org_id/budgets/:budget_id:archive */
export async function archiveBudgetHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { orgId, store, budget } = await editableBudget(ctx);
  const archived = answered(await store.archiveBudget(orgId, budget.budget_id, ctx.now));
  if (typeof archived === "string") refused(archived);
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  await audit(ctx, owner.id, "budget.archive", budgetDetail(archived.budget));
  return json(200, { budget: archived.budget }, undefined, NO_STORE);
}

/** The highest percent the Mac reads (`u32::MAX`); a $1 budget can pass it. */
const DEVICE_PERCENT_MAX = 4_294_967_295;

/** One budget as a person's Mac reads it. */
function deviceView(status: BudgetStatus, name: string) {
  const percent = Math.min(Math.floor(status.percent), DEVICE_PERCENT_MAX);
  return {
    target_kind: status.target_kind,
    name,
    percent,
    state: stateOf(status.percent),
    month_microusd: status.month_microusd,
    spent_microusd: status.spent.total_microusd,
  };
}

/**
 * GET /v1/me/telemetry/budget: the active budgets that cover the caller this
 * month, most used first. Their own person budget always; their teams' and
 * the org's only when the org's member visibility shows those totals (org
 * owners and admins see all). Nothing when no org manages them or capture is
 * off.
 */
export async function myBudgetHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const month = monthOf(new Date(ctx.now).toISOString().slice(0, 10));
  const personId = ctx.caller.personId;
  const source = await telemetrySource(ctx.env.DB, personId);
  const policy = source ? publicPolicy(source.policy) : null;
  if (!source || !policy || policy.telemetry_level === 0) return json(200, { month, budgets: [] }, undefined, NO_STORE);
  const orgAccess = await getOrgAccess(ctx.env.DB, personId, source.orgId);
  if (!orgAccess) return json(200, { month, budgets: [] }, undefined, NO_STORE);
  const admin = orgAccess.role === "org_owner" || orgAccess.role === "org_admin";
  const visibility = policy.telemetry_member_visibility;
  const show = admin ? { teams: true, org: true } : { teams: visibility !== "own", org: visibility === "org_totals" };
  const store = ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(source.orgId));
  const statuses = answered(await store.coveringBudgets(source.orgId, personId, ctx.now, show));
  const { targetName } = await namesFor(ctx.env.DB, source.orgId, orgAccess.org.name, statuses);
  return json(200, { month, budgets: statuses.map((status) => deviceView(status, targetName(status))) }, undefined, NO_STORE);
}
