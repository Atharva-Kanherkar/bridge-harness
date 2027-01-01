import { channelsOf, choicesFor, orgOwnerOf } from "./budget-routes";
import { stateOf } from "./budgets";
import { auditStatement } from "./directory";
import { HttpError, json, notFound } from "./http";
import { mayReadInsight, type InsightFilter, type InsightRecord } from "./insight-store";
import {
  checkReport,
  HARNESS_NAME,
  INSIGHT_LIMITS,
  insightPeriod,
  type InsightFigures,
  type InsightPersonStatus,
  type InsightScope,
  labelPeople,
  parseInsightScope,
  type PeriodFigures,
  type HarnessFigures,
  renderDigest,
  scopeKey,
} from "./insights";
import type { Env } from "./env";
import { detectorsAt } from "./detectors";
import { digestText } from "./detectors/describe";
import type { Board, DayRange, InsightCursor, OrgTelemetry, OtherOrganization } from "./org-telemetry";
import type { Context } from "./routes";
import { inScope, teamSubtree, telemetryAccess, type TelemetryAccess } from "./telemetry-access";
import {
  decodeCursor,
  directMembers,
  encodeCursor,
  isOrgMember,
  liveTeams,
  managedPeople,
  namedRows,
  statusOf,
  subtreePeople,
  teamNames,
  treeOrder,
} from "./telemetry-read";
import { ORG_ID, queryInt, readJson, strictObject, strictQuery } from "./validate";

/**
 * Org insights (#1437) through the Worker. A person fetches a context (the
 * digest a model reads, people only as `Person N`), a model on their own
 * Bridge writes a report, and the report is posted back, checked against that
 * context and stored. Who may use and read a scope is the telemetry access of
 * TD4: org admins any, a team admin their subtree and its people, a managed
 * member only themselves. Anything else is the 404 an unknown organization
 * gets.
 */

const CONTEXT_ID = /^ictx_[0-9a-f]{32}$/;

function answered<R>(result: R): Exclude<R, OtherOrganization> {
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Exclude<R, OtherOrganization>;
}
const INSIGHT_ID = /^ins_[0-9a-f]{32}$/;
const MAX_POST_BYTES = 32 * 1024;
const MAX_SETTINGS_BYTES = 32 * 1024;
const NO_STORE = { "cache-control": "no-store" };
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isCursor = (key: unknown): key is InsightCursor =>
  Array.isArray(key) &&
  key.length === 3 &&
  typeof key[0] === "string" &&
  DAY.test(key[0]) &&
  typeof key[1] === "string" &&
  ISO_TIME.test(key[1]) &&
  typeof key[2] === "string" &&
  INSIGHT_ID.test(key[2]);

async function opened(ctx: Context) {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await telemetryAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access || access.scope === "none") throw notFound();
  return { access, orgId, store: ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId)) };
}

const isOrgAdmin = (access: TelemetryAccess) => access.scope === "org";

/** Whether the caller may generate or read this scope (C4, C8). Unknown teams and non-members are no. */
async function mayUse(db: D1Database, orgId: string, access: TelemetryAccess, scope: InsightScope): Promise<boolean> {
  if (scope.kind === "org") return isOrgAdmin(access);
  if (scope.kind === "team") {
    if (!isOrgAdmin(access) && !(typeof access.scope === "object" && access.scope.teams.includes(scope.team_id))) return false;
    return (await teamSubtree(db, orgId, scope.team_id)) !== null;
  }
  return inScope(access, scope.person_id) && (await isOrgMember(db, orgId, scope.person_id));
}

/**
 * The scope keys a reader may list, or every one. Where the organization
 * shares totals, a member also gets their teams' reports, and the
 * organization's when it shares those, that mention no person.
 */
