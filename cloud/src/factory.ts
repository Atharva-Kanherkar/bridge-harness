import { auditStatement, ownerAccess, type OwnerAccess, type Role } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import type { Context } from "./routes";
import { OWNER_ID, readJson, strictObject, strictQuery } from "./validate";

/**
 * The Factory coordinator: the team control plane for Bridge Factory runs.
 *
 * A desktop running a Factory run syncs its summary and its decision cards
 * here for the run's owner (`POST .../factory/sync`). The people in that
 * owner see one inbox, and answer, snooze or escalate cards; the server
 * decides who may, from memberships it holds, never from the client. The
 * next sync hands answers back to the desktop, which applies them.
 *
 * Who may answer mirrors `src-tauri/bridge-core/src/factory/store.rs`
 * (`may_answer`): on an escalated card an admin; otherwise the named
 * approvers (else anyone in the owner), holding the card's role, and in one
 * of its CODEOWNERS teams when it names any. A personal owner's person holds
 * every role and owns every path.
 *
 * Escalation follows an on-call policy: a card unanswered past its SLA is
 * raised to admins once, and a snoozed card comes back when due. The cron
 * (`sweepFactory`) does both.
 */

/** Kept in step with `DECISION_SLA_HOURS` in `factory/store_inbox.rs`. */
export const DECISION_SLA_HOURS = 24;
export const MAX_SNOOZE_DAYS = 7;
const MAX_RUNS = 100;
const MAX_DECISIONS = 500;
const MAX_TEXT = 4_000;
const MAX_LIST = 20;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ACTOR = /^(person|agent|system):[A-Za-z0-9._:|-]{1,255}$/;
const STAGES = new Set(["shaping", "prototyping", "blueprint", "build", "verify", "integrate", "done"]);
const OVERLAYS = new Set(["running", "paused", "stopped", "failed"]);
/** Cards that mean a run is held, not a sign-off. As `BLOCKING_KINDS` in Rust. */
const BLOCKING_KINDS = new Set(["budget_exceeded", "budget_unpriced", "cross_family_required", "verification_failed", "rebase_conflict"]);
const REQUIRED_RANK: Record<string, number> = { member: 1, maintainer: 2, admin: 3 };
const HELD_RANK: Record<Role, number> = { member: 1, team_admin: 2, org_admin: 3, org_owner: 3 };
/** How many cards one sweep touches per kind, so a run stays in its limits. */
const SWEEP_LIMIT = 200;

// ---------------------------------------------------------------------------
// CODEOWNERS owners (as `factory/codeowners.rs`)

const NAME = /^[A-Za-z0-9._-]+$/;

export function isOwner(token: string): boolean {
  if (token.startsWith("@")) {
    const [org, team, extra] = token.slice(1).split("/");
    if (extra !== undefined) return false;
    if (team === undefined) return NAME.test(org ?? "");
    return NAME.test(org ?? "") && NAME.test(team);
  }
  const at = token.indexOf("@");
  if (at <= 0) return false;
  const domain = token.slice(at + 1);
  return domain.includes(".") && !domain.startsWith(".") && !/\s/.test(token);
}

export function teamSlug(owner: string): string | null {
  if (!owner.startsWith("@")) return null;
  const parts = owner.slice(1).split("/");
  return parts.length === 2 ? (parts[1] ?? null) : null;
}

export function slugify(name: string): string {
  let slug = "";
  for (const char of name) {
    if (/[A-Za-z0-9]/.test(char)) slug += char.toLowerCase();
    else if (slug !== "" && !slug.endsWith("-")) slug += "-";
  }
  return slug.replace(/-+$/, "");
}

const hasTeam = (owners: string[]) => owners.some((owner) => teamSlug(owner) !== null);

function teamApproves(owners: string[], teamNames: string[]): boolean {
  const slugs = teamNames.map(slugify);
  return owners.some((owner) => {
    const team = teamSlug(owner)?.toLowerCase();
    return team !== undefined && slugs.includes(team);
  });
}

// ---------------------------------------------------------------------------
// Rows and authority

