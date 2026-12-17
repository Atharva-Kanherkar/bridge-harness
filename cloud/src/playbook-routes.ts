import { auditStatement, getOrgAccess, ownerAccess, type OrgAccess, type OwnerAccess } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import type { OrgTelemetry, OtherOrganization } from "./org-telemetry";
import {
  contentHash,
  METRIC_KINDS,
  newPlaybookId,
  PLAYBOOK_KINDS,
  PLAYBOOK_STATUSES,
  RULE_KINDS,
  withEdits,
  type Evidence,
  type Playbook,
  type PlaybookEdits,
  type PlaybookInput,
  type PlaybookKind,
  type PlaybookRefusal,
  type PlaybookRow,
  type PlaybookStatus,
  type PrimaryMetric,
  type RuleKind,
} from "./playbook-store";
import { detectorsAt } from "./detectors";
import { contextPeriod, PLAYBOOK_CONTEXT_ID, PLAYBOOK_CONTEXT_LIMITS, playbookFigures, renderPlaybookDigest } from "./playbook-context";
import { checkProposal } from "./playbook-proposal";
import { policyRefusal, type TelemetryLevel } from "./policy";
import type { Context } from "./routes";
import { teamSubtree, telemetryAccess } from "./telemetry-access";
import { ORG_ID, OWNER_ID, readJson, strictObject, strictQuery } from "./validate";

/**
 * Playbooks' routes (Team Dashboard 16). Anyone who can write a team or the
 * organization (its admins) writes a playbook for it by hand and publishes
 * it, with no signal needed; any member of a team proposes one for it, and
 * waits for an admin. Publishing a rule writes a `taste_rule` record on the
 * target owner, locked when Required, so it reaches every member's agents at
 * their next sync. Every write leaves an `audit_events` row, never the text.
 */

const PLAYBOOK_ID = /^pbk_[0-9a-f]{32}$/;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_JSON_BYTES = 32 * 1024;
const MAX_TITLE = 120;
const MAX_TEXT = 2000;
const MAX_REASON = 500;
const MAX_COMMENT = 500;
const MAX_GLOBS = 16;
const MAX_GLOB = 200;
const MAX_EVIDENCE = 20;
const MAX_NAME = 128;

/** The collection a rule playbook is published to, and its provenance there. */
export const RULE_COLLECTION = "taste_rule";
export const RULE_PROVENANCE = "team_playbook";
const RULE_SCOPE = "account";

type PlaybookAction = "playbook.create" | "playbook.propose" | "playbook.draft" | "playbook.publish" | "playbook.dismiss" | "playbook.withdraw" | "playbook.retire" | "playbook.keep";

const nowIso = (ctx: Context) => new Date(ctx.now).toISOString();
const storeFor = (ctx: Context, orgId: string) => ctx.env.ORG_TELEMETRY.get(ctx.env.ORG_TELEMETRY.idFromName(orgId));
const ownerStoreFor = (ctx: Context, ownerId: string) => ctx.env.OWNER_STORE.get(ctx.env.OWNER_STORE.idFromName(ownerId));

type Answer<K extends keyof OrgTelemetry> = OrgTelemetry[K] extends (...args: never[]) => Promise<infer R> ? Exclude<R, OtherOrganization> : never;

async function answered<K extends keyof OrgTelemetry>(pending: Promise<unknown>): Promise<Answer<K>> {
  const result = await pending;
  if (typeof result === "object" && result !== null && "refused" in result) {
    throw new Error("an organization's telemetry store refused its own organization");
  }
  return result as Answer<K>;
}

function refused(refusal: PlaybookRefusal, existing?: string): never {
  switch (refusal) {
    case "not_found":
      throw notFound();
    case "playbook_closed":
      throw new HttpError(409, "playbook_closed", "This playbook has already been decided.");
    case "playbook_duplicate":
      throw new HttpError(409, "playbook_duplicate", existing ? `The same playbook is already open: ${existing}` : "The same playbook is already open.");
    case "too_many_proposals":
      throw new HttpError(409, "too_many_proposals", "You already have 5 open proposals. Withdraw one or wait for an admin.");
    case "playbook_busy":
      throw new HttpError(409, "playbook_busy", "Someone is publishing this playbook right now.");
  }
}

/** Any member of the organization in the path. */
async function memberOf(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  return access;
}

/**
 * What the caller may do with a playbook's target: a team or the
 * organization's own owner, inside this organization. Anything else, or an
 * owner they cannot see, is the same 404.
 */
async function targetAccess(ctx: Context, orgId: string, ownerId: string): Promise<OwnerAccess> {
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!access || access.owner.org_id !== orgId || access.owner.kind === "person") throw notFound();
  return access;
}

function requireWrite(access: OwnerAccess): void {
  if (!access.canWrite) throw new HttpError(403, "role_required");
}

