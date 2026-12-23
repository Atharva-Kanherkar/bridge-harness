// Bridge Cloud's two deployments, staging and production, must share nothing,
// and production must never deploy by accident. These tests pin the Wrangler
// environments in cloud/wrangler.jsonc. The deploy workflow and the live smoke
// check are pinned further down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** JSON with // and /* comments, as Wrangler reads it. Strings are left alone. */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const wrangler = parseJsonc(readFileSync(join(root, 'cloud', 'wrangler.jsonc'), 'utf8'));
const ENVIRONMENTS = {
  staging: 'bridge-cloud-staging.agentclash.dev',
  production: 'bridge-cloud.agentclash.dev',
};
/** The admin console's hostname in each environment (cloud/src/console.ts). */
const CONSOLES = {
  staging: 'bridge-admin-staging.agentclash.dev',
  production: 'bridge-admin.agentclash.dev',
};
/** The web viewer's hostname in each environment (cloud/pages/wrangler.jsonc). */
const PAGES = {
  staging: 'bridge-pages-staging.agentclash.dev',
  production: 'bridge-pages.agentclash.dev',
};
const pagesWrangler = parseJsonc(readFileSync(join(root, 'cloud', 'pages', 'wrangler.jsonc'), 'utf8'));
const PLACEHOLDER = /^0{8}-0{4}-0{4}-0{4}-0{11}\d$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('parseJsonc keeps // inside strings and drops comments', () => {
  assert.deepEqual(parseJsonc('{ // c\n "u": "https://x.dev/a", /* b */ "n": 1, }'), {
    u: 'https://x.dev/a',
    n: 1,
  });
});

test('wrangler environments are separate', () => {
  const seen = { name: new Set(), database_name: new Set(), database_id: new Set(), host: new Set() };
  for (const [envName, host] of Object.entries(ENVIRONMENTS)) {
    const env = wrangler.env?.[envName];
    assert.ok(env, `env.${envName} exists`);
    const [db, ...extraDbs] = env.d1_databases ?? [];
    assert.equal(extraDbs.length, 0, `${envName}: one D1 database`);
    assert.equal(db.binding, 'DB');
    assert.match(db.database_id, UUID, `${envName}: real database id`);
    assert.doesNotMatch(db.database_id, PLACEHOLDER, `${envName}: not the placeholder`);
    assert.equal(db.migrations_dir, 'migrations');
    assert.deepEqual(env.durable_objects?.bindings, [
      { name: 'OWNER_STORE', class_name: 'OwnerStore' },
      { name: 'COMPANION_HUB', class_name: 'CompanionHub' },
      { name: 'ORG_TELEMETRY', class_name: 'OrgTelemetry' },
      { name: 'PAGE_ROOM', class_name: 'PageRoom' },
      { name: 'OWNER_CATALOG', class_name: 'OwnerCatalog' },
    ]);
    assert.deepEqual(env.r2_buckets, [
      { binding: 'TELEMETRY_CONTENT', bucket_name: `bridge-telemetry-${envName}` },
      { binding: 'PAGES_BUCKET', bucket_name: `bridge-pages-${envName}` },
    ], `${envName}: separate telemetry and pages buckets`);
    seen.name.add(env.name);
    seen.database_name.add(db.database_name);
    seen.database_id.add(db.database_id);
    seen.host.add(host);
  }
  for (const [key, values] of Object.entries(seen)) {
    assert.equal(values.size, 2, `staging and production differ in ${key}`);
  }
  assert.equal(wrangler.env.staging.name, 'bridge-cloud-staging');
  assert.equal(wrangler.env.production.name, 'bridge-cloud-production');
});

test('no workers.dev or preview URLs', () => {
  for (const scope of [wrangler, wrangler.env.staging, wrangler.env.production]) {
    assert.equal(scope.workers_dev, false);
    assert.equal(scope.preview_urls, false);
  }
});

