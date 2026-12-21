import { agentStampOf, auditStatement, getOrgAccess, type OrgAccess } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import { SETTING_KEYS } from "./decision-rules";
import { REQUEST_KINDS, type RequestKind } from "./decision-store";
import { approvalKindOf, type DecisionApproval, type DecisionRefusal, type DecisionView, type OrgTelemetry, type OtherOrganization } from "./org-telemetry";
import { requireOrgAdminView } from "./orgs";
import { isPlanFor, isSeatHarness, OTHER_PLAN, plansFor, SEAT_HARNESSES } from "./plans";
import type { Context } from "./routes";
import { checkSeatFields, dayInReach, isDay } from "./seat-csv";
import { isMember } from "./seats";
import type { Seat } from "./seat-cost";
import { ORG_ID, readJson, strictObject, strictQuery } from "./validate";

/**
 * The plan decision queue's routes (#1435). Org owners and org admins read
 * the queue, run the rules and decide; anyone else gets 404 there, as for
 * Seats. Every member of the organization may request a seat or a change of
 * their own and withdraw it. Every write is an `audit_events` row.
 */

const DECISION_ID = /^dec_[0-9a-f]{32}$/;
const SEAT_ID = /^seat_[0-9a-f]{32}$/;
const MAX_JSON_BYTES = 16 * 1024;
const MAX_REASON = 500;
const MAX_COMMENT = 500;

type DecisionAction =
  | "decision.request"
  | "decision.withdraw"
  | "decision.approve"
  | "decision.hold"
  | "decision.dismiss"
  | "decision.run"
  | "decision.settings";

const today = (ctx: Context) => new Date(ctx.now).toISOString().slice(0, 10);
const nowIso = (ctx: Context) => new Date(ctx.now).toISOString();

type Answer<K extends keyof OrgTelemetry> = OrgTelemetry[K] extends (...args: never[]) => Promise<infer R> ? Exclude<R, OtherOrganization> : never;

/**
 * The store's answer, typed as the store declares it: RPC types a decision's
 * free-form `evidence` as `never`, which would erase the whole answer.
 */
async function answered<K extends keyof OrgTelemetry>(pending: Promise<unknown>): Promise<Answer<K>> {
  const result = await pending;
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Answer<K>;
}

const storeFor = (ctx: Context, orgId: string) => ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId));

async function adminStore(ctx: Context) {
  const access = await requireOrgAdminView(ctx);
  return { access, orgId: access.org.id, store: storeFor(ctx, access.org.id) };
}

/** Any member of the organization, whatever their role. */
async function memberStore(ctx: Context): Promise<{ access: OrgAccess; orgId: string; store: ReturnType<typeof storeFor> }> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  return { access, orgId, store: storeFor(ctx, orgId) };
}

async function audit(ctx: Context, orgOwnerId: string, action: DecisionAction, detail: Record<string, unknown>) {
  await auditStatement(ctx.env.DB, { action, targetId: orgOwnerId, detail }, { personId: ctx.caller.personId, deviceId: ctx.deviceId, agent: agentStampOf(ctx.request) }, nowIso(ctx), "1 = 1").run();
}

function refused(refusal: DecisionRefusal): never {
  switch (refusal) {
    case "not_found":
      throw notFound();
    case "decision_closed":
      throw new HttpError(409, "decision_closed", "This has already been decided.");
    case "seat_ended":
      throw new HttpError(409, "seat_ended", "This seat has already ended.");
    case "seat_open":
      throw new HttpError(409, "seat_open", "This person already has an open seat for this harness.");
    case "decision_pending":
      throw new HttpError(409, "decision_pending", "You already have an open request for this harness. Withdraw it first.");
    case "before_start":
      throw badRequest("body.on: the day is before the seat started");
  }
}

function decisionPath(ctx: Context): string {
  const decisionId = ctx.params[1] ?? "";
  if (!DECISION_ID.test(decisionId)) throw notFound();
  return decisionId;
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > max) throw badRequest(`body.${field}: text of at most ${max} characters`);
  return value.trim() === "" ? null : value.trim();
}

function dayField(value: unknown, field: string, day: string): string {
  if (value === undefined || value === null) return day;
  if (!isDay(value) || !dayInReach(value, day)) throw badRequest(`body.${field}: a day as YYYY-MM-DD, from 2000-01-01 to a year from today`);
  return value;
}