function readableScopes(access: TelemetryAccess): InsightFilter {
  if (isOrgAdmin(access)) return { all: true };
  const teams = typeof access.scope === "object" ? access.scope.teams.map((id) => `team:${id}`) : [];
  const shared = access.totals === "own" ? [] : (access.teams ?? []).map((id) => `team:${id}`).filter((key) => !teams.includes(key));
  return {
    all: false,
    scopes: [...teams, ...(access.people ?? [access.selfId]).map((id) => `person:${id}`)],
    unnamed: [...shared, ...(access.totals === "org_totals" ? ["org"] : [])],
  };
}

const mayList = (filter: InsightFilter, scope: string) => filter.all || filter.scopes.includes(scope) || filter.unnamed.includes(scope);

// ------------------------------------------------------------------- figures

/** Sum what is known; null when nothing was. */
const knownSum = (values: (number | null)[]) => values.reduce<number | null>((sum, value) => (value === null ? sum : (sum ?? 0) + value), null);

function periodOf(board: Board): PeriodFigures {
  return {
    sessions: board.kpis.sessions,
    turns: board.totals.turns,
    tokens: board.kpis.tokens,
    billed_microusd: board.kpis.billed_microusd,
    api_equivalent_microusd: board.kpis.api_equivalent_microusd,
    active_people: board.kpis.active_people,
    unpriced_turns: board.kpis.unpriced_turns,
  };
}

function byHarness(board: Board): Map<string | null, HarnessFigures> {
  const out = new Map<string | null, HarnessFigures>();
  for (const row of board.trend) {
    const entry = out.get(row.harness) ?? { sessions: 0, tokens: null, billed_microusd: null, api_equivalent_microusd: null };
    entry.sessions += row.sessions;
    entry.tokens = knownSum([entry.tokens, row.tokens]);
    entry.billed_microusd = knownSum([entry.billed_microusd, row.billed_microusd]);
    entry.api_equivalent_microusd = knownSum([entry.api_equivalent_microusd, row.api_equivalent_microusd]);
    out.set(row.harness, entry);
  }
  return out;
}

const NO_HARNESS: HarnessFigures = { sessions: 0, tokens: null, billed_microusd: null, api_equivalent_microusd: null };

const teamFigures = (row: { sessions: number; tokens: number | null; billed_microusd: number | null; api_equivalent_microusd: number | null }): HarnessFigures => ({
  sessions: row.sessions,
  tokens: row.tokens,
  billed_microusd: row.billed_microusd,
  api_equivalent_microusd: row.api_equivalent_microusd,
});

/**
 * Everything a scope's digest says, read from the store and the directory
 * with the caller's own access, and the label each person in it gets. People
 * leave here only as labels.
 */