async function audit(ctx: Context, org: OrgAccess, action: PlaybookAction, playbook: Playbook, extra: Record<string, unknown> = {}): Promise<void> {
  await auditStatement(
    ctx.env.DB,
    {
      action,
      targetId: org.orgOwnerId,
      detail: {
        playbook_id: playbook.playbook_id,
        kind: playbook.kind,
        source: playbook.source,
        status: playbook.status,
        target_owner_id: playbook.target_owner_id,
        required: playbook.required,
        ...extra,
      },
    },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    nowIso(ctx),
    "1 = 1",
  ).run();
}

// ---------------------------------------------------------------- input

/** Whether text holds a control character; a newline is allowed in `multiline` text. */
function hasControl(value: string, multiline: boolean): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if ((code < 0x20 || code === 0x7f) && !(multiline && code === 0x0a)) return true;
  }
  return false;
}

function text(value: unknown, field: string, max: number, required: boolean, multiline = false): string | null {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`body.${field}: required`);
    return null;
  }
  if (typeof value !== "string") throw badRequest(`body.${field}: text`);
  const trimmed = value.trim();
  if (trimmed.length > max || hasControl(trimmed, multiline)) throw badRequest(`body.${field}: text of at most ${max} characters, no control characters`);
  if (trimmed === "") {
    if (required) throw badRequest(`body.${field}: required`);
    return null;
  }
  return trimmed;
}

function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw badRequest(`body.${field}: true or false`);
  return value;
}

function ruleKind(value: unknown): RuleKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(RULE_KINDS as readonly string[]).includes(value)) throw badRequest(`body.rule_kind: one of ${RULE_KINDS.join(", ")}`);
  return value as RuleKind;
}

function globs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_GLOBS) throw badRequest(`body.path_globs: at most ${MAX_GLOBS} paths`);
  return value.map((glob, index) => {
    if (typeof glob !== "string" || glob.trim() === "" || glob.length > MAX_GLOB || hasControl(glob, false)) {
      throw badRequest(`body.path_globs[${index}]: a path of 1 to ${MAX_GLOB} characters`);
    }
    return glob.trim();
  });
}

function metric(value: unknown): PrimaryMetric | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const obj = strictObject(value, ["kind", "tool"], "body.primary_metric");
  if (typeof obj.kind !== "string" || !(METRIC_KINDS as readonly string[]).includes(obj.kind)) {
    throw badRequest(`body.primary_metric.kind: one of ${METRIC_KINDS.join(", ")}`);
  }
  if (obj.kind === "tool_failure_rate") {
    const tool = text(obj.tool, "primary_metric.tool", MAX_NAME, true);
    return { kind: "tool_failure_rate", tool: tool ?? "" };
  }
  if (obj.tool !== undefined) throw badRequest("body.primary_metric.tool: only for tool_failure_rate");
  return { kind: obj.kind as Exclude<PrimaryMetric["kind"], "tool_failure_rate"> };
}

function evidence(value: unknown): Evidence[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) throw badRequest(`body.evidence: at most ${MAX_EVIDENCE} sessions`);
  return value.map((raw, index) => {
    const item = strictObject(raw, ["kind", "id"], `body.evidence[${index}]`);
    if (item.kind !== "session" || typeof item.id !== "string" || !SESSION_ID.test(item.id)) {
      throw badRequest(`body.evidence[${index}]: {kind: "session", id}`);
    }
    return { kind: "session", id: item.id };
  });
}

function via(value: unknown): "web" | "chat" {
  if (value === undefined) return "web";
  if (value !== "web" && value !== "chat") throw badRequest("body.via: web or chat");
  return value;
}

const NEW_KEYS = ["kind", "target_owner_id", "title", "text", "rule_kind", "path_globs", "required", "reason", "primary_metric", "harness", "model", "evidence", "via"];

/** A new playbook's fields, as an admin writes or a member proposes it. */
function parseNew(body: Record<string, unknown>, source: "manual" | "member", authorId: string): PlaybookInput & { via: "web" | "chat" } {
  if (body.kind === "skill") throw badRequest("body.kind: skills are not available yet");
  if (typeof body.kind !== "string" || !(PLAYBOOK_KINDS as readonly string[]).includes(body.kind)) {
    throw badRequest(`body.kind: one of ${PLAYBOOK_KINDS.join(", ")}`);
  }
  const kind = body.kind as PlaybookKind;
  if (typeof body.target_owner_id !== "string") throw badRequest("body.target_owner_id: a team or the organization");
  const isRule = kind === "rule";
  if (!isRule && (body.rule_kind !== undefined || body.path_globs !== undefined || body.required !== undefined)) {
    throw badRequest("body.rule_kind, path_globs and required: only for a rule");
  }
  const isModel = kind === "model_default";
  if (!isModel && (body.harness !== undefined || body.model !== undefined)) throw badRequest("body.harness and model: only for a model default");
  return {
    kind,
    source,
    target_owner_id: body.target_owner_id,
    // Set from the owner once its access is known.
    target_kind: "team",
    title: text(body.title, "title", MAX_TITLE, true) ?? "",
    text: text(body.text, "text", MAX_TEXT, true, true) ?? "",
    rule_kind: isRule ? (ruleKind(body.rule_kind) ?? "code_prefer") : null,
    path_globs: globs(body.path_globs) ?? [],
    required: isRule ? (bool(body.required, "required") ?? false) : false,
    reason: text(body.reason, "reason", MAX_REASON, false),
    primary_metric: metric(body.primary_metric) ?? null,
    harness: isModel ? text(body.harness, "harness", 32, true) : null,
    model: isModel ? text(body.model, "model", MAX_NAME, true) : null,
    evidence: evidence(body.evidence),
    author_person_id: authorId,
    via: via(body.via),
  };
}

