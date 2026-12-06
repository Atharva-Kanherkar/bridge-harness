/**
 * Factory runners: registration tokens, admission by credential source,
 * leases fenced by an epoch, revocation, the cron, and isolation between
 * organizations.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMembership } from "../src/directory";
import worker from "../src/index";
import { call, callJson, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  return { ...(await signIn(key, sub, `${next("device")}_mac`)), sub };
}

interface Org {
  id: string;
  ownerId: string;
  owner: Person;
  admin: Person;
  member: Person;
}

async function organization(): Promise<Org> {
  const owner = await person("owner");
  const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  const ownerId = created.body.owner.id;
  const admin = await person("admin");
  const member = await person("member");
  const actor = { personId: owner.sub, deviceId: owner.device };
  const now = new Date().toISOString();
  await addMembership(env.DB, { ownerId, personId: admin.sub, role: "org_admin", source: "manual" }, actor, now);
  await addMembership(env.DB, { ownerId, personId: member.sub, role: "member", source: "manual" }, actor, now);
  return { id: created.body.organization.id, ownerId, owner, admin, member };
}

const as = (who: Person) => ({ token: who.token, device: who.device });

function mint(org: Org, who: Person) {
  return callJson<{ id: string; token: string; expires_at: string; error?: string }>(
    `/v1/organizations/${org.id}/factory/runner-tokens`,
    { method: "POST", ...as(who) },
  );
}

interface RunnerAnswer {
  runner: { id: string; name: string; labels: string[]; providers: string[]; credential_sources: string[]; online: boolean };
  secret: string;
  error?: string;
}

function register(token: string, extra: Record<string, unknown> = {}) {
  return callJson<RunnerAnswer>("/v1/factory/runners/register", {
    method: "POST",
    body: { token, name: "vpc-runner-1", labels: ["linux"], providers: ["vpcRunner"], credential_sources: ["api_key"], ...extra },
  });
}

interface Runner {
  id: string;
  secret: string;
}

async function runner(org: Org, extra: Record<string, unknown> = {}): Promise<Runner> {
  const token = (await mint(org, org.admin)).body.token;
  const answer = await register(token, extra);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return { id: answer.body.runner.id, secret: answer.body.secret };
}

function runnerCall<T = Record<string, unknown>>(who: Runner, path: string, body?: unknown) {
  return callJson<T & { error?: string }>(`/v1/factory/runners/${who.id}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${who.secret}` },
    body,
  });
}

interface Lease {
  id: string;
  run_id: string;
  task_id: string;
  epoch: number;
  spec: { commands: string[]; timeout_seconds: number };
}

const claim = (who: Runner) => runnerCall<{ job: Lease | null }>(who, "/claim");

/** A claim that must lease a job. */
async function lease(who: Runner): Promise<Lease> {
  const job = (await claim(who)).body.job;
  if (!job) throw new Error("no job leased");
  return job;
}

interface JobView {
  id: string;
  state: string;
  runner_id: string | null;
  epoch: number;
  sandbox_digest: string | null;
  result: { exit_code: number | null; error: string | null; outputs: unknown[] } | null;
}

function queue(who: Person, ownerId: string, extra: Record<string, unknown> = {}) {
  return callJson<{ job: JobView; error?: string }>(`/v1/owners/${ownerId}/factory/jobs`, {
    method: "POST",
    ...as(who),
    body: { run_id: "run-1", task_id: next("task"), attempt: 1, sandbox: "vpcRunner", spec: { commands: ["npm test"] }, ...extra },
  });
}

const readJob = (who: Person, ownerId: string, jobId: string) =>
  callJson<{ job: JobView; error?: string }>(`/v1/owners/${ownerId}/factory/jobs/${jobId}`, as(who));

const DIGEST = `sha256:${"ab".repeat(32)}`;
const completed = (epoch: number) => ({
  epoch,
  status: "completed",
  exit_code: 0,
  outputs: [{ command: "npm test", exit_code: 0, output: "ok\n" }],
  sandbox_digest: DIGEST,
});