/** Names and emails of everyone a list mentions, members or not. */
async function namesOf(db: D1Database, ids: (string | null)[]): Promise<Record<string, { name: string | null; email: string | null }>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return {};
  const rows = await db
    .prepare("SELECT id, name, email FROM persons WHERE id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(wanted))
    .all<{ id: string; name: string | null; email: string | null }>();
  return Object.fromEntries(rows.results.map((row) => [row.id, { name: row.name, email: row.email }]));
}

/** How the caller is named on a seat they approved. */
async function approverName(ctx: Context): Promise<string | null> {
  const row = await ctx.env.DB.prepare("SELECT COALESCE(name, email) AS name FROM persons WHERE id = ?1").bind(ctx.caller.personId).first<{ name: string | null }>();
  return row?.name?.slice(0, 128) ?? null;
}

const seatDetail = (seat: Seat | null) =>
  seat && {
    seat_id: seat.seat_id,
    person_id: seat.person_id,
    harness: seat.harness,
    plan: seat.plan,
    plan_label: seat.plan_label,
    monthly_microusd: seat.monthly_microusd,
    started_on: seat.started_on,
    ended_on: seat.ended_on,
  };

const decisionDetail = (decision: DecisionView) => ({
  decision_id: decision.decision_id,
  kind: decision.kind,
  source: decision.source,
  status: decision.status,
  person_id: decision.person_id,
  harness: decision.harness,
  seat_id: decision.seat_id,
});

/** GET /v1/organizations/:org_id/decisions?status=open|history */
export async function listDecisionsHandler(ctx: Context): Promise<Response> {
  const { orgId, store } = await adminStore(ctx);
  const raw = strictQuery(ctx.url, ["status"]).get("status") ?? "open";
  if (raw !== "open" && raw !== "history") throw badRequest("query.status: open or history");
  const list = await answered<"decisionList">(store.decisionList(orgId, raw));
  const people = await namesOf(ctx.env.DB, [...list.decisions.map((item) => item.person_id), ...(list.last_run?.skipped.map((item) => item.person_id) ?? [])]);
  return json(200, { status: raw, today: today(ctx), ...list, people });
}

/** POST /v1/organizations/:org_id/decisions:run[?dry_run=1] */
export async function runDecisionsHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await adminStore(ctx);
  const flag = strictQuery(ctx.url, ["dry_run"]).get("dry_run");
  if (flag !== undefined && flag !== "1") throw badRequest("query.dry_run: 1");
  const dryRun = flag === "1";
  const report = await answered<"runDecisions">(store.runDecisions(orgId, ctx.now, dryRun));
  if (!dryRun) {
    await audit(ctx, access.orgOwnerId, "decision.run", { created: report.created, updated: report.updated, expired: report.expired, skipped: report.skipped_counts });
  }
  const people = await namesOf(ctx.env.DB, [...report.proposed.map((item) => item.person_id), ...report.skipped.map((item) => item.person_id)]);
  return json(200, { report, people });
}

/** GET /v1/organizations/:org_id/decisions/settings */
export async function decisionSettingsHandler(ctx: Context): Promise<Response> {
  const { orgId, store } = await adminStore(ctx);
  strictQuery(ctx.url, []);
  return json(200, { settings: await answered<"decisionSettings">(store.decisionSettings(orgId)) });
}

/** PUT /v1/organizations/:org_id/decisions/settings: any of the settings; the rest stay. */
export async function updateDecisionSettingsHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await adminStore(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), SETTING_KEYS, "body");
  const result = await answered<"updateDecisionSettings">(store.updateDecisionSettings(orgId, body, ctx.now));
  if ("field" in result) throw badRequest(`body.${result.field}: ${result.reason}`);
  await audit(ctx, access.orgOwnerId, "decision.settings", { changed: Object.keys(body), settings: result.settings });
  return json(200, { settings: result.settings });
}

const APPROVE_KEYS = ["on", "plan", "plan_label", "monthly_microusd", "billing_source", "payment_ref", "note", "comment"];

/**
 * POST /v1/organizations/:org_id/decisions/:decision_id:approve. A plan
 * change or a new seat takes the plan and price given here, else the ones
 * proposed; a cancel ends the seat on `on`; a budget warning is acknowledged.
 */
