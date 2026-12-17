import { orgOwnerOf } from "./budget-routes";
import { auditStatement } from "./directory";
import { DEFAULT_FINDING_SETTINGS, DETECTORS, detectorsAt, FINDING_SETTING_KEYS, SETTING_RANGES } from "./detectors";
import { describeFinding } from "./detectors/describe";
import type { FindingRecord } from "./finding-store";
import { badRequest, HttpError, json, notFound } from "./http";
import type { OrgTelemetry, OtherOrganization } from "./org-telemetry";
import type { Context } from "./routes";
import { inScope, telemetryAccess, type TelemetryAccess } from "./telemetry-access";
import { peopleNames } from "./telemetry-read";
import { ORG_ID, readJson, strictObject, strictQuery } from "./validate";

/**
 * "Needs attention" (#1439) through the Worker. Who sees what is TD4's
 * telemetry access: org owners and admins everything, a team admin what is
 * about their people, a member only what is about them. Findings about the
 * organization, a harness or a tool are for org owners and admins alone.
 */

const FINDING_ID = /^fnd_[0-9a-f]{32}$/;
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
const MAX_JSON_BYTES = 8 * 1024;
const NO_STORE = { "cache-control": "no-store" };

type Answer<K extends keyof OrgTelemetry> = OrgTelemetry[K] extends (...args: never[]) => Promise<infer R> ? Exclude<R, OtherOrganization> : never;

/** The store's answer, typed as the store declares it: RPC types a finding's `evidence` away. */
async function answered<K extends keyof OrgTelemetry>(pending: Promise<unknown>): Promise<Answer<K>> {
  const result = await pending;
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Answer<K>;
}

async function opened(ctx: Context) {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await telemetryAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access || access.scope === "none") throw notFound();
  return { access, orgId, store: ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId)) };
}

async function audit(ctx: Context, orgId: string, action: "finding.acknowledge" | "finding.reopen" | "finding.settings", detail: Record<string, unknown>) {
  const owner = await orgOwnerOf(ctx.env.DB, orgId);
  await auditStatement(
    ctx.env.DB,
    { action, targetId: owner.id, detail },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    new Date(ctx.now).toISOString(),
    "1 = 1",
  ).run();
}

/** Findings as a reader sees them: names where they may be named, and the words for that reader. */
async function viewsOf(ctx: Context, access: TelemetryAccess, findings: FindingRecord[]) {
  const ids = new Set(findings.flatMap((item) => [item.person_id, item.acknowledged_by].filter((id): id is string => id !== null)));
  const names = await peopleNames(ctx.env.DB, [...ids].toSorted());
  const nameOf = (personId: string) => names.get(personId)?.name ?? names.get(personId)?.email ?? null;
  return findings.map((item) => ({
    finding_id: item.finding_id,
    rule: item.detector,
    severity: item.severity,
    status: item.status,
    firing: item.firing,
    scope: item.scope_kind,
    person: item.person_id === null ? null : { person_id: item.person_id, name: nameOf(item.person_id) },
    harness: item.harness === "" ? null : item.harness,
    tool: item.scope_kind === "tool" ? item.scope_id : null,
    ...describeFinding(item, item.person_id === access.selfId ? "self" : { name: (item.person_id && nameOf(item.person_id)) ?? "A person" }, ctx.now),
    evidence: item.evidence,
    first_seen: item.first_seen,
    last_seen: item.last_seen,
    acknowledged: item.acknowledged_at === null ? null : { name: names.get(item.acknowledged_by ?? "")?.name ?? null, at: item.acknowledged_at },
  }));
}

/** GET /v1/organizations/:org_id/telemetry/findings?status=open|all&person= */
export async function listFindingsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["status", "person"]);
  const status = query.get("status") ?? "open";
  if (status !== "open" && status !== "all") throw badRequest("query.status: open or all");
  const person = query.get("person");
  const { access, orgId, store } = await opened(ctx);
  if (person !== undefined && (!PERSON_ID.test(person) || !inScope(access, person))) throw notFound();
  const checks = detectorsAt(access.level);
  const list = await answered<"findings">(
    store.findings(orgId, { people: person === undefined ? access.people : [person], detectors: checks, openOnly: status === "open" }),
  );
  return json(
    200,
    {
      level: access.level,
      last_run: list.last_run,
      /** Rules this level records nothing for. */
      needs_activity: access.level === 0 ? [] : DETECTORS.filter((detector) => !checks.includes(detector)),
      may_acknowledge: access.scope !== "self",
      may_configure: access.scope === "org",
      findings: await viewsOf(ctx, access, list.findings),
    },
    undefined,
    NO_STORE,
  );
}

/** PATCH /v1/organizations/:org_id/telemetry/findings/:finding_id {status} */
export async function updateFindingHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const findingId = ctx.params[1] ?? "";
  if (!FINDING_ID.test(findingId)) throw notFound();
  const { access, orgId, store } = await opened(ctx);
  const found = await answered<"finding">(store.finding(orgId, findingId));
  if (!found || !detectorsAt(access.level).includes(found.detector)) throw notFound();
  if (found.person_id === null ? access.scope !== "org" : !inScope(access, found.person_id)) throw notFound();
  if (access.scope === "self") throw new HttpError(403, "role_required", "Only an admin can acknowledge this.");
  const { status } = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), ["status"], "body");
  if (status !== "acknowledged" && status !== "open") throw badRequest("body.status: acknowledged or open");
  const result = await answered<"setFindingStatus">(store.setFindingStatus(orgId, findingId, status, ctx.caller.personId, ctx.now));
  if (result === null) throw notFound();
  if (result === "resolved") throw new HttpError(409, "finding_resolved", "This is already over.");
  if (result.changed) {
    await audit(ctx, orgId, status === "acknowledged" ? "finding.acknowledge" : "finding.reopen", {
      finding_id: findingId,
      rule: found.detector,
      person_id: found.person_id,
      harness: found.harness === "" ? null : found.harness,
    });
  }
  const [finding] = await viewsOf(ctx, access, [result.finding]);
  return json(200, { finding }, undefined, NO_STORE);
}

async function settingsStore(ctx: Context) {
  const open = await opened(ctx);
  if (open.access.scope !== "org") throw notFound();
  return open;
}

/** GET /v1/organizations/:org_id/telemetry/findings/settings */
export async function findingSettingsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { orgId, store } = await settingsStore(ctx);
  const settings = await answered<"findingSettings">(store.findingSettings(orgId));
  const digest = await answered<"insightSettings">(store.insightSettings(orgId));
  return json(200, { settings, defaults: DEFAULT_FINDING_SETTINGS, ranges: SETTING_RANGES, channels: digest.channels.length }, undefined, NO_STORE);
}

/** PUT /v1/organizations/:org_id/telemetry/findings/settings: any of the settings; the rest stay. */
export async function updateFindingSettingsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { orgId, store } = await settingsStore(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), FINDING_SETTING_KEYS, "body");
  const result = await answered<"updateFindingSettings">(store.updateFindingSettings(orgId, body, ctx.now));
  if ("field" in result) throw badRequest(`body.${result.field}: ${result.reason}`);
  await audit(ctx, orgId, "finding.settings", { changed: Object.keys(body), settings: result.settings });
  return json(200, { settings: result.settings }, undefined, NO_STORE);
}