test('each environment has custom domains for its own API and console hostnames', () => {
  for (const [envName, host] of Object.entries(ENVIRONMENTS)) {
    assert.deepEqual(
      wrangler.env[envName].routes,
      [
        { pattern: host, custom_domain: true },
        { pattern: CONSOLES[envName], custom_domain: true },
      ],
      envName,
    );
    const vars = wrangler.env[envName].vars;
    assert.equal(vars.API_ORIGIN, `https://${host}`, `${envName}: API_ORIGIN`);
    assert.equal(vars.ADMIN_ORIGIN, `https://${CONSOLES[envName]}`, `${envName}: ADMIN_ORIGIN`);
    assert.equal(vars.WORKOS_API_BASE, undefined, `${envName}: no WorkOS stand-in`);
    assert.deepEqual(wrangler.env[envName].assets, wrangler.assets, `${envName}: the console's files`);
  }
  assert.equal(wrangler.vars.ADMIN_ORIGIN, undefined, 'no console for local dev by default');
  assert.equal(wrangler.assets.run_worker_first, true, 'the API hostname never serves a console file');
  assert.equal(wrangler.routes, undefined, 'the local top level has no routes to inherit');
  assert.equal(wrangler.route, undefined);
});

test('allowlist set in both environments, top level left for local dev', () => {
  for (const envName of Object.keys(ENVIRONMENTS)) {
    const ids = wrangler.env[envName].vars?.WORKOS_CLIENT_IDS ?? '';
    const list = ids.split(',').map((id) => id.trim()).filter(Boolean);
    assert.ok(list.length > 0, `${envName}: WORKOS_CLIENT_IDS set`);
    for (const id of list) assert.match(id, /^client_[A-Z0-9]+$/, `${envName}: a public client id`);
  }
  assert.equal(wrangler.vars.WORKOS_CLIENT_IDS, '');
  assert.match(wrangler.d1_databases[0].database_id, PLACEHOLDER);
});

test('no secret-looking value in wrangler.jsonc', () => {
  const text = readFileSync(join(root, 'cloud', 'wrangler.jsonc'), 'utf8');
  assert.doesNotMatch(text, /\bsk_[A-Za-z0-9]/, 'no WorkOS API key');
  assert.doesNotMatch(text, /api_token|apiToken|CLOUDFLARE_API_TOKEN|Bearer /i, 'no Cloudflare token');
  assert.doesNotMatch(text, /"(?:secret|password|token)"\s*:/i);
});

// ---------------------------------------------------------------- smoke check

const { smokeCheck } = await import('../../cloud/scripts/smoke.mjs');

function jsonResponse(status, body, headers = { 'cache-control': 'no-store' }) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A stub deployment: answers /v1/me, the export and the unknown path as given. */
function stubFetch({
  me = () => jsonResponse(401, { error: 'unauthorized' }),
  exported = () => jsonResponse(401, { error: 'unauthorized' }),
  unknown = () => jsonResponse(404, { error: 'not_found' }),
} = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const { pathname } = new URL(url);
    return pathname === '/v1/me' ? me() : pathname.includes('/telemetry') ? exported(pathname) : unknown();
  };
  return { fetch, calls };
}

const fast = { attempts: 1, delayMs: 0 };

test('smoke passes on a 401 for /v1/me and a 404 for an unknown path', async () => {
  const { fetch, calls } = stubFetch();
  assert.deepEqual(await smokeCheck('https://bridge-cloud-staging.agentclash.dev/', { fetch, ...fast }), {
    ok: true,
    attempts: 1,
  });
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      'https://bridge-cloud-staging.agentclash.dev/v1/me',
      `https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_${'0'.repeat(32)}/telemetry/export?data=events`,
      `https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_${'0'.repeat(32)}/telemetry/people/user_smoke`,
      `https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_${'0'.repeat(32)}/telemetry:erase`,
      'https://bridge-cloud-staging.agentclash.dev/v1/smoke-unknown-path',
    ],
  );
  for (const { init } of calls) {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), null, 'sends no credentials');
    assert.equal(init.body, undefined, 'sends no body');
  }
  assert.deepEqual(
    calls.map(({ init }) => init.method ?? 'GET'),
    ['GET', 'GET', 'DELETE', 'POST', 'GET'],
  );
});