interface DecisionRow {
  owner_id: string;
  id: string;
  run_id: string;
  task_id: string | null;
  task_title: string | null;
  repo_id: string | null;
  kind: string;
  question: string;
  options: string;
  required_role: string | null;
  required_approvers: string;
  codeowners: string;
  snooze_until: string | null;
  snoozed_by: string | null;
  escalated_at: string | null;
  answer: string | null;
  answered_by: string | null;
  answered_at: string | null;
  created_at: string;
}

function publicDecision(row: DecisionRow) {
  return {
    id: row.id,
    run_id: row.run_id,
    task_id: row.task_id,
    kind: row.kind,
    question: row.question,
    options: JSON.parse(row.options) as string[],
    required_role: row.required_role,
    required_approvers: JSON.parse(row.required_approvers) as string[],
    codeowners: JSON.parse(row.codeowners) as string[],
    snooze_until: row.snooze_until,
    escalated_at: row.escalated_at,
    answer: row.answer,
    answered_by: row.answered_by,
    answered_at: row.answered_at,
    created_at: row.created_at,
  };
}

/** How the caller stands in the owner. */
interface Authority {
  personId: string;
  /** Their own personal owner. */
  own: boolean;
  rank: number;
  /** Bridge teams they are in, in the owner's organization. */
  teams: string[];
}

async function authority(db: D1Database, personId: string, found: OwnerAccess): Promise<Authority> {
  const own = found.owner.kind === "person";
  const orgAdmin = found.orgRole === "org_owner" || found.orgRole === "org_admin";
  const rank = Math.max(found.role ? HELD_RANK[found.role] : 0, orgAdmin && found.owner.kind !== "person" ? 3 : 0);
  let teams: string[] = [];
  if (found.owner.org_id !== null) {
    const { results } = await db
      .prepare(
        `SELECT o.name FROM memberships m JOIN owners o ON o.id = m.owner_id
          WHERE m.person_id = ?1 AND o.kind = 'team' AND o.org_id = ?2 AND o.deleted_at IS NULL`,
      )
      .bind(personId, found.owner.org_id)
      .all<{ name: string }>();
    teams = results.map((row) => row.name);
  }
  return { personId, own, rank, teams };
}

/** The role a card asks for: its own, or admin when its code owners are all people. */
function effectiveRole(row: DecisionRow): string | null {
  const codeowners = JSON.parse(row.codeowners) as string[];
  return row.required_role ?? (codeowners.length > 0 && !hasTeam(codeowners) ? "admin" : null);
}

export function mayAnswer(row: DecisionRow, who: Authority): boolean {
  const holds = (role: string) => who.own || who.rank >= (REQUIRED_RANK[role] ?? Number.POSITIVE_INFINITY);
  if (row.escalated_at !== null && holds("admin")) return true;
  const approvers = JSON.parse(row.required_approvers) as string[];
  if (approvers.length > 0 && !approvers.includes(`person:${who.personId}`)) return false;
  const role = effectiveRole(row);
  if (role !== null && !holds(role)) return false;
  const codeowners = JSON.parse(row.codeowners) as string[];
  if (hasTeam(codeowners) && !who.own && !teamApproves(codeowners, who.teams)) return false;
  return true;
}

function blockedReason(row: DecisionRow): string {
  const codeowners = JSON.parse(row.codeowners) as string[];
  if (hasTeam(codeowners)) return `Needs a member of ${codeowners.filter((owner) => teamSlug(owner) !== null).join(" or ")}.`;
  const role = effectiveRole(row);
  return role ? `Needs the ${role} role.` : "Only the people named on this card can answer it.";
}

async function access(ctx: Context): Promise<OwnerAccess> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const found = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!found) throw notFound();
  return found;
}

const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Input

function text(value: unknown, where: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw badRequest(`${where}: expected text`);
  return value;
}

function optionalText(value: unknown, where: string, max = MAX_TEXT): string | null {
  return value === undefined || value === null ? null : text(value, where, max);
}

function id(value: unknown, where: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw badRequest(`${where}: expected an id`);
  return value;
}

function optionalId(value: unknown, where: string): string | null {
  return value === undefined || value === null ? null : id(value, where);
}

