import { auditStatement, getOrgAccess, ownerAccess, parsePolicy, type OrgAccess, type OwnerAccess } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound, unauthorized } from "./http";
import { publicPolicy } from "./policy";
import type { PublicContext } from "./companion";
import type { Context } from "./routes";
import { ORG_ID, OWNER_ID, readJson, strictObject, strictQuery } from "./validate";

/**
 * Factory runners: machines an organization runs in its own network that do
 * Factory work for its owners. The design follows Buildkite's agent API and
 * GitHub Actions self-hosted runners: an org admin mints a one-hour,
 * single-use registration token; the runner trades it for its own secret;
 * from then on every call is outbound from the runner (heartbeat, claim,
 * renew, complete), so a VPC needs no inbound hole. A claimed job is leased
 * for `LEASE_SECONDS` and fenced by an epoch bumped on every claim: a runner
 * that went silent and lost its lease cannot renew or complete it.
 *
 * Tokens and secrets are stored as SHA-256 hashes. Every query is keyed by
 * the organization, so one organization's runners, jobs and tokens are a 404
 * to another's.
 */

export const LEASE_SECONDS = 60;
export const ONLINE_SECONDS = 90;
export const REGISTRATION_TOKEN_SECONDS = 3600;

export const RUNNER_PROVIDERS = ["container", "vpcRunner", "cloudMicrovm"] as const;
export const CREDENTIAL_SOURCES = ["api_key", "cloud_provider", "subscription"] as const;
type Provider = (typeof RUNNER_PROVIDERS)[number];
type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

const RUNNER_ID = /^rnr_[0-9a-f]{32}$/;
const JOB_ID = /^job_[0-9a-f]{32}$/;
const TOKEN = /^brt1\.([A-Za-z0-9_-]{43})$/;
const RUNNER_SECRET = /^Bearer brn1\.(rnr_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const LABEL = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_LABELS = 16;
const MAX_COMMANDS = 32;
const MAX_COMMAND_CHARS = 8192;
const MAX_OUTPUT_CHARS = 65_536;
const MAX_TIMEOUT_SECONDS = 86_400;
const DEFAULT_TIMEOUT_SECONDS = 3600;

const iso = (ms: number) => new Date(ms).toISOString();
const SYSTEM = { personId: null, deviceId: null };

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const credentialPolicyViolation = () =>
  new HttpError(
    403,
    "credential_policy_violation",
    "Your organization's Factory policy does not allow consumer subscriptions on runners.",
  );
const leaseLost = () => new HttpError(409, "lease_lost", "Another runner holds this job now.");

// ---------------------------------------------------------------- input

function text(value: unknown, max: number, where: string): string {
  if (typeof value !== "string") throw badRequest(`${where}: expected a string`);
  if (value.length === 0 || value.length > max) throw badRequest(`${where}: 1 to ${max} characters`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw badRequest(`${where}: no control characters`);
  }
  return value;
}

/** Program text: any characters but NUL, up to `max`. */
function program(value: unknown, max: number, where: string, allowEmpty = false): string {
  if (typeof value !== "string") throw badRequest(`${where}: expected a string`);
  if ((!allowEmpty && value.length === 0) || value.length > max) throw badRequest(`${where}: at most ${max} characters`);
  if (value.includes("\u0000")) throw badRequest(`${where}: no NUL characters`);
  return value;
}

function int(value: unknown, min: number, max: number, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw badRequest(`${where}: a whole number from ${min} to ${max}`);
  }
  return value;
}

/** A set drawn from `allowed`: unique, at least one, sorted. */
function choices<T extends string>(value: unknown, allowed: readonly T[], where: string): T[] {
  if (!Array.isArray(value) || value.length === 0) throw badRequest(`${where}: a non-empty list`);
  for (const item of value) {
    if (!allowed.includes(item as T)) throw badRequest(`${where}: each one of ${allowed.join(", ")}`);
  }
  if (new Set(value).size !== value.length) throw badRequest(`${where}: duplicate entry`);
  return (value as T[]).toSorted();
}