const EDIT_KEYS = ["title", "text", "rule_kind", "path_globs", "required", "primary_metric", "comment", "via"];

function parseEdits(body: Record<string, unknown>, kind: PlaybookKind): PlaybookEdits {
  if (kind !== "rule" && (body.rule_kind !== undefined || body.path_globs !== undefined || body.required !== undefined)) {
    throw badRequest("body.rule_kind, path_globs and required: only for a rule");
  }
  const edits: PlaybookEdits = {};
  const title = text(body.title, "title", MAX_TITLE, false);
  if (title !== null) edits.title = title;
  const newText = text(body.text, "text", MAX_TEXT, false, true);
  if (newText !== null) edits.text = newText;
  const rk = ruleKind(body.rule_kind);
  if (rk !== undefined) edits.rule_kind = rk;
  const paths = globs(body.path_globs);
  if (paths !== undefined) edits.path_globs = paths;
  const required = bool(body.required, "required");
  if (required !== undefined) edits.required = required;
  const pm = metric(body.primary_metric);
  if (pm !== undefined) edits.primary_metric = pm;
  return edits;
}

function playbookPath(ctx: Context): string {
  const playbookId = ctx.params[1] ?? "";
  if (!PLAYBOOK_ID.test(playbookId)) throw notFound();
  return playbookId;
}

/**
 * Evidence must name sessions the writer may see: their own when they
 * propose as a member, and those in their telemetry scope when they write as
 * an admin. A session outside it reads the same as one that does not exist.
 */
async function checkEvidence(ctx: Context, orgId: string, items: Evidence[], as: "member" | "admin"): Promise<void> {
  if (items.length === 0) return;
  let people: string[] | null = [ctx.caller.personId];
  if (as === "admin") {
    const access = await telemetryAccess(ctx.env.DB, ctx.caller.personId, orgId);
    people = access === null ? [] : access.people;
  }
  const known = await answered<"knownSessions">(storeFor(ctx, orgId).knownSessions(orgId, items.map((item) => item.id), people));
  items.forEach((item, index) => {
    if (!known.includes(item.id)) throw badRequest(`body.evidence[${index}]: not a session you can see`);
  });
}

// ---------------------------------------------------------------- publishing

/** The `taste_rule` payload a rule playbook publishes, as the Mac reads it. */
export function rulePayload(row: Pick<PlaybookRow, "text" | "rule_kind" | "path_globs">, at: string): Record<string, unknown> {
  const globsList = JSON.parse(row.path_globs) as string[];
  return {
    kind: row.rule_kind ?? "code_prefer",
    body: row.text,
    status: "active",
    path_globs: globsList.length > 0 ? globsList : null,
    provenance: RULE_PROVENANCE,
    pinned: false,
    paused_reason: null,
    supersedes: null,
    superseded_by: null,
    valid_from: at,
    valid_to: null,
    created_at: at,
  };
}

function writerFor(ctx: Context, access: OwnerAccess) {
  return {
    personId: ctx.caller.personId,
    deviceId: ctx.deviceId,
    audit: access.owner.org_id === null ? null : { orgId: access.owner.org_id, ownerId: access.owner.id },
  };
}

/**
 * Write a rule playbook's record on its target, then lock it when Required.
 * The record id is the playbook id, so a retry after a failure rewrites the
 * same record instead of making a second.
 */
async function writeRule(ctx: Context, access: OwnerAccess, playbookId: string, row: Pick<PlaybookRow, "text" | "rule_kind" | "path_globs" | "required">): Promise<void> {
  const refusal = policyRefusal(access.policy, access.owner.kind, RULE_COLLECTION);
  if (refusal) throw new HttpError(403, refusal, "The organization's policy keeps rules out of this team.");
  const store = ownerStoreFor(ctx, access.owner.id);
  const writer = writerFor(ctx, access);
  const current = await store.get(RULE_COLLECTION, playbookId);
  if (current !== null && "gone" in current) throw notFound();
  if (current?.locked) await store.setLocked(writer, RULE_COLLECTION, playbookId, false, nowIso(ctx));
  const payload = rulePayload(row, nowIso(ctx));
  let baseRev = current === null ? 0 : current.rev + (current.locked ? 1 : 0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const results = await store.push(writer, [{ collection: RULE_COLLECTION, id: playbookId, scope_key: RULE_SCOPE, schema_version: 1, payload, base_rev: baseRev, deleted: false }], nowIso(ctx));
    if (!Array.isArray(results)) throw notFound();
    const result = results[0];
    if (result?.status === "applied") break;
    if (result?.status === "stale" && attempt === 0) {
      baseRev = result.rev;
      continue;
    }
    throw new HttpError(409, "publish_failed", `The rule could not be written: ${result?.status === "refused" ? result.reason : "it changed meanwhile"}.`);
  }
  if (row.required !== 0) await store.setLocked(writer, RULE_COLLECTION, playbookId, true, nowIso(ctx));
}