test('smoke fails on a 200, a wrong body, a missing no-store, a wrong 404 and a network error', async () => {
  const cases = {
    'a 200': { me: () => jsonResponse(200, { person: {} }) },
    'a wrong body': { me: () => jsonResponse(401, { error: 'nope' }) },
    'not JSON': { me: () => new Response('<html>', { status: 401, headers: { 'cache-control': 'no-store' } }) },
    'no no-store': { me: () => jsonResponse(401, { error: 'unauthorized' }, {}) },
    'an open export': { exported: () => jsonResponse(200, {}) },
    'an open erase': { exported: (pathname) => (pathname.endsWith(':erase') ? jsonResponse(200, {}) : jsonResponse(401, { error: 'unauthorized' })) },
    'an export without no-store': { exported: () => jsonResponse(401, { error: 'unauthorized' }, {}) },
    'a wrong unknown path': { unknown: () => jsonResponse(200, { hello: 1 }) },
    'a network error': {
      me: () => {
        throw new TypeError('fetch failed');
      },
    },
  };
  for (const [name, handlers] of Object.entries(cases)) {
    const { fetch } = stubFetch(handlers);
    const result = await smokeCheck('https://bridge-cloud.agentclash.dev', { fetch, ...fast });
    assert.equal(result.ok, false, name);
    assert.ok(result.problem.length > 0, name);
  }
});

test('smoke retries until a new certificate comes up', async () => {
  let calls = 0;
  const { fetch } = stubFetch({
    me: () => {
      calls += 1;
      if (calls < 3) throw new TypeError('certificate not ready');
      return jsonResponse(401, { error: 'unauthorized' });
    },
  });
  const log = [];
  const result = await smokeCheck('https://bridge-cloud.agentclash.dev', {
    fetch,
    attempts: 5,
    delayMs: 0,
    log: (line) => log.push(line),
  });
  assert.deepEqual(result, { ok: true, attempts: 3 });
  assert.equal(log.length, 2);
});

// ---------------------------------------------------------------- deploy workflow

const { spawnSync } = await import('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');

const workflow = readFileSync(join(root, '.github', 'workflows', 'cloud-deploy.yml'), 'utf8');

/** The `run: |` block of the step with this id, dedented, as bash will see it. */
function runBlock(stepId) {
  const start = workflow.search(new RegExp(`^ +(- )?id: ${stepId}$`, 'm'));
  assert.ok(start >= 0, `step ${stepId} exists`);
  const lines = workflow.slice(start).split('\n');
  const runAt = lines.findIndex((line) => /^\s+run: \|$/.test(line));
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== '' && !line.startsWith(' '.repeat(10))) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