function stamp(value: unknown, where: string): string {
  if (typeof value !== "string" || !STAMP.test(value) || Number.isNaN(Date.parse(value))) throw badRequest(`${where}: expected a UTC time`);
  return value;
}

function optionalStamp(value: unknown, where: string): string | null {
  return value === undefined || value === null ? null : stamp(value, where);
}

function list(value: unknown, where: string, check: (item: string) => boolean): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST) throw badRequest(`${where}: expected a short list`);
  return value.map((item, index) => {
    if (typeof item !== "string" || !check(item)) throw badRequest(`${where}[${index}]: not allowed`);
    return item;
  });
}

interface RunInput {
  id: string;
  title: string;
  stage: string;
  overlay: string;
  spent_cents: number;
}

interface DecisionInput {
  id: string;
  run_id: string;
  task_id: string | null;
  task_title: string | null;
  repo_id: string | null;
  kind: string;
  question: string;
  options: string[];
  required_role: string | null;
  required_approvers: string[];
  codeowners: string[];
  snooze_until: string | null;
  escalated_at: string | null;
  answer: string | null;
  answered_by: string | null;
  answered_at: string | null;
  created_at: string;
}

function parseRun(value: unknown, where: string): RunInput {
  const run = strictObject(value, ["id", "title", "stage", "overlay", "spent_cents"], where);
  const stage = String(run.stage);
  const overlay = String(run.overlay);
  if (!STAGES.has(stage)) throw badRequest(`${where}.stage: unknown`);
  if (!OVERLAYS.has(overlay)) throw badRequest(`${where}.overlay: unknown`);
  const spent = run.spent_cents ?? 0;
  if (typeof spent !== "number" || !Number.isSafeInteger(spent) || spent < 0) throw badRequest(`${where}.spent_cents: expected cents`);
  return { id: id(run.id, `${where}.id`), title: text(run.title, `${where}.title`, 500), stage, overlay, spent_cents: spent };
}

const DECISION_KEYS = [
  "id",
  "run_id",
  "task_id",
  "task_title",
  "repo_id",
  "kind",
  "question",
  "options",
  "required_role",
  "required_approvers",
  "codeowners",
  "snooze_until",
  "escalated_at",
  "answer",
  "answered_by",
  "answered_at",
  "created_at",
];

function parseDecision(value: unknown, where: string): DecisionInput {
  const card = strictObject(value, DECISION_KEYS, where);
  const options = list(card.options, `${where}.options`, (option) => option.trim() !== "" && option.length <= 500);
  if (options.length === 0) throw badRequest(`${where}.options: expected at least one`);
  const role = optionalText(card.required_role, `${where}.required_role`, 64);
  if (role !== null && REQUIRED_RANK[role] === undefined) throw badRequest(`${where}.required_role: unknown`);
  const answer = optionalText(card.answer, `${where}.answer`, 500);
  if (answer !== null && !options.includes(answer)) throw badRequest(`${where}.answer: not an option`);
  const answeredBy = card.answered_by === undefined || card.answered_by === null ? null : String(card.answered_by);
  if (answeredBy !== null && !ACTOR.test(answeredBy)) throw badRequest(`${where}.answered_by: not an actor`);
  return {
    id: id(card.id, `${where}.id`),
    run_id: id(card.run_id, `${where}.run_id`),
    task_id: optionalId(card.task_id, `${where}.task_id`),
    task_title: optionalText(card.task_title, `${where}.task_title`, 500),
    repo_id: optionalText(card.repo_id, `${where}.repo_id`, 200),
    kind: text(card.kind, `${where}.kind`, 64),
    question: text(card.question, `${where}.question`),
    options,
    required_role: role,
    required_approvers: list(card.required_approvers, `${where}.required_approvers`, (actor) => ACTOR.test(actor)),
    codeowners: list(card.codeowners, `${where}.codeowners`, isOwner),
    snooze_until: optionalStamp(card.snooze_until, `${where}.snooze_until`),
    escalated_at: optionalStamp(card.escalated_at, `${where}.escalated_at`),
    answer,
    answered_by: answeredBy,
    answered_at: optionalStamp(card.answered_at, `${where}.answered_at`),
    created_at: stamp(card.created_at, `${where}.created_at`),
  };
}