function labels(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LABELS) throw badRequest(`${where}: a list of at most ${MAX_LABELS}`);
  const out = value.map((label, index) => {
    if (typeof label !== "string" || !LABEL.test(label)) {
      throw badRequest(`${where}[${index}]: lowercase letters, digits, dots, dashes, colons and underscores`);
    }
    return label;
  });
  if (new Set(out).size !== out.length) throw badRequest(`${where}: duplicate label`);
  return out.toSorted();
}

interface RegisterInput {
  token: string;
  name: string;
  labels: string[];
  providers: Provider[];
  credential_sources: CredentialSource[];
}

function parseRegister(body: unknown): RegisterInput {
  const obj = strictObject(body, ["token", "name", "labels", "providers", "credential_sources"], "body");
  const token = typeof obj.token === "string" ? TOKEN.exec(obj.token) : null;
  if (!token) throw badRequest("body.token: not a registration token");
  return {
    token: obj.token as string,
    name: text(obj.name, 80, "body.name"),
    labels: labels(obj.labels, "body.labels"),
    providers: choices(obj.providers, RUNNER_PROVIDERS, "body.providers"),
    credential_sources: choices(obj.credential_sources, CREDENTIAL_SOURCES, "body.credential_sources"),
  };
}

export interface JobSpec {
  commands: string[];
  timeout_seconds: number;
  repo?: string;
  base_sha?: string;
  image?: string;
}

function parseSpec(value: unknown): JobSpec {
  const obj = strictObject(value, ["commands", "timeout_seconds", "repo", "base_sha", "image"], "body.spec");
  if (!Array.isArray(obj.commands) || obj.commands.length === 0 || obj.commands.length > MAX_COMMANDS) {
    throw badRequest(`body.spec.commands: 1 to ${MAX_COMMANDS} commands`);
  }
  const spec: JobSpec = {
    commands: obj.commands.map((command, index) => program(command, MAX_COMMAND_CHARS, `body.spec.commands[${index}]`)),
    timeout_seconds:
      obj.timeout_seconds === undefined
        ? DEFAULT_TIMEOUT_SECONDS
        : int(obj.timeout_seconds, 1, MAX_TIMEOUT_SECONDS, "body.spec.timeout_seconds"),
  };
  if (obj.repo !== undefined) spec.repo = text(obj.repo, 512, "body.spec.repo");
  if (obj.base_sha !== undefined) {
    if (typeof obj.base_sha !== "string" || !SHA.test(obj.base_sha)) throw badRequest("body.spec.base_sha: a commit sha");
    spec.base_sha = obj.base_sha;
  }
  if (obj.image !== undefined) spec.image = text(obj.image, 256, "body.spec.image");
  return spec;
}

interface JobInput {
  run_id: string;
  task_id: string;
  attempt: number;
  sandbox: Provider;
  labels: string[];
  spec: JobSpec;
}

function parseJob(body: unknown): JobInput {
  const obj = strictObject(body, ["run_id", "task_id", "attempt", "sandbox", "labels", "spec"], "body");
  for (const key of ["run_id", "task_id"] as const) {
    if (typeof obj[key] !== "string" || !ID.test(obj[key])) throw badRequest(`body.${key}: malformed`);
  }
  if (!RUNNER_PROVIDERS.includes(obj.sandbox as Provider)) {
    throw badRequest(`body.sandbox: one of ${RUNNER_PROVIDERS.join(", ")}`);
  }
  return {
    run_id: obj.run_id as string,
    task_id: obj.task_id as string,
    attempt: int(obj.attempt, 1, 1000, "body.attempt"),
    sandbox: obj.sandbox as Provider,
    labels: labels(obj.labels, "body.labels"),
    spec: parseSpec(obj.spec),
  };
}

function parseEpoch(body: Record<string, unknown>): number {
  return int(body.epoch, 1, Number.MAX_SAFE_INTEGER, "body.epoch");
}

interface CommandOutput {
  command: string;
  exit_code: number;
  output: string;
}

interface Completion {
  epoch: number;
  status: "completed" | "failed";
  result: { exit_code: number | null; error: string | null; outputs: CommandOutput[] };
  sandbox_digest: string | null;
}