/** Run the target job's script as GitHub would, and read what it outputs. */
function pickTarget(env) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-deploy-'));
  const output = join(dir, 'out');
  try {
    const result = spawnSync('bash', ['-e', '-c', runBlock('pick')], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, CHOSEN: '', ...env },
      encoding: 'utf8',
    });
    let outputs = {};
    try {
      outputs = Object.fromEntries(
        readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split('=')),
      );
    } catch {
      // no output file: the script failed before writing
    }
    return { status: result.status, stdout: result.stdout, outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('workflow triggers: a push to main touching cloud/, the relay or the theme checker, or a manual run', () => {
  assert.match(workflow, /\n {2}push:\n {4}branches: \[main\]\n {4}paths: \['cloud\/\*\*', 'shared\/interactive\/\*\*', 'src\/themes\/\*\.ts'\]\n/);
  assert.match(workflow, /workflow_dispatch:[\s\S]*type: choice\n\s+options: \[staging, production\]\n\s+default: staging/);
  assert.doesNotMatch(workflow, /pull_request/, 'never deploys from a pull request');
  assert.match(workflow, /\npermissions:\n {2}contents: read\n/);
});

test('a push deploys staging; production only from a manual run on main', () => {
  assert.deepEqual(pickTarget({ EVENT: 'push', REF: 'refs/heads/main' }), {
    status: 0,
    stdout: '',
    outputs: {
      environment: 'staging',
      github_environment: 'cloud-staging',
      url: 'https://bridge-cloud-staging.agentclash.dev',
      console_url: 'https://bridge-admin-staging.agentclash.dev',
      pages_url: 'https://bridge-pages-staging.agentclash.dev',
    },
  });
  // A push never reaches production, even if an input were somehow set.
  assert.equal(
    pickTarget({ EVENT: 'push', REF: 'refs/heads/main', CHOSEN: 'production' }).outputs.environment,
    'staging',
  );
  assert.deepEqual(pickTarget({ EVENT: 'workflow_dispatch', REF: 'refs/heads/main', CHOSEN: 'production' }).outputs, {
    environment: 'production',
    github_environment: 'cloud-production',
    url: 'https://bridge-cloud.agentclash.dev',
    console_url: 'https://bridge-admin.agentclash.dev',
    pages_url: 'https://bridge-pages.agentclash.dev',
  });
  assert.equal(
    pickTarget({ EVENT: 'workflow_dispatch', REF: 'refs/heads/feature', CHOSEN: 'staging' }).outputs.environment,
    'staging',
  );
  const offMain = pickTarget({ EVENT: 'workflow_dispatch', REF: 'refs/heads/feature', CHOSEN: 'production' });
  assert.equal(offMain.status, 1);
  assert.deepEqual(offMain.outputs, {});
  assert.match(offMain.stdout, /Production deploys only from main/);
  const unknown = pickTarget({ EVENT: 'workflow_dispatch', REF: 'refs/heads/main', CHOSEN: 'qa' });
  assert.equal(unknown.status, 1);
});

test('the deploy job runs in the cloud- GitHub environment, apart from Vercel\'s', () => {
  assert.match(
    workflow,
    /environment:\n\s+name: \$\{\{ needs\.target\.outputs\.github_environment \}\}\n\s+url: \$\{\{ needs\.target\.outputs\.url \}\}/,
  );
  assert.match(workflow, /needs: target/);
  // GitHub matches environment names case-insensitively; Vercel owns Production and Preview.
  assert.doesNotMatch(workflow, /^\s+name: (production|preview|staging)\s*$/im);
});

test('gate before migrations before deploy before smoke', () => {
  const order = [
    'run: npm ci',
    'run: npm run lint',
    'run: npm run typecheck',
    'run: npm test',
    'run: bun install --frozen-lockfile',
    'run: bun run admin:build',
    'run: bun run admin:test',
    'run: bun run viewer:build',
    'run: bun run viewer:test',
    'run: npx wrangler d1 migrations apply DB --env "$TARGET" --remote',
    'npx wrangler deploy --config sandbox/wrangler.jsonc --env "$TARGET"',
    'Smoke check the sandbox relay',
    'id: live\n',
    'run: npx wrangler deploy --config viewer/wrangler.jsonc --env "$TARGET"',
    'run: npx wrangler deploy --config pages/wrangler.jsonc --env "$TARGET"',
    'id: restore\n',
    'run: npx wrangler deploy --env "$TARGET"\n',
    'run: node scripts/smoke.mjs "$URL"',
    'run: node scripts/console-smoke.mjs "$CONSOLE_URL" "$URL"',
    'run: node scripts/pages-smoke.mjs "$PAGES_URL"',
  ];
  const at = order.map((line) => workflow.indexOf(line));
  for (const [i, index] of at.entries()) assert.ok(index > 0, `step present: ${order[i]}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'steps run in this order');
  assert.doesNotMatch(workflow, /continue-on-error|\|\| true/, 'no step may fail quietly');
});

test('the token comes from secrets only, inside step env, and only where wrangler needs it', () => {
  const secretLines = workflow.split('\n').filter((line) => line.includes('secrets.'));
  assert.equal(secretLines.length, 7, 'migrations, the four deploys, and the two steps that keep the viewer whole');
  for (const line of secretLines) {
    assert.match(line, /^ {10}CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}$/);
  }
  const accountLines = workflow.split('\n').filter((line) => line.includes('CLOUDFLARE_ACCOUNT_ID'));
  assert.equal(accountLines.length, 7);
  for (const line of accountLines) {
    assert.match(line, /^ {10}CLOUDFLARE_ACCOUNT_ID: \$\{\{ vars\.CLOUDFLARE_ACCOUNT_ID \}\}$/);
  }
  assert.doesNotMatch(workflow, /echo[^\n]*(secrets\.|CLOUDFLARE_API_TOKEN)/, 'never printed');
});

test('one deploy per environment at a time, never cancelled midway', () => {
  assert.match(
    workflow,
    /concurrency:\n\s+group: cloud-deploy-\$\{\{ needs\.target\.outputs\.environment \}\}\n\s+cancel-in-progress: false/,
  );
});

test('the smoke check targets the hostnames wrangler.jsonc routes', () => {
  for (const [envName, host] of Object.entries(ENVIRONMENTS)) {
    assert.ok(workflow.includes(`url=https://${host}\n`), `${envName} url`);
  }
});

test('the console smoke check targets the console hostnames wrangler.jsonc routes', () => {
  for (const [envName, host] of Object.entries(CONSOLES)) {
    assert.ok(workflow.includes(`console_url=https://${host}\n`), `${envName} console_url`);
  }
});

test('the viewer smoke check targets the hostnames cloud/pages/wrangler.jsonc routes', () => {
  for (const [envName, host] of Object.entries(PAGES)) {
    assert.ok(workflow.includes(`pages_url=https://${host} ;;`), `${envName} pages_url`);
    assert.deepEqual(
      pagesWrangler.env?.[envName]?.routes,
      [{ pattern: host, custom_domain: true }],
      `${envName} pages route`,
    );
  }
});

// ---------------------------------------------------------------- sandbox and viewer

const sandboxWrangler = parseJsonc(readFileSync(join(root, 'cloud', 'sandbox', 'wrangler.jsonc'), 'utf8'));

test('each environment has its own sandbox on workers.dev, framed only by its own pages host', () => {
  for (const [envName, host] of Object.entries(PAGES)) {
    const env = sandboxWrangler.env[envName];
    assert.equal(env.name, `bridge-sandbox-${envName}`);
    assert.equal(env.workers_dev, true, `${envName}: on workers.dev`);
    assert.equal(env.routes, undefined, `${envName}: never on agentclash.dev`);
    assert.equal(env.vars.HOST_ORIGINS, `https://${host}`);
  }
});

/** Run a step (or `script`) in cloud/ with `npx wrangler` played by `wrangler`, a bash function body. */
function runWith(wrangler, script, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-deploy-'));
  try {
    writeFileSync(join(dir, 'npx'), `#!/bin/bash\necho "$*" >> "${dir}/calls"\n${wrangler}\n`, { mode: 0o755 });
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(root, 'cloud', 'scripts', 'live-version.sh'), join(dir, 'scripts', 'live-version.sh'));
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, 'out'), TARGET: 'staging', ...env },
      encoding: 'utf8',
    });
    const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
    return { status: result.status, stdout: result.stdout, output: read('out'), calls: read('calls') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the sandbox origin comes from the deploy log in both environments, and a missing one fails', () => {
  for (const envName of Object.keys(PAGES)) {
    const origin = `https://bridge-sandbox-${envName}.acct.workers.dev`;
    const good = runWith(`echo "Deployed"; echo "  ${origin}"`, runBlock('sandbox'), { TARGET: envName });
    assert.deepEqual([good.status, good.output], [0, `origin=${origin}\n`], envName);
  }
  const other = runWith('echo "  https://bridge-sandbox-staging.acct.workers.dev"', runBlock('sandbox'), { TARGET: 'production' });
  assert.equal(other.status, 1, "staging's sandbox is never production's");
  assert.equal(runWith('exit 1', runBlock('sandbox')).status, 1);
});