// ---------------------------------------------------------------------------
// Handlers

/**
 * POST /v1/owners/:owner_id/factory/sync from a registered device of anyone
 * in the owner: upsert their runs and cards. A run belongs to the person who
 * first synced it; nobody else may sync it or its cards. The desktop runs the
 * work, so an answer it sends is what happened: when someone answered here in
 * the same minute, the desktop's answer stands. Without one, an answer given
 * here is kept. The reply carries answers given here that the desktop has not
 * applied yet, and the cloud's snoozes and escalations.
 */
export async function syncFactory(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  const body = strictObject(await readJson(ctx.request), ["runs", "decisions"], "body");
  const rawRuns = body.runs ?? [];
  const rawDecisions = body.decisions ?? [];
  if (!Array.isArray(rawRuns) || rawRuns.length > MAX_RUNS) throw badRequest(`runs: at most ${MAX_RUNS}`);
  if (!Array.isArray(rawDecisions) || rawDecisions.length > MAX_DECISIONS) throw badRequest(`decisions: at most ${MAX_DECISIONS}`);
  const runs = rawRuns.map((run, index) => parseRun(run, `runs[${index}]`));
  const decisions = rawDecisions.map((raw, index) => parseDecision(raw, `decisions[${index}]`));
  const db = ctx.env.DB;
  const ownerId = found.owner.id;
  const personId = ctx.caller.personId;
  const now = iso(ctx.now);

  // Every run named must be new or the caller's.
  const named = [...new Set([...runs.map((run) => run.id), ...decisions.map((decision) => decision.run_id)])];
  const known = new Map<string, string>();
  for (let start = 0; start < named.length; start += 50) {
    const chunk = named.slice(start, start + 50);
    const { results } = await db
      .prepare(`SELECT id, person_id FROM factory_runs WHERE owner_id = ?1 AND id IN (${chunk.map((_, index) => `?${index + 2}`).join(", ")})`)
      .bind(ownerId, ...chunk)
      .all<{ id: string; person_id: string }>();
    for (const row of results) known.set(row.id, row.person_id);
  }
  const syncing = new Set(runs.map((run) => run.id));
  for (const runId of named) {
    const holder = known.get(runId);
    if (holder !== undefined && holder !== personId) throw new HttpError(409, "run_conflict");
    if (holder === undefined && !syncing.has(runId)) throw badRequest("decisions: a card names a run that was never synced");
  }

  const statements: D1PreparedStatement[] = runs.map((run) =>
    db
      .prepare(
        `INSERT INTO factory_runs (owner_id, id, person_id, title, stage, overlay, spent_cents, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (owner_id, id) DO UPDATE SET title = excluded.title, stage = excluded.stage,
           overlay = excluded.overlay, spent_cents = excluded.spent_cents, updated_at = excluded.updated_at
         WHERE factory_runs.person_id = excluded.person_id`,
      )
      .bind(ownerId, run.id, personId, run.title, run.stage, run.overlay, run.spent_cents, now),
  );
  for (const decision of decisions) {
    statements.push(
      db
        .prepare(
          `INSERT INTO factory_decisions (owner_id, id, run_id, task_id, task_title, repo_id, kind, question, options,
             required_role, required_approvers, codeowners, snooze_until, escalated_at, answer, answered_by, answered_at,
             undelivered, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 0, ?18, ?19)
           ON CONFLICT (owner_id, id) DO UPDATE SET
             task_title = excluded.task_title, repo_id = excluded.repo_id, question = excluded.question,
             options = excluded.options, required_role = excluded.required_role,
             required_approvers = excluded.required_approvers, codeowners = excluded.codeowners,
             snooze_until = CASE WHEN factory_decisions.snoozed_by IS NOT NULL THEN factory_decisions.snooze_until ELSE excluded.snooze_until END,
             escalated_at = COALESCE(factory_decisions.escalated_at, excluded.escalated_at),
             answered_by = CASE WHEN excluded.answer IS NULL THEN factory_decisions.answered_by ELSE excluded.answered_by END,
             answered_at = CASE WHEN excluded.answer IS NULL THEN factory_decisions.answered_at ELSE excluded.answered_at END,
             answer = COALESCE(excluded.answer, factory_decisions.answer),
             undelivered = CASE WHEN excluded.answer IS NOT NULL THEN 0 ELSE factory_decisions.undelivered END,
             updated_at = excluded.updated_at
           WHERE factory_decisions.run_id = excluded.run_id`,
        )
        .bind(
          ownerId,
          decision.id,
          decision.run_id,
          decision.task_id,
          decision.task_title,
          decision.repo_id,
          decision.kind,
          decision.question,
          JSON.stringify(decision.options),
          decision.required_role,
          JSON.stringify(decision.required_approvers),
          JSON.stringify(decision.codeowners),
          decision.snooze_until,
          decision.escalated_at,
          decision.answer,
          decision.answer === null ? null : decision.answered_by,
          decision.answer === null ? null : decision.answered_at,
          decision.created_at,
          now,
        ),
    );
  }
  if (statements.length > 0) await db.batch(statements);

  const { results: answered } = await db
    .prepare(
      `SELECT d.id, d.answer, d.answered_by, d.answered_at FROM factory_decisions d
         JOIN factory_runs r ON r.owner_id = d.owner_id AND r.id = d.run_id
        WHERE d.owner_id = ?1 AND r.person_id = ?2 AND d.undelivered = 1
        ORDER BY d.answered_at, d.id LIMIT ?3`,
    )
    .bind(ownerId, personId, MAX_DECISIONS)
    .all<{ id: string; answer: string; answered_by: string; answered_at: string }>();
  const { results: held } = await db
    .prepare(
      `SELECT d.id, d.snooze_until, d.escalated_at FROM factory_decisions d
         JOIN factory_runs r ON r.owner_id = d.owner_id AND r.id = d.run_id
        WHERE d.owner_id = ?1 AND r.person_id = ?2 AND d.answered_at IS NULL
          AND (d.snoozed_by IS NOT NULL OR d.escalated_at IS NOT NULL)
        ORDER BY d.id LIMIT ?3`,
    )
    .bind(ownerId, personId, MAX_DECISIONS)
    .all<{ id: string; snooze_until: string | null; escalated_at: string | null }>();
  return json(200, { resolutions: answered, cards: held });
}