function parseCompletion(body: unknown): Completion {
  const obj = strictObject(body, ["epoch", "status", "exit_code", "error", "outputs", "sandbox_digest"], "body");
  const epoch = parseEpoch(obj);
  if (obj.status !== "completed" && obj.status !== "failed") throw badRequest("body.status: completed or failed");
  const rawOutputs = obj.outputs ?? [];
  if (!Array.isArray(rawOutputs) || rawOutputs.length > MAX_COMMANDS) {
    throw badRequest(`body.outputs: at most ${MAX_COMMANDS}`);
  }
  const outputs = rawOutputs.map((raw, index) => {
    const out = strictObject(raw, ["command", "exit_code", "output"], `body.outputs[${index}]`);
    return {
      command: program(out.command, MAX_COMMAND_CHARS, `body.outputs[${index}].command`),
      exit_code: int(out.exit_code, -255, 255, `body.outputs[${index}].exit_code`),
      output: program(out.output, MAX_OUTPUT_CHARS, `body.outputs[${index}].output`, true),
    };
  });
  let exitCode: number | null = null;
  let error: string | null = null;
  if (obj.status === "completed") {
    exitCode = int(obj.exit_code, -255, 255, "body.exit_code");
    if (obj.error !== undefined) throw badRequest("body.error: only a failed job has one");
  } else {
    error = text(obj.error, 2000, "body.error");
    if (obj.exit_code !== undefined && obj.exit_code !== null) throw badRequest("body.exit_code: a failed job has none");
  }
  const digest = obj.sandbox_digest ?? null;
  if (digest !== null && (typeof digest !== "string" || !DIGEST.test(digest))) {
    throw badRequest("body.sandbox_digest: sha256:<64 hex> or null");
  }
  return { epoch, status: obj.status, result: { exit_code: exitCode, error, outputs }, sandbox_digest: digest };
}

// ---------------------------------------------------------------- views

interface RunnerRow {
  id: string;
  org_id: string;
  name: string;
  labels: string;
  providers: string;
  credential_sources: string;
  registered_at: string;
  last_seen_at: string | null;
}

function runnerView(row: RunnerRow, now: number) {
  const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : Number.NaN;
  return {
    id: row.id,
    name: row.name,
    labels: JSON.parse(row.labels) as string[],
    providers: JSON.parse(row.providers) as Provider[],
    credential_sources: JSON.parse(row.credential_sources) as CredentialSource[],
    registered_at: row.registered_at,
    last_seen_at: row.last_seen_at,
    online: Number.isFinite(seen) && now - seen <= ONLINE_SECONDS * 1000,
  };
}

interface JobRow {
  id: string;
  org_id: string;
  owner_id: string;
  run_id: string;
  task_id: string;
  attempt: number;
  sandbox: Provider;
  labels: string;
  spec: string;
  state: "queued" | "leased" | "completed" | "failed";
  runner_id: string | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  result: string | null;
  sandbox_digest: string | null;
  created_at: string;
  completed_at: string | null;
}

/** A job as the desktop that queued it reads it. */
function jobView(row: JobRow) {
  return {
    id: row.id,
    owner_id: row.owner_id,
    run_id: row.run_id,
    task_id: row.task_id,
    attempt: row.attempt,
    sandbox: row.sandbox,
    labels: JSON.parse(row.labels) as string[],
    state: row.state,
    runner_id: row.runner_id,
    epoch: row.lease_epoch,
    lease_expires_at: row.lease_expires_at,
    result: row.result === null ? null : (JSON.parse(row.result) as unknown),
    sandbox_digest: row.sandbox_digest,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
}

/** A leased job as the runner holding it reads it: what to run, and the epoch to carry. */
function leaseView(row: JobRow) {
  return {
    id: row.id,
    run_id: row.run_id,
    task_id: row.task_id,
    attempt: row.attempt,
    sandbox: row.sandbox,
    labels: JSON.parse(row.labels) as string[],
    spec: JSON.parse(row.spec) as JobSpec,
    epoch: row.lease_epoch,
    lease_expires_at: row.lease_expires_at,
  };
}

// ---------------------------------------------------------------- access

async function orgFor(ctx: Context): Promise<OrgAccess> {
  const orgId = ctx.params[0] ?? "";
  if (!ORG_ID.test(orgId)) throw notFound();
  const access = await getOrgAccess(ctx.env.DB, ctx.caller.personId, orgId);
  if (!access) throw notFound();
  return access;
}

const ADMIN_ROLES: readonly string[] = ["org_owner", "org_admin"];

/** Minting is refused a member (403); the lists are not theirs to see (404), as for the audit log. */
async function orgAdmin(ctx: Context, hidden: boolean): Promise<OrgAccess> {
  const access = await orgFor(ctx);
  if (!ADMIN_ROLES.includes(access.role)) {
    if (hidden) throw notFound();
    throw new HttpError(403, "role_required");
  }
  return access;
}

async function ownerFor(ctx: Context): Promise<OwnerAccess> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!access) throw notFound();
  return access;
}