const live = (versions) => `echo '${JSON.stringify({ versions })}'`;
const MISSING = "echo '  This Worker does not exist on your account. [code: 10007]' >&2; exit 1";

test('live-version prints the live version, nothing for a missing Worker, and fails on anything else', () => {
  const run = (wrangler) => runWith(wrangler, 'bash scripts/live-version.sh viewer/wrangler.jsonc staging');
  const one = run(live([{ version_id: 'v1', percentage: 100 }]));
  assert.deepEqual([one.status, one.stdout], [0, 'v1\n']);
  assert.match(one.calls, /^wrangler deployments status --config viewer\/wrangler\.jsonc --env staging --json$/m);
  assert.equal(run(live([{ version_id: 'v1', percentage: 10 }, { version_id: 'v2', percentage: 90 }])).stdout, 'v2\n');
  const missing = run(MISSING);
  assert.deepEqual([missing.status, missing.stdout], [0, '']);
  for (const broken of ['echo "Authentication error [code: 10000]" >&2; exit 1', "echo '{}'", live([])]) {
    const result = run(broken);
    assert.notEqual(result.status, 0, broken);
    assert.equal(result.stdout.trim().replace('null', ''), '', broken);
  }
});

test('the live versions are noted before the files change, and an unreadable one stops the deploy', () => {
  const byConfig = `case "$*" in *viewer/*) ${live([{ version_id: 'files-1', percentage: 100 }])} ;; *) ${live([{ version_id: 'pages-1', percentage: 100 }])} ;; esac`;
  assert.equal(runWith(byConfig, runBlock('live')).output, 'viewer=files-1\npages=pages-1\n');
  assert.equal(runWith(MISSING, runBlock('live')).output, 'viewer=\npages=\n');
  const broken = runWith('echo "Authentication error [code: 10000]" >&2; exit 1', runBlock('live'));
  assert.deepEqual([broken.status, broken.output], [1, '']);
});

