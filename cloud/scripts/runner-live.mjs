#!/usr/bin/env node
// A Factory runner's whole job loop against Bridge Cloud in `wrangler dev`
// (local D1), with the WorkOS stand-in the admin console's end-to-end run
// uses. It signs an org owner in, mints a registration token, queues three
// `container` jobs and runs the Rust runner (`RunnerClient` and
// `RunnerAgent` with a scripted sandbox) against them, then reads back what
// the coordinator recorded for each job and the audit row for the runner.
//
//   node cloud/scripts/runner-live.mjs
//
// The Rust test is `#[ignore]`d in `cargo test`; this is what runs it.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeWorkos } from '../admin/e2e/fake-workos.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLOUD = join(ROOT, 'cloud');
const TAURI = join(ROOT, 'src-tauri');
const PORT = Number(process.env.BRIDGE_RUNNER_LIVE_PORT ?? 18797);
const API = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = 'client_runner_live';
const API_KEY = 'sk_runner_live_stand_in';
const DIGEST = `sha256:${'ab'.repeat(32)}`;

const failures = [];
let passes = 0;
function check(ok, what) {
  if (ok) passes += 1;
  else failures.push(what);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

/** A command run without blocking, so `wrangler dev`'s output keeps draining. */
function capture(cmd, args, cwd, env) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.on('error', fail);
    child.on('close', (status) => (status === 0 ? done(out) : fail(new Error(`${cmd} ${args.join(' ')} failed:\n${out}`))));
  });
}

async function call(method, path, who, body) {
  const headers = { authorization: `Bearer ${who.token}`, 'x-bridge-device': who.device };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  throw new Error(`${url} never answered`);
}

const CARGO_TEST = ['test', '-p', 'bridge-core', '--lib', 'factory::runner_agent::tests::a_live_coordinator'];
const CARGO_ENV = { CARGO_TARGET_DIR: process.env.BRIDGE_RUNNER_LIVE_TARGET ?? join(TAURI, 'target') };

async function main() {
  // Built first, so the Worker is not left idle through a compile.
  const built = spawnSync('cargo', [...CARGO_TEST, '--no-run'], { cwd: TAURI, env: { ...process.env, ...CARGO_ENV }, stdio: 'inherit' });
  if (built.status !== 0) throw new Error('cargo test --no-run failed');
  if (!existsSync(join(CLOUD, 'admin', 'dist', 'index.html'))) run('bun', ['run', 'admin:build'], ROOT);
  const persist = mkdtempSync(join(tmpdir(), 'bridge-runner-live-d1-'));
  run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist], CLOUD);
  const fake = await startFakeWorkos({ port: PORT + 1, clientId: CLIENT_ID, consoleOrigin: `http://localhost:${PORT}`, apiKey: API_KEY });
  const dev = spawn(
    'npx',
    [
      'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', persist,
      '--show-interactive-dev-session=false',
      '--var', `WORKOS_CLIENT_IDS:${CLIENT_ID}`,
      '--var', `WORKOS_API_BASE:${fake.base}`,
      '--var', `WORKOS_API_KEY:${API_KEY}`,
    ],
    { cwd: CLOUD, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const devLog = [];
  dev.stdout.on('data', (chunk) => devLog.push(String(chunk)));
  dev.stderr.on('data', (chunk) => devLog.push(String(chunk)));
  try {
    await waitFor(`${API}/v1/me`);
    const user = { id: 'user_runner_live', email: 'ops@acme.test', first_name: 'Ops', last_name: 'Owner' };
    fake.addUser(user);
    const who = { token: fake.token(user.id), device: 'dev_runner_live_mac' };
    await call('GET', '/v1/me', who);
    await call('POST', '/v1/devices', who, { id: who.device, name: 'Ops Mac', platform: 'macos' });
    const created = await call('POST', '/v1/organizations', who, { name: 'Acme' });
    const orgId = created.organization.id;
    const ownerId = created.owner.id;
    const { token } = await call('POST', `/v1/organizations/${orgId}/factory/runner-tokens`, who);

    const job = (task, spec) =>
      call('POST', `/v1/owners/${ownerId}/factory/jobs`, who, { run_id: 'run-live', task_id: task, attempt: 1, sandbox: 'container', spec });
    const queued = [];
    queued.push((await job('task-pass', { commands: ['npm test'], repo: 'acme/web' })).job.id);
    await new Promise((done) => setTimeout(done, 20));
    queued.push((await job('task-red', { commands: ['npm test', 'npm run lint'], repo: 'acme/web' })).job.id);
    await new Promise((done) => setTimeout(done, 20));
    queued.push((await job('task-norepo', { commands: ['npm test'] })).job.id);

    const out = await capture('cargo', [...CARGO_TEST, '--', '--ignored', '--nocapture'], TAURI, {
      ...process.env,
      ...CARGO_ENV,
      BRIDGE_RUNNER_LIVE_API: API,
      BRIDGE_RUNNER_LIVE_TOKEN: token,
    });
    const runnerId = /LIVE_RUNNER (rnr_[0-9a-f]+)/.exec(out)?.[1];
    check(/test result: ok\. 1 passed/.test(out) && Boolean(runnerId), `the Rust runner registered and ran every pass (${runnerId ?? 'no runner id'})`);

    const [pass, red, norepo] = await Promise.all(queued.map(async (id) => (await call('GET', `/v1/owners/${ownerId}/factory/jobs/${id}`, who)).job));
    check(
      pass.state === 'completed' && pass.runner_id === runnerId && pass.result?.exit_code === 0 && pass.sandbox_digest === DIGEST,
      `the passing job is completed by the runner with its exit code and digest (${pass.state}, ${pass.result?.exit_code})`,
    );
    check(pass.epoch === 1 && pass.result?.outputs?.[0]?.output === 'ok\n', 'its output arrived as the sandbox printed it');
    check(
      red.state === 'completed' && red.result?.exit_code === 1 && red.result?.outputs?.length === 1,
      `the failing command completes its job with exit 1 and stops there (${red.result?.outputs?.length} outputs)`,
    );
    check(
      norepo.state === 'failed' && norepo.result?.error === 'The job names no repository.' && norepo.sandbox_digest === null,
      `a job the runner cannot start fails with the reason (${norepo.state}: ${norepo.result?.error})`,
    );
    // A renew refused for any reason but a lost lease is retried quietly, so the Worker's own log says whether renewing works.
    const renews = [...devLog.join('').matchAll(/POST \/v1\/factory\/runners\/rnr_\w+\/jobs\/job_\w+\/renew (\d{3})/g)].map((m) => m[1]);
    check(renews.length >= 2 && renews.every((status) => status === '200'), `the lease was renewed while commands ran (${renews.join(', ') || 'no renew seen'})`);
    const { runners } = await call('GET', `/v1/organizations/${orgId}/factory/runners`, who);
    check(runners.length === 1 && runners[0].id === runnerId && runners[0].online && runners[0].jobs.length === 0, 'the org sees one online runner holding nothing');
    const audit = await call('GET', `/v1/organizations/${orgId}/audit?action=runner.register`, who);
    check(audit.events?.length === 1 && audit.events[0].detail?.runner_id === runnerId, 'the registration is in the audit log');
  } finally {
    try {
      process.kill(-dev.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    await fake.close();
    rmSync(persist, { recursive: true, force: true });
    if (failures.length) process.stdout.write(devLog.join('').slice(-4000));
  }
  console.log(`\n${passes} passed, ${failures.length} failed.`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