const escalatedFirst = (card: { decision: { escalated_at: string | null } }) => (card.decision.escalated_at === null ? 0 : 1);

const OPEN_RUN = "r.stage != 'done' AND r.overlay NOT IN ('stopped', 'failed')";

/** GET /v1/owners/:owner_id/factory/inbox: the owner's open cards, grouped, with what the caller may do. */
export async function factoryInbox(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["repo_id"]);
  const found = await access(ctx);
  const who = await authority(ctx.env.DB, ctx.caller.personId, found);
  const repo = query.get("repo_id") ?? null;
  const { results } = await ctx.env.DB.prepare(
    `SELECT d.*, r.title AS run_title FROM factory_decisions d
       JOIN factory_runs r ON r.owner_id = d.owner_id AND r.id = d.run_id
      WHERE d.owner_id = ?1 AND d.answered_at IS NULL AND ${OPEN_RUN} AND (?2 IS NULL OR d.repo_id = ?2)
      ORDER BY d.created_at, d.id LIMIT ?3`,
  )
    .bind(found.owner.id, repo, MAX_DECISIONS)
    .all<DecisionRow & { run_title: string }>();
  const now = iso(ctx.now);
  const cards = results.map((row) => {
    const can = mayAnswer(row, who);
    const snoozed = row.snooze_until !== null && row.snooze_until > now;
    return {
      group: snoozed ? "snoozed" : BLOCKING_KINDS.has(row.kind) ? "blocked" : "needsApproval",
      run_id: row.run_id,
      title: row.run_title,
      task_id: row.task_id,
      task_title: row.task_title,
      repo_id: row.repo_id,
      decision: publicDecision(row),
      can_resolve: can,
      blocked_reason: can ? null : blockedReason(row),
      since: row.snooze_until !== null && !snoozed ? row.snooze_until : row.created_at,
    };
  });
  cards.sort((a, b) => escalatedFirst(b) - escalatedFirst(a) || a.since.localeCompare(b.since) || a.run_id.localeCompare(b.run_id));
  return json(200, { cards });
}