export async function approveDecisionHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await adminStore(ctx);
  strictQuery(ctx.url, []);
  const decisionId = decisionPath(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), APPROVE_KEYS, "body");
  const comment = optionalText(body.comment, "comment", MAX_COMMENT);
  const decision = await answered<"decision">(store.decision(orgId, decisionId));
  if (decision === null) throw notFound();
  if (decision.status !== "pending" && decision.status !== "held") refused("decision_closed");
  const day = today(ctx);
  const on = dayField(body.on, "on", day);
  const kind = approvalKindOf(decision.kind);
  let approval: DecisionApproval;
  if (kind === "acknowledge") {
    approval = { kind };
  } else if (kind === "end") {
    approval = { kind, on };
  } else {
    const seat = decision.seat;
    if (kind === "change" && (!seat || seat.ended_on !== null)) refused("seat_ended");
    // Another plan than proposed takes its own latest price, never the proposal's.
    const otherPlan = body.plan !== undefined && body.plan !== decision.plan;
    let price: unknown = body.monthly_microusd ?? (otherPlan ? null : decision.monthly_microusd);
    // A plan that is not the harness's is left for the field check to name.
    if (price === null && otherPlan && isSeatHarness(decision.harness) && isPlanFor(decision.harness, body.plan)) {
      price = body.plan === OTHER_PLAN ? null : await answered<"planPrice">(store.planPrice(orgId, decision.harness, body.plan));
      if (price === null) throw badRequest("body.monthly_microusd: no seat on that plan has a price yet; send the monthly price");
    }
    const checked = checkSeatFields(
      {
        harness: decision.harness,
        plan: body.plan ?? decision.plan,
        plan_label: body.plan_label ?? (otherPlan ? null : decision.plan_label),
        monthly_microusd: price,
        billing_source: body.billing_source ?? seat?.billing_source,
        payment_ref: body.payment_ref ?? seat?.payment_ref ?? null,
        started_on: on,
        approved_by: await approverName(ctx),
        note: body.note ?? null,
      },
      day,
    );
    if ("reasons" in checked) throw badRequest(`body.${checked.reasons[0]}`);
    const { harness, started_on: startedOn, ...change } = checked.fields;
    // A request outlives its person's membership; a seat for them may not. Ending their seat still works.
    if (!(decision.person_id && (await isMember(ctx.env.DB, access.orgOwnerId, decision.person_id)))) {
      throw new HttpError(409, "person_left", "This person is no longer in the organization.");
    }
    approval =
      kind === "change"
        ? { kind, on, change }
        : { kind: "open", seat: { person_id: decision.person_id ?? "", harness, started_on: startedOn, ...change } };
  }
  const result = await answered<"approveDecision">(store.approveDecision(orgId, decisionId, approval, ctx.caller.personId, comment, ctx.now));
  if (typeof result === "string") refused(result);
  await audit(ctx, access.orgOwnerId, "decision.approve", {
    ...decisionDetail(result.decision),
    comment,
    ended: seatDetail(result.ended),
    opened: seatDetail(result.seat),
  });
  return json(200, result);
}

/** POST /v1/organizations/:org_id/decisions/:decision_id:hold */
export async function holdDecisionHandler(ctx: Context): Promise<Response> {
  return closeDecision(ctx, "held");
}

/** POST /v1/organizations/:org_id/decisions/:decision_id:dismiss, with an optional `comment`. */
export async function dismissDecisionHandler(ctx: Context): Promise<Response> {
  return closeDecision(ctx, "dismissed");
}

async function closeDecision(ctx: Context, to: "held" | "dismissed"): Promise<Response> {
  const { access, orgId, store } = await adminStore(ctx);
  strictQuery(ctx.url, []);
  const decisionId = decisionPath(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), to === "dismissed" ? ["comment"] : [], "body");
  const comment = to === "dismissed" ? optionalText(body.comment, "comment", MAX_COMMENT) : null;
  const result = await answered<"closeDecision">(store.closeDecision(orgId, decisionId, to, ctx.caller.personId, comment, ctx.now));
  if (typeof result === "string") refused(result);
  await audit(ctx, access.orgOwnerId, to === "held" ? "decision.hold" : "decision.dismiss", { ...decisionDetail(result), comment });
  return json(200, { decision: result });
}