async function expireLease(jobId: string) {
  await env.DB.prepare("UPDATE factory_jobs SET lease_expires_at = ?2 WHERE id = ?1")
    .bind(jobId, new Date(Date.now() - 1000).toISOString())
    .run();
}

async function auditCount(orgId: string, action: string) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE org_id = ?1 AND action = ?2")
    .bind(orgId, action)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function setPolicy(org: Org, factory: Record<string, unknown>) {
  const patched = await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.admin), body: { factory } });
  expect(patched.status).toBe(200);
}

beforeAll(async () => {
  key = await makeKey("kid-runners");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("registration tokens", () => {
  it("an org admin mints a one-hour token, shown once and stored hashed; a member is refused and an outsider sees nothing", async () => {
    const org = await organization();
    const minted = await mint(org, org.admin);
    expect(minted.status).toBe(201);
    expect(minted.body.token).toMatch(/^brt1\.[A-Za-z0-9_-]{43}$/);
    const hours = (Date.parse(minted.body.expires_at) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(0.99);
    expect(hours).toBeLessThanOrEqual(1);
    const stored = await env.DB.prepare("SELECT token_hash FROM factory_runner_tokens WHERE id = ?1").bind(minted.body.id).first<{ token_hash: string }>();
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM factory_runner_tokens").all())).not.toContain(minted.body.token);
    expect(await auditCount(org.id, "runner.token_create")).toBe(1);

    expect(await mint(org, org.member)).toMatchObject({ status: 403, body: { error: "role_required" } });
    expect((await mint(org, await person("outsider"))).status).toBe(404);
  });

  it("is single use, and an expired or unknown token registers nothing", async () => {
    const org = await organization();
    const token = (await mint(org, org.owner)).body.token;
    expect((await register(token)).status).toBe(201);
    expect(await register(token)).toMatchObject({ status: 401, body: { error: "registration_token_invalid" } });
    const stale = await mint(org, org.owner);
    await env.DB.prepare("UPDATE factory_runner_tokens SET expires_at = ?2 WHERE id = ?1")
      .bind(stale.body.id, new Date(Date.now() - 1).toISOString())
      .run();
    expect((await register(stale.body.token)).status).toBe(401);
    expect((await register(`brt1.${"A".repeat(43)}`)).status).toBe(401);
    expect((await register("nope")).status).toBe(400);
    expect(await auditCount(org.id, "runner.register")).toBe(1);
  });

  it("validates what a runner declares", async () => {
    const org = await organization();
    const token = (await mint(org, org.admin)).body.token;
    for (const bad of [
      { credential_sources: ["password"] },
      { credential_sources: [] },
      { credential_sources: ["api_key", "api_key"] },
      { providers: ["docker"] },
      { labels: ["GPU"] },
      { name: "" },
      { extra: true },
    ]) {
      expect((await register(token, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    // None of those spent the token.
    expect((await register(token)).status).toBe(201);
  });
});

describe("admission (acceptance 3)", () => {
  it("refuses a runner declaring a consumer subscription unless the policy allows it; api keys and cloud providers are admitted", async () => {
    const org = await organization();
    const token = (await mint(org, org.admin)).body.token;
    const refused = await register(token, { credential_sources: ["api_key", "subscription"] });
    expect(refused).toMatchObject({ status: 403, body: { error: "credential_policy_violation" } });
    await setPolicy(org, { allow_consumer_subscriptions: false });
    expect((await register(token, { credential_sources: ["subscription"] })).status).toBe(403);
    for (const sources of [["api_key"], ["cloud_provider"], ["api_key", "cloud_provider"]]) {
      const admitted = await register((await mint(org, org.admin)).body.token, { credential_sources: sources });
      expect(admitted.status, sources.join()).toBe(201);
      expect(admitted.body.runner.credential_sources).toEqual(sources.toSorted());
    }

    await setPolicy(org, { allow_consumer_subscriptions: true });
    const allowed = await register(token, { credential_sources: ["subscription"] });
    expect(allowed.status).toBe(201);
    const subscribed = { id: allowed.body.runner.id, secret: allowed.body.secret };
    expect((await claim(subscribed)).status).toBe(200);
    // The policy is checked again on every heartbeat and claim.
    await setPolicy(org, { allow_consumer_subscriptions: null });
    expect(await claim(subscribed)).toMatchObject({ status: 403, body: { error: "credential_policy_violation" } });
    expect((await runnerCall(subscribed, "/heartbeat")).status).toBe(403);
  });
});

describe("leases", () => {
  it("acceptance 1: a silent runner loses its expired lease to another, and only the new holder completes", async () => {
    const org = await organization();
    const first = await runner(org);
    const second = await runner(org, { name: "vpc-runner-2" });
    const queued = await queue(org.owner, org.ownerId, { spec: { commands: ["npm ci", "npm test"], timeout_seconds: 600 } });
    expect(queued.status).toBe(201);
    expect(queued.body.job).toMatchObject({ state: "queued", runner_id: null, epoch: 0 });
    const jobId = queued.body.job.id;

    const a = await claim(first);
    expect(a.body.job).toMatchObject({ id: jobId, epoch: 1, spec: { commands: ["npm ci", "npm test"], timeout_seconds: 600 } });
    expect((await claim(second)).body.job).toBeNull();
    expect((await runnerCall(first, `/jobs/${jobId}/renew`, { epoch: 1 })).status).toBe(200);

    await expireLease(jobId);
    const b = await claim(second);
    expect(b.body.job).toMatchObject({ id: jobId, epoch: 2 });

    expect(await runnerCall(first, `/jobs/${jobId}/renew`, { epoch: 1 })).toMatchObject({ status: 409, body: { error: "lease_lost" } });
    expect(await runnerCall(first, `/jobs/${jobId}/complete`, completed(1))).toMatchObject({ status: 409, body: { error: "lease_lost" } });
    // The second runner's epoch from the first runner's credential is still not its lease.
    expect((await runnerCall(first, `/jobs/${jobId}/complete`, completed(2))).status).toBe(409);
    expect((await readJob(org.owner, org.ownerId, jobId)).body.job).toMatchObject({ state: "leased", runner_id: second.id, epoch: 2 });

    const done = await runnerCall<{ job: JobView }>(second, `/jobs/${jobId}/complete`, completed(2));
    expect(done.status).toBe(200);
    const read = await readJob(org.member, org.ownerId, jobId);
    expect(read.body.job).toMatchObject({ state: "completed", runner_id: second.id, sandbox_digest: DIGEST });
    expect(read.body.job.result).toEqual({ exit_code: 0, error: null, outputs: [{ command: "npm test", exit_code: 0, output: "ok\n" }] });
    expect((await runnerCall(second, `/jobs/${jobId}/complete`, completed(2))).status).toBe(409);
  });

  it("a failed job records why; a command's exit code is a completed job", async () => {
    const org = await organization();
    const worker1 = await runner(org);
    const failing = (await queue(org.owner, org.ownerId)).body.job.id;
    const held = await lease(worker1);
    expect(
      (await runnerCall(worker1, `/jobs/${failing}/complete`, { epoch: held.epoch, status: "failed", exit_code: 0, error: "x" })).status,
    ).toBe(400);
    const failed = await runnerCall<{ job: JobView }>(worker1, `/jobs/${failing}/complete`, {
      epoch: held.epoch,
      status: "failed",
      error: "The sandbox image could not be pulled.",
      sandbox_digest: null,
    });
    expect(failed.body.job).toMatchObject({ state: "failed", result: { exit_code: null, error: "The sandbox image could not be pulled." } });

    const red = (await queue(org.owner, org.ownerId)).body.job.id;
    const next1 = await lease(worker1);
    expect(next1.id).toBe(red);
    const bad = await runnerCall<{ job: JobView }>(worker1, `/jobs/${red}/complete`, { ...completed(next1.epoch), exit_code: 1 });
    expect(bad.body.job).toMatchObject({ state: "completed", result: { exit_code: 1 } });
  });

  it("matches a job's sandbox and labels to the runner, oldest first", async () => {
    const org = await organization();
    const linux = await runner(org);
    const gpu = await runner(org, { labels: ["gpu", "linux"], providers: ["cloudMicrovm", "vpcRunner"] });
    const needsGpu = (await queue(org.owner, org.ownerId, { labels: ["gpu"] })).body.job.id;
    const microvm = (await queue(org.owner, org.ownerId, { sandbox: "cloudMicrovm" })).body.job.id;
    const plain = (await queue(org.owner, org.ownerId)).body.job.id;
    expect((await claim(linux)).body.job?.id).toBe(plain);
    expect((await claim(linux)).body.job).toBeNull();
    expect((await claim(gpu)).body.job?.id).toBe(needsGpu);
    expect((await claim(gpu)).body.job?.id).toBe(microvm);
  });

  it("queueing is idempotent by task and attempt, and needs an owner inside an organization", async () => {
    const org = await organization();
    const first = await queue(org.owner, org.ownerId, { task_id: "task-a" });
    const again = await queue(org.admin, org.ownerId, { task_id: "task-a", spec: { commands: ["other"] } });
    expect(again.status).toBe(200);
    expect(again.body.job.id).toBe(first.body.job.id);
    expect((await queue(org.owner, org.ownerId, { task_id: "task-a", attempt: 2 })).status).toBe(201);
    const solo = await person("solo");
    expect(await queue(solo, solo.ownerId)).toMatchObject({ status: 403, body: { error: "organization_required" } });
    for (const bad of [{ sandbox: "local" }, { attempt: 0 }, { spec: { commands: [] } }, { spec: { commands: ["x"], timeout_seconds: 0 } }, { task_id: "../x" }]) {
      expect((await queue(org.owner, org.ownerId, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("the cron returns expired leases to the queue", async () => {
    const org = await organization();
    const silent = await runner(org);
    const jobId = (await queue(org.owner, org.ownerId)).body.job.id;
    expect((await claim(silent)).body.job?.epoch).toBe(1);
    await expireLease(jobId);
    const controller = { scheduledTime: Date.now(), cron: "*/15 * * * *", noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, env);
    expect((await readJob(org.owner, org.ownerId, jobId)).body.job).toMatchObject({ state: "queued", runner_id: null, epoch: 1 });
    expect((await runnerCall(silent, `/jobs/${jobId}/renew`, { epoch: 1 })).status).toBe(409);
    expect((await claim(silent)).body.job).toMatchObject({ id: jobId, epoch: 2 });
  });
});

describe("the runner list and revoking", () => {
  it("lists runners with online state and leases; revoking stops the secret and requeues its jobs", async () => {
    const org = await organization();
    const held = await runner(org, { labels: ["linux", "x64"] });
    const idle = await runner(org, { name: "vpc-runner-2" });
    await env.DB.prepare("UPDATE factory_runners SET last_seen_at = ?2 WHERE id = ?1")
      .bind(idle.id, new Date(Date.now() - 5 * 60_000).toISOString())
      .run();
    const jobId = (await queue(org.owner, org.ownerId)).body.job.id;
    expect((await claim(held)).body.job?.id).toBe(jobId);

    type Listed = { id: string; name: string; online: boolean; labels: string[]; jobs: { id: string }[] };
    const list = await callJson<{ runners: Listed[] }>(`/v1/organizations/${org.id}/factory/runners`, as(org.admin));
    expect(list.status).toBe(200);
    expect(list.body.runners.map((item) => [item.id, item.online, item.jobs.map((job) => job.id)])).toEqual([
      [held.id, true, [jobId]],
      [idle.id, false, []],
    ]);
    expect(list.body.runners[0]?.labels).toEqual(["linux", "x64"]);
    expect(JSON.stringify(list.body)).not.toMatch(/secret|hash/);
    expect((await callJson(`/v1/organizations/${org.id}/factory/runners`, as(org.member))).status).toBe(404);

    const revoked = await callJson(`/v1/organizations/${org.id}/factory/runners/${held.id}`, { method: "DELETE", ...as(org.admin) });
    expect(revoked).toEqual({ status: 200, body: { revoked: true, requeued: 1 } });
    expect(await auditCount(org.id, "runner.revoke")).toBe(1);
    expect((await claim(held)).status).toBe(401);
    expect((await runnerCall(held, "/heartbeat")).status).toBe(401);
    expect((await readJob(org.owner, org.ownerId, jobId)).body.job).toMatchObject({ state: "queued", runner_id: null });
    expect((await claim(idle)).body.job).toMatchObject({ id: jobId, epoch: 2 });
    const listed = (await callJson<{ runners: Listed[] }>(`/v1/organizations/${org.id}/factory/runners`, as(org.owner))).body.runners;
    expect(listed.map((item) => item.id)).toEqual([idle.id]);
    // Again: nothing more to revoke, and no second row.
    expect((await callJson(`/v1/organizations/${org.id}/factory/runners/${held.id}`, { method: "DELETE", ...as(org.admin) })).status).toBe(200);
    expect(await auditCount(org.id, "runner.revoke")).toBe(1);
  });

  it("refuses a credential for another runner, a tampered secret, and no credential", async () => {
    const org = await organization();
    const one = await runner(org);
    const two = await runner(org);
    expect((await runnerCall({ id: two.id, secret: one.secret }, "/claim")).status).toBe(401);
    const tampered = `${one.secret.slice(0, -2)}${one.secret.at(-2) === "A" ? "B" : "A"}${one.secret.at(-1)}`;
    expect(tampered).not.toBe(one.secret);
    expect((await runnerCall({ id: one.id, secret: tampered }, "/claim")).status).toBe(401);
    expect((await call(`/v1/factory/runners/${one.id}/claim`, { method: "POST" })).status).toBe(401);
    expect((await runnerCall(one, "/heartbeat")).body).toMatchObject({ runner: { id: one.id, online: true } });
  });
});

describe("organizations stay apart", () => {
  it("runners, jobs and tokens of one organization are a 404 to another", async () => {
    const acme = await organization();
    const globex = await organization();
    const acmeRunner = await runner(acme);
    const globexRunner = await runner(globex);
    const acmeJob = (await queue(acme.owner, acme.ownerId)).body.job.id;
    const globexJob = (await queue(globex.owner, globex.ownerId)).body.job.id;

    expect((await claim(globexRunner)).body.job?.id).toBe(globexJob);
    expect((await claim(globexRunner)).body.job).toBeNull();
    const acmeLease = await lease(acmeRunner);
    expect(acmeLease.id).toBe(acmeJob);
    expect((await runnerCall(globexRunner, `/jobs/${acmeJob}/renew`, { epoch: acmeLease.epoch })).status).toBe(404);
    expect((await runnerCall(globexRunner, `/jobs/${acmeJob}/complete`, completed(acmeLease.epoch))).status).toBe(404);

    expect((await readJob(globex.owner, acme.ownerId, acmeJob)).status).toBe(404);
    expect((await readJob(globex.owner, globex.ownerId, acmeJob)).status).toBe(404);
    expect((await callJson(`/v1/organizations/${acme.id}/factory/runners`, as(globex.admin))).status).toBe(404);
    expect((await callJson(`/v1/organizations/${globex.id}/factory/runners/${acmeRunner.id}`, { method: "DELETE", ...as(globex.admin) })).status).toBe(404);
    expect((await mint(acme, globex.admin)).status).toBe(404);
    expect((await queue(globex.owner, acme.ownerId)).status).toBe(404);
  });
});