/** The card in the path, with its run's state; 404 outside the owner. */
async function openCard(ctx: Context, found: OwnerAccess): Promise<DecisionRow & { stage: string; overlay: string }> {
  const decisionId = ctx.params[1] ?? "";
  if (!ID.test(decisionId)) throw notFound();
  const row = await ctx.env.DB.prepare(
    `SELECT d.*, r.stage, r.overlay FROM factory_decisions d
       JOIN factory_runs r ON r.owner_id = d.owner_id AND r.id = d.run_id
      WHERE d.owner_id = ?1 AND d.id = ?2`,
  )
    .bind(found.owner.id, decisionId)
    .first<DecisionRow & { stage: string; overlay: string }>();
  if (!row) throw notFound();
  if (row.answer !== null) throw new HttpError(409, "already_answered");
  if (row.stage === "done" || row.overlay === "stopped" || row.overlay === "failed") throw new HttpError(409, "run_terminal");
  return row;
}

async function audited(ctx: Context, found: OwnerAccess, detail: Record<string, unknown>): Promise<void> {
  if (found.owner.org_id === null) return;
  await auditStatement(
    ctx.env.DB,
    { action: "factory.decision", targetId: found.owner.id, detail },
    { personId: ctx.caller.personId, deviceId: ctx.deviceId },
    iso(ctx.now),
    "1 = 1",
  ).run();
}

async function reread(ctx: Context, ownerId: string, decisionId: string): Promise<DecisionRow> {
  const row = await ctx.env.DB.prepare("SELECT * FROM factory_decisions WHERE owner_id = ?1 AND id = ?2").bind(ownerId, decisionId).first<DecisionRow>();
  if (!row) throw notFound();
  return row;
}

/** POST .../factory/decisions/:id/resolve {answer}: only someone who may answer. */
export async function resolveFactoryDecision(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  const body = strictObject(await readJson(ctx.request), ["answer"], "body");
  const row = await openCard(ctx, found);
  const answer = typeof body.answer === "string" ? body.answer.trim() : "";
  const options = JSON.parse(row.options) as string[];
  if (!options.includes(answer)) throw new HttpError(400, "not_an_option");
  if (!mayAnswer(row, await authority(ctx.env.DB, ctx.caller.personId, found))) throw new HttpError(403, "not_an_approver");
  const answeredBy = `person:${ctx.caller.personId}`;
  const result = await ctx.env.DB.prepare(
    `UPDATE factory_decisions SET answer = ?3, answered_by = ?4, answered_at = ?5, undelivered = 1, snooze_until = NULL, updated_at = ?5
      WHERE owner_id = ?1 AND id = ?2 AND answer IS NULL`,
  )
    .bind(found.owner.id, row.id, answer, answeredBy, iso(ctx.now))
    .run();
  if (result.meta.changes === 0) throw new HttpError(409, "already_answered");
  await audited(ctx, found, { event: "resolved", decision_id: row.id, run_id: row.run_id, answer });
  return json(200, { decision: publicDecision(await reread(ctx, found.owner.id, row.id)) });
}

/** POST .../factory/decisions/:id/snooze {until}: only someone who may answer, for up to 7 days. */
export async function snoozeFactoryDecision(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  const body = strictObject(await readJson(ctx.request), ["until"], "body");
  const row = await openCard(ctx, found);
  const until = typeof body.until === "string" ? Date.parse(body.until) : Number.NaN;
  if (!Number.isFinite(until) || until <= ctx.now || until > ctx.now + MAX_SNOOZE_DAYS * 86_400_000) {
    throw badRequest(`until: within ${MAX_SNOOZE_DAYS} days from now`);
  }
  if (!mayAnswer(row, await authority(ctx.env.DB, ctx.caller.personId, found))) throw new HttpError(403, "not_an_approver");
  await ctx.env.DB.prepare(
    "UPDATE factory_decisions SET snooze_until = ?3, snoozed_by = ?4, updated_at = ?5 WHERE owner_id = ?1 AND id = ?2 AND answer IS NULL",
  )
    .bind(found.owner.id, row.id, iso(until), `person:${ctx.caller.personId}`, iso(ctx.now))
    .run();
  await audited(ctx, found, { event: "snoozed", decision_id: row.id, run_id: row.run_id, until: iso(until) });
  return json(200, { decision: publicDecision(await reread(ctx, found.owner.id, row.id)) });
}