/** Remove a rule playbook's record: unlock it, then tombstone it. */
async function removeRule(ctx: Context, access: OwnerAccess, playbookId: string): Promise<void> {
  const store = ownerStoreFor(ctx, access.owner.id);
  const writer = writerFor(ctx, access);
  const current = await store.get(RULE_COLLECTION, playbookId);
  if (current === null) return;
  if ("gone" in current) return;
  let rev = current.rev;
  if (current.locked) {
    const unlocked = await store.setLocked(writer, RULE_COLLECTION, playbookId, false, nowIso(ctx));
    if (unlocked && !("gone" in unlocked)) rev = unlocked.record.rev;
  }
  const results = await store.push(writer, [{ collection: RULE_COLLECTION, id: playbookId, scope_key: RULE_SCOPE, schema_version: 1, payload: null, base_rev: rev, deleted: true }], nowIso(ctx));
  if (!Array.isArray(results) || results[0]?.status !== "applied") {
    throw new HttpError(409, "retire_failed", "The rule could not be removed; try again.");
  }
}

/**
 * Publish a candidate: write what it delivers, then mark it active. If the
 * store refuses after the record was written (it was decided meanwhile, or
 * the edits made it a duplicate), the record is removed again.
 */
async function publish(ctx: Context, org: OrgAccess, access: OwnerAccess, playbook: Playbook, edits: PlaybookEdits, comment: string | null): Promise<Playbook> {
  const store = storeFor(ctx, org.org.id);
  const row = withEdits(rowOf(playbook), edits);
  const hash = await contentHash(playbook.kind, playbook.target_owner_id, row.text);
  const recordId = playbook.kind === "rule" ? playbook.playbook_id : null;
  // Hold the candidate first: a second publish, or a dismiss, is refused
  // before it can touch the record this one writes.
  const token = crypto.randomUUID();
  const held = await answered<"holdForPublish">(store.holdForPublish(org.org.id, playbook.playbook_id, hash, token, ctx.now));
  if ("refusal" in held) refused(held.refusal, held.playbook_id);
  let wrote = false;
  try {
    if (recordId !== null) {
      await writeRule(ctx, access, recordId, row);
      wrote = true;
    }
    const result = await answered<"publishPlaybook">(store.publishPlaybook(org.org.id, playbook.playbook_id, edits, hash, ctx.caller.personId, recordId, comment, ctx.now, token));
    if ("refusal" in result) {
      // Only reachable once the hold lapsed: the record is this publish's own.
      if (wrote && recordId !== null) await removeRule(ctx, access, recordId);
      refused(result.refusal, result.playbook_id);
    }
    return result;
  } finally {
    await store.releasePublish(org.org.id, playbook.playbook_id, token);
  }
}

function rowOf(playbook: Playbook): PlaybookRow {
  return {
    ...playbook,
    path_globs: JSON.stringify(playbook.path_globs),
    required: playbook.required ? 1 : 0,
    primary_metric: playbook.primary_metric === null ? null : JSON.stringify(playbook.primary_metric),
    evidence: JSON.stringify(playbook.evidence),
    content_hash: "",
  };
}

// ---------------------------------------------------------------- handlers