async function gather(
  ctx: Context,
  orgId: string,
  store: ReturnType<Env["ORG_TELEMETRY"]["get"]>,
  access: TelemetryAccess,
  scope: InsightScope,
  period: DayRange,
  previous: DayRange,
): Promise<{ figures: InsightFigures; labels: Map<string, string> }> {
  const db = ctx.env.DB;
  const org = await db.prepare("SELECT name FROM organizations WHERE id = ?1").bind(orgId).first<{ name: string }>();
  let people: string[] | null = null;
  let teamIds: string[] | null = null;
  if (scope.kind === "team") {
    const subtree = await teamSubtree(db, orgId, scope.team_id);
    if (!subtree) throw notFound();
    people = subtree.people;
    teamIds = subtree.teams;
  } else if (scope.kind === "person") {
    people = [scope.person_id];
    teamIds = [];
  }
  const managed = scope.kind === "person" ? null : await managedPeople(db, orgId, people);
  const managedIds = managed?.map((row) => row.id) ?? [];
  const filter = { people, teams: teamIds, harness: null, tz: "UTC", names: true };
  const [now, before] = [
    answered(await store.board(orgId, period, { ...filter, coverage: managed === null ? null : managedIds })),
    answered(await store.board(orgId, previous, { ...filter, coverage: null })),
  ];
  // As the People list: everyone with usage, plus the managed people who should report.
  const roster = answered(await store.roster(orgId, period, people, scope.kind === "person" ? [scope.person_id] : managedIds));

  const statuses: Record<InsightPersonStatus, number> = { active: 0, quiet: 0, not_reporting: 0, never_reported: 0 };
  const rows = roster.map((row) => {
    const status = statusOf(row);
    statuses[status] += 1;
    const peaks = row.by_harness.map((item) => item.peak_7d).filter((value): value is number => value !== null);
    return {
      person_id: row.person_id,
      status,
      sessions: row.sessions,
      tokens: knownSum(row.by_harness.map((item) => item.tokens)),
      billed_microusd: knownSum(row.by_harness.map((item) => item.billed_microusd)),
      api_equivalent_microusd: knownSum(row.by_harness.map((item) => item.api_equivalent_microusd)),
      peak_7d: peaks.length === 0 ? null : Math.floor(Math.max(...peaks)),
      five_hour_hits: knownSum(row.by_harness.map((item) => item.five_hour_hits)),
    };
  });

  const budgetScope =
    scope.kind === "org"
      ? { org: true, teams: null, people: null }
      : { org: false, teams: teamIds ?? [], people: people ?? [] };
  const budgets = answered(await store.budgetList(orgId, ctx.now, budgetScope));
  const budgetPeople = budgets.filter((budget) => budget.target_kind === "person").map((budget) => budget.target_id);
  const attention = answered(
    await store.findings(orgId, { people, detectors: detectorsAt(access.level), openOnly: true }) as unknown as Awaited<ReturnType<OrgTelemetry["findings"]>>,
  );
  const open = attention.findings.filter((item) => item.firing).slice(0, INSIGHT_LIMITS.findingsListed);
  const foundPeople = open.flatMap((item) => (item.person_id === null ? [] : [item.person_id]));
  const labels = labelPeople(rows, [...(scope.kind === "person" ? [scope.person_id] : []), ...budgetPeople, ...foundPeople]);
  const labelOf = (personId: string) => labels.get(personId) ?? "Person ?";
  const listed = rows.toSorted((a, b) => Number(labelOf(a.person_id).slice(7)) - Number(labelOf(b.person_id).slice(7)));

  let teams: InsightFigures["teams"] = null;
  let teamsUnlisted = 0;
  let scopeName = org?.name ?? "Organization";
  if (scope.kind !== "person") {
    const [all, members] = await Promise.all([liveTeams(db, orgId), directMembers(db, orgId)]);
    const shown = treeOrder(all.filter((team) => teamIds === null || teamIds.includes(team.id)));
    if (scope.kind === "team") scopeName = all.find((team) => team.id === scope.team_id)?.name ?? "Team";
    const listedTeams = shown.slice(0, INSIGHT_LIMITS.teamsListed);
    teamsUnlisted = shown.length - listedTeams.length;
    const asks = listedTeams.map((team) => ({ team_id: team.id, people: subtreePeople(team.id, all, members) }));
    const managedSet = new Set(managedIds);
    const [usage, earlier] = [
      answered(await store.teamUsage(orgId, period, { attribution: "current", teams: asks, organization: false, reporting: managedIds })),
      answered(await store.teamUsage(orgId, previous, { attribution: "current", teams: asks, organization: false, reporting: [] })),
    ];
    const reporting = new Set(usage.reporting);
    teams = listedTeams.map((team, index) => {
      const row = usage.rows[index];
      const was = earlier.rows[index];
      const ask = asks[index];
      return {
        name: team.name,
        members: ask?.people.length ?? 0,
        not_reporting: (ask?.people ?? []).filter((id) => managedSet.has(id) && !reporting.has(id)).length,
        pressure: row?.pressure ?? 0,
        now: row ? teamFigures(row) : NO_HARNESS,
        before: was ? teamFigures(was) : NO_HARNESS,
      };
    });
  } else {
    scopeName = labelOf(scope.person_id);
  }

  let coverage: InsightFigures["coverage"] = null;
  if (managed !== null && now.reporting !== null) {
    const recent = new Set(now.reporting.recent);
    const ever = new Set(now.reporting.ever);
    coverage = {
      managed: managed.length,
      signed_in: managed.filter((row) => row.signed_in === 1).length,
      reporting: managed.filter((row) => recent.has(row.id)).length,
      never_reported: managed.filter((row) => !ever.has(row.id)).length,
    };
  }

  const teamNameOf = await teamNames(db, orgId, budgets.filter((budget) => budget.target_kind === "team").map((budget) => budget.target_id));
  const harnessNow = byHarness(now);
  const harnessBefore = byHarness(before);
  const harnessKeys = [...new Set([...harnessNow.keys(), ...harnessBefore.keys()])].toSorted(
    (a, b) => (harnessNow.get(b)?.sessions ?? 0) - (harnessNow.get(a)?.sessions ?? 0) || String(a).localeCompare(String(b)),
  );

  const figures: InsightFigures = {
    scope: scope.kind,
    scope_name: scopeName,
    period,
    previous,
    level: access.level,
    totals: { now: periodOf(now), before: periodOf(before) },
    harnesses: harnessKeys.map((harness) => ({ harness, now: harnessNow.get(harness) ?? NO_HARNESS, before: harnessBefore.get(harness) ?? NO_HARNESS })),
    teams,
    teams_unlisted: teamsUnlisted,
    people: listed.slice(0, INSIGHT_LIMITS.peopleListed).map(({ person_id: personId, ...row }) => ({ label: labelOf(personId), ...row })),
    people_unlisted: Math.max(0, listed.length - INSIGHT_LIMITS.peopleListed),
    statuses,
    coverage,
    budgets: budgets
      .map((budget) => ({
        name:
          budget.target_kind === "org"
            ? (org?.name ?? "Organization")
            : budget.target_kind === "team"
              ? (teamNameOf.get(budget.target_id) ?? "A team")
              : labelOf(budget.target_id),
        percent: Math.floor(budget.percent),
        state: stateOf(budget.percent),
      }))
      .toSorted((a, b) => b.percent - a.percent || a.name.localeCompare(b.name)),
    ...(open.length === 0 ? {} : { findings: open.map((item) => ({ severity: item.severity, ...digestText(item, item.person_id === null ? null : labelOf(item.person_id), ctx.now) })) }),
  };
  // Only the labels the digest prints. A label past the people listed would
  // let a model name `Person 20` off a date and still resolve to a real person.
  const printed = new Set([
    ...listed.slice(0, INSIGHT_LIMITS.peopleListed).map((row) => row.person_id),
    ...(scope.kind === "person" ? [scope.person_id] : []),
    ...budgetPeople,
    ...foundPeople,
  ]);
  return { figures, labels: new Map([...labels].filter(([personId]) => printed.has(personId))) };
}