/** POST .../factory/decisions/:id/escalate: anyone in the owner raises the card to admins, once. */
export async function escalateFactoryDecision(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  const row = await openCard(ctx, found);
  if (row.escalated_at === null) {
    await ctx.env.DB.prepare(
      `UPDATE factory_decisions SET escalated_at = ?3, snooze_until = NULL, snoozed_by = NULL, updated_at = ?3
        WHERE owner_id = ?1 AND id = ?2 AND escalated_at IS NULL`,
    )
      .bind(found.owner.id, row.id, iso(ctx.now))
      .run();
    await audited(ctx, found, { event: "escalated", decision_id: row.id, run_id: row.run_id, reason: "manual" });
  }
  return json(200, { decision: publicDecision(await reread(ctx, found.owner.id, row.id)) });
}

/**
 * The cron: bring back snoozed cards that are due and escalate cards past
 * the SLA, across every owner. Returns how many cards changed.
 */
export async function sweepFactory(env: Env, now: number): Promise<{ resurfaced: number; escalated: number }> {
  const at = iso(now);
  const due = iso(now - DECISION_SLA_HOURS * 3_600_000);
  const open = `answered_at IS NULL AND EXISTS (SELECT 1 FROM factory_runs r WHERE r.owner_id = factory_decisions.owner_id
                  AND r.id = factory_decisions.run_id AND ${OPEN_RUN})`;
  const { results: woken } = await env.DB.prepare(
    `SELECT owner_id, id, run_id FROM factory_decisions WHERE ${open} AND snooze_until IS NOT NULL AND snooze_until <= ?1 LIMIT ?2`,
  )
    .bind(at, SWEEP_LIMIT)
    .all<{ owner_id: string; id: string; run_id: string }>();
  const { results: overdue } = await env.DB.prepare(
    `SELECT owner_id, id, run_id FROM factory_decisions
      WHERE ${open} AND escalated_at IS NULL AND (snooze_until IS NULL OR snooze_until <= ?1) AND created_at <= ?2 LIMIT ?3`,
  )
    .bind(at, due, SWEEP_LIMIT)
    .all<{ owner_id: string; id: string; run_id: string }>();
  const system = { personId: null, deviceId: null };
  const statements: D1PreparedStatement[] = [];
  for (const row of woken) {
    statements.push(
      env.DB.prepare("UPDATE factory_decisions SET snooze_until = NULL, snoozed_by = NULL, updated_at = ?3 WHERE owner_id = ?1 AND id = ?2")
        .bind(row.owner_id, row.id, at),
      auditStatement(env.DB, { action: "factory.decision", targetId: row.owner_id, detail: { event: "resurfaced", decision_id: row.id, run_id: row.run_id } }, system, at, "o.org_id IS NOT NULL"),
    );
  }
  for (const row of overdue) {
    statements.push(
      env.DB.prepare(
        "UPDATE factory_decisions SET escalated_at = ?3, snooze_until = NULL, snoozed_by = NULL, updated_at = ?3 WHERE owner_id = ?1 AND id = ?2 AND escalated_at IS NULL",
      ).bind(row.owner_id, row.id, at),
      auditStatement(env.DB, { action: "factory.decision", targetId: row.owner_id, detail: { event: "escalated", decision_id: row.id, run_id: row.run_id, reason: "sla" } }, system, at, "o.org_id IS NOT NULL"),
    );
  }
  if (statements.length > 0) await env.DB.batch(statements);
  return { resurfaced: woken.length, escalated: overdue.length };
}