/** The teams the caller is a team admin of, in this organization. */
async function adminTeams(ctx: Context, orgId: string): Promise<string[]> {
  const rows = await ctx.env.DB.prepare(
    `SELECT o.id FROM memberships m JOIN owners o ON o.id = m.owner_id
     WHERE m.person_id = ?1 AND m.role = 'team_admin' AND o.org_id = ?2 AND o.kind = 'team' AND o.deleted_at IS NULL`,
  )
    .bind(ctx.caller.personId, orgId)
    .all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

/** The owners whose playbooks reach the caller: the organization, their teams, and those teams' parents. */
async function reachingOwners(ctx: Context, org: OrgAccess): Promise<string[]> {
  const rows = await ctx.env.DB.prepare(
    `SELECT o.id, o.parent_owner_id FROM memberships m JOIN owners o ON o.id = m.owner_id
     WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind = 'team' AND o.deleted_at IS NULL`,
  )
    .bind(ctx.caller.personId, org.org.id)
    .all<{ id: string; parent_owner_id: string | null }>();
  const owners = new Set<string>([org.orgOwnerId]);
  for (const row of rows.results) {
    owners.add(row.id);
    if (row.parent_owner_id) owners.add(row.parent_owner_id);
  }
  return [...owners];
}

const STATUS_GROUPS: Record<string, PlaybookStatus[]> = {
  candidates: ["candidate"],
  active: ["active", "flagged"],
  flagged: ["flagged"],
  closed: ["dismissed", "withdrawn", "retired"],
};

/** Names and emails of authors and deciders, for the console. */
async function namesOf(db: D1Database, playbooks: Playbook[]): Promise<Record<string, { name: string | null; email: string | null }>> {
  const wanted = [...new Set(playbooks.flatMap((playbook) => [playbook.author_person_id, playbook.decided_by]).filter((id): id is string => id !== null))];
  if (wanted.length === 0) return {};
  const rows = await db
    .prepare("SELECT id, name, email FROM persons WHERE id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(wanted))
    .all<{ id: string; name: string | null; email: string | null }>();
  return Object.fromEntries(rows.results.map((row) => [row.id, { name: row.name, email: row.email }]));
}

/** GET /v1/organizations/:org_id/playbooks?status=candidates|active|flagged|closed */
export async function listPlaybooksHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  const raw = strictQuery(ctx.url, ["status"]).get("status") ?? "candidates";
  const statuses = STATUS_GROUPS[raw] ?? ((PLAYBOOK_STATUSES as readonly string[]).includes(raw) ? [raw as PlaybookStatus] : null);
  if (statuses === null) throw badRequest(`query.status: one of ${Object.keys(STATUS_GROUPS).join(", ")}`);
  const orgAdmin = org.role === "org_owner" || org.role === "org_admin";
  const targets = orgAdmin ? null : await adminTeams(ctx, org.org.id);
  if (targets !== null && targets.length === 0) throw notFound();
  const { playbooks } = await answered<"listPlaybooks">(storeFor(ctx, org.org.id).listPlaybooks(org.org.id, statuses, targets));
  return json(200, { status: raw, playbooks, people: await namesOf(ctx.env.DB, playbooks), scope: orgAdmin ? "organization" : "teams" });
}

/** GET /v1/organizations/:org_id/playbooks/mine: the caller's proposals and the active playbooks that reach them. */
export async function myPlaybooksHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const reaching = await reachingOwners(ctx, org);
  const mine = await answered<"myPlaybooks">(storeFor(ctx, org.org.id).myPlaybooks(org.org.id, ctx.caller.personId, reaching));
  return json(200, { ...mine, max_open_proposals: 5 });
}

/** GET /v1/organizations/:org_id/playbooks/:playbook_id: the author, or anyone who may decide it. */
export async function getPlaybookHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const playbook = await answered<"playbook">(storeFor(ctx, org.org.id).playbook(org.org.id, playbookPath(ctx)));
  if (playbook === null) throw notFound();
  if (playbook.author_person_id !== ctx.caller.personId) {
    const access = await targetAccess(ctx, org.org.id, playbook.target_owner_id);
    if (!access.canWrite) throw notFound();
  }
  return json(200, { playbook, people: await namesOf(ctx.env.DB, [playbook]) });
}

/**
 * POST /v1/organizations/:org_id/playbooks: an admin of the target writes
 * one by hand; `publish: true` publishes it at once. No evidence or metric
 * is needed.
 */
export async function createPlaybookHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), [...NEW_KEYS, "publish"], "body");
  const input = parseNew(body, "manual", ctx.caller.personId);
  const publishNow = bool(body.publish, "publish") ?? false;
  const access = await targetAccess(ctx, org.org.id, input.target_owner_id);
  requireWrite(access);
  input.target_kind = access.owner.kind === "org" ? "org" : "team";
  await checkEvidence(ctx, org.org.id, input.evidence, "admin");
  const { via: from, ...stored } = input;
  const store = storeFor(ctx, org.org.id);
  const hash = await contentHash(stored.kind, stored.target_owner_id, stored.text);
  const made = await answered<"createPlaybook">(store.createPlaybook(org.org.id, newPlaybookId(), stored, hash, ctx.now));
  if ("refusal" in made) refused(made.refusal, made.playbook_id);
  await audit(ctx, org, "playbook.create", made, { via: from });
  if (!publishNow) return json(201, { playbook: made });
  const published = await publish(ctx, org, access, made, {}, null);
  await audit(ctx, org, "playbook.publish", published, { via: from });
  return json(201, { playbook: published });
}

/** POST /v1/organizations/:org_id/playbooks/proposals: any member of the target proposes one for an admin to decide. */
export async function proposePlaybookHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), NEW_KEYS, "body");
  const input = parseNew(body, "member", ctx.caller.personId);
  const access = await targetAccess(ctx, org.org.id, input.target_owner_id);
  // A member of the team, or of the organization for an org-wide one. An
  // admin who reaches a team only as an admin may still propose to it.
  if (access.role === null && !access.canWrite) throw notFound();
  input.target_kind = access.owner.kind === "org" ? "org" : "team";
  await checkEvidence(ctx, org.org.id, input.evidence, "member");
  const { via: from, ...stored } = input;
  const hash = await contentHash(stored.kind, stored.target_owner_id, stored.text);
  const made = await answered<"createPlaybook">(storeFor(ctx, org.org.id).createPlaybook(org.org.id, newPlaybookId(), stored, hash, ctx.now));
  if ("refusal" in made) refused(made.refusal, made.playbook_id);
  await audit(ctx, org, "playbook.propose", made, { via: from });
  return json(201, { playbook: made });
}