// -------------------------------------------------------------------- routes

/** GET /v1/organizations/:org_id/telemetry/insights_context?scope&from&to */
export async function insightContextHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["scope", "from", "to"]);
  const scope = parseInsightScope(query.get("scope"));
  const { period, previous } = insightPeriod(query, ctx.now);
  const { access, orgId, store } = await opened(ctx);
  if (!(await mayUse(ctx.env.DB, orgId, access, scope))) throw notFound();
  if (access.level === 0) throw new HttpError(409, "insight_telemetry_off", "Agent telemetry is off for this organization.");
  const { figures, labels } = await gather(ctx, orgId, store, access, scope, period, previous);
  const digest = renderDigest(figures);
  const byLabel = Object.fromEntries([...labels].map(([personId, label]) => [label, personId]));
  const saved = answered(
    await store.saveInsightContext(orgId, { scope: scopeKey(scope), period, digest, labels: byLabel, created_by: ctx.caller.personId }, ctx.now, INSIGHT_LIMITS.contextTtlMs),
  );
  return json(
    200,
    { context_id: saved.context_id, scope: scopeKey(scope), period, previous, level: access.level, digest, labels: [...labels.values()] },
    undefined,
    NO_STORE,
  );
}

/** Names a reader may see: each label whose person is in their scope, the scope itself, and who generated it. */
async function viewsOf(db: D1Database, orgId: string, access: TelemetryAccess, insights: InsightRecord[]) {
  const people = new Set<string>();
  const teams = new Set<string>();
  for (const insight of insights) {
    people.add(insight.created_by);
    for (const personId of Object.values(insight.labels)) if (inScope(access, personId)) people.add(personId);
    if (insight.scope.startsWith("team:")) teams.add(insight.scope.slice(5));
  }
  const [names, teamName, org] = await Promise.all([
    namedRows(db, orgId, [...people].toSorted()),
    teamNames(db, orgId, [...teams].toSorted()),
    db.prepare("SELECT name FROM organizations WHERE id = ?1").bind(orgId).first<{ name: string }>(),
  ]);
  const nameOf = (personId: string) => names.get(personId)?.name ?? names.get(personId)?.email ?? null;
  return insights.map((insight) => {
    const shown: Record<string, { person_id: string; name: string | null }> = {};
    for (const [label, personId] of Object.entries(insight.labels)) {
      if (inScope(access, personId)) shown[label] = { person_id: personId, name: nameOf(personId) };
    }
    const scopeName =
      insight.scope === "org"
        ? (org?.name ?? "Organization")
        : insight.scope.startsWith("team:")
          ? (teamName.get(insight.scope.slice(5)) ?? "Deleted team")
          : (nameOf(insight.scope.slice(7)) ?? "A person");
    return {
      insight_id: insight.insight_id,
      scope: insight.scope,
      scope_name: scopeName,
      period: insight.period,
      harness: insight.harness,
      model: insight.model,
      report: insight.report,
      names: shown,
      created_by: { person_id: insight.created_by, name: nameOf(insight.created_by) },
      created_at: insight.created_at,
    };
  });
}