test('the old viewer files go back only when bridge-pages did not move', () => {
  const before = { VIEWER_BEFORE: 'files-1', PAGES_BEFORE: 'pages-1' };
  const stayed = runWith(live([{ version_id: 'pages-1', percentage: 100 }]), runBlock('restore'), before);
  assert.equal(stayed.status, 0);
  assert.match(stayed.calls, /^wrangler rollback files-1 --config viewer\/wrangler\.jsonc --env staging --yes /m);
  const moved = runWith(live([{ version_id: 'pages-2', percentage: 100 }]), runBlock('restore'), before);
  assert.equal(moved.status, 0);
  assert.doesNotMatch(moved.calls, /rollback/);
  assert.match(workflow, /id: restore\n\s+if: \(failure\(\) \|\| cancelled\(\)\) && steps\.live\.outputs\.viewer != ''\n/);
});

// ---------------------------------------------------------------- console smoke

const { consoleSmokeCheck } = await import('../../cloud/scripts/console-smoke.mjs');
const CONSOLE = 'https://bridge-admin-staging.agentclash.dev';
const API = 'https://bridge-cloud-staging.agentclash.dev';

function consoleStub(overrides = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const origin = new Headers(init.headers).get('origin');
    const { pathname } = new URL(url);
    if (init.method === 'OPTIONS') {
      const open = overrides.allowAny || origin === CONSOLE || (overrides.allowAnyOn && pathname.includes(overrides.allowAnyOn));
      const allow = open ? { 'access-control-allow-origin': origin } : {};
      return new Response(null, { status: origin === CONSOLE ? 204 : 405, headers: allow });
    }
    if (url.startsWith(API) && pathname.endsWith('/telemetry/export')) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: overrides.exportStatus ?? 401,
        headers: {
          'cache-control': 'no-store',
          ...(origin === CONSOLE ? { 'access-control-allow-origin': origin } : {}),
          ...(overrides.noExpose ? {} : { 'access-control-expose-headers': 'content-disposition' }),
        },
      });
    }
    if (url === `${CONSOLE}/`) {
      return new Response(overrides.page ?? '<meta name="bridge-console" content="{}">', {
        status: 200,
        headers: {
          'content-security-policy':
            overrides.csp ?? `default-src 'none'; connect-src ${API} https://api.workos.com; frame-ancestors 'none'`,
        },
      });
    }
    if (url === `${CONSOLE}/v1/me`) return new Response('Not found', { status: overrides.apiStatus ?? 404 });
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, calls };
}

test('console smoke passes on the console page, a 404 for the API there, and CORS for that origin only', async () => {
  const { fetch, calls } = consoleStub();
  assert.deepEqual(await consoleSmokeCheck(`${CONSOLE}/`, API, { fetch, ...fast }), { ok: true, attempts: 1 });
  for (const { init } of calls) {
    assert.equal(new Headers(init.headers).get('authorization'), null, 'sends no credentials');
    assert.ok(['GET', 'OPTIONS'].includes(init.method ?? 'GET'), 'writes nothing');
  }
  const preflights = calls.filter(({ init }) => init.method === 'OPTIONS').map(({ init }) => new Headers(init.headers).get('access-control-request-method'));
  assert.deepEqual(preflights, ['GET', 'GET', 'GET', 'GET', 'DELETE', 'DELETE', 'POST', 'POST']);
});

test('console smoke fails on a missing CSP, the API on the console host, or CORS for any origin', async () => {
  for (const [name, overrides] of Object.entries({
    csp: { csp: "default-src 'self'" },
    page: { page: '<html></html>' },
    api: { apiStatus: 401 },
    cors: { allowAny: true },
    'cors on erase': { allowAnyOn: 'telemetry:erase' },
    'an open export': { exportStatus: 200 },
    'no exposed file name': { noExpose: true },
  })) {
    const result = await consoleSmokeCheck(CONSOLE, API, { fetch: consoleStub(overrides).fetch, ...fast });
    assert.equal(result.ok, false, name);
  }
});