/** The playbook in the path and what the caller may do with its target; an author's own always resolves. */
async function decidable(ctx: Context): Promise<{ org: OrgAccess; playbook: Playbook; access: OwnerAccess }> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const playbook = await answered<"playbook">(storeFor(ctx, org.org.id).playbook(org.org.id, playbookPath(ctx)));
  if (playbook === null) throw notFound();
  let access: OwnerAccess;
  try {
    access = await targetAccess(ctx, org.org.id, playbook.target_owner_id);
  } catch (error) {
    // Its author may no longer see the team; deciding it is still not theirs.
    if (error instanceof HttpError && error.status === 404 && playbook.author_person_id === ctx.caller.personId) throw new HttpError(403, "role_required");
    throw error;
  }
  return { org, playbook, access };
}

/**
 * POST /v1/organizations/:org_id/playbooks/:playbook_id:publish, with
 * optional edits and comment, and `replaces`: a live playbook on the same
 * target that this one takes over from. It is retired once this one is live.
 */
export async function publishPlaybookHandler(ctx: Context): Promise<Response> {
  const { org, playbook, access } = await decidable(ctx);
  requireWrite(access);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), [...EDIT_KEYS, "replaces"], "body");
  const { replaces: rawReplaces, ...rest } = body;
  const edits = parseEdits(rest, playbook.kind);
  const comment = text(body.comment, "comment", MAX_COMMENT, false);
  const from = via(body.via);
  if (playbook.status !== "candidate") refused("playbook_closed");
  let replaced: Playbook | null = null;
  if (rawReplaces !== undefined && rawReplaces !== null) {
    if (typeof rawReplaces !== "string" || !PLAYBOOK_ID.test(rawReplaces)) throw badRequest("body.replaces: a playbook id");
    replaced = await answered<"playbook">(storeFor(ctx, org.org.id).playbook(org.org.id, rawReplaces));
    const live = replaced !== null && (replaced.status === "active" || replaced.status === "flagged");
    if (!live || replaced?.target_owner_id !== playbook.target_owner_id || replaced.playbook_id === playbook.playbook_id) {
      throw new HttpError(409, "replaces_invalid", "Only a live playbook on the same team can be replaced.");
    }
  }
  const published = await publish(ctx, org, access, playbook, edits, comment);
  await audit(ctx, org, "playbook.publish", published, { via: from, edited: Object.keys(edits), ...(replaced ? { replaces: replaced.playbook_id } : {}) });
  if (replaced !== null) {
    if (replaced.published_record_id !== null) await removeRule(ctx, access, replaced.published_record_id);
    const retired = await answered<"closePlaybook">(
      storeFor(ctx, org.org.id).closePlaybook(org.org.id, replaced.playbook_id, "retired", ctx.caller.personId, `Replaced by ${published.title}`, ctx.now),
    );
    if (!("refusal" in retired)) await audit(ctx, org, "playbook.retire", retired, { via: from, replaced_by: published.playbook_id });
  }
  return json(200, { playbook: published });
}

/** The playbook in the path, for someone who may decide it; anyone else is told it does not exist. */
async function reviewable(ctx: Context): Promise<{ org: OrgAccess; playbook: Playbook }> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const playbook = await answered<"playbook">(storeFor(ctx, org.org.id).playbook(org.org.id, playbookPath(ctx)));
  if (playbook === null) throw notFound();
  const access = await targetAccess(ctx, org.org.id, playbook.target_owner_id);
  if (!access.canWrite) throw notFound();
  return { org, playbook };
}

/** GET /v1/organizations/:org_id/playbooks/:playbook_id/results: the before and after card. */
export async function playbookResultsHandler(ctx: Context): Promise<Response> {
  const { org, playbook } = await reviewable(ctx);
  const results = await answered<"playbookResults">(storeFor(ctx, org.org.id).playbookResults(org.org.id, playbook.playbook_id, ctx.now));
  if (results === null) throw notFound();
  return json(200, { playbook_id: playbook.playbook_id, ...results });
}

/** GET /v1/organizations/:org_id/playbooks/:playbook_id/review: reach, context cost and conflicts. */
export async function reviewPlaybookHandler(ctx: Context): Promise<Response> {
  const { org, playbook } = await reviewable(ctx);
  // The desktop names each rule's owner in its line, so the byte sum needs the names.
  const owners = await ctx.env.DB.prepare("SELECT id, name FROM owners WHERE id IN (?1, ?2)")
    .bind(org.orgOwnerId, playbook.target_owner_id)
    .all<{ id: string; name: string }>();
  const names = Object.fromEntries(owners.results.map((row) => [row.id, row.name]));
  const review = await answered<"reviewPlaybook">(storeFor(ctx, org.org.id).reviewPlaybook(org.org.id, playbook.playbook_id, ctx.now, names));
  if (review === null) throw notFound();
  return json(200, { playbook_id: playbook.playbook_id, ...review });
}