function printable(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return value;
}

const contextNotFound = () => new HttpError(404, "insight_context_not_found", "Fetch a new context and run the insight again.");

/** POST /v1/organizations/:org_id/insights */
export async function postInsightHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store } = await opened(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_POST_BYTES), ["context_id", "harness", "model", "report"], "body");
  const contextId = body.context_id;
  if (typeof contextId !== "string" || !CONTEXT_ID.test(contextId)) throw contextNotFound();
  if (typeof body.harness !== "string" || !HARNESS_NAME.test(body.harness)) throw new HttpError(400, "bad_request", "body.harness: a harness name");
  const model = printable(body.model, INSIGHT_LIMITS.model);
  if (model === null) throw new HttpError(400, "bad_request", `body.model: 1 to ${INSIGHT_LIMITS.model} printable characters`);
  // The scope is the context's; the caller must still be allowed it now,
  // before anything about the report is answered.
  const scope = answered(await store.insightContextScope(orgId, contextId, ctx.caller.personId, ctx.now));
  if (scope === null || !(await mayUse(ctx.env.DB, orgId, access, parseInsightScope(scope)))) throw contextNotFound();
  // Telemetry turned off since the context was fetched: store and send nothing.
  if (access.level === 0) throw new HttpError(409, "insight_telemetry_off", "Agent telemetry is off for this organization.");
  const checked = checkReport(body.report);
  if ("error" in checked) return json(422, { error: "insight_unsupported", numbers: [], people: [], reason: checked.error }, undefined, NO_STORE);
  const posted = answered(
    await store.postInsight(orgId, { context_id: contextId, person_id: ctx.caller.personId, harness: body.harness, model, report: checked.report }, ctx.now),
  );
  if (posted === "context_not_found") throw contextNotFound();
  if ("unsupported" in posted) {
    const { numbers, people, reason } = posted.unsupported;
    return json(422, { error: "insight_unsupported", numbers, people, reason }, undefined, NO_STORE);
  }
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  const { insight } = posted;
  await auditStatement(
    ctx.env.DB,
    {
      action: "insight.generate",
      targetId: owner.id,
      detail: { insight_id: insight.insight_id, scope: insight.scope, period: insight.period, harness: insight.harness, model: insight.model },
    },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    new Date(ctx.now).toISOString(),
    "1 = 1",
  ).run();
  const [view] = await viewsOf(ctx.env.DB, orgId, access, [insight]);
  return json(201, { insight: view, delivering: posted.queued }, undefined, NO_STORE);
}