/** GET /v1/organizations/:org_id/decisions/mine: the caller's open seats, their requests, and the plans they may ask for. */
export async function myDecisionsHandler(ctx: Context): Promise<Response> {
  const { orgId, store } = await memberStore(ctx);
  strictQuery(ctx.url, []);
  const mine = await answered<"myDecisions">(store.myDecisions(orgId, ctx.caller.personId));
  const plans = Object.fromEntries(SEAT_HARNESSES.map((harness) => [harness, plansFor(harness)]));
  return json(200, { ...mine, plans });
}

const REQUEST_KEYS = ["kind", "harness", "seat_id", "plan", "plan_label", "reason"];

/** POST /v1/organizations/:org_id/decisions/requests: a new seat, a change of plan or a cancel of one of the caller's seats. */
export async function requestDecisionHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await memberStore(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), REQUEST_KEYS, "body");
  if (typeof body.kind !== "string" || !(REQUEST_KINDS as readonly string[]).includes(body.kind)) throw badRequest(`body.kind: one of ${REQUEST_KINDS.join(", ")}`);
  const kind = body.kind as RequestKind;
  const reason = optionalText(body.reason, "reason", MAX_REASON);
  if (reason === null) throw badRequest(`body.reason: why, in at most ${MAX_REASON} characters`);
  let harness: string | null = null;
  let seatId: string | null = null;
  if (kind === "new_seat") {
    if (!isSeatHarness(body.harness)) throw badRequest(`body.harness: one of ${SEAT_HARNESSES.join(", ")}`);
    harness = body.harness;
  } else {
    if (typeof body.seat_id !== "string" || !SEAT_ID.test(body.seat_id)) throw badRequest("body.seat_id: one of your seats");
    seatId = body.seat_id;
  }
  let plan: string | null = null;
  let planLabel: string | null = null;
  if (kind !== "cancel") {
    // A change names the plan for the seat's harness, read from the seat itself.
    const forHarness = harness ?? (await seatHarness(store, orgId, seatId, ctx.caller.personId));
    if (!isSeatHarness(forHarness) || !isPlanFor(forHarness, body.plan)) throw badRequest(`body.plan: for ${forHarness}, one of ${isSeatHarness(forHarness) ? plansFor(forHarness).join(", ") : ""}`);
    plan = body.plan;
    planLabel = optionalText(body.plan_label, "plan_label", 64);
    if (plan === OTHER_PLAN && planLabel === null) throw badRequest("body.plan_label: needed for an other plan");
    if (plan !== OTHER_PLAN) planLabel = null;
  }
  const made = await answered<"requestDecision">(
    store.requestDecision(orgId, { person_id: ctx.caller.personId, kind, harness, seat_id: seatId, plan, plan_label: planLabel, reason }, ctx.now),
  );
  if (typeof made === "string") refused(made);
  await audit(ctx, access.orgOwnerId, "decision.request", { ...decisionDetail(made), plan: made.plan, plan_label: made.plan_label });
  return json(201, { decision: made });
}

/** The harness of one of the caller's open seats; someone else's or an ended one is not found. */
async function seatHarness(store: ReturnType<typeof storeFor>, orgId: string, seatId: string | null, personId: string): Promise<string> {
  const mine = await answered<"myDecisions">(store.myDecisions(orgId, personId));
  const seat = mine.seats.find((row) => row.seat_id === seatId);
  if (!seat) throw notFound();
  return seat.harness;
}

/** POST /v1/organizations/:org_id/decisions/:decision_id:withdraw: the caller's own open request. */
export async function withdrawDecisionHandler(ctx: Context): Promise<Response> {
  const { access, orgId, store } = await memberStore(ctx);
  strictQuery(ctx.url, []);
  const decisionId = decisionPath(ctx);
  strictObject(await readJson(ctx.request, MAX_JSON_BYTES), [], "body");
  const result = await answered<"withdrawDecision">(store.withdrawDecision(orgId, decisionId, ctx.caller.personId, ctx.now));
  if (typeof result === "string") refused(result);
  await audit(ctx, access.orgOwnerId, "decision.withdraw", decisionDetail(result));
  return json(200, { decision: result });
}