/** POST /v1/organizations/:org_id/playbooks/:playbook_id:keep: an admin keeps a flagged playbook live. */
export async function keepPlaybookHandler(ctx: Context): Promise<Response> {
  const { org, playbook, access } = await decidable(ctx);
  requireWrite(access);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), ["comment", "via"], "body");
  const comment = text(body.comment, "comment", MAX_COMMENT, false);
  const result = await answered<"keepPlaybook">(storeFor(ctx, org.org.id).keepPlaybook(org.org.id, playbook.playbook_id, ctx.caller.personId, ctx.now));
  if ("refusal" in result) refused(result.refusal);
  await audit(ctx, org, "playbook.keep", result, { via: via(body.via), ...(comment ? { comment } : {}) });
  return json(200, { playbook: result });
}

/** POST /v1/organizations/:org_id/playbooks/:playbook_id:dismiss, with an optional comment the author sees. */
export async function dismissPlaybookHandler(ctx: Context): Promise<Response> {
  const { org, playbook, access } = await decidable(ctx);
  requireWrite(access);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), ["comment", "via"], "body");
  const comment = text(body.comment, "comment", MAX_COMMENT, false);
  const from = via(body.via);
  const result = await answered<"closePlaybook">(storeFor(ctx, org.org.id).closePlaybook(org.org.id, playbook.playbook_id, "dismissed", ctx.caller.personId, comment, ctx.now));
  if ("refusal" in result) refused(result.refusal);
  await audit(ctx, org, "playbook.dismiss", result, { via: from });
  return json(200, { playbook: result });
}

/** POST /v1/organizations/:org_id/playbooks/:playbook_id:withdraw: the author takes back their own candidate. */
export async function withdrawPlaybookHandler(ctx: Context): Promise<Response> {
  const org = await memberOf(ctx);
  strictQuery(ctx.url, []);
  const playbookId = playbookPath(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), ["via"], "body");
  const from = via(body.via);
  const result = await answered<"closePlaybook">(
    storeFor(ctx, org.org.id).closePlaybook(org.org.id, playbookId, "withdrawn", ctx.caller.personId, null, ctx.now, ctx.caller.personId),
  );
  if ("refusal" in result) refused(result.refusal);
  await audit(ctx, org, "playbook.withdraw", result, { via: from });
  return json(200, { playbook: result });
}

/** POST /v1/organizations/:org_id/playbooks/:playbook_id:retire: a live playbook stops; its rule leaves every device. */
export async function retirePlaybookHandler(ctx: Context): Promise<Response> {
  const { org, playbook, access } = await decidable(ctx);
  requireWrite(access);
  const body = strictObject(await readJson(ctx.request, MAX_JSON_BYTES), ["comment", "via"], "body");
  const comment = text(body.comment, "comment", MAX_COMMENT, false);
  const from = via(body.via);
  if (playbook.status !== "active" && playbook.status !== "flagged") refused("playbook_closed");
  if (playbook.published_record_id !== null) await removeRule(ctx, access, playbook.published_record_id);
  const result = await answered<"closePlaybook">(storeFor(ctx, org.org.id).closePlaybook(org.org.id, playbook.playbook_id, "retired", ctx.caller.personId, comment, ctx.now));
  if ("refusal" in result) refused(result.refusal);
  await audit(ctx, org, "playbook.retire", result, { via: from });
  return json(200, { playbook: result });
}

// ---------------------------------------------------------------- agent drafts (#1440 P1, P2)

const NO_STORE = { "cache-control": "no-store" };
const FINDING_ID = /^fnd_[0-9a-f]{32}$/;
const HARNESS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_DRAFT_BYTES = 16 * 1024;
/** A tool a metric may name: an identifier, never a phrase a device made up. */
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const metricTools = (tools: { tool: string }[]) => [...new Set(tools.map((row) => row.tool))].filter((tool) => tool !== "unnamed" && TOOL_NAME.test(tool));

const telemetryOff = () => new HttpError(409, "playbook_telemetry_off", "Agent telemetry is off for this organization.");
const contextGone = () => new HttpError(404, "playbook_context_not_found", "Fetch a new context and draft again.");

/**
 * Whose activity a context for `owner` reads (#1595 review): the target's
 * people by today's directory, within what the caller may see of telemetry
 * now, sorted; null is everyone. And the organization's level now.
 */
async function contextScope(ctx: Context, orgId: string, owner: { id: string; kind: string }): Promise<{ people: string[] | null; level: TelemetryLevel }> {
  const access = await telemetryAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  let people = access.people;
  if (owner.kind !== "org") {
    const subtree = await teamSubtree(ctx.env.DB, orgId, owner.id);
    if (!subtree) throw notFound();
    const visible = access.people === null ? null : new Set(access.people);
    people = visible === null ? subtree.people : subtree.people.filter((person) => visible.has(person));
  }
  return { people: people === null ? null : people.toSorted(), level: access.level };
}