/** GET /v1/organizations/:org_id/insights?scope&cursor&limit */
export async function listInsightsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["scope", "cursor", "limit"]);
  const limit = queryInt(query.get("limit"), 20, "query.limit");
  if (limit < 1 || limit > INSIGHT_LIMITS.listPage) throw new HttpError(400, "bad_request", `query.limit: 1 to ${INSIGHT_LIMITS.listPage}`);
  const scopeRaw = query.get("scope");
  const scope = scopeRaw === undefined ? null : scopeKey(parseInsightScope(scopeRaw));
  const cursor = decodeCursor(query.get("cursor"), "insights", isCursor);
  const { access, orgId, store } = await opened(ctx);
  const filter = readableScopes(access);
  if (scope !== null && !mayList(filter, scope)) throw notFound();
  const page = answered(await store.insightList(orgId, filter, scope, cursor, limit));
  return json(
    200,
    {
      level: access.level,
      may_generate: { org: isOrgAdmin(access), teams: isOrgAdmin(access) ? null : typeof access.scope === "object" ? access.scope.teams : [] },
      insights: await viewsOf(ctx.env.DB, orgId, access, page.insights),
      next_cursor: page.next === null ? null : encodeCursor("insights", page.next),
    },
    undefined,
    NO_STORE,
  );
}

/** GET /v1/organizations/:org_id/insights/:insight_id */
export async function getInsightHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const insightId = ctx.params[1] ?? "";
  if (!INSIGHT_ID.test(insightId)) throw notFound();
  const { access, orgId, store } = await opened(ctx);
  const insight = answered(await store.insight(orgId, insightId));
  if (!insight || !mayReadInsight(readableScopes(access), insight)) throw notFound();
  const [view] = await viewsOf(ctx.env.DB, orgId, access, [insight]);
  return json(200, { insight: view }, undefined, NO_STORE);
}

async function settingsStore(ctx: Context) {
  const open = await opened(ctx);
  if (!isOrgAdmin(open.access)) throw notFound();
  return open;
}

/** GET /v1/organizations/:org_id/insights/settings */
export async function insightSettingsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store } = await settingsStore(ctx);
  const settings = answered(await store.insightSettings(orgId));
  const choices = await choicesFor(ctx.env.DB, orgId, access);
  return json(200, { ...settings, choices: { people: choices.people } }, undefined, NO_STORE);
}

/** PUT /v1/organizations/:org_id/insights/settings */
export async function updateInsightSettingsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { access, orgId, store } = await settingsStore(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_SETTINGS_BYTES), ["channels"], "body");
  const channels = await channelsOf(ctx, access, orgId, body.channels, true);
  const changed = answered(await store.updateInsightSettings(orgId, channels));
  if (changed === "secrets_unavailable") throw new HttpError(503, "insight_secrets_unavailable");
  if (changed === "unknown_channel") throw new HttpError(400, "bad_request", "body.channels: a channel_id of the digest, once");
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  await auditStatement(
    ctx.env.DB,
    { action: "insight.settings", targetId: owner.id, detail: { channels: changed.settings.channels.map((channel) => channel.kind) } },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    new Date(ctx.now).toISOString(),
    "1 = 1",
  ).run();
  return json(200, { ...changed.settings, signing_secrets: changed.signing_secrets }, undefined, NO_STORE);
}
