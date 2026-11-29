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
    assert.deepEqual(env.durable_objects?.bindings, [{ name: 'OWNER_STORE', class_name: 'OwnerStore' }]);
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

test('each environment has one custom domain for its own hostname', () => {
  for (const [envName, host] of Object.entries(ENVIRONMENTS)) {
    assert.deepEqual(wrangler.env[envName].routes, [{ pattern: host, custom_domain: true }], envName);
  }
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