/**
 * GET /v1/organizations/:org_id/playbooks/context?target=&finding=: what a
 * model reads to draft a playbook for a target the caller may write for. Kept
 * 24 hours for one draft by the same person.
 */
export async function playbookContextHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["target", "finding"]);
  const org = await memberOf(ctx);
  const access = await targetAccess(ctx, org.org.id, query.get("target") ?? "");
  if (!access.canWrite) throw notFound();
  const finding = query.get("finding") ?? null;
  if (finding !== null && !FINDING_ID.test(finding)) throw notFound();
  const { people, level } = await contextScope(ctx, org.org.id, access.owner);
  if (level === 0) throw telemetryOff();
  const store = storeFor(ctx, org.org.id);
  const period = contextPeriod(ctx.now);
  const targetKind = access.owner.kind === "org" ? "org" : "team";
  const raw = await answered<"playbookRaw">(
    store.playbookRaw(
      org.org.id,
      { target_owner_id: access.owner.id, target_kind: targetKind, from_day: period.from, detectors: detectorsAt(level), finding_id: finding, people, level },
      ctx.now,
    ),
  );
  if ("finding_not_found" in raw) throw notFound();
  const { figures, labels } = playbookFigures(raw, { kind: targetKind, name: access.owner.name }, period);
  const { digest, untrusted } = renderPlaybookDigest(figures);
  const saved = await answered<"savePlaybookContext">(
    store.savePlaybookContext(
      org.org.id,
      {
        target_owner_id: access.owner.id,
        target_kind: targetKind,
        digest,
        labels,
        untrusted,
        created_by: ctx.caller.personId,
        level,
        people,
        tools: metricTools(figures.tools),
      },
      ctx.now,
      PLAYBOOK_CONTEXT_LIMITS.ttlMs,
    ),
  );
  const names = Object.keys(labels);
  return json(
    200,
    {
      context_id: saved.context_id,
      target_owner_id: access.owner.id,
      target_kind: targetKind,
      target_name: figures.target.name,
      period,
      digest,
      evidence: names.filter((name) => name.startsWith("E")),
      live: names.filter((name) => name.startsWith("L")),
      untrusted,
      tools: metricTools(figures.tools),
    },
    undefined,
    NO_STORE,
  );
}

/**
 * POST /v1/organizations/:org_id/playbooks/drafts: a model's proposal from
 * a context the caller fetched, for a target they may still write for. It is
 * checked again here and kept as an agent's candidate for an admin to decide.
 */
export async function draftPlaybookHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const org = await memberOf(ctx);
  const body = strictObject(await readJson(ctx.request, MAX_DRAFT_BYTES), ["context_id", "harness", "model", "proposal"], "body");
  if (typeof body.context_id !== "string" || !PLAYBOOK_CONTEXT_ID.test(body.context_id)) throw contextGone();
  if (typeof body.harness !== "string" || !HARNESS_NAME.test(body.harness)) throw badRequest("body.harness: a harness name");
  const model = text(body.model, "model", MAX_NAME, true) ?? "";
  const store = storeFor(ctx, org.org.id);
  // The target is the context's; the caller must still write for it now,
  // before anything about the proposal is answered.
  const targetId = await answered<"playbookContextTarget">(store.playbookContextTarget(org.org.id, body.context_id, ctx.caller.personId, ctx.now));
  if (targetId === null) throw contextGone();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, targetId);
  if (!access || access.owner.org_id !== org.org.id || !access.canWrite) throw contextGone();
  const { people, level } = await contextScope(ctx, org.org.id, access.owner);
  if (level === 0) throw telemetryOff();
  const checked = checkProposal(body.proposal);
  if ("error" in checked) return json(422, { error: "playbook_unsupported", kind: "shape", reason: checked.error }, undefined, NO_STORE);
  if ("none" in checked) return json(422, { error: "playbook_unsupported", kind: "none", reason: "A proposal of none is not posted." }, undefined, NO_STORE);
  const hash = await contentHash("rule", targetId, checked.proposal.text);
  const made = await answered<"draftPlaybook">(
    store.draftPlaybook(
      org.org.id,
      { context_id: body.context_id, person_id: ctx.caller.personId, harness: body.harness, model, proposal: checked.proposal, hash, level, people },
      ctx.now,
    ),
  );
  if (made === "context_not_found") throw contextGone();
  if ("unsupported" in made) return json(422, { error: "playbook_unsupported", kind: made.unsupported.kind, reason: made.unsupported.reason }, undefined, NO_STORE);
  if ("refusal" in made) refused(made.refusal, made.playbook_id);
  await audit(ctx, org, "playbook.draft", made, { via: "chat", harness: made.harness, model: made.model, evidence: made.evidence.length, replaces: made.replaces_suggested });
  return json(201, { playbook: made });
}