async function orgOwnerId(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT id FROM owners WHERE org_id = ?1 AND kind = 'org' AND deleted_at IS NULL")
    .bind(orgId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

function allowsSubscriptions(policy: string | null): boolean {
  return publicPolicy(parsePolicy(policy)).factory.allow_consumer_subscriptions === true;
}

interface Authenticated extends RunnerRow {
  policy: string | null;
}

/**
 * The runner a `brn1.<runner id>.<secret>` credential names, if it is the
 * one in the path, still registered, and its organization still exists.
 */
async function authenticateRunner(ctx: PublicContext): Promise<Authenticated> {
  const found = RUNNER_SECRET.exec(ctx.request.headers.get("authorization") ?? "");
  if (!found || found[1] !== ctx.params[0]) throw unauthorized();
  const runner = await ctx.env.DB.prepare(
    `SELECT r.id, r.org_id, r.name, r.labels, r.providers, r.credential_sources, r.registered_at, r.last_seen_at,
            r.secret_hash, o.policy
       FROM factory_runners r JOIN organizations o ON o.id = r.org_id AND o.deleted_at IS NULL
      WHERE r.id = ?1 AND r.revoked_at IS NULL`,
  )
    .bind(found[1])
    .first<Authenticated & { secret_hash: string }>();
  if (!runner || runner.secret_hash !== (await sha256Hex(found[2] ?? ""))) throw unauthorized();
  return runner;
}

/** Admission, again on every heartbeat and claim: the policy may have changed since registering. */
function admit(sources: readonly string[], policy: string | null): void {
  if (sources.includes("subscription") && !allowsSubscriptions(policy)) throw credentialPolicyViolation();
}

// ---------------------------------------------------------------- org admin

/** POST /v1/organizations/:org_id/factory/runner-tokens */
export async function createRunnerToken(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await orgAdmin(ctx, false);
  const token = `brt1.${randomSecret()}`;
  const id = `rtk_${randomHex(16)}`;
  const now = iso(ctx.now);
  const expires = iso(ctx.now + REGISTRATION_TOKEN_SECONDS * 1000);
  const db = ctx.env.DB;
  await db.batch([
    db
      .prepare(
        `INSERT INTO factory_runner_tokens (id, org_id, token_hash, created_by, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(id, access.org.id, await sha256Hex(token), ctx.caller.personId, now, expires),
    auditStatement(
      db,
      { action: "runner.token_create", targetId: access.orgOwnerId, detail: { token_id: id, expires_at: expires } },
      { personId: ctx.caller.personId, deviceId: ctx.deviceId },
      now,
      "changes() = 1",
    ),
  ]);
  return json(201, { id, token, expires_at: expires });
}

/** GET /v1/organizations/:org_id/factory/runners */
export async function listRunners(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await orgAdmin(ctx, true);
  const db = ctx.env.DB;
  const { results: runners } = await db
    .prepare(
      `SELECT id, org_id, name, labels, providers, credential_sources, registered_at, last_seen_at
         FROM factory_runners WHERE org_id = ?1 AND revoked_at IS NULL ORDER BY registered_at, id`,
    )
    .bind(access.org.id)
    .all<RunnerRow>();
  const { results: leases } = await db
    .prepare(
      `SELECT id, runner_id, run_id, task_id, attempt, lease_expires_at FROM factory_jobs
        WHERE org_id = ?1 AND state = 'leased' ORDER BY created_at, id`,
    )
    .bind(access.org.id)
    .all<{ id: string; runner_id: string; run_id: string; task_id: string; attempt: number; lease_expires_at: string }>();
  return json(200, {
    runners: runners.map((row) => ({
      ...runnerView(row, ctx.now),
      jobs: leases
        .filter((lease) => lease.runner_id === row.id)
        .map(({ runner_id: _runner, ...lease }) => lease),
    })),
  });
}

/** DELETE /v1/organizations/:org_id/factory/runners/:runner_id */
export async function revokeRunner(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await orgAdmin(ctx, true);
  const runnerId = ctx.params[1] ?? "";
  if (!RUNNER_ID.test(runnerId)) throw notFound();
  const db = ctx.env.DB;
  const found = await db
    .prepare("SELECT revoked_at FROM factory_runners WHERE id = ?1 AND org_id = ?2")
    .bind(runnerId, access.org.id)
    .first<{ revoked_at: string | null }>();
  if (!found) throw notFound();
  if (found.revoked_at !== null) return json(200, { revoked: true, requeued: 0 });
  const now = iso(ctx.now);
  const [, , requeued] = await db.batch([
    db
      .prepare("UPDATE factory_runners SET revoked_at = ?3 WHERE id = ?1 AND org_id = ?2 AND revoked_at IS NULL")
      .bind(runnerId, access.org.id, now),
    auditStatement(
      db,
      { action: "runner.revoke", targetId: access.orgOwnerId, detail: { runner_id: runnerId } },
      { personId: ctx.caller.personId, deviceId: ctx.deviceId },
      now,
      "changes() = 1",
    ),
    db
      .prepare(
        `UPDATE factory_jobs SET state = 'queued', runner_id = NULL, lease_expires_at = NULL, updated_at = ?3
          WHERE runner_id = ?1 AND org_id = ?2 AND state = 'leased'`,
      )
      .bind(runnerId, access.org.id, now),
  ]);
  return json(200, { revoked: true, requeued: requeued?.meta.changes ?? 0 });
}

// ---------------------------------------------------------------- runner

/** POST /v1/factory/runners/register: the token is the only credential. */
export async function registerRunner(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const input = parseRegister(await readJson(ctx.request));
  const db = ctx.env.DB;
  const now = iso(ctx.now);
  const tokenHash = await sha256Hex(input.token);
  const token = await db
    .prepare(
      `SELECT t.id, t.org_id, o.policy FROM factory_runner_tokens t
         JOIN organizations o ON o.id = t.org_id AND o.deleted_at IS NULL
        WHERE t.token_hash = ?1 AND t.used_at IS NULL AND t.expires_at > ?2`,
    )
    .bind(tokenHash, now)
    .first<{ id: string; org_id: string; policy: string | null }>();
  if (!token) throw new HttpError(401, "registration_token_invalid", "This registration token is used, expired or unknown.");
  // Refused before the token is spent, so the runner can be fixed and try again.
  admit(input.credential_sources, token.policy);
  const target = await orgOwnerId(db, token.org_id);
  if (!target) throw new HttpError(401, "registration_token_invalid");

  const runnerId = `rnr_${randomHex(16)}`;
  const secret = randomSecret();
  await db.batch([
    db
      .prepare(
        `UPDATE factory_runner_tokens SET used_at = ?2, runner_id = ?3
          WHERE id = ?1 AND used_at IS NULL AND expires_at > ?2`,
      )
      .bind(token.id, now, runnerId),
    db
      .prepare(
        `INSERT INTO factory_runners (id, org_id, name, labels, providers, credential_sources, secret_hash, registered_at, last_seen_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE changes() = 1`,
      )
      .bind(
        runnerId,
        token.org_id,
        input.name,
        JSON.stringify(input.labels),
        JSON.stringify(input.providers),
        JSON.stringify(input.credential_sources),
        await sha256Hex(secret),
        now,
      ),
    auditStatement(
      db,
      {
        action: "runner.register",
        targetId: target,
        detail: {
          runner_id: runnerId,
          token_id: token.id,
          name: input.name,
          labels: input.labels,
          providers: input.providers,
          credential_sources: input.credential_sources,
        },
      },
      SYSTEM,
      now,
      "changes() = 1",
    ),
  ]);
  const runner = await db
    .prepare(
      `SELECT id, org_id, name, labels, providers, credential_sources, registered_at, last_seen_at
         FROM factory_runners WHERE id = ?1`,
    )
    .bind(runnerId)
    .first<RunnerRow>();
  // Another registration spent the token first.
  if (!runner) throw new HttpError(401, "registration_token_invalid");
  return json(201, { runner: runnerView(runner, ctx.now), secret: `brn1.${runnerId}.${secret}` });
}

/** POST /v1/factory/runners/:runner_id/heartbeat */
export async function heartbeatRunner(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const runner = await authenticateRunner(ctx);
  admit(JSON.parse(runner.credential_sources) as string[], runner.policy);
  const now = iso(ctx.now);
  await ctx.env.DB.prepare("UPDATE factory_runners SET last_seen_at = ?2 WHERE id = ?1").bind(runner.id, now).run();
  return json(200, { runner: runnerView({ ...runner, last_seen_at: now }, ctx.now) });
}

/**
 * POST /v1/factory/runners/:runner_id/claim: lease the oldest job of the
 * runner's organization it can run (its sandbox among the runner's
 * providers, every label of it among the runner's), queued or with an
 * expired lease. One UPDATE picks and leases it, so two runners never get
 * the same job.
 */
export async function claimJob(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const runner = await authenticateRunner(ctx);
  admit(JSON.parse(runner.credential_sources) as string[], runner.policy);
  const db = ctx.env.DB;
  const now = iso(ctx.now);
  const expires = iso(ctx.now + LEASE_SECONDS * 1000);
  const [, claimed] = await db.batch([
    db.prepare("UPDATE factory_runners SET last_seen_at = ?2 WHERE id = ?1").bind(runner.id, now),
    db
      .prepare(
        `UPDATE factory_jobs
            SET state = 'leased', runner_id = ?2, lease_epoch = lease_epoch + 1, lease_expires_at = ?4, updated_at = ?3
          WHERE id = (
            SELECT j.id FROM factory_jobs j
             WHERE j.org_id = ?1
               AND (j.state = 'queued' OR (j.state = 'leased' AND j.lease_expires_at <= ?3))
               AND j.sandbox IN (SELECT value FROM json_each(?5))
               AND NOT EXISTS (SELECT 1 FROM json_each(j.labels) l WHERE l.value NOT IN (SELECT value FROM json_each(?6)))
             ORDER BY j.created_at, j.id
             LIMIT 1)
          RETURNING *`,
      )
      .bind(runner.org_id, runner.id, now, expires, runner.providers, runner.labels),
  ]);
  const row = (claimed?.results as JobRow[] | undefined)?.[0];
  return json(200, { job: row ? leaseView(row) : null });
}

/** The job in the runner's organization, or 404. */
async function runnerJob(ctx: PublicContext, runner: Authenticated): Promise<string> {
  const jobId = ctx.params[1] ?? "";
  if (!JOB_ID.test(jobId)) throw notFound();
  const found = await ctx.env.DB.prepare("SELECT id FROM factory_jobs WHERE id = ?1 AND org_id = ?2")
    .bind(jobId, runner.org_id)
    .first<{ id: string }>();
  if (!found) throw notFound();
  return jobId;
}

/** POST /v1/factory/runners/:runner_id/jobs/:job_id/renew */
export async function renewJob(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const runner = await authenticateRunner(ctx);
  const epoch = parseEpoch(strictObject(await readJson(ctx.request), ["epoch"], "body"));
  const jobId = await runnerJob(ctx, runner);
  const now = iso(ctx.now);
  const expires = iso(ctx.now + LEASE_SECONDS * 1000);
  const db = ctx.env.DB;
  const [renewed] = await db.batch([
    db
      .prepare(
        `UPDATE factory_jobs SET lease_expires_at = ?5, updated_at = ?4
          WHERE id = ?1 AND org_id = ?2 AND runner_id = ?3 AND lease_epoch = ?6 AND state = 'leased'`,
      )
      .bind(jobId, runner.org_id, runner.id, now, expires, epoch),
    db.prepare("UPDATE factory_runners SET last_seen_at = ?2 WHERE id = ?1").bind(runner.id, now),
  ]);
  if (renewed?.meta.changes !== 1) throw leaseLost();
  return json(200, { lease_expires_at: expires, epoch });
}

/** POST /v1/factory/runners/:runner_id/jobs/:job_id/complete */
export async function completeJob(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const runner = await authenticateRunner(ctx);
  const completion = parseCompletion(await readJson(ctx.request));
  const jobId = await runnerJob(ctx, runner);
  const now = iso(ctx.now);
  const db = ctx.env.DB;
  const [done] = await db.batch([
    db
      .prepare(
        `UPDATE factory_jobs
            SET state = ?5, result = ?6, sandbox_digest = ?7, completed_at = ?4, lease_expires_at = NULL, updated_at = ?4
          WHERE id = ?1 AND org_id = ?2 AND runner_id = ?3 AND lease_epoch = ?8 AND state = 'leased'
          RETURNING *`,
      )
      .bind(
        jobId,
        runner.org_id,
        runner.id,
        now,
        completion.status,
        JSON.stringify(completion.result),
        completion.sandbox_digest,
        completion.epoch,
      ),
    db.prepare("UPDATE factory_runners SET last_seen_at = ?2 WHERE id = ?1").bind(runner.id, now),
  ]);
  const row = (done?.results as JobRow[] | undefined)?.[0];
  if (!row) throw leaseLost();
  return json(200, { job: jobView(row) });
}

// ---------------------------------------------------------------- desktop

/**
 * POST /v1/owners/:owner_id/factory/jobs: queue a task for the
 * organization's runners. Idempotent by task and attempt: the same task and
 * attempt again answers the job already queued.
 */
export async function queueJob(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await ownerFor(ctx);
  const orgId = found.owner.org_id;
  if (orgId === null) {
    throw new HttpError(403, "organization_required", "Runners belong to an organization; this owner is outside one.");
  }
  const input = parseJob(await readJson(ctx.request));
  const db = ctx.env.DB;
  const now = iso(ctx.now);
  const inserted = await db
    .prepare(
      `INSERT INTO factory_jobs (id, org_id, owner_id, person_id, run_id, task_id, attempt, sandbox, labels, spec, state, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'queued', ?11, ?11)
       ON CONFLICT (owner_id, task_id, attempt) DO NOTHING`,
    )
    .bind(
      `job_${randomHex(16)}`,
      orgId,
      found.owner.id,
      ctx.caller.personId,
      input.run_id,
      input.task_id,
      input.attempt,
      input.sandbox,
      JSON.stringify(input.labels),
      JSON.stringify(input.spec),
      now,
    )
    .run();
  const row = await db
    .prepare("SELECT * FROM factory_jobs WHERE owner_id = ?1 AND task_id = ?2 AND attempt = ?3")
    .bind(found.owner.id, input.task_id, input.attempt)
    .first<JobRow>();
  if (!row) throw notFound();
  return json(inserted.meta.changes === 1 ? 201 : 200, { job: jobView(row) });
}

/** GET /v1/owners/:owner_id/factory/jobs/:job_id */
export async function readJob(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await ownerFor(ctx);
  const jobId = ctx.params[1] ?? "";
  if (!JOB_ID.test(jobId)) throw notFound();
  const row = await ctx.env.DB.prepare("SELECT * FROM factory_jobs WHERE owner_id = ?1 AND id = ?2")
    .bind(found.owner.id, jobId)
    .first<JobRow>();
  if (!row) throw notFound();
  return json(200, { job: jobView(row) });
}

// ---------------------------------------------------------------- cron

/** Return every expired lease to the queue; the next claim bumps its epoch. */
export async function requeueExpiredLeases(env: Env, now: number): Promise<number> {
  const at = iso(now);
  const result = await env.DB.prepare(
    `UPDATE factory_jobs SET state = 'queued', runner_id = NULL, lease_expires_at = NULL, updated_at = ?1
      WHERE state = 'leased' AND lease_expires_at <= ?1`,
  )
    .bind(at)
    .run();
  return result.meta.changes;
}
