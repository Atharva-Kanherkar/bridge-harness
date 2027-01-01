#!/usr/bin/env node
// The admin console end to end, in Chromium, against the real Worker in
// `wrangler dev` (local D1 and Durable Objects) and a local WorkOS stand-in.
// The console is served on http://localhost:<port> and the API on
// http://127.0.0.1:<port>: one Worker, two origins, so CORS and the CSP are
// exercised as in production.
//
//   bun run admin:e2e                     # builds the console first
//   bun run admin:e2e -- --no-build
//
// Playwright is not a dependency of this repository: it is imported from
// BRIDGE_PLAYWRIGHT_MODULE, else resolved as "playwright". Screenshots and
// results go to BRIDGE_ADMIN_E2E_OUT (default: a temp directory).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeWorkos } from './fake-workos.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLOUD = join(ROOT, 'cloud');
const PORT = Number(process.env.BRIDGE_ADMIN_E2E_PORT ?? 18787);
const WORKOS_PORT = PORT + 1;
const API = `http://127.0.0.1:${PORT}`;
const CONSOLE = `http://localhost:${PORT}`;
const CLIENT_ID = 'client_e2e';
const API_KEY = 'sk_e2e_stand_in';
const OUT = process.env.BRIDGE_ADMIN_E2E_OUT ?? mkdtempSync(join(tmpdir(), 'bridge-admin-e2e-'));
mkdirSync(OUT, { recursive: true });

const failures = [];
const passes = [];
function check(ok, what) {
  (ok ? passes : failures).push(what);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

const b64url = (value) => Buffer.from(value).toString('base64url');

async function apiCall(method, path, who, body) {
  const headers = { authorization: `Bearer ${who.token}`, 'x-bridge-device': who.device };
  if (who.profile) headers['x-bridge-profile'] = who.profile;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

function sql(persist, command) {
  run('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--persist-to', persist, '--command', command], CLOUD);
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

const PEOPLE = {
  ada: { id: 'user_e2e_ada', email: 'ada@acme.test', first_name: 'Ada', last_name: 'Lovelace' },
  cy: { id: 'user_e2e_cy', email: 'cy@acme.test', first_name: 'Cy', last_name: 'Young' },
  dee: { id: 'user_e2e_dee', email: 'dee@acme.test', first_name: 'Dee', last_name: 'Member' },
};

async function seed(fake, persist) {
  const who = {};
  for (const [key, user] of Object.entries(PEOPLE)) {
    fake.addUser(user);
    who[key] = {
      // A fake token lives 300 s and the run takes longer, so each call mints a fresh one.
      get token() {
        return fake.token(user.id);
      },
      device: `dev_e2e_${key}_seed`,
      profile: b64url(JSON.stringify({ email: user.email, name: `${user.first_name} ${user.last_name}` })),
    };
    await apiCall('GET', '/v1/me', who[key]);
    await apiCall('POST', '/v1/devices', who[key], { id: who[key].device, name: 'Seed Mac', platform: 'macos' });
  }
  const created = await apiCall('POST', '/v1/organizations', who.ada, { name: 'Acme' });
  const orgId = created.organization.id;
  const orgOwner = created.owner.id;
  const region = (await apiCall('POST', `/v1/organizations/${orgId}/teams`, who.ada, { name: 'Region East' })).team;
  const store = (
    await apiCall('POST', `/v1/organizations/${orgId}/teams`, who.ada, { name: 'Store 12', parent_owner_id: region.id })
  ).team;
  const marketing = (await apiCall('POST', `/v1/organizations/${orgId}/teams`, who.ada, { name: 'Marketing' })).team;
  const now = new Date().toISOString();
  sql(
    persist,
    `INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES
       ('${orgOwner}', '${PEOPLE.cy.id}', 'member', 'manual', '${now}'),
       ('${orgOwner}', '${PEOPLE.dee.id}', 'member', 'manual', '${now}'),
       ('${store.id}', '${PEOPLE.cy.id}', 'member', 'manual', '${now}')`,
  );
  await apiCall('POST', `/v1/owners/${orgOwner}/records:push`, who.ada, {
    device_id: who.ada.device,
    changes: [
      {
        collection: 'taste_rule',
        id: 'tr_e2e_review',
        scope_key: 'account',
        schema_version: 1,
        payload: { kind: 'prefer', body: 'Prefer small pull requests with a test for each change.', status: 'active' },
        base_rev: 0,
        deleted: false,
      },
    ],
  });
  // Shared skills (#1483): Cy shares one with Store 12, Dee and Ada with the organization.
  const skill = (name, slug, description, files) => ({ name, slug, description, harnesses: ['claude', 'codex'], files });
  await apiCall('POST', `/v1/owners/${store.id}/skills`, who.cy, skill('Shelf audit', 'shelf-audit', 'Check a store shelf photo against the planogram.', [
    { path: 'SKILL.md', text: '---\nname: shelf-audit\n---\nCompare the photo with the planogram.' },
  ]));
  await apiCall('POST', `/v1/owners/${orgOwner}/skills`, who.dee, skill('Release notes', 'release-notes', 'Write release notes from merged pull requests.', [
    { path: 'SKILL.md', text: '---\nname: release-notes\n---\nRead the merged PRs, then write short notes.' },
    { path: 'scripts/collect.sh', text: '#!/bin/sh\ngh pr list --state merged\n' },
  ]));
  await apiCall('POST', `/v1/owners/${orgOwner}/skills`, who.ada, skill('Incident review', 'incident-review', 'Draft a blameless incident review from a timeline.', [
    { path: 'SKILL.md', text: '---\nname: incident-review\n---\nStart from the timeline.' },
  ]));
  return { orgId, orgOwner, ada: who.ada, teams: { region: region.id, store: store.id, marketing: marketing.id } };
}

async function inPool(items, size, work) {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await work(items[index], index);
      }
    }),
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const USAGE_PEOPLE = 200;
const USAGE_DAYS = 90;
const USAGE_HARNESSES = ['claude', 'codex', 'opencode'];

// 200 managed people, each on one harness, sending 90 days of sessions and turns
// through the ingest API. Returns the sums the Overview must show for the whole
// range, and for Region East (Store 12 is its child team).
async function seedUsage(fake, persist, orgId, orgOwner, teams) {
  const now = Date.now();
  const today = now - (now % DAY_MS);
  const people = Array.from({ length: USAGE_PEOPLE }, (_, i) => ({
    id: `user_e2e_p${String(i).padStart(3, '0')}`,
    email: `p${i}@acme.test`,
    first_name: 'Person',
    last_name: String(i),
    team: i % 3 === 0 ? teams.store : i % 3 === 1 ? teams.marketing : null,
  }));
  const sessions = {};
  await inPool(people, 10, async (person) => {
    fake.addUser(person);
    sessions[person.id] = {
      token: fake.token(person.id),
      device: `dev_e2e_${person.id}`,
      profile: b64url(JSON.stringify({ email: person.email, name: `${person.first_name} ${person.last_name}` })),
    };
    await apiCall('GET', '/v1/me', sessions[person.id]);
    await apiCall('POST', '/v1/devices', sessions[person.id], { id: sessions[person.id].device, name: 'Mac', platform: 'macos' });
  });
  const stamp = new Date(now).toISOString();
  const rows = people.flatMap((person) => [
    `('${orgOwner}', '${person.id}', 'member', 'manual', '${stamp}')`,
    ...(person.team ? [`('${person.team}', '${person.id}', 'member', 'manual', '${stamp}')`] : []),
  ]);
  sql(
    persist,
    `INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES ${rows.join(', ')};
     UPDATE persons SET managed_org_id = '${orgId}' WHERE id LIKE 'user_e2e_p%';`,
  );

  const all = { sessions: 0, tokens: 0, billed: 0, apiEquivalent: 0, people: new Set() };
  const region = { sessions: 0, tokens: 0 };
  await inPool(people, 10, async (person, i) => {
    const harness = USAGE_HARNESSES[i % USAGE_HARNESSES.length];
    const billing = i % 4 === 0 ? 'api_key' : 'subscription';
    const events = [];
    for (let d = 0; d < USAGE_DAYS; d += 1) {
      if ((i + d) % 3 === 0) continue;
      const start = d === 0 ? now - (i + 1) * 60_000 : today - d * DAY_MS + (8 + (i % 10)) * 60 * 60 * 1000;
      const session = `s_${person.id}_${d}`;
      events.push({ event_id: crypto.randomUUID(), kind: 'session.started', at: new Date(start).toISOString(), session_id: session, harness, billing_mode: billing, origin: 'bridge' });
      all.sessions += 1;
      all.people.add(person.id);
      if (person.team === teams.store) region.sessions += 1;
      for (let t = 0; t < 2; t += 1) {
        const tokens = { uncached_input: 1000 + i, output: 200 + d * 3 + t };
        const cost = billing === 'api_key' ? { reported_microusd: 4000 + i * 10 + t } : { estimated_microusd: 2500 + d * 10 + t };
        events.push({
          event_id: crypto.randomUUID(),
          kind: 'turn.usage',
          at: new Date(start + (t + 1) * 1000).toISOString(),
          session_id: session,
          turn_id: `${session}_t${t}`,
          harness,
          billing_mode: billing,
          origin: 'bridge',
          model: harness === 'claude' ? 'claude-sonnet-5-5' : harness === 'codex' ? 'gpt-5.5' : 'kimi-k2',
          tokens,
          cost,
        });
        const sum = tokens.uncached_input + tokens.output;
        all.tokens += sum;
        if (person.team === teams.store) region.tokens += sum;
        if (billing === 'api_key') all.billed += cost.reported_microusd;
        else all.apiEquivalent += cost.estimated_microusd;
      }
    }
    if (harness === 'claude' && billing === 'subscription' && i % 10 === 1) {
      const at = new Date(today - DAY_MS + 12 * 60 * 60 * 1000).toISOString();
      const resets = new Date(today - DAY_MS + 14 * 60 * 60 * 1000).toISOString();
      events.push(
        { event_id: crypto.randomUUID(), kind: 'quota.reading', at, harness, quota: { window: '7d', used_percent: 93, plan: 'max' } },
        { event_id: crypto.randomUUID(), kind: 'quota.reading', at, harness, quota: { window: '5h', used_percent: 100, resets_at: resets, plan: 'max' } },
      );
    }
    for (let from = 0; from < events.length; from += 500) {
      const result = await apiCall('POST', '/v1/telemetry:ingest', sessions[person.id], { schema: 1, events: events.slice(from, from + 500) });
      if (result.accepted !== Math.min(500, events.length - from)) throw new Error(`ingest for ${person.id} accepted ${result.accepted}`);
    }
  });
  return { all: { ...all, people: all.people.size }, region };
}

const HEAVY_TURNS = 50_000;

// The People list's other states and one heavy person (#1430): Hana sends 50,000
// turns on two harnesses with tools and plan readings, Lee stopped reporting 40
// days ago, Bea only opened a session in the last 14 days, and Cy, now managed,
// never reported. Runs at the Activity level so tool calls are kept.
async function seedPeoplePage(fake, persist, orgId, orgOwner) {
  const now = Date.now();
  const today = now - (now % DAY_MS);
  const extra = {
    heavy: { id: 'user_e2e_hana', email: 'hana@acme.test', first_name: 'Hana', last_name: 'Okafor' },
    late: { id: 'user_e2e_lee', email: 'lee@acme.test', first_name: 'Lee', last_name: 'Park' },
    quiet: { id: 'user_e2e_bea', email: 'bea@acme.test', first_name: 'Bea', last_name: 'Quinn' },
  };
  const who = {};
  for (const [key, person] of Object.entries(extra)) {
    fake.addUser(person);
    who[key] = {
      token: fake.token(person.id),
      device: `dev_e2e_${key}`,
      profile: b64url(JSON.stringify({ email: person.email, name: `${person.first_name} ${person.last_name}` })),
    };
    await apiCall('GET', '/v1/me', who[key]);
    await apiCall('POST', '/v1/devices', who[key], { id: who[key].device, name: 'Mac', platform: 'macos' });
  }
  const stamp = new Date(now).toISOString();
  sql(
    persist,
    `INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES
       ${Object.values(extra).map((person) => `('${orgOwner}', '${person.id}', 'member', 'manual', '${stamp}')`).join(', ')};
     UPDATE persons SET managed_org_id = '${orgId}' WHERE id IN ('${PEOPLE.cy.id}', ${Object.values(extra).map((person) => `'${person.id}'`).join(', ')});`,
  );
  const send = async (session, events) => {
    for (let from = 0; from < events.length; from += 500) {
      const result = await apiCall('POST', '/v1/telemetry:ingest', session, { schema: 1, events: events.slice(from, from + 500) });
      if (result.accepted !== Math.min(500, events.length - from)) throw new Error(`ingest accepted ${result.accepted}`);
    }
  };
  const id = () => crypto.randomUUID();
  const iso = (ms) => new Date(ms).toISOString();
  const turn = (session, harness, billing, model, at, n, account) => ({
    event_id: id(),
    kind: 'turn.usage',
    at: iso(at),
    session_id: session,
    turn_id: `${session}_t${n}`,
    harness,
    billing_mode: billing,
    origin: 'bridge',
    account,
    model,
    tokens: { uncached_input: 1200 + (n % 50), cache_read: 4000, output: 300 + (n % 40) },
    cost: billing === 'api_key' ? { reported_microusd: 9000 + (n % 100) } : { estimated_microusd: 6000 + (n % 100) },
  });

  // Hana: 500 sessions over 50 days, 100 turns each.
  const TOOLS = [
    { name: 'Bash', kind: 'builtin' },
    { name: 'Edit', kind: 'builtin' },
    { name: 'search_issues', kind: 'mcp', mcp_server: 'linear' },
    { name: 'review', kind: 'skill' },
    { name: 'explore', kind: 'subagent' },
  ];
  const heavy = [];
  const perSession = HEAVY_TURNS / 500;
  for (let s = 0; s < 500; s += 1) {
    const d = Math.floor(s / 10);
    const claude = s % 2 === 0;
    const harness = claude ? 'claude' : 'codex';
    const billing = claude ? 'subscription' : 'api_key';
    const model = claude ? (s % 4 === 0 ? 'claude-opus-5-5' : 'claude-sonnet-5-5') : 'gpt-5.5';
    const account = claude ? { id: 'acct_hana_max', label: 'Max', email: 'hana@acme.test' } : { id: 'acct_hana_api', label: 'API key' };
    const start = d === 0 ? now - (s + 1) * 5 * 60_000 : today - d * DAY_MS + (8 + (s % 10)) * 60 * 60 * 1000;
    const session = `s_hana_${s}`;
    heavy.push({ event_id: id(), kind: 'session.started', at: iso(start), session_id: session, harness, billing_mode: billing, origin: 'bridge', account });
    for (let t = 0; t < perSession; t += 1) heavy.push(turn(session, harness, billing, model, start + (t + 1) * 1000, t, account));
    for (let k = 0; k < 4; k += 1) {
      const tool = TOOLS[(s + k) % TOOLS.length];
      heavy.push({
        event_id: id(),
        kind: 'tool.completed',
        at: iso(start + (k + 1) * 7000),
        session_id: session,
        harness,
        origin: 'bridge',
        tool: { ...tool, success: (s + k) % 9 !== 0, duration_ms: 400 + ((s * 37 + k * 11) % 4000) },
      });
    }
  }
  for (let d = 0; d < 50; d += 1) {
    const at = today - d * DAY_MS + 15 * 60 * 60 * 1000;
    const week = 30 + ((49 - d) % 7) * 10;
    heavy.push(
      { event_id: id(), kind: 'quota.reading', at: iso(at), harness: 'claude', quota: { window: '7d', used_percent: Math.min(100, week), plan: 'max' } },
      { event_id: id(), kind: 'quota.reading', at: iso(at), harness: 'codex', quota: { window: '7d', used_percent: 20 + (d % 5) * 8, plan: 'pro' } },
    );
    if (d % 6 === 0) {
      heavy.push({
        event_id: id(),
        kind: 'quota.reading',
        at: iso(at),
        harness: 'claude',
        quota: { window: '5h', used_percent: 100, resets_at: iso(at + 2 * 60 * 60 * 1000), plan: 'max' },
      });
    }
  }
  await send(who.heavy, heavy);

  // Lee: sessions 40 to 44 days ago and nothing since.
  const late = [];
  for (let d = 40; d < 45; d += 1) {
    const start = today - d * DAY_MS + 10 * 60 * 60 * 1000;
    late.push({ event_id: id(), kind: 'session.started', at: iso(start), session_id: `s_lee_${d}`, harness: 'codex', billing_mode: 'subscription', origin: 'bridge' });
    for (let t = 0; t < 3; t += 1) late.push(turn(`s_lee_${d}`, 'codex', 'subscription', 'gpt-5.5', start + (t + 1) * 1000, t));
  }
  await send(who.late, late);

  // Bea: turns 20 days ago, then a session two days ago that never called a model.
  const quietStart = today - 20 * DAY_MS + 9 * 60 * 60 * 1000;
  await send(who.quiet, [
    { event_id: id(), kind: 'session.started', at: iso(quietStart), session_id: 's_bea_old', harness: 'claude', billing_mode: 'subscription', origin: 'bridge' },
    turn('s_bea_old', 'claude', 'subscription', 'claude-sonnet-5-5', quietStart + 1000, 0),
    { event_id: id(), kind: 'session.started', at: iso(today - 2 * DAY_MS + 9 * 60 * 60 * 1000), session_id: 's_bea_new', harness: 'claude', billing_mode: 'subscription', origin: 'bridge' },
  ]);
  return { heavy: extra.heavy.id, late: extra.late.id, quiet: extra.quiet.id, never: PEOPLE.cy.id };
}

async function settled(page) {
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await page.waitForTimeout(300);
}

const SCREENS = [
  ['overview', 'Overview'],
  ['teams', 'Teams'],
  ['people', 'People'],
  ['members', 'Members'],
  ['seats', 'Seats'],
  ['ingest-keys', 'Ingest keys'],
  ['decisions', 'Plan decisions'],
  ['sessions', 'Sessions'],
  ['teams-usage', 'Team usage'],
  ['repositories', 'Repositories'],
  ['budgets', 'Budgets'],
  ['insights', 'Insights'],
  ['sign-in', 'Sign-in and directory'],
  ['policy', 'Policy'],
  ['rules', 'Rules'],
  ['skills', 'Skills'],
  ['audit', 'Audit log'],
  ['settings', 'Settings'],
];

async function main() {
  if (!process.argv.includes('--no-build')) run('bun', ['run', 'admin:build'], ROOT);
  const persist = mkdtempSync(join(tmpdir(), 'bridge-admin-d1-'));
  run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist], CLOUD);
  const fake = await startFakeWorkos({ port: WORKOS_PORT, clientId: CLIENT_ID, consoleOrigin: CONSOLE, apiKey: API_KEY });
  const dev = spawn(
    'npx',
    [
      'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', persist,
      '--show-interactive-dev-session=false',
      '--var', `WORKOS_CLIENT_IDS:${CLIENT_ID}`,
      '--var', `WORKOS_API_BASE:${fake.base}`,
      '--var', `WORKOS_API_KEY:${API_KEY}`,
      '--var', `ADMIN_ORIGIN:${CONSOLE}`,
      '--var', `API_ORIGIN:${API}`,
    ],
    { cwd: CLOUD, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const devLog = [];
  dev.stdout.on('data', (chunk) => devLog.push(String(chunk)));
  dev.stderr.on('data', (chunk) => devLog.push(String(chunk)));
  let browser;
  try {
    await waitFor(`${API}/v1/me`);
    const { orgId, orgOwner, ada, teams } = await seed(fake, persist);
    const axeSource = readFileSync(createRequire(join(ROOT, 'package.json')).resolve('axe-core/axe.min.js'), 'utf8');
    const { chromium } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? 'playwright');
    browser = await chromium.launch();

    const tokenRequests = [];
    async function open(colorScheme) {
      const context = await browser.newContext({ colorScheme, viewport: { width: 1280, height: 860 }, acceptDownloads: true });
      await context.addInitScript(() => {
        window.bridgeCsp = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          window.bridgeCsp.push(`${event.violatedDirective} ${event.blockedURI}`);
        });
      });
      const page = await context.newPage();
      page.on('request', (request) => {
        const auth = request.headers().authorization;
        if (auth) tokenRequests.push(new URL(request.url()).origin);
      });
      return { context, page };
    }

    async function signIn(page, name) {
      await page.goto(`${CONSOLE}/`);
      await page.getByRole('link', { name: `Sign in as ${name}` }).click();
      await page.waitForURL((url) => url.origin === CONSOLE && url.pathname !== '/callback');
      await page.waitForSelector('h1');
      await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
    }

    async function axe(page, label) {
      await page.evaluate(axeSource);
      const result = await page.evaluate(() =>
        window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } }),
      );
      const bad = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      check(bad.length === 0, `axe ${label}: no serious or critical issue${bad.length ? ` (${bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`).join('; ')})` : ''}`);
    }

    async function csp(page, label) {
      const seen = await page.evaluate(() => window.bridgeCsp);
      check(seen.length === 0, `CSP ${label}: no violation${seen.length ? ` (${seen.join(', ')})` : ''}`);
    }

    // Where each screen sits: its place in the sidebar, then its tab there. A place left with one screen reads as that screen.
    const PLACES = {
      Overview: { overview: 'Overview' },
      Usage: { people: 'People', 'teams-usage': 'Teams', repositories: 'Repositories', sessions: 'Sessions', outcomes: 'Outcomes' },
      Spend: { budgets: 'Budgets', seats: 'Seats', decisions: 'Plan decisions' },
      Insights: { insights: 'Insights' },
      Guidance: { playbooks: 'Playbooks', rules: 'Rules', skills: 'Skills', artifacts: 'Artifacts' },
      Organization: { members: 'Members', teams: 'Teams', 'sign-in': 'Sign-in and directory' },
      Settings: { settings: 'General', policy: 'Policy', 'ingest-keys': 'Ingest keys', audit: 'Audit log' },
      'My usage': { me: 'My usage' },
    };

    async function openScreen(page, slug) {
      const [place, screens] = Object.entries(PLACES).find(([, listed]) => slug in listed);
      const tab = page.getByRole('navigation', { name: place, exact: true }).getByRole('link', { name: screens[slug], exact: true });
      if ((await tab.count()) === 0) {
        const link = page.getByRole('navigation', { name: 'Console' }).getByRole('link', { name: new RegExp(`^(${place}|${screens[slug]})$`) });
        const lands = (await link.getAttribute('href')).endsWith(`/${slug}`);
        await link.click();
        if (lands) return;
      }
      await tab.click();
    }

    const switcher = (page) => page.getByRole('button', { name: /^Organization: / });

    async function visit(page, slug, title) {
      await openScreen(page, slug);
      await page.waitForURL(`${CONSOLE}/${orgId}/${slug}`);
      await page.getByRole('heading', { level: 1, name: title }).waitFor();
      await settled(page);
    }

    // A member the organization does not manage (she was invited by email) opens it to read: who is in it,
    // its rules, skills, playbooks and policy, and no usage, which it does not record of her.
    // In the second theme she creates an organization of her own and lands on it.
    for (const scheme of ['light', 'dark']) {
      const { context, page } = await open(scheme);
      const calls = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === API && request.method() !== 'OPTIONS') calls.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await signIn(page, 'Dee');
      check(page.url() === `${CONSOLE}/${orgId}/teams`, `a member lands on the organization's teams (${scheme})`);
      const places = await page.getByRole('navigation', { name: 'Console' }).getByRole('link').allTextContents();
      check(JSON.stringify(places) === JSON.stringify(['Guidance', 'Organization', 'Settings']), `a member has what is theirs to read (${places.join(', ')})`);
      for (const [slug, title] of [['members', 'Members'], ['rules', 'Rules'], ['skills', 'Skills'], ['policy', 'Policy'], ['settings', 'Settings']]) {
        await visit(page, slug, title);
        await axe(page, `${title} for a member (${scheme})`);
        await page.screenshot({ path: join(OUT, `member-${slug}-${scheme}.png`), fullPage: true });
      }
      const changes = await page.locator('main').getByRole('button', { name: /^(Invite|New team|Lock|Save|Review changes)/ }).count();
      check(changes === 0, `a member is offered no change to the organization (${scheme})`);
      const writes = calls.filter((sent) => !sent.startsWith('GET ') && sent !== 'POST /v1/devices');
      check(writes.length === 0, `reading as a member writes nothing (${writes.join(', ')})`);
      await csp(page, `member pages (${scheme})`);
      if (scheme === 'dark') {
        await switcher(page).click();
        await page.getByRole('menuitem', { name: 'New organization' }).click();
        await page.getByLabel('Organization name').fill('  Dee Labs  ');
        const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/organizations'));
        await page.getByRole('button', { name: 'Create organization' }).click();
        const response = await created;
        check(response.status() === 201, 'creating an organization answered 201');
        check(response.request().postData() === '{"name":"Dee Labs"}', 'the request carries only the trimmed name');
        const newOrg = (await response.json()).organization.id;
        await page.waitForURL(`${CONSOLE}/${newOrg}/teams`);
        await page.getByRole('heading', { level: 1, name: 'Teams' }).waitFor();
        await settled(page);
        check((await switcher(page).textContent()).includes('Dee Labs'), 'the new organization opens with its name in the switcher');
        await openScreen(page, 'members');
        await page.getByRole('heading', { level: 1, name: 'Members' }).waitFor();
        await settled(page);
        check((await page.locator('main').textContent()).includes('dee@acme.test'), 'Members lists the creator');
        await page.screenshot({ path: join(OUT, 'create-org-created-dark.png'), fullPage: true });
      }
      await context.close();
    }

    // The org owner in light: every screen, a role change, a policy change, an export.
    {
      const { context, page } = await open('light');
      await signIn(page, 'Ada');
      check(page.url() === `${CONSOLE}/${orgId}/overview`, 'sign-in lands on the Overview');
      for (const [slug, title] of SCREENS) {
        await visit(page, slug, title);
        await axe(page, `${title} (light)`);
        await csp(page, title);
      }
      await visit(page, 'teams', 'Teams');
      check((await page.getByRole('list', { name: 'Teams' }).textContent()).includes('Store 12'), 'teams show the tree');
      await page.screenshot({ path: join(OUT, 'teams-light.png'), fullPage: true });

      await visit(page, 'members', 'Members');
      const patch = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/members/'));
      await page.getByRole('combobox', { name: 'Role for Cy Young' }).click();
      await page.getByRole('option', { name: 'Admin', exact: true }).click();
      check((await patch).status() === 200, 'role change answered 200');
      await settled(page);
      check((await page.getByRole('combobox', { name: 'Role for Cy Young' }).textContent()).includes('Admin'), 'the row shows the new role');
      await page.screenshot({ path: join(OUT, 'members-light.png'), fullPage: true });

      // A team's page: add someone already in the organization, change their team role, take them out.
      await visit(page, 'teams', 'Teams');
      await page.getByRole('list', { name: 'Teams' }).getByRole('link', { name: 'Marketing', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: 'Marketing' }).waitFor();
      await settled(page);
      check(page.url().startsWith(`${CONSOLE}/${orgId}/teams/own_`), `the team opens on its own path (${page.url()})`);
      await axe(page, 'team page (light)');
      await page.getByRole('button', { name: 'Add people' }).click();
      const addDialog = page.getByRole('dialog');
      await addDialog.waitFor();
      await addDialog.getByRole('checkbox', { name: 'Dee Member dee@acme.test' }).click();
      await addDialog.getByRole('combobox', { name: 'Role in the team' }).click();
      await page.getByRole('option', { name: 'Team admin', exact: true }).click();
      await page.waitForTimeout(300);
      await axe(page, 'add people dialog (light)');
      await page.screenshot({ path: join(OUT, 'team-add-people-light.png') });
      const addAnswer = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/members'));
      await addDialog.getByRole('button', { name: 'Add 1 person' }).click();
      const added = await addAnswer;
      check(added.status() === 201, 'adding to a team answered 201');
      check(JSON.parse(added.request().postData()).role === 'team_admin', 'the request carries the role chosen');
      await addDialog.waitFor({ state: 'detached' });
      await settled(page);
      const members = page.getByRole('list', { name: 'Members' });
      check((await members.textContent()).includes('dee@acme.test'), 'the team lists the person added');
      const teamRole = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/members/'));
      await page.getByRole('combobox', { name: 'Team role for Dee Member' }).click();
      await page.getByRole('option', { name: 'Member', exact: true }).click();
      check((await teamRole).status() === 200, 'a team role change answered 200');
      const approval = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/teams/'));
      await page.getByRole('switch', { name: 'Ask a team admin before sharing' }).click();
      const approvalAnswer = await approval;
      check(approvalAnswer.status() === 200 && approvalAnswer.request().postData() === '{"share_requires_approval":true}', 'the sharing switch sends only that key');
      await settled(page);
      await page.screenshot({ path: join(OUT, 'team-page-light.png'), fullPage: true });
      await members.getByRole('button', { name: 'Remove' }).click();
      const removed = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/members/'));
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
      check((await removed).status() === 200, 'removing from a team answered 200');
      await settled(page);
      check(!(await page.locator('main').textContent()).includes('dee@acme.test'), 'the person leaves the team list');

      // Pending invitations: send one, see it, send it again, cancel it.
      await visit(page, 'members', 'Members');
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Email').fill('eve@acme.test');
      await page.getByRole('dialog').getByRole('button', { name: 'Send invitation' }).click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      const pending = page.getByRole('list', { name: 'Pending invitations' });
      await pending.waitFor();
      check((await pending.textContent()).includes('eve@acme.test'), 'a sent invitation shows as pending');
      const resent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/resend'));
      await pending.getByRole('button', { name: 'Resend' }).click();
      check((await resent).status() === 200, 'resend answered 200');
      await settled(page);
      check((await pending.textContent()).includes('Sent again to eve@acme.test.'), 'resend says it was sent');
      await axe(page, 'pending invitations (light)');
      await page.screenshot({ path: join(OUT, 'people-pending-light.png'), fullPage: true });
      await pending.getByRole('button', { name: 'Cancel' }).click();
      const cancelled = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/invitations/'));
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel invitation' }).click();
      check((await cancelled).status() === 200, 'cancel answered 200');
      await page.getByRole('list', { name: 'Pending invitations' }).waitFor({ state: 'detached' });
      check(true, 'the cancelled invitation leaves the list');

      // Settings: rename the organization; the switcher follows.
      await visit(page, 'settings', 'Settings');
      await page.getByLabel('Name', { exact: true }).fill('Acme Corp');
      const renamed = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/v1\/organizations\/[^/]+$/.test(new URL(r.url()).pathname));
      await page.getByRole('button', { name: 'Save' }).click();
      check((await renamed).status() === 200, 'renaming the organization answered 200');
      await page.getByText('Renamed to Acme Corp.').waitFor();
      check((await switcher(page).textContent()).includes('Acme Corp'), 'the switcher shows the new name');
      await page.screenshot({ path: join(OUT, 'settings-light.png'), fullPage: true });

      await visit(page, 'policy', 'Policy');
      await page.getByRole('switch', { name: 'People the organization manages may sync their own data' }).click();
      await page.getByRole('button', { name: 'Review changes' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      check((await dialog.textContent()).includes('stop syncing their own data'), 'the confirm step says what changes for members');
      await page.waitForTimeout(300);
      await axe(page, 'policy confirm dialog (light)');
      await page.screenshot({ path: join(OUT, 'policy-confirm-light.png') });
      const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith('/policy'));
      await dialog.getByRole('button', { name: 'Save policy' }).click();
      const savedResponse = await saved;
      check(savedResponse.status() === 200, 'policy change answered 200');
      check(JSON.stringify(JSON.parse(savedResponse.request().postData())) === '{"personal_sync":"off"}', 'the PATCH carries only the changed key');

      // Raising agent telemetry to Prompts asks for the level's name first.
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await page.getByRole('radio', { name: /^Prompts/ }).click();
      await page.getByRole('button', { name: 'Review changes' }).click();
      const raise = page.getByRole('dialog');
      await raise.waitFor();
      const saveRaise = raise.getByRole('button', { name: 'Save policy' });
      check(await saveRaise.isDisabled(), 'raising to Prompts holds Save until the level is typed');
      await raise.locator('#telemetry-confirm').fill('prompts');
      check(await saveRaise.isEnabled(), 'typing prompts enables Save');
      await page.waitForTimeout(300);
      await axe(page, 'telemetry confirm dialog (light)');
      await page.screenshot({ path: join(OUT, 'policy-telemetry-confirm-light.png') });
      const raised = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith('/policy'));
      await saveRaise.click();
      const raisedResponse = await raised;
      check(raisedResponse.status() === 200, 'raising agent telemetry answered 200');
      check(JSON.stringify(JSON.parse(raisedResponse.request().postData())) === '{"telemetry_level":3}', 'the PATCH carries only telemetry_level');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      check((await page.getByText('Included with Prompts').count()) === 2, 'Usage and Activity read as included with Prompts');
      await page.waitForTimeout(300);
      await page.locator('[aria-labelledby="telemetry-title"]').screenshot({ path: join(OUT, 'policy-telemetry-included-light.png') });

      await visit(page, 'audit', 'Audit log');
      const actions = await page.locator('tbody tr td:nth-child(3)').allTextContents();
      check(actions.includes('Changed the policy'), 'the audit log shows the policy change');
      check(actions.includes('Changed agent telemetry'), 'the audit log shows the telemetry change');
      check(actions.includes('Changed a role'), 'the audit log shows the role change');
      for (const label of ['Renamed the organization', 'Sent an invitation again', 'Cancelled an invitation', 'Added someone']) {
        check(actions.includes(label), `the audit log shows "${label}"`);
      }
      await page.screenshot({ path: join(OUT, 'audit-light.png'), fullPage: true });

      const filtered = page.waitForResponse((r) => r.url().includes('/audit?') && r.url().includes('action=policy.update'));
      await page.getByRole('combobox', { name: 'Action' }).click();
      await page.getByRole('option', { name: 'Changed the policy', exact: true }).click();
      await filtered;
      await settled(page);
      for (const format of ['csv', 'jsonl']) {
        const reloaded = page.waitForResponse((r) => r.url().includes('/audit?') && r.url().includes('action=policy.update'));
        const download = page.waitForEvent('download');
        await page.getByRole('button', { name: `Export ${format.toUpperCase()}` }).click();
        const file = await download;
        const path = join(OUT, file.suggestedFilename());
        await file.saveAs(path);
        await reloaded;
        await settled(page);
        const shown = await page.locator('tbody tr[data-audit-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-audit-id')));
        const text = readFileSync(path, 'utf8').trim();
        const ids =
          format === 'jsonl'
            ? text.split('\n').map((line) => JSON.parse(line).id)
            : text.split('\r\n').slice(1).map((line) => line.split(',')[0].replace(/^"|"$/g, ''));
        check(file.suggestedFilename().startsWith('bridge-audit-') && file.suggestedFilename().endsWith(`.${format}`), `${format} export named by the API (${file.suggestedFilename()})`);
        check(shown.length > 0 && JSON.stringify(ids) === JSON.stringify(shown), `${format} export holds exactly the rows the screen shows (${ids.length} rows)`);
      }
      await context.close();
    }

    // Shared skills (#1483): Ada sees what members shared on the organization and its teams, and
    // removes one only after confirming; the audit log names it.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Ada');
        await visit(page, 'skills', 'Skills');
        const rows = await page.getByRole('list', { name: 'Skills' }).locator('li').allTextContents();
        if (scheme === 'light') {
          check(rows.length === 3, `Skills lists the organization's and Store 12's skills (${rows.length})`);
          check(rows.some((row) => row.includes('Shelf audit') && row.includes('Store 12') && row.includes('Cy Young')), 'a team skill names its team and author');
          check(rows.some((row) => row.includes('Release notes') && row.includes('2 files')), 'a skill shows its file count');
        }
        await axe(page, `Skills (${scheme})`);
        await csp(page, `Skills (${scheme})`);
        await shot(page, `skills-${scheme}.png`);
        // Light removes Incident review; dark opens the dialog on another and cancels.
        await page.getByRole('button', { name: `Remove skill ${scheme === 'light' ? 'Incident review' : 'Release notes'}` }).click();
        await page.getByRole('dialog').waitFor();
        await page.waitForTimeout(300);
        await axe(page, `remove skill dialog (${scheme})`);
        await shot(page, `skills-remove-${scheme}.png`, false);
        if (scheme === 'light') {
          const removed = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/skills/'));
          await page.getByRole('dialog').getByRole('button', { name: 'Remove skill' }).click();
          check((await removed).status() === 200, 'removing a skill answered 200');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
          const left = await page.getByRole('list', { name: 'Skills' }).locator('li').allTextContents();
          check(left.length === 2 && !left.some((row) => row.includes('Incident review')), 'the removed skill leaves the list');
          await visit(page, 'audit', 'Audit log');
          check((await page.locator('main').textContent()).includes('Removed a shared skill'), 'the audit log names the removal');
        } else {
          await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        }
        await context.close();
      }
    }

    // The org owner in dark: every screen once more.
    {
      const { context, page } = await open('dark');
      await signIn(page, 'Ada');
      for (const [slug, title] of SCREENS) {
        await visit(page, slug, title);
        await axe(page, `${title} (dark)`);
        await csp(page, `${title} (dark)`);
      }
      await visit(page, 'teams', 'Teams');
      await page.screenshot({ path: join(OUT, 'teams-dark.png'), fullPage: true });
      await visit(page, 'policy', 'Policy');
      await page.screenshot({ path: join(OUT, 'policy-dark.png'), fullPage: true });
      await page.waitForTimeout(300);
      await page.locator('[aria-labelledby="telemetry-title"]').screenshot({ path: join(OUT, 'policy-telemetry-included-dark.png') });
      await visit(page, 'settings', 'Settings');
      await page.screenshot({ path: join(OUT, 'settings-dark.png'), fullPage: true });
      await visit(page, 'teams', 'Teams');
      await page.getByRole('list', { name: 'Teams' }).getByRole('link', { name: 'Region East', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: 'Region East' }).waitFor();
      await settled(page);
      await axe(page, 'team page (dark)');
      await page.screenshot({ path: join(OUT, 'team-page-dark.png'), fullPage: true });
      await page.getByRole('button', { name: 'Add people' }).click();
      await page.getByRole('dialog').waitFor();
      await page.waitForTimeout(400);
      await axe(page, 'add people dialog (dark)');
      await page.screenshot({ path: join(OUT, 'team-add-people-dark.png') });
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });

      // The invite dialog, for comparison with the new organization dialog's layout.
      await visit(page, 'members', 'Members');
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await page.getByRole('dialog').waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(OUT, 'invite-dialog-dark.png') });
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });

      // The new team dialog uses the same form layout.
      await visit(page, 'teams', 'Teams');
      await page.getByRole('button', { name: 'New team', exact: true }).click();
      await page.getByRole('dialog').waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(OUT, 'team-dialog-dark.png') });
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });

      // An owner starts a second organization from the switcher, which then shows it.
      await switcher(page).click();
      await page.getByRole('menuitem', { name: 'New organization' }).click();
      const newDialog = page.getByRole('dialog');
      await newDialog.waitFor();
      await page.waitForTimeout(400);
      await axe(page, 'new organization dialog (dark)');
      await page.screenshot({ path: join(OUT, 'new-org-dialog-dark.png') });
      await newDialog.getByLabel('Organization name').fill('Globex');
      const second = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/organizations'));
      await newDialog.getByRole('button', { name: 'Create organization' }).click();
      const secondOrg = (await (await second).json()).organization.id;
      await page.waitForURL(`${CONSOLE}/${secondOrg}/teams`);
      await settled(page);
      const pickerText = await switcher(page).textContent();
      await page.screenshot({ path: join(OUT, 'new-org-created-dark.png'), fullPage: true });
      check(pickerText.includes('Globex'), `the picker switches to the new organization (${pickerText})`);

      // Sign out: the console's device is revoked, and the page waits for the person.
      const consoleDevice = await page.evaluate(() => JSON.parse(sessionStorage.getItem('bridge-admin-device') ?? '{}').id);
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL(`${CONSOLE}/signed-out`);
      await page.getByText('You are signed out.').waitFor();
      await page.waitForTimeout(500);
      check(page.url() === `${CONSOLE}/signed-out`, 'sign-out lands on the signed-out page and stays there');
      check(await page.getByRole('button', { name: 'Sign in', exact: true }).isVisible(), 'the signed-out page offers Sign in');
      const { devices } = await apiCall('GET', '/v1/devices', ada);
      const revoked = devices.find((device) => device.id === consoleDevice);
      check(Boolean(revoked?.revoked_at), `sign-out revoked the console's device (${consoleDevice})`);
      await axe(page, 'signed out (dark)');
      await csp(page, 'signed out (dark)');
      await context.close();
    }

    // Overview (#1429): capture off, capture on with nothing yet, then 200 managed people over 90 days.
    {
      const figures = (page) =>
        page.locator('[aria-label="Key figures"] dt').evaluateAll((dts) =>
          Object.fromEntries(dts.map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? ''])),
        );
      const choose = async (page, field, option) => {
        await page.getByRole('combobox', { name: field }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
        await settled(page);
      };
      for (const [level, state, text] of [
        [0, 'off', 'Agent telemetry is off'],
        [1, 'empty', 'Nothing recorded in this range yet'],
      ]) {
        await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: level });
        for (const scheme of ['light', 'dark']) {
          const { context, page } = await open(scheme);
          await signIn(page, 'Ada');
          check(page.url() === `${CONSOLE}/${orgId}/overview`, `an owner lands on Overview (${state}, ${scheme})`);
          await settled(page);
          check((await page.locator('main').textContent()).includes(text), `Overview says "${text}" (${scheme})`);
          await axe(page, `Overview ${state} (${scheme})`);
          await csp(page, `Overview ${state} (${scheme})`);
          await page.screenshot({ path: join(OUT, `overview-${state}-${scheme}.png`), fullPage: true });
          await context.close();
        }
      }

      const seedStart = performance.now();
      const seeded = await seedUsage(fake, persist, orgId, orgOwner, teams);
      console.log(`seeded ${seeded.all.people} people, ${seeded.all.sessions} sessions in ${Math.round(performance.now() - seedStart)} ms`);

      const days = (n) => {
        const today = Date.now() - (Date.now() % DAY_MS);
        return { from: new Date(today - (n - 1) * DAY_MS).toISOString().slice(0, 10), to: new Date(today).toISOString().slice(0, 10) };
      };
      const range = days(USAGE_DAYS);
      const query = `from=${range.from}&to=${range.to}&tz=UTC`;
      const reads = [];
      for (let i = 0; i < 5; i += 1) {
        const started = performance.now();
        await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview?${query}`, ada);
        reads.push(Math.round(performance.now() - started));
      }
      const read = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview?${query}`, ada);
      check(Math.max(...reads) < 1000, `the 90-day read for 200 people answers in under 1 s (${reads.join(', ')} ms)`);
      check(read.kpis.active_people === seeded.all.people, `the read counts ${seeded.all.people} active people (${read.kpis.active_people})`);
      check(read.kpis.sessions === seeded.all.sessions, `the read counts every seeded session (${read.kpis.sessions} of ${seeded.all.sessions})`);
      check(read.kpis.tokens === seeded.all.tokens, `the read adds every seeded token (${read.kpis.tokens} of ${seeded.all.tokens})`);
      check(read.kpis.billed_microusd === seeded.all.billed, `billed spend is the API-key turns only (${read.kpis.billed_microusd} of ${seeded.all.billed})`);
      check(
        read.kpis.api_equivalent_microusd === seeded.all.apiEquivalent,
        `API-equivalent is the subscription turns only (${read.kpis.api_equivalent_microusd} of ${seeded.all.apiEquivalent})`,
      );
      check(read.coverage.reporting === USAGE_PEOPLE && read.coverage.never_reported === 0, `coverage: every managed person reports (${read.coverage.reporting})`);
      const teamRead = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview?${query}&team=${teams.region}`, ada);
      check(
        teamRead.kpis.sessions === seeded.region.sessions && teamRead.kpis.tokens === seeded.region.tokens,
        `Region East counts its child team's people (${teamRead.kpis.sessions} sessions of ${seeded.region.sessions})`,
      );

      /** As the console writes tokens: exact under a million, then three digits and a unit. */
      const shortTokens = (value) =>
        value < 1_000_000 ? value.toLocaleString('en-US') : new Intl.NumberFormat('en-US', { notation: 'compact', minimumSignificantDigits: 3, maximumSignificantDigits: 3 }).format(value);
      const money = (microusd) => `$${(microusd / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Ada');
        await settled(page);
        // Before any Select opens: base-ui's popup adds a <style> the console's CSP refuses, on every screen.
        await csp(page, `Overview populated (${scheme})`);
        const started = performance.now();
        const loaded = page.waitForResponse((r) => r.url().includes('/telemetry/overview?') && r.url().includes(`from=${range.from}`));
        await choose(page, 'Range', `Last ${USAGE_DAYS} days`);
        await loaded;
        await page.locator('[aria-label="Key figures"]').waitFor();
        await settled(page);
        const drawn = Math.round(performance.now() - started - 300);
        const shown = await figures(page);
        check(
          shown['Active people'] === String(seeded.all.people) &&
            shown.Sessions === seeded.all.sessions.toLocaleString('en-US') &&
            shown.Tokens === shortTokens(seeded.all.tokens) &&
            shown['Billed spend'].startsWith(money(seeded.all.billed)) &&
            shown['API-equivalent value'].startsWith(money(seeded.all.apiEquivalent)),
          `the screen shows the seeded sums (${scheme}: ${JSON.stringify(shown)})`,
        );
        console.log(`Overview drew 90 days for 200 people in about ${drawn} ms (${scheme})`);
        for (const section of ['Daily trend', 'Plan pressure', 'Coverage']) {
          check((await page.locator(`[aria-label="${section}"]`).count()) === 1, `Overview shows ${section} (${scheme})`);
        }
        check((await page.locator('[data-cell]').count()) === 7 * 24, `the heatmap has a cell for every weekday hour (${scheme})`);
        await axe(page, `Overview populated (${scheme})`);
        await page.screenshot({ path: join(OUT, `overview-${scheme}.png`), fullPage: true });
        if (scheme === 'light') {
          const narrowed = page.waitForResponse((r) => r.url().includes('/telemetry/overview?') && r.url().includes(`team=${teams.region}`));
          await choose(page, 'Team', 'Region East');
          await narrowed;
          await settled(page);
          const teamShown = await figures(page);
          check(teamShown.Sessions === seeded.region.sessions.toLocaleString('en-US'), `the Team filter narrows the screen (${teamShown.Sessions})`);
          await page.screenshot({ path: join(OUT, 'overview-team-light.png'), fullPage: true });
        }
        await context.close();
      }

      // People (#1430): the list, its statuses and CSV, and a person with 50,000 turns.
      await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 2 });
      const extraStart = performance.now();
      const who = await seedPeoplePage(fake, persist, orgId, orgOwner);
      console.log(`seeded the People states and ${HEAVY_TURNS} turns for one person in ${Math.round(performance.now() - extraStart)} ms`);
      const listReads = [];
      for (let i = 0; i < 5; i += 1) {
        const started = performance.now();
        await apiCall('GET', `/v1/organizations/${orgId}/telemetry/people?from=${range.from}&to=${range.to}&limit=50`, ada);
        listReads.push(Math.round(performance.now() - started));
      }
      check(Math.max(...listReads) < 1000, `the 90-day People read for 204 people answers in under 1 s (${listReads.join(', ')} ms)`);
      const everyone = [];
      let cursor = null;
      do {
        const listPage = await apiCall(
          'GET',
          `/v1/organizations/${orgId}/telemetry/people?from=${range.from}&to=${range.to}&limit=200&sort=name&dir=asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ada,
        );
        everyone.push(...listPage.people);
        cursor = listPage.next_cursor;
      } while (cursor);
      const row = Object.fromEntries(everyone.map((person) => [person.person_id, person]));
      check(everyone.length === USAGE_PEOPLE + 4, `People lists every managed person (${everyone.length})`);
      check(
        row[who.heavy]?.status === 'active' && row[who.quiet]?.status === 'quiet' && row[who.late]?.status === 'not_reporting' && row[who.never]?.status === 'never_reported',
        `statuses: ${[who.heavy, who.quiet, who.late, who.never].map((key) => `${key} ${row[key]?.status}`).join(', ')}`,
      );
      const codexOnly = row.user_e2e_p001;
      check(
        (codexOnly?.by_harness ?? []).map((cell) => cell.harness).join() === 'codex' && codexOnly.by_harness[0].peak_7d === null,
        `a Codex-only person has only Codex figures, and no plan reading reads as not measured (${JSON.stringify(codexOnly?.by_harness)})`,
      );
      check(row[who.heavy]?.sessions === 500, `Hana's sessions are the 500 that called a model (${row[who.heavy]?.sessions})`);

      const personQuery = `from=${range.from}&to=${range.to}`;
      const personReads = [];
      for (let i = 0; i < 5; i += 1) {
        const started = performance.now();
        await apiCall('GET', `/v1/organizations/${orgId}/telemetry/people/${who.heavy}?${personQuery}`, ada);
        personReads.push(Math.round(performance.now() - started));
      }
      const hana = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/people/${who.heavy}?${personQuery}`, ada);
      check(Math.max(...personReads) < 1000, `the 90-day read of a person with ${HEAVY_TURNS} turns answers in under 1 s (${personReads.join(', ')} ms)`);
      check(hana.kpis.turns === HEAVY_TURNS && hana.kpis.sessions === 500, `the person read counts every turn (${hana.kpis.turns}) and session (${hana.kpis.sessions})`);
      check(hana.kpis.billed_microusd > 0 && hana.kpis.api_equivalent_microusd > 0, 'the person read keeps billed and API-equivalent apart');
      check(hana.tools.length === 5 && hana.pressure.length === 2, `the person read has tools (${hana.tools.length}) and pressure for both harnesses (${hana.pressure.length})`);

      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Ada');
        await visit(page, 'people', 'People');
        await csp(page, `People (${scheme})`);
        const started = performance.now();
        const loaded = page.waitForResponse((r) => r.url().includes('/telemetry/people?') && r.url().includes(`from=${range.from}`));
        await choose(page, 'Range', `Last ${USAGE_DAYS} days`);
        await loaded;
        await settled(page);
        console.log(`People drew 90 days for 204 people in about ${Math.round(performance.now() - started - 300)} ms (${scheme})`);
        const byName = page.waitForResponse((r) => r.url().includes('/telemetry/people?') && r.url().includes('sort=name'));
        await page.locator('thead').getByRole('button', { name: 'Person', exact: true }).click();
        await byName;
        await settled(page);
        const cells = async (person) => page.locator(`tr[data-person="${person}"] td`).allTextContents();
        check((await page.locator('tr[data-person]').count()) === 50, `People shows the first 50 rows (${scheme})`);
        check((await page.locator('main').textContent()).includes(`Showing 50 of ${USAGE_PEOPLE + 4}`), `People says how many it shows (${scheme})`);
        check((await cells(who.never)).includes('Never reported'), `Cy reads as never reported (${scheme})`);
        check((await cells(who.late)).includes('Not reporting'), `Lee reads as not reporting (${scheme})`);
        check((await cells(who.quiet)).includes('Quiet'), `Bea reads as quiet (${scheme})`);
        const p1 = await cells('user_e2e_p001');
        check(p1.includes('Not used') && p1.includes('Not measured'), `a Codex-only person reads Not used for Claude and Not measured for plan pressure (${scheme}: ${p1.join(' | ')})`);
        await axe(page, `People (${scheme})`);
        await page.screenshot({ path: join(OUT, `people-${scheme}.png`), fullPage: true });
        // The harness columns scroll under a sticky Person column.
        const scrolled = await page.locator('main table').evaluate((table) => {
          const box = table.parentElement;
          box.scrollLeft = box.scrollWidth;
          return box.scrollLeft > 0;
        });
        check(scrolled, `the People table scrolls sideways to its harness columns (${scheme})`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(OUT, `people-scrolled-${scheme}.png`) });

        if (scheme === 'light') {
          const download = page.waitForEvent('download');
          await page.getByRole('button', { name: 'Export CSV' }).click();
          const file = await (await download).path();
          const csv = readFileSync(file, 'utf8');
          const lines = csv.split('\r\n').filter(Boolean);
          check(csv.startsWith('\uFEFFPerson,Email,Teams,Status'), `the CSV starts with a BOM and the person columns (${JSON.stringify(lines[0].slice(0, 60))})`);
          check(lines.length === USAGE_PEOPLE + 5, `the CSV has a header and every person, not only the loaded page (${lines.length - 1} rows)`);
        }

        await page.locator(`tr[data-person="${who.heavy}"] a`).first().click();
        await page.waitForURL(`${CONSOLE}/${orgId}/people/${who.heavy}`);
        await page.getByRole('heading', { level: 1, name: 'Hana Okafor' }).waitFor();
        await settled(page);
        const drawStart = performance.now();
        const personLoaded = page.waitForResponse((r) => r.url().includes(`/telemetry/people/${who.heavy}?`) && r.url().includes(`from=${range.from}`));
        await choose(page, 'Range', `Last ${USAGE_DAYS} days`);
        await personLoaded;
        await page.locator('[aria-label="Key figures"]').waitFor();
        await settled(page);
        const drawn = Math.round(performance.now() - drawStart - 300);
        check(drawn < 1000, `the person page draws ${HEAVY_TURNS} turns over 90 days in under 1 s (about ${drawn} ms, ${scheme})`);
        const shown = await figures(page);
        check(shown.Turns === HEAVY_TURNS.toLocaleString('en-US') && shown.Sessions === '500', `the person page shows the seeded sums (${scheme}: ${JSON.stringify(shown)})`);
        for (const section of ['Daily trend', 'By harness', 'Models', 'Tools', 'Plan pressure', 'By account', 'Sessions']) {
          check((await page.locator(`section[aria-label="${section}"]`).count()) === 1, `the person page shows ${section} (${scheme})`);
        }
        check((await page.locator('[aria-label="Claude plan pressure"]').textContent()).includes('5-hour limit hits'), `Claude plan pressure shows 5-hour hits (${scheme})`);
        await axe(page, `person page (${scheme})`);
        await page.screenshot({ path: join(OUT, `person-${scheme}.png`), fullPage: true });
        if (scheme === 'light') {
          await page.locator('section[aria-label="Tools"]').screenshot({ path: join(OUT, 'person-tools-light.png') });
          await page.locator('section[aria-label="Plan pressure"]').screenshot({ path: join(OUT, 'person-pressure-light.png') });
          const sessionsMore = page.getByRole('button', { name: 'Load more sessions' });
          if (await sessionsMore.count()) {
            const more = page.waitForResponse((r) => r.url().includes('/telemetry/sessions?') && r.url().includes('called_model=1'));
            await sessionsMore.click();
            check((await more).status() === 200, 'Load more sessions reads the next page of sessions that called a model');
            await settled(page);
          }
        }
        await context.close();
      }
    }

    // Seats (#1431): add, change and end seats, import a CSV, add a detected plan; a team admin sees none of it.
    {
      const today = new Date().toISOString().slice(0, 10);
      const seatFigures = (page) =>
        page.locator('dl[aria-label="Seat figures"] dt').evaluateAll((dts) =>
          Object.fromEntries(dts.map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? ''])),
        );
      const pick = async (page, field, option) => {
        await page.getByRole('dialog').getByRole('combobox', { name: field }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
        // A list that is still closing may hold the next option too.
        await page.getByRole('listbox').waitFor({ state: 'hidden' });
      };
      const write = (page, pattern) => page.waitForResponse((r) => r.request().method() === 'POST' && pattern.test(new URL(r.url()).pathname + new URL(r.url()).search));
      const seatRow = (page, table, text) => page.getByRole('table', { name: table }).locator('tbody tr', { hasText: text });
      const tab = (page, name) => page.getByRole('tab', { name: new RegExp(`^${name} \\(`) });
      // The tab indicator slides for 200 ms, and axe holds the main thread; let both finish before a screenshot.
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const detectedBefore = (await apiCall('GET', `/v1/organizations/${orgId}/seats/detected`, ada)).detected;
      const hanaClaude = detectedBefore.find((row) => row.person_id === 'user_e2e_hana' && row.harness === 'claude');
      check(
        hanaClaude?.reading_plan === 'max' && hanaClaude.plan === 'max5x' && hanaClaude.monthly_microusd === null,
        `Detected reads Hana's Claude plan reading as Max 5x with no price yet (${JSON.stringify(hanaClaude)})`,
      );
      const BAD_CSV = [
        'email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note',
        `bea@acme.test,codex,chatgpt_plus,20,company_card,PO-77,${today},Ada Lovelace,`,
        `zed@elsewhere.test,claude,pro,20,company_card,,${today},,`,
        `dee@acme.test,cursor,other:Cursor Business,19.999,company_card,,${today},,`,
      ].join('\r\n');
      const GOOD_CSV = [BAD_CSV.split('\r\n')[0], BAD_CSV.split('\r\n')[1], `dee@acme.test,cursor,other:Cursor Business,40,reimbursed,,${today},,"Design, contract"`].join('\r\n');
      const csvFile = (text) => ({ name: 'seats.csv', mimeType: 'text/csv', buffer: Buffer.from(`\uFEFF${text}\r\n`) });

      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'seats', 'Seats');
        check((await page.locator('main').textContent()).includes('No open seats.'), 'Seats starts with no open seats');
        check((await seatFigures(page))['Open seats'] === '0', 'Seats counts no open seat yet');
        // Before any Select opens: base-ui's Select adds a style tag the console CSP blocks.
        await csp(page, 'Seats (light)');

        // Add a seat for Cy, who never reported: Unconfirmed, not Unused.
        await page.getByRole('button', { name: 'Add seat', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Person', 'Cy Young');
        await pick(page, 'Plan', 'Pro');
        await page.locator('#seat-price').fill('20');
        await page.locator('#seat-payment-ref').fill('PO-1042');
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'add seat dialog (light)');
        await shot(page, 'seats-add-dialog-light.png', false);
        let answer = write(page, /\/seats$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Add seat' }).click();
        check((await answer).status() === 201, 'adding a seat answered 201');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check((await seatRow(page, 'Open seats', 'Cy Young').textContent()).includes('Unconfirmed'), 'a seat for someone never seen reads Unconfirmed');

        // Add Hana's detected Claude plan: no price yet, so it is typed in.
        await tab(page, 'Detected').click();
        await page.getByRole('button', { name: "Add Hana Okafor's Claude seat" }).click();
        await page.getByRole('dialog').waitFor();
        check((await page.locator('#seat-price').inputValue()) === '', 'a detected plan with no known price leaves the price to fill in');
        await page.locator('#seat-price').fill('100');
        answer = write(page, /\/seats$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Add seat' }).click();
        check(JSON.parse((await answer).request().postData()).plan === 'max5x', 'the detected seat is added with its suggested plan');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check(
          (await page.getByRole('button', { name: "Add Hana Okafor's Claude seat" }).count()) === 0,
          'an added detected seat leaves Detected',
        );
        const others = (await apiCall('GET', `/v1/organizations/${orgId}/seats/detected`, ada)).detected.filter((row) => row.plan === 'max5x');
        check(others.length > 0 && others.every((row) => row.monthly_microusd === 100_000_000), `other Max readings now suggest the price just entered (${others.length} rows)`);
        await axe(page, 'Seats Detected (light)');
        await shot(page, 'seats-detected-light.png');

        // Lee stopped reporting 40 days ago: his seat reads Stale.
        await tab(page, 'Active').click();
        await page.getByRole('button', { name: 'Add seat', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Person', 'Lee Park');
        await pick(page, 'Harness', 'Codex');
        await pick(page, 'Plan', 'ChatGPT Plus');
        await page.locator('#seat-price').fill('20');
        await pick(page, 'Paid by', 'Reimbursed');
        answer = write(page, /\/seats$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Add seat' }).click();
        await answer;
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check((await seatRow(page, 'Open seats', 'Lee Park').textContent()).includes('Stale'), 'a seat unused for 14 days reads Stale');
        check(!(await seatRow(page, 'Open seats', 'Hana Okafor').textContent()).match(/Stale|Unconfirmed/), 'a seat in use has no flag');

        // A second seat for the same person and harness is refused, and the dialog says why.
        await page.getByRole('button', { name: 'Add seat', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Person', 'Lee Park');
        await pick(page, 'Harness', 'Codex');
        await page.locator('#seat-price').fill('20');
        answer = write(page, /\/seats$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Add seat' }).click();
        check((await answer).status() === 409, 'a second open seat for one harness answers 409');
        await page.getByRole('dialog').getByText('already has an open seat').waitFor();
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        // Change Cy's plan from today; the Pro seat moves to History.
        await page.getByRole('button', { name: "Change Cy Young's Claude seat" }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Plan', 'Max 5x');
        await page.locator('#seat-price').fill('100');
        answer = write(page, /:change$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Save change' }).click();
        check((await answer).status() === 200, 'a plan change answered 200');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check((await seatRow(page, 'Open seats', 'Cy Young').textContent()).includes('Max 5x'), 'the changed seat shows its new plan');

        // End Lee's seat.
        await page.getByRole('button', { name: "End Lee Park's Codex seat" }).click();
        await page.getByRole('dialog').waitFor();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'end seat dialog (light)');
        answer = write(page, /:end$/);
        await page.getByRole('dialog').getByRole('button', { name: 'End seat' }).click();
        check((await answer).status() === 200, 'ending a seat answered 200');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        await tab(page, 'History').click();
        const history = await page.getByRole('table', { name: 'Ended seats' }).textContent();
        check(history.includes('Cy Young') && history.includes('Pro') && history.includes('Lee Park'), 'History keeps the changed and the ended seat');
        await axe(page, 'Seats History (light)');
        await shot(page, 'seats-history-light.png');

        // Import: a bad file is previewed and refused, the fixed one goes in whole.
        await tab(page, 'Active').click();
        await page.getByRole('button', { name: 'Import CSV' }).click();
        await page.getByRole('dialog').waitFor();
        const templateDownload = page.waitForEvent('download');
        await page.getByRole('dialog').getByRole('button', { name: 'Download template' }).click();
        const template = readFileSync(await (await templateDownload).path(), 'utf8');
        check(template.split('\r\n')[0] === BAD_CSV.split('\r\n')[0] && template.split('\r\n').filter(Boolean).length === 2, 'the template is the header and one example row');
        let preview = page.waitForResponse((r) => r.url().includes('seats:import?dry_run=1'));
        await page.locator('#seat-csv').setInputFiles(csvFile(BAD_CSV));
        check((await preview).status() === 200, 'the import preview answered 200');
        await settled(page);
        const dialogText = await page.getByRole('dialog').textContent();
        check(dialogText.includes('email: not a member of this organization') && dialogText.includes('monthly_usd: dollars with at most two decimals'), 'the preview names each bad row and why');
        check(await page.getByRole('dialog').getByRole('button', { name: 'Import', exact: true }).isDisabled(), 'Import stays off while a row is bad');
        await axe(page, 'import preview (light)');
        await shot(page, 'seats-import-preview-light.png', false);
        preview = page.waitForResponse((r) => r.url().includes('seats:import?dry_run=1'));
        await page.locator('#seat-csv').setInputFiles(csvFile(GOOD_CSV));
        await preview;
        await settled(page);
        answer = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('seats:import'));
        await page.getByRole('dialog').getByRole('button', { name: 'Import 2 seats' }).click();
        check((await answer).status() === 201, 'importing the fixed file answered 201');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        const shown = await seatFigures(page);
        check(
          shown['Open seats'] === '4' && shown['Monthly total'] === '$260.00' && shown.Stale === '0' && shown.Unconfirmed === '3',
          `the figures add up the open seats (${JSON.stringify(shown)})`,
        );
        check((await seatRow(page, 'Open seats', 'Dee Member').textContent()).includes('Cursor Business'), 'an other plan shows its own name');
        await axe(page, 'Seats (light)');
        await shot(page, 'seats-light.png');

        await visit(page, 'audit', 'Audit log');
        const auditText = await page.locator('main').textContent();
        check(
          ['Added a seat', 'Changed a seat', 'Ended a seat', 'Imported seats from a CSV'].every((label) => auditText.includes(label)),
          'the audit log labels every seat write',
        );
        await context.close();
      }

      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'seats', 'Seats');
        await axe(page, 'Seats (dark)');
        await csp(page, 'Seats (dark)');
        await shot(page, 'seats-dark.png');
        await tab(page, 'History').click();
        await shot(page, 'seats-history-dark.png');
        await tab(page, 'Detected').click();
        await axe(page, 'Seats Detected (dark)');
        await shot(page, 'seats-detected-dark.png');
        await page.getByRole('button', { name: 'Import CSV' }).click();
        await page.getByRole('dialog').waitFor();
        const preview = page.waitForResponse((r) => r.url().includes('seats:import?dry_run=1'));
        await page.locator('#seat-csv').setInputFiles(csvFile(BAD_CSV));
        await preview;
        await settled(page);
        await axe(page, 'import preview (dark)');
        await shot(page, 'seats-import-preview-dark.png', false);
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await context.close();
      }

      // A team admin: no Seats in the nav, and its address sends them to Overview without a seat read.
      // Lee, an organization member (Cy was made an org admin above), runs Store 12.
      sql(
        persist,
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES ('${teams.store}', 'user_e2e_lee', 'team_admin', 'manual', '${new Date().toISOString()}')`,
      );
      {
        const { context, page } = await open('light');
        const seatReads = [];
        page.on('request', (request) => {
          if (new URL(request.url()).origin === API && new URL(request.url()).pathname.includes('/seats')) seatReads.push(request.url());
        });
        await signIn(page, 'Lee');
        const nav = await page.getByRole('navigation', { name: 'Console' }).textContent();
        check(nav.includes('Budgets') && !nav.includes('Spend') && !nav.includes('Seats'), `a team admin has Budgets and no Seats in the nav (${nav})`);
        // In-app navigation: a full load would sign in again.
        await page.evaluate((path) => {
          window.history.pushState(null, '', path);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, `/${orgId}/seats`);
        await page.waitForURL(`${CONSOLE}/${orgId}/overview`);
        check(seatReads.length === 0, `a team admin never reads seats (${seatReads.join(', ')})`);
        await context.close();
      }
    }

    // Budgets (#1434): Ada sets a $1 budget on Hana, whose seat already costs more today, with an
    // email alert. The store's alarm runs in wrangler dev a minute later: every threshold fires, the
    // highest is queued, and with no EMAIL binding the row says email is not set up and nothing says
    // sent. With its channel removed the thresholds still read reached.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const pick = async (page, field, option) => {
        await page.getByRole('dialog').getByRole('combobox', { name: field }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
        // A list that is still closing may hold the next option too.
        await page.getByRole('listbox').waitFor({ state: 'hidden' });
      };
      const budgetRow = (page, text) => page.getByRole('table', { name: 'Budgets' }).locator('tbody tr', { hasText: text });
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'budgets', 'Budgets');
        check((await page.locator('main').textContent()).includes('No budgets yet.'), 'Budgets starts empty');
        // Before any Select opens: base-ui's Select adds a style tag the console CSP blocks.
        await csp(page, 'Budgets (light)');
        await page.getByRole('button', { name: 'New budget', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'For', 'A person');
        await pick(page, 'Person', 'Hana Okafor');
        await page.locator('#budget-amount').fill('1');
        await pick(page, 'Email someone', 'Ada Lovelace');
        await page.getByRole('dialog').getByRole('button', { name: 'Add email' }).click();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'new budget dialog (light)');
        await shot(page, 'budgets-dialog-light.png', false);
        const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/budgets'));
        await page.getByRole('dialog').getByRole('button', { name: 'Set budget' }).click();
        const created = await answer;
        check(created.status() === 201, 'setting a budget answered 201');
        const body = await created.json();
        check(JSON.stringify(body).includes('"kind":"email"') && !JSON.stringify(body).includes('acme.test'), 'the saved budget names its email channel by person, not address');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);

        // The first check runs within a minute of the save.
        let budget = null;
        const deadline = Date.now() + 150_000;
        while (Date.now() < deadline) {
          budget = (await apiCall('GET', `/v1/organizations/${orgId}/budgets`, ada)).budgets.find((row) => row.target_id === 'user_e2e_hana');
          if (budget?.fired.length && budget.last_failure) break;
          await new Promise((done) => setTimeout(done, 5_000));
        }
        check(
          JSON.stringify(budget?.fired) === '[50,80,100]' && budget.last_failure?.error === 'Email is not set up.',
          `the alarm fired every crossed threshold and recorded the email failure (${JSON.stringify({ fired: budget?.fired, failure: budget?.last_failure })})`,
        );
        // In-app navigation: a full load would sign in again.
        await visit(page, 'overview', 'Overview');
        await visit(page, 'budgets', 'Budgets');
        const row = await budgetRow(page, 'Hana Okafor').textContent();
        check(
          row.includes('100% reached') && !row.includes(' sent') && row.includes('Email is not set up'),
          `a failed email leaves the threshold reached, not sent, beside the failure (${row})`,
        );
        await axe(page, 'Budgets (light)');
        await shot(page, 'budgets-light.png');

        await visit(page, 'audit', 'Audit log');
        check((await page.locator('main').textContent()).includes('Set a budget'), 'the audit log labels the budget write');
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'budgets', 'Budgets');
        await axe(page, 'Budgets (dark)');
        await csp(page, 'Budgets (dark)');
        await shot(page, 'budgets-dark.png');
        await page.getByRole('button', { name: 'Edit the budget for Hana Okafor' }).click();
        await page.getByRole('dialog').waitFor();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'edit budget dialog (dark)');
        await shot(page, 'budgets-dialog-dark.png', false);
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

        // No channel: the fired thresholds still read reached, never sent.
        const hana = (await apiCall('GET', `/v1/organizations/${orgId}/budgets`, ada)).budgets.find((row) => row.target_id === 'user_e2e_hana');
        await apiCall('PATCH', `/v1/organizations/${orgId}/budgets/${hana.budget_id}`, ada, { channels: [] });
        await visit(page, 'overview', 'Overview');
        await visit(page, 'budgets', 'Budgets');
        const row = await budgetRow(page, 'Hana Okafor').textContent();
        check(
          row.includes('Only here and in Bridge') && row.includes('50% reached') && row.includes('100% reached') && !row.includes(' sent'),
          `a budget with no channel shows its thresholds reached, not sent (${row})`,
        );
        await context.close();
      }
    }

    // Insights (#1437): Ada fetches the org's context, posts a report the way her Bridge would, and
    // sees it in the console with names in place of labels. A report with a figure the context lacks is
    // refused. She sends the digest to herself by email; Slack and webhooks need a content key, which
    // this run has none of, so the dialog says they are not set up.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const context = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/insights_context?scope=org`, ada);
      check(!/@/.test(context.digest), 'the insight digest carries no email address');
      const who = context.labels.includes('Person 1') ? 'Person 1' : 'Nobody';
      const report = {
        headline: 'Agent use held steady this week',
        summary: `${who} led the organization's sessions.`,
        highlights: [{ title: 'Steady use', detail: `${who} ran the most sessions.`, tone: 'good' }],
        risks: [],
        recommendations: [{ title: 'Keep the current seats', why: 'Use held steady.', action: 'Review seats next month.', target: 'org' }],
      };
      const invented = await fetch(`${API}/v1/organizations/${orgId}/insights`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ada.token}`, 'x-bridge-device': ada.device, 'content-type': 'application/json' },
        body: JSON.stringify({ context_id: context.context_id, harness: 'claude', model: 'e2e-model', report: { ...report, headline: 'Sessions up 98765%' } }),
      });
      const refused = await invented.json();
      check(invented.status === 422 && JSON.stringify(refused.numbers) === '["98765"]', `a report with an invented figure is refused (${invented.status} ${JSON.stringify(refused)})`);
      const posted = await apiCall('POST', `/v1/organizations/${orgId}/insights`, ada, { context_id: context.context_id, harness: 'claude', model: 'e2e-model', report });
      check(posted.insight.report.headline === report.headline, 'the report is kept after the refusal, on the same context');
      for (const scheme of ['light', 'dark']) {
        const { context: tab, page } = await open(scheme);
        await signIn(page, 'Ada');
        await visit(page, 'insights', 'Insights');
        const article = page.locator(`article[data-insight="${posted.insight.insight_id}"]`);
        await article.waitFor();
        const text = await article.textContent();
        check(text.includes(report.headline) && !text.includes('Person 1'), `the console shows the report with names, not labels (${scheme})`);
        check(
          (await page.locator('main').textContent()).includes('open Bridge on your Mac: Usage, then Insights') && (await page.locator('a[href^="bridge:"]').count()) === 0,
          `the console says where to generate in Bridge and links nothing a browser cannot open (${scheme})`,
        );
        await csp(page, `Insights (${scheme})`);
        await axe(page, `Insights (${scheme})`);
        await shot(page, `insights-${scheme}.png`);
        if (scheme === 'light') {
          await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
          await page.getByRole('dialog').waitFor();
          await page.locator('#digest-slack').fill('https://hooks.slack.com/services/T000/B000/e2e');
          await page.getByRole('dialog').getByRole('button', { name: 'Add Slack' }).click();
          await page.getByRole('dialog').getByRole('button', { name: 'Save channels' }).click();
          await page.getByRole('dialog').getByRole('alert').waitFor();
          check(
            (await page.getByRole('dialog').getByRole('alert').textContent()).includes('Slack and webhook digests are not set up'),
            'without a content key Slack is refused in words',
          );
          await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
          await page.getByRole('dialog').getByRole('button', { name: 'Add email' }).click();
          await page.mouse.move(0, 0);
          await page.waitForTimeout(300);
          await axe(page, 'digest channels dialog (light)');
          await shot(page, 'insights-dialog-light.png', false);
          const answer = page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname.endsWith('/insights/settings'));
          await page.getByRole('dialog').getByRole('button', { name: 'Save channels' }).click();
          check((await answer).status() === 200, 'saving the digest channels answered 200');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
          await settled(page);
          check((await page.getByRole('list', { name: 'Digest goes to' }).textContent()).startsWith('Email '), 'the digest goes to the emailed person');
          await visit(page, 'audit', 'Audit log');
          const audit = await page.locator('main').textContent();
          check(audit.includes('Generated an insight') && audit.includes('Changed the digest channels'), 'the audit log labels both insight writes');
        }
        await tab.close();
      }
    }

    // Plan decisions (#1435): Bea, a member, asks for a Claude seat from My usage. Ada previews a
    // run of the rules, runs them, approves Bea's request with a price, and the seat is in Seats.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const pick = async (page, field, option) => {
        await page.getByRole('dialog').getByRole('combobox', { name: field }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
        // A list that is still closing may hold the next option too.
        await page.getByRole('listbox').waitFor({ state: 'hidden' });
      };
      const write = (page, pattern) => page.waitForResponse((r) => r.request().method() !== 'GET' && pattern.test(new URL(r.url()).pathname));
      const requests = (page) => page.locator('section[aria-labelledby="seat-requests"]');
      {
        const { context, page } = await open('light');
        await signIn(page, 'Bea');
        await visit(page, 'me', 'My usage');
        await page.locator('#seat-requests').waitFor();
        await settled(page);
        await csp(page, 'My usage with seat requests (light)');
        const before = await requests(page).textContent();
        check(before.includes('Codex ChatGPT Plus') && !before.includes('Claude'), `Bea's own seats show, a Codex seat and no Claude seat (${before})`);
        await page.getByRole('button', { name: 'Request a change', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Harness', 'Claude');
        await pick(page, 'Plan', 'Pro');
        await page.locator('#request-reason').fill('Starting on the billing agent work next week');
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'seat request dialog (light)');
        await shot(page, 'seat-request-dialog-light.png', false);
        let answer = write(page, /\/decisions\/requests$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Send request' }).click();
        check((await answer).status() === 201, 'a member request answered 201');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        const mine = await requests(page).textContent();
        check(mine.includes('A Claude seat on Pro') && mine.includes('Waiting'), `the request shows as waiting (${mine})`);
        await axe(page, 'My usage with a seat request (light)');
        await requests(page).screenshot({ path: join(OUT, 'seat-requests-light.png') });
        // A second request for the same harness is refused, and the dialog says why.
        await page.getByRole('button', { name: 'Request a change', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await pick(page, 'Harness', 'Claude');
        await page.locator('#request-reason').fill('Again');
        answer = write(page, /\/decisions\/requests$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Send request' }).click();
        check((await answer).status() === 409, 'a second open request for one harness answered 409');
        check((await page.getByRole('dialog').textContent()).includes('Withdraw it first'), 'the dialog says to withdraw the open request first');
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await context.close();
      }
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'decisions', 'Plan decisions');
        await csp(page, 'Plan decisions (light)');
        const row = page.getByRole('table', { name: 'Open decisions' }).locator('tbody tr', { hasText: 'Bea Quinn' });
        check((await row.textContent()).includes('Starting on the billing agent work'), "Ada sees Bea's request and its reason");

        await page.getByRole('button', { name: 'Check now', exact: true }).click();
        await page.locator('[data-run="preview"]').waitFor();
        const preview = await page.getByRole('dialog').textContent();
        check(/Would judge \d+ seats?:/.test(preview), `the preview says how many seats it judged (${preview.slice(0, 200)})`);
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'rules preview dialog (light)');
        await shot(page, 'decisions-preview-light.png', false);
        let answer = write(page, /\/decisions:run$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Run rules' }).click();
        check((await answer).status() === 200, 'running the rules answered 200');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check((await page.locator('[data-run="last"]').textContent()).startsWith('Last run'), 'the last run shows after running the rules');
        await axe(page, 'Plan decisions (light)');
        await shot(page, 'decisions-light.png');

        await row.getByRole('button', { name: /^Approve: Bea Quinn/ }).click();
        await page.getByRole('dialog').waitFor();
        await page.locator('#decision-price').fill('20');
        await pick(page, 'Paid by', 'Company card');
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'approve dialog (light)');
        await shot(page, 'decisions-approve-light.png', false);
        answer = write(page, /:approve$/);
        await page.getByRole('dialog').getByRole('button', { name: 'Approve', exact: true }).click();
        check((await answer).status() === 200, 'approving the request answered 200');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await settled(page);
        check((await page.locator('main').textContent()).includes('Approved: Bea Quinn has a Pro seat'), 'the screen says the seat was approved');

        await visit(page, 'seats', 'Seats');
        const seat = await page.getByRole('table', { name: 'Open seats' }).locator('tbody tr', { hasText: 'Bea Quinn' }).filter({ hasText: 'Claude' }).textContent();
        check(seat.includes('Pro') && seat.includes('$20.00') && seat.includes('Company card'), `the approved seat is in Seats (${seat})`);
        await visit(page, 'audit', 'Audit log');
        const audit = await page.locator('main').textContent();
        check(audit.includes('Asked for a seat change') && audit.includes('Ran the plan rules') && audit.includes('Approved a plan decision'), 'the audit log labels the request, the run and the approval');
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'decisions', 'Plan decisions');
        await axe(page, 'Plan decisions (dark)');
        await csp(page, 'Plan decisions (dark)');
        await page.getByRole('tab', { name: /^History/ }).click();
        await page.waitForTimeout(400);
        check((await page.getByRole('table', { name: 'Decided' }).textContent()).includes('Approved'), 'History shows the approved request');
        await axe(page, 'Plan decisions history (dark)');
        await shot(page, 'decisions-dark.png');
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.locator('#setting-time_zone').waitFor();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'rules settings dialog (dark)');
        await shot(page, 'decisions-settings-dark.png', false);
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Bea');
        await visit(page, 'me', 'My usage');
        await page.locator('#seat-requests').waitFor();
        await settled(page);
        const mine = await requests(page).textContent();
        check(mine.includes('Claude Pro, $20.00 a month') && mine.includes('Approved'), `Bea sees the seat and the approved request (${mine})`);
        await axe(page, 'My usage seat requests (dark)');
        await csp(page, 'My usage seat requests (dark)');
        await requests(page).screenshot({ path: join(OUT, 'seat-requests-dark.png') });
        await context.close();
      }
    }

    // Sessions (#1432): the explorer, one session's timeline, audited text and search, a team admin
    // without content rights, a 2,100-event session, and what Usage leaves out.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const device = (person, id, key) => ({
        token: fake.token(person.id),
        device: id,
        profile: b64url(JSON.stringify({ email: person.email, name: key })),
      });
      const cy = device(PEOPLE.cy, 'dev_e2e_cy_seed', 'Cy Young');
      const bea = device({ id: 'user_e2e_bea', email: 'bea@acme.test' }, 'dev_e2e_quiet', 'Bea Quinn');
      const lee = device({ id: 'user_e2e_lee', email: 'lee@acme.test' }, 'dev_e2e_late', 'Lee Park');
      const status = async (path, who) =>
        (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${who.token}`, 'x-bridge-device': who.device } })).status;
      const ingest = async (who, events) => {
        for (let from = 0; from < events.length; from += 500) {
          await apiCall('POST', '/v1/telemetry:ingest', who, { schema: 1, events: events.slice(from, from + 500) });
        }
      };
      await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 4 });
      // The newest two sessions of the run, so they head the list.
      const start = Date.now() - 60_000;
      const iso = (ms) => new Date(start + ms).toISOString();
      const base = { session_id: 'e2e_cy_billing', harness: 'claude', repo: 'acme/api', origin: 'bridge' };
      const event = (kind, ms, extra = {}) => ({ event_id: crypto.randomUUID(), kind, at: iso(ms), ...base, ...extra });
      await ingest(cy, [
        event('session.started', 0),
        event('prompt', 1000, { turn_id: 't1', text: 'Fix the flaky billing worker test and explain why it failed.' }),
        event('tool.completed', 4000, { turn_id: 't1', tool: { name: 'Bash', kind: 'builtin', success: false, duration_ms: 2400, error_class: 'exit_code' } }),
        event('tool.completed', 9000, { turn_id: 't1', tool: { name: 'search_issues', kind: 'mcp', mcp_server: 'linear', success: true, duration_ms: 800 } }),
        event('approval.decided', 12_000, { turn_id: 't1', approval: { decision: 'deny', tool: 'Bash' } }),
        event('reply', 30_000, { turn_id: 't1', text: 'The test waited on a fixed sleep. It now waits for the queue to drain.' }),
        event('tool.io', 31_000, { turn_id: 't1', text: 'PASS billing/worker.test.ts (4 tests)' }),
        event('turn.usage', 40_000, { turn_id: 't1', model: 'claude-opus-5-5', billing_mode: 'subscription', tokens: { uncached_input: 3000, cache_read: 40_000, output: 1200 }, cost: { estimated_microusd: 410_000 } }),
        event('pr.linked', 45_000, { turn_id: 't1', pr: { repo: 'acme/api', number: 482, state: 'open' } }),
        event('prompt', 60_000, { turn_id: 't2', text: 'Now add a regression test for the drain wait.' }),
        event('turn.usage', 90_000, { turn_id: 't2', model: 'claude-sonnet-5-5', billing_mode: 'subscription', tokens: { uncached_input: 800, output: 600 }, cost: { estimated_microusd: 52_000 } }),
        event('session.ended', 120_000),
      ]);
      const longStart = Date.now() - 90_000;
      await ingest(bea, [
        { event_id: crypto.randomUUID(), kind: 'session.started', at: new Date(longStart).toISOString(), session_id: 'e2e_bea_long', harness: 'codex', repo: 'acme/web' },
        ...Array.from({ length: 2099 }, (_, n) => ({
          event_id: crypto.randomUUID(),
          kind: 'turn.usage',
          at: new Date(longStart + (n + 1) * 200).toISOString(),
          session_id: 'e2e_bea_long',
          turn_id: `b${n}`,
          harness: 'codex',
          repo: 'acme/web',
          model: 'gpt-5.5',
          billing_mode: 'api_key',
          tokens: { output: 20 },
          cost: { reported_microusd: 300 },
        })),
      ]);
      const timeline = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/sessions/e2e_cy_billing/events?person_id=${PEOPLE.cy.id}`, ada);
      const promptId = timeline.events.find((row) => row.kind === 'prompt').event_id;
      const textPath = `/v1/organizations/${orgId}/telemetry/sessions/e2e_cy_billing/text?event_id=${promptId}&person_id=${PEOPLE.cy.id}`;
      const auditCount = async (action) => (await apiCall('GET', `/v1/organizations/${orgId}/audit?action=${action}&limit=200`, ada)).events.length;
      const openSession = async (page, sessionId, personId) => {
        // In-app navigation: a full load would sign in again.
        await page.evaluate((path) => {
          window.history.pushState(null, '', path);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, `/${orgId}/sessions/${sessionId}?person=${personId}`);
        await page.locator('dl[aria-label="Session figures"]').waitFor();
        await settled(page);
      };
      const turnHeaders = (page) => page.locator('ol[aria-label="Timeline"] > li > section > header').allTextContents();

      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'sessions', 'Sessions');
        // Before any Select opens: base-ui's Select adds a style tag the console CSP blocks.
        await csp(page, 'Sessions (light)');
        await axe(page, 'Sessions (light)');
        const firstRows = await page.locator('table[aria-label="Sessions"] tbody tr').evaluateAll((rows) => rows.slice(0, 2).map((row) => row.getAttribute('data-session')));
        check(JSON.stringify(firstRows) === JSON.stringify(['e2e_cy_billing', 'e2e_bea_long']), `Sessions lists the newest first (${firstRows})`);
        const cyCells = await page.locator('tr[data-session="e2e_cy_billing"] td').allTextContents();
        check(
          cyCells.includes('Cy YoungStore 12') && cyCells.some((cell) => cell.endsWith('Claude, acme/api')) && cyCells.includes('2 (1 failed)') && cyCells.includes('Captured') && cyCells.includes('$0.46'),
          `a session row reads where it ran, person, team, tool failures, text and cost (${cyCells.join(' | ')})`,
        );
        await shot(page, 'sessions-light.png');

        const searched = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/telemetry/search'));
        await page.locator('#prompt-search').fill('flaky billing');
        await page.getByRole('button', { name: 'Search', exact: true }).click();
        const searchResponse = await searched;
        check(searchResponse.headers()['cache-control'] === 'no-store', 'a search answer is never cached');
        await page.getByRole('list', { name: 'Matching prompts' }).waitFor();
        const marks = await page.getByRole('list', { name: 'Matching prompts' }).locator('mark').allTextContents();
        check(JSON.stringify(marks) === JSON.stringify(['flaky', 'billing']), `search marks the matched words (${marks})`);
        await axe(page, 'Sessions search (light)');
        await shot(page, 'sessions-search-light.png');

        const sorted = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/telemetry/sessions') && new URL(r.url()).searchParams.get('sort') === 'duration');
        await page.getByRole('combobox', { name: 'Sort' }).click();
        await page.getByRole('option', { name: 'Longest first', exact: true }).click();
        check((await sorted).status() === 200, 'sorting by duration asks the server');
        await settled(page);
        const filtered = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/telemetry/sessions') && new URL(r.url()).searchParams.get('harness') === 'codex');
        await page.getByRole('combobox', { name: 'Harness' }).click();
        await page.getByRole('option', { name: 'Codex', exact: true }).click();
        await filtered;
        await settled(page);
        // The first cell's second line names where the session ran: "Codex, acme/web".
        const harnesses = await page.locator('table[aria-label="Sessions"] tbody tr td:nth-child(1) > span').evaluateAll((lines) => lines.map((line) => line.textContent.split(',')[0]));
        check(harnesses.length > 0 && harnesses.every((name) => name === 'Codex'), `the harness filter keeps Codex sessions only (${[...new Set(harnesses)].join(', ')})`);

        await openSession(page, 'e2e_cy_billing', PEOPLE.cy.id);
        check((await page.locator('h1').textContent()) === 'Claude session', 'the timeline opens with its harness');
        const headers = await turnHeaders(page);
        check(
          headers.length === 2 && headers[0].includes('claude-opus-5-5') && headers[0].includes('44,200 tokens') && headers[0].includes('API-equivalent $0.41'),
          `turn headers carry model, tokens and cost by how it is paid (${headers.join(' / ')})`,
        );
        const firstTurn = await page.locator('section[aria-label="Turn 1"]').textContent();
        check(firstTurn.includes('Bash') && firstTurn.includes('Failed') && firstTurn.includes('exit_code') && firstTurn.includes('linear'), 'tool rows show name, server, outcome and error class');
        check(firstTurn.includes('Denied') && firstTurn.includes('acme/api#482, open'), 'the denial and the pull request are on the timeline');
        check((await page.locator('pre').count()) === 0, 'text is collapsed until asked');
        await axe(page, 'session timeline (light)');
        await shot(page, 'timeline-light.png');
        const viewedBefore = await auditCount('telemetry.content_viewed');
        const read = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/text'));
        await page.locator('section[aria-label="Turn 1"]').getByRole('button', { name: 'Show text' }).first().click();
        const readResponse = await read;
        check(readResponse.status() === 200 && readResponse.headers()['cache-control'] === 'no-store', 'opening text answers 200, not cached');
        await page.locator('pre').first().waitFor();
        check((await page.locator('pre').first().textContent()).startsWith('Fix the flaky billing worker test'), 'the prompt text shows once opened');
        check((await auditCount('telemetry.content_viewed')) === viewedBefore + 1, 'opening one prompt writes exactly one audit row');
        await page.locator('section[aria-label="Turn 1"]').getByRole('button', { name: 'Hide text' }).click();
        await page.locator('section[aria-label="Turn 1"]').getByRole('button', { name: 'Show text' }).first().click();
        check((await auditCount('telemetry.content_viewed')) === viewedBefore + 1, 'showing the same text again reads nothing more');
        await axe(page, 'session timeline with text (light)');
        await shot(page, 'timeline-text-light.png');

        // Bea's 2,100 events come in pages of 500.
        await openSession(page, 'e2e_bea_long', 'user_e2e_bea');
        let pages = 1;
        while ((await page.getByRole('button', { name: 'Load more events' }).count()) > 0) {
          const next = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/events') && new URL(r.url()).searchParams.has('cursor'));
          await page.getByRole('button', { name: 'Load more events' }).click();
          await next;
          await settled(page);
          pages += 1;
        }
        const turns = await page.locator('ol[aria-label="Timeline"] > li > section').count();
        check(pages === 5 && turns === 2099, `a 2,100-event session pages to the end (${pages} pages, ${turns} turns)`);

        await visit(page, 'audit', 'Audit log');
        const auditText = await page.locator('main').textContent();
        check(auditText.includes('Opened agent text') && auditText.includes('Searched prompts'), 'the audit log names text opened and prompts searched');
        await context.close();
      }

      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'sessions', 'Sessions');
        await csp(page, 'Sessions (dark)');
        await axe(page, 'Sessions (dark)');
        await shot(page, 'sessions-dark.png');
        await openSession(page, 'e2e_cy_billing', PEOPLE.cy.id);
        await page.locator('section[aria-label="Turn 1"]').getByRole('button', { name: 'Show text' }).first().click();
        await page.locator('pre').first().waitFor();
        await axe(page, 'session timeline with text (dark)');
        await csp(page, 'session timeline (dark)');
        await shot(page, 'timeline-text-dark.png');
        await context.close();
      }

      // Lee runs Store 12, where Cy is: the timeline without any text, and the text route refuses.
      {
        const { context, page } = await open('light');
        await signIn(page, 'Lee');
        await visit(page, 'sessions', 'Sessions');
        await openSession(page, 'e2e_cy_billing', PEOPLE.cy.id);
        check((await page.getByRole('button', { name: 'Show text' }).count()) === 0, 'a team admin without content rights gets no text controls');
        const timelineText = await page.locator('ol[aria-label="Timeline"]').textContent();
        check(!/Prompt|Reply|Tool output/.test(timelineText) && timelineText.includes('Bash'), 'their timeline has tools but no text rows');
        check((await status(textPath, lee)) === 404, 'the text route refuses a team admin without content rights');
        await axe(page, 'session timeline, team admin (light)');
        await shot(page, 'timeline-team-admin-light.png');
        await context.close();
      }

      // At Usage: turns and usage only, and the text route answers 404.
      await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 1 });
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await openSession(page, 'e2e_cy_billing', PEOPLE.cy.id);
        const timelineText = await page.locator('ol[aria-label="Timeline"]').textContent();
        check(!timelineText.includes('Bash') && !timelineText.includes('Prompt') && (await turnHeaders(page)).length === 2, 'at Usage the timeline holds turns and usage only');
        check((await page.locator('main').textContent()).includes('Tools, approvals and prompts are not recorded at this level.'), 'the timeline says what Usage leaves out');
        check((await status(textPath, ada)) === 404, 'at Usage the text route answers 404');
        await shot(page, 'timeline-usage-light.png');
        await context.close();
      }
    }

    // Team usage and Repositories (#1433): nested teams, a double member, both attributions,
    // a team's and a repository's page, and a team admin's subtree.
    {
      const shot = async (page, name) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage: true });
      };
      const today = Date.now() - (Date.now() % DAY_MS);
      const range = { from: new Date(today - 29 * DAY_MS).toISOString().slice(0, 10), to: new Date(today).toISOString().slice(0, 10) };
      const window30 = `from=${range.from}&to=${range.to}`;
      await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 2 });
      // Person 1 works in Marketing; from today they are in Store 12 as well.
      sql(
        persist,
        `INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES ('${teams.store}', 'user_e2e_p001', 'member', 'manual', '${new Date().toISOString()}')`,
      );
      const teamRead = async (attribution) =>
        Object.fromEntries((await apiCall('GET', `/v1/organizations/${orgId}/telemetry/team-usage?${window30}&attribution=${attribution}`, ada)).teams.map((row) => [row.team_id, row]));
      const recorded = await teamRead('recorded');
      const current = await teamRead('current');
      check(
        current[teams.store].people === recorded[teams.store].people + 1 && current[teams.region].people === recorded[teams.region].people + 1,
        `today's teams count the double member where their work was not recorded (Store 12 ${recorded[teams.store].people} then ${current[teams.store].people})`,
      );
      check(
        recorded[teams.marketing].people === current[teams.marketing].people && recorded[teams.region].sessions >= recorded[teams.store].sessions,
        'Marketing keeps the double member either way, and Region East counts at least Store 12',
      );
      const overviewRegion = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview?${window30}&tz=UTC&team=${teams.region}`, ada);
      check(
        current[teams.region].tokens === overviewRegion.kpis.tokens,
        `Region East by today's teams matches the Overview's team filter (${current[teams.region].tokens} and ${overviewRegion.kpis.tokens} tokens)`,
      );
      const repos = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/repository-usage?${window30}&sort=name`, ada);
      const api = repos.repositories.find((row) => row.repo === 'acme/api');
      check(api && api.tool_calls >= 2 && api.tool_failures >= 1 && api.prs >= 1, `acme/api carries tool failures and linked pull requests (${JSON.stringify(api)})`);
      const rate = api ? `${Math.round((api.tool_failures / api.tool_calls) * 100)}% (${api.tool_failures} of ${api.tool_calls})` : '';

      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Ada');
        await visit(page, 'teams-usage', 'Team usage');
        const order = await page.locator('table[aria-label="Team usage"] tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-team')));
        check(order.indexOf(teams.store) === order.indexOf(teams.region) + 1, `Store 12 sits under Region East (${order})`);
        check((await page.locator(`tr[data-team="${teams.store}"] td`).first().getAttribute('class')).includes('pl-7'), 'the child team is indented');
        const peopleCell = async () => (await page.locator(`tr[data-team="${teams.store}"] td`).nth(1).textContent()) ?? '';
        check((await peopleCell()).startsWith(String(recorded[teams.store].people)), `the list counts recorded teams first (${await peopleCell()})`);
        await axe(page, `Team usage (${scheme})`);
        await csp(page, `Team usage (${scheme})`);
        await shot(page, `teams-usage-${scheme}.png`);
        if (scheme === 'light') {
          const switched = page.waitForResponse((r) => r.url().includes('/telemetry/team-usage?') && r.url().includes('attribution=current'));
          await page.getByRole('switch', { name: 'Attribute by current teams' }).click();
          await switched;
          await settled(page);
          check(page.url().endsWith('?by=current'), 'the attribution is kept in the address');
          check((await peopleCell()).startsWith(String(current[teams.store].people)), `today's teams move the double member in (${await peopleCell()})`);
          await shot(page, 'teams-usage-current-light.png');
        }
        await page.locator(`tr[data-team="${teams.region}"] a`).first().click();
        await page.getByRole('heading', { level: 1, name: 'Region East' }).waitFor();
        await settled(page);
        check((await page.locator(`table[aria-label="Teams inside it"] tr[data-team="${teams.store}"]`).count()) === 1, "the team page lists the team inside it");
        check((await page.locator('table[aria-label="Members"] tbody tr').count()) > 0, 'the team page lists members');
        await axe(page, `a team's page (${scheme})`);
        await csp(page, `a team's page (${scheme})`);
        await shot(page, `team-usage-page-${scheme}.png`);

        await visit(page, 'repositories', 'Repositories');
        const apiCells = await page.locator('tr[data-repo="acme/api"] td').allTextContents();
        check(apiCells.includes(rate) && apiCells.at(-1) === String(api?.prs), `a repository row reads tool failures and linked pull requests (${apiCells.join(' | ')})`);
        await axe(page, `Repositories (${scheme})`);
        await csp(page, `Repositories (${scheme})`);
        await shot(page, `repositories-${scheme}.png`);
        await page.getByRole('link', { name: 'acme/api', exact: true }).click();
        await page.getByRole('heading', { level: 1, name: 'acme/api' }).waitFor();
        await page.locator('tr[data-session="e2e_cy_billing"]').waitFor();
        await settled(page);
        await axe(page, `a repository's page (${scheme})`);
        await csp(page, `a repository's page (${scheme})`);
        await shot(page, `repository-page-${scheme}.png`);
        if (scheme === 'light') {
          await page.locator('tr[data-session="e2e_cy_billing"] a').click();
          await page.getByRole('heading', { level: 1, name: 'Claude session' }).waitFor();
          check(page.url().includes('/sessions/e2e_cy_billing'), "a repository's session opens its timeline");
        }
        await context.close();
      }

      // Lee runs Store 12: only that team, no seats, and every repository, for the organization shares its totals.
      {
        const { context, page } = await open('light');
        await signIn(page, 'Lee');
        await visit(page, 'teams-usage', 'Team usage');
        const order = await page.locator('table[aria-label="Team usage"] tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-team')));
        check(JSON.stringify(order) === JSON.stringify([teams.store]), `a team admin sees their team only (${order})`);
        const heads = await page.locator('table[aria-label="Team usage"] thead th').allTextContents();
        check(!heads.some((head) => head.startsWith('Seats')), 'a team admin sees no seats');
        await visit(page, 'repositories', 'Repositories');
        const listed = await page.locator('table[aria-label="Repositories"] tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-repo')));
        check(listed.includes('acme/api') && listed.includes('acme/web'), `a team admin counts every repository the shared totals cover (${listed})`);
        await axe(page, 'Repositories, team admin (light)');
        await shot(page, 'repositories-team-admin-light.png');
        await context.close();
      }
    }

    // Needs attention (#1439): failures, limits and spend arrive through the ingest API; an admin saves the
    // rules, which checks at once, reads each finding with its fix, acknowledges one and takes it back.
    // A team admin sees their people's only, and the person their own.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const panel = (page) => page.locator('section[aria-label="Needs attention"]');
      const titles = (page) => panel(page).locator('li[data-finding] h3').allTextContents();
      const findings = (who, query = '') => apiCall('GET', `/v1/organizations/${orgId}/telemetry/findings${query}`, who);
      const device = (id, email, name, deviceId) => ({ token: fake.token(id), device: deviceId, profile: b64url(JSON.stringify({ email, name })) });
      const cy = device(PEOPLE.cy.id, PEOPLE.cy.email, 'Cy Young', 'dev_e2e_cy_seed');
      const bea = device('user_e2e_bea', 'bea@acme.test', 'Bea Quinn', 'dev_e2e_quiet');
      const lee = device('user_e2e_lee', 'lee@acme.test', 'Lee Park', 'dev_e2e_late');
      const one = device('user_e2e_p003', 'p3@acme.test', 'Person 3', 'dev_e2e_user_e2e_p003');
      const two = device('user_e2e_p006', 'p6@acme.test', 'Person 6', 'dev_e2e_user_e2e_p006');
      const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
      const event = (kind, minutesAgo, extra) => ({ event_id: crypto.randomUUID(), kind, at: at(minutesAgo), origin: 'bridge', ...extra });
      const send = async (who, events) => {
        const result = await apiCall('POST', '/v1/telemetry:ingest', who, { schema: 1, events });
        check(result.accepted === events.length, `the ingest takes ${events.length} events for ${who.device} (${JSON.stringify(result)})`);
      };
      const failedTurn = (session, harness, reason, minutesAgo) => [
        event('session.started', minutesAgo + 1, { session_id: session, harness, repo: 'acme/api' }),
        event('turn.failed', minutesAgo, { session_id: session, turn_id: `${session}_t1`, harness, repo: 'acme/api', failure: { reason } }),
      ];
      await send(bea, failedTurn('e2e_bea_signin', 'claude', 'auth', 50));
      await send(lee, failedTurn('e2e_lee_outage', 'opencode', 'server_error', 25));
      await send(cy, failedTurn('e2e_cy_outage', 'opencode', 'capacity', 20));
      await send(
        one,
        [0, 1, 2].map((day) => event('quota.reading', 5 + day * 1440, { harness: 'claude', quota: { window: '5h', used_percent: 100, plan: 'pro' } })),
      );
      await send(
        two,
        [48_000_000, 16_000_000].map((microusd, n) =>
          event('turn.usage', 8 + n, {
            session_id: `e2e_p6_big_${n}`,
            turn_id: `e2e_p6_big_${n}_t1`,
            harness: 'claude',
            billing_mode: 'subscription',
            model: 'claude-opus-5-5',
            tokens: { uncached_input: 900_000, output: 120_000 },
            cost: { estimated_microusd: microusd },
          }),
        ),
      );

      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Ada');
        await panel(page).waitFor();
        await settled(page);
        // Before any dialog opens: base-ui's popup adds a style tag the console CSP blocks.
        await csp(page, `needs attention (${scheme})`);
        if (scheme === 'light') {
          await panel(page).getByRole('button', { name: 'Rules', exact: true }).click();
          await page.locator('#finding-outage_people').waitFor();
          await page.mouse.move(0, 0);
          await page.waitForTimeout(400);
          await axe(page, 'needs attention rules (light)');
          await shot(page, 'attention-rules-light.png', false);
          await page.getByRole('switch', { name: 'Alert: Sign-in stopped working' }).click();
          const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/telemetry/findings/settings'));
          await page.getByRole('button', { name: 'Save rules' }).click();
          const sent = (await saved).request().postData();
          check(sent === '{"alerts":["login_expired"]}', `saving sends only what changed (${sent})`);
          await panel(page).getByText('Saved, and checked again by these rules.').waitFor();
          await panel(page).locator('li[data-finding]').first().waitFor();
          await settled(page);
        }
        const shown = await titles(page);
        for (const title of [
          "Bea Quinn's Claude sign-in stopped working",
          'OpenCode is failing for 2 people',
          'Person 3 ran out of Claude on 3 of the last 7 days',
        ]) {
          check(shown.includes(title), `Overview lists "${title}" (${scheme}: ${shown.join(' / ')})`);
        }
        check(shown.some((title) => /^Person 6 used over 100 times their usual day$/.test(title)), `Overview lists the spend jump (${scheme})`);
        const severities = await panel(page).locator('li[data-finding] [data-slot="badge"]').allTextContents();
        const ranks = severities.map((label) => ['High', 'Medium', 'Low'].indexOf(label));
        check(ranks.every((rank, i) => rank >= 0 && (i === 0 || rank >= ranks[i - 1])), `the worst come first (${severities.join(', ')})`);
        const overviewOrder = await page.locator('main section[aria-label]').evaluateAll((sections) => sections.map((section) => section.getAttribute('aria-label')));
        check(overviewOrder[0] === 'Needs attention', `it is the first thing on Overview (${overviewOrder[0]})`);
        await axe(page, `needs attention (${scheme})`);
        await shot(page, `attention-${scheme}.png`, false);
        if (scheme === 'light') {
          await page.getByRole('button', { name: "Acknowledge: Bea Quinn's Claude sign-in stopped working" }).click();
          await panel(page).getByRole('button', { name: 'Undo' }).waitFor();
          await settled(page);
          check(!(await titles(page)).includes("Bea Quinn's Claude sign-in stopped working"), 'an acknowledged finding leaves the list');
          await axe(page, 'needs attention, acknowledged (light)');
          await shot(page, 'attention-acknowledged-light.png', false);
          await panel(page).getByRole('button', { name: 'Undo' }).click();
          await panel(page).getByRole('heading', { name: "Bea Quinn's Claude sign-in stopped working" }).waitFor();
          check(true, 'undo puts it back');
          const actions = (await apiCall('GET', `/v1/organizations/${orgId}/audit?limit=20`, ada)).events.map((row) => row.action);
          check(['finding.settings', 'finding.acknowledge', 'finding.reopen'].every((action) => actions.includes(action)), 'each change is in the audit log');
          await panel(page).getByRole('link', { name: 'Failed session' }).first().click();
          await page.locator('ol[aria-label="Timeline"]').waitFor();
          await settled(page);
          const turn = await page.locator('section[aria-label="Turn 1"]').textContent();
          check(turn.includes('Turn failed') && turn.includes('Sign-in stopped working'), `the failed session says why (${turn})`);
          await axe(page, 'a failed turn (light)');
          await shot(page, 'attention-failed-turn-light.png', false);
        }
        await context.close();
      }

      {
        const { context, page } = await open('dark');
        await signIn(page, 'Lee');
        await panel(page).waitFor();
        await settled(page);
        const shown = await titles(page);
        const read = await findings(lee);
        check(
          read.findings.every((finding) => finding.person !== null) && !shown.some((title) => title.startsWith('Bea') || title.startsWith('OpenCode')),
          `a team admin sees only what is about their people (${shown.join(' / ') || 'nothing'})`,
        );
        check((await panel(page).getByRole('button', { name: 'Rules', exact: true }).count()) === 0, 'a team admin cannot change the rules');
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Bea');
        await visit(page, 'me', 'My usage');
        await panel(page).waitFor();
        await settled(page);
        const shown = await titles(page);
        check(shown.length === 1 && shown[0] === 'Your Claude sign-in stopped working', `the person sees theirs, worded to them (${shown.join(' / ')})`);
        check((await panel(page).getByRole('button').count()) === 0, 'and has nothing to acknowledge');
        await axe(page, 'needs attention on My usage (dark)');
        await shot(page, 'attention-mine-dark.png', false);
        await context.close();
      }
    }

    // Ingest keys (#1442): Ada makes a CI key in the console and copies its token; the agent-usage
    // Action sends a run with it to the real Worker. A by-email key sends a record for nobody the
    // organization manages, which counts as unmatched. She revokes that key, and it then gets 401.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const dialog = (page) => page.getByRole('dialog');
      const otlp = (token, body) =>
        fetch(`${API}/v1/otlp/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      const row = (page, label) => page.locator('tr[data-key-id]', { hasText: label });
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'ingest-keys', 'Ingest keys');
        // Checked before a dialog opens: DialogPanel's ScrollArea inserts a <style> on every console dialog.
        await csp(page, 'Ingest keys (light)');
        await page.getByRole('button', { name: 'Create key' }).click();
        await dialog(page).waitFor();
        await page.locator('#ingest-label').fill('CI review');
        await page.locator('#ingest-identity').fill('ci:acme/web');
        await page.locator('#ingest-repo').fill('Acme/Web');
        check(await dialog(page).getByRole('button', { name: 'Create key' }).isDisabled(), 'Create waits for how the people pay for Claude Code');
        await dialog(page).getByRole('radio', { name: 'API key' }).click();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await axe(page, 'create ingest key (light)');
        await shot(page, 'ingest-create-light.png', false);
        await dialog(page).getByRole('button', { name: 'Create key' }).click();
        await page.getByRole('heading', { name: 'Copy the token now' }).waitFor();
        const token = (await page.locator('[data-token]').first().textContent()).trim();
        check(/^bik1\.ik_[0-9a-f]{24}\.[A-Za-z0-9_-]{43}$/.test(token), 'the token dialog shows a bik1 token');
        const setup = await dialog(page).textContent();
        check(setup.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${API}/v1/otlp`) && setup.includes(`endpoint = "${API}/v1/otlp/v1/logs"`), 'both snippets point at this API');
        await axe(page, 'ingest token (light)');
        await shot(page, 'ingest-token-light.png', false);
        await dialog(page).getByRole('button', { name: 'Done' }).click();
        await dialog(page).waitFor({ state: 'detached' });

        const { run: sendRun } = await import(join(ROOT, 'actions', 'agent-usage', 'index.mjs'));
        const execution = join(OUT, 'claude-execution.json');
        writeFileSync(execution, JSON.stringify([
          { type: 'system', subtype: 'init', model: 'claude-opus-5-5' },
          { type: 'result', subtype: 'success', total_cost_usd: 0.42, num_turns: 6, duration_ms: 61000, usage: { input_tokens: 90, cache_creation_input_tokens: 2000, cache_read_input_tokens: 30000, output_tokens: 1500 } },
        ]));
        const printed = [];
        const said = await sendRun({
          env: { 'INPUT_EXECUTION-FILE': execution, INPUT_ENDPOINT: API, 'INPUT_INGEST-KEY': token, GITHUB_REPOSITORY: 'acme/web', GITHUB_WORKFLOW: 'Claude review', GITHUB_RUN_ID: '4242', GITHUB_RUN_ATTEMPT: '1' },
          log: (line) => printed.push(line),
        });
        check(said === 'Bridge agent usage sent.' && !printed.join('').includes(token), `the Action sends the run and never prints the token (${said})`);

        const byEmail = await apiCall('POST', `/v1/organizations/${orgId}/ingest-keys`, ada, { label: 'Laptops' });
        const stranger = await otlp(byEmail.token, {
          resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: `${BigInt(Date.now()) * 1_000_000n}`, attributes: [
            { key: 'event.name', value: { stringValue: 'api_request' } },
            { key: 'user.email', value: { stringValue: 'someone@elsewhere.test' } },
            { key: 'model', value: { stringValue: 'claude-haiku-4-5' } },
            { key: 'input_tokens', value: { intValue: '10' } },
          ] }] }] }],
        });
        const answer = await stranger.json();
        check(stranger.status === 200 && answer.partialSuccess?.rejectedLogRecords === 1 && /unmatched/.test(answer.partialSuccess.errorMessage), `a record for nobody managed is not stored and says why (${JSON.stringify(answer)})`);

        await visit(page, 'seats', 'Seats');
        await visit(page, 'ingest-keys', 'Ingest keys');
        const cells = async (label) => (await row(page, label).locator('td').allTextContents()).map((cell) => cell.trim());
        const ci = await cells('CI review');
        check(ci.includes('ci:acme/web') && ci.some((cell) => cell.includes('acme/web')) && ci[ci.length - 3] === '1', `the CI key lists its identity, repository and one accepted event (${ci.join(' | ')})`);
        check(ci[0].includes('Claude Code: API key'), `the CI key says its people pay for Claude Code with an API key (${ci[0]})`);
        const laptops = await cells('Laptops');
        check(laptops.includes('By email') && laptops[laptops.length - 2] === '1', `the by-email key counts one unmatched event (${laptops.join(' | ')})`);
        await axe(page, 'Ingest keys with keys (light)');
        await shot(page, 'ingest-keys-light.png');

        const overview = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview`, ada);
        check(overview.coverage.unmatched_events === 1, `the overview counts the unmatched event (${overview.coverage.unmatched_events})`);
        await visit(page, 'overview', 'Overview');
        check((await page.locator('main').textContent()).includes('Unmatched ingest events'), 'Overview shows the unmatched card');

        await visit(page, 'ingest-keys', 'Ingest keys');
        await row(page, 'Laptops').getByRole('button', { name: 'Revoke' }).click();
        await dialog(page).waitFor();
        await page.waitForTimeout(400);
        await axe(page, 'revoke ingest key (light)');
        await shot(page, 'ingest-revoke-light.png', false);
        await dialog(page).getByRole('button', { name: 'Revoke key' }).click();
        await dialog(page).waitFor({ state: 'detached' });
        await settled(page);
        check((await row(page, 'Laptops').textContent()).includes('Revoked'), 'the revoked key says so');
        const after = await otlp(byEmail.token, { resourceLogs: [] });
        check(after.status === 401, `a revoked key gets 401 (${after.status})`);
        await visit(page, 'audit', 'Audit log');
        const audit = await page.locator('main').textContent();
        check(audit.includes('Created an ingest key') && audit.includes('Revoked an ingest key'), 'the audit log shows the key created and revoked');
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'ingest-keys', 'Ingest keys');
        await axe(page, 'Ingest keys (dark)');
        await csp(page, 'Ingest keys (dark)');
        await shot(page, 'ingest-keys-dark.png');
        await page.getByRole('button', { name: 'Create key' }).click();
        await dialog(page).waitFor();
        await page.locator('#ingest-label').fill('Release bot');
        await dialog(page).getByRole('radio', { name: 'Claude plan' }).click();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await axe(page, 'create ingest key (dark)');
        await shot(page, 'ingest-create-dark.png', false);
        await dialog(page).getByRole('button', { name: 'Create key' }).click();
        await page.getByRole('heading', { name: 'Copy the token now' }).waitFor();
        await axe(page, 'ingest token (dark)');
        await shot(page, 'ingest-token-dark.png', false);
        await dialog(page).getByRole('button', { name: 'Done' }).click();
        await context.close();
      }
    }

    // Retention, export and deletion (#1436), last because it erases everything: Ada exports events
    // (once straight to a picked file) and daily totals and turns on self-delete; Bea deletes her own
    // content from My usage, keeping her totals and seats; Ada deletes Cy's from his page and the rest
    // of Bea's, then erases all agent data after typing the organization's name.
    {
      const shot = async (page, name, fullPage = true) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(OUT, name), fullPage });
      };
      const write = (page, pattern) => page.waitForResponse((r) => r.request().method() !== 'GET' && pattern.test(new URL(r.url()).pathname));
      const dataCard = (page) => page.locator('[aria-labelledby="telemetry-data-title"]');
      const requests = (page) => page.locator('section[aria-labelledby="seat-requests"]');
      const dialog = (page) => page.getByRole('dialog');
      const exportFile = async (page) => {
        // The save dialog cannot be driven here: the plain download path, as in Safari and Firefox.
        await page.evaluate(() => {
          window.showSaveFilePicker = undefined;
        });
        const download = page.waitForEvent('download');
        await dataCard(page).getByRole('button', { name: 'Export', exact: true }).click();
        const file = await download;
        const path = join(OUT, file.suggestedFilename());
        await file.saveAs(path);
        await settled(page);
        return { name: file.suggestedFilename(), text: readFileSync(path, 'utf8') };
      };
      const openPath = async (page, path) => {
        // In-app navigation: a full load would sign in again.
        await page.evaluate((to) => {
          window.history.pushState(null, '', to);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, path);
        await settled(page);
      };
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await visit(page, 'policy', 'Policy');
        await dataCard(page).scrollIntoViewIfNeeded();
        // Before any Select opens: base-ui's Select adds a style tag the console CSP blocks.
        await csp(page, 'Policy with the Data card (light)');
        await axe(page, 'Policy with the Data card (light)');
        await dataCard(page).screenshot({ path: join(OUT, 'data-card-light.png') });

        let file = await exportFile(page);
        let lines = file.text.trim().split('\n');
        check(/^bridge-telemetry-events-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.jsonl$/.test(file.name), `the events export is named by the API (${file.name})`);
        check(lines.length > 0 && lines.every((line) => typeof JSON.parse(line).event_id === 'string'), `the events export holds JSON lines (${lines.length})`);
        check(!file.text.includes('Fix the flaky billing worker'), 'an events export without text holds no prompt');
        await dataCard(page).getByRole('checkbox', { name: 'Include prompts, replies and tool output' }).click();
        // Text comes only for what the current level records: none at Activity, prompts from Prompts.
        file = await exportFile(page);
        check(!file.text.includes('Fix the flaky billing worker'), 'at Activity, an events export with text holds no prompt');
        await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 3 });
        file = await exportFile(page);
        check(file.text.includes('Fix the flaky billing worker test'), 'at Prompts, an events export with text holds the prompt');
        await apiCall('PATCH', `/v1/organizations/${orgId}/policy`, ada, { telemetry_level: 2 });
        await dataCard(page).getByRole('combobox', { name: 'What to export' }).click();
        await page.getByRole('option', { name: 'Daily totals (CSV)', exact: true }).click();
        file = await exportFile(page);
        lines = file.text.trim().split('\r\n');
        check(file.name.endsWith('.csv') && lines[0].startsWith('day,person_id,harness,model,repo,billing_mode') && lines.length > 1, `the daily totals export is a CSV with rows (${lines.length - 1})`);
        check((await page.locator('main').textContent()).includes('The export is in the audit log.'), 'the Data card says the export is in the audit log');
        // Where the browser can, the export goes straight into the file picked, as it arrives.
        await dataCard(page).getByRole('combobox', { name: 'What to export' }).click();
        await page.getByRole('option', { name: 'Events (JSON lines)', exact: true }).click();
        await page.evaluate(() => {
          window.__picked = { name: null, text: '' };
          window.showSaveFilePicker = async ({ suggestedName }) => {
            window.__picked.name = suggestedName;
            return {
              name: 'picked.jsonl',
              createWritable: async () =>
                new WritableStream({
                  write(chunk) {
                    window.__picked.text += new TextDecoder().decode(chunk);
                  },
                }),
            };
          };
        });
        await dataCard(page).getByRole('button', { name: 'Export', exact: true }).click();
        await page.getByText('Exported picked.jsonl. The export is in the audit log.').waitFor();
        const picked = await page.evaluate(() => window.__picked);
        const pickedLines = picked.text.trim().split('\n');
        check(
          /^bridge-telemetry-events-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.jsonl$/.test(picked.name) && pickedLines.every((line) => typeof JSON.parse(line).event_id === 'string'),
          `an export streamed into a picked file holds JSON lines (${picked.name}, ${pickedLines.length})`,
        );

        await page.getByRole('switch', { name: 'People can delete their own agent data' }).click();
        await page.getByRole('button', { name: 'Review changes', exact: true }).click();
        await dialog(page).waitFor();
        check(
          (await dialog(page).textContent()).includes('Each person can delete their own recorded events, prompts and transcripts from My usage.'),
          'the confirm dialog says people can delete their own data',
        );
        const saved = write(page, /\/policy$/);
        await dialog(page).getByRole('button', { name: 'Save policy' }).click();
        check((await saved).status() === 200, 'turning on self-delete answered 200');
        await dialog(page).waitFor({ state: 'detached' });
        await context.close();
      }
      for (const scheme of ['light', 'dark']) {
        const { context, page } = await open(scheme);
        await signIn(page, 'Bea');
        await visit(page, 'me', 'My usage');
        await page.getByRole('button', { name: 'Delete my agent data' }).waitFor();
        if (scheme === 'light') {
          check((await page.locator('[aria-label="Key figures"]').count()) === 1, 'Bea sees her usage before deleting it');
          await page.getByRole('button', { name: 'Delete my agent data' }).click();
          await dialog(page).waitFor();
          await page.mouse.move(0, 0);
          await page.waitForTimeout(300);
          await axe(page, 'delete my agent data dialog (light)');
          await shot(page, 'my-usage-delete-dialog-light.png', false);
          const deleted = write(page, /\/telemetry\/people\/[^/]+$/);
          await dialog(page).getByRole('button', { name: 'Delete agent data' }).click();
          const answer = await deleted;
          const body = await answer.json();
          check(
            answer.status() === 200 && body.deleted.events > 0 && body.scope === 'content' && body.tombstone === null && body.pending === false,
            `Bea's own delete answered 200 with her events, content only (${JSON.stringify(body)})`,
          );
          await dialog(page).waitFor({ state: 'detached' });
          await settled(page);
          check((await page.locator('main').textContent()).includes('recorded events with their prompts and transcripts.'), 'My usage says what was deleted');
          check((await requests(page).textContent()).includes('Claude Pro'), 'My usage reads her seats again after the delete, and they stay hers');
        }
        // Her own delete keeps the daily totals budgets and seats rest on.
        check((await page.locator('[aria-label="Key figures"]').count()) === 1, `My usage keeps Bea's totals after she deleted her content (${scheme})`);
        await axe(page, `My usage after deletion (${scheme})`);
        await csp(page, `My usage after deletion (${scheme})`);
        await shot(page, `my-usage-deleted-${scheme}.png`);
        await context.close();
      }
      {
        const { context, page } = await open('light');
        await signIn(page, 'Ada');
        await openPath(page, `/${orgId}/people/${PEOPLE.cy.id}`);
        await page.getByRole('heading', { level: 1, name: 'Cy Young' }).waitFor();
        await page.getByRole('button', { name: 'Delete agent data' }).click();
        await dialog(page).waitFor();
        check((await dialog(page).textContent()).includes("Delete Cy Young's agent data?"), "the dialog names Cy");
        const deleted = write(page, /\/telemetry\/people\/[^/]+$/);
        await dialog(page).getByRole('button', { name: 'Delete agent data' }).click();
        check((await deleted).status() === 200, "deleting Cy's data from his page answered 200");
        await dialog(page).waitFor({ state: 'detached' });
        await settled(page);
        check((await page.locator('main').textContent()).includes('Nothing recorded for this person in this range.'), "Cy's page is empty after the delete");
        await axe(page, 'person page after deletion (light)');
        await shot(page, 'person-deleted-light.png');
        const again = await apiCall('DELETE', `/v1/organizations/${orgId}/telemetry/people/${PEOPLE.cy.id}`, ada);
        check(again.deleted.events === 0 && again.deleted.rollup_rows === 0, `a second delete answers zeros (${JSON.stringify(again)})`);
        // The org owner's delete of Bea removes what her own kept and moves her seats to a tombstone.
        const rest = await apiCall('DELETE', `/v1/organizations/${orgId}/telemetry/people/user_e2e_bea`, ada);
        check(
          rest.scope === 'all' && rest.deleted.rollup_rows > 0 && /^deleted_[0-9a-f]{16}$/.test(rest.tombstone ?? ''),
          `the org owner's delete of Bea removes her totals and tombstones her seats (${JSON.stringify(rest)})`,
        );

        await visit(page, 'seats', 'Seats');
        const openSeats = await page.getByRole('table', { name: 'Open seats' }).textContent();
        check(openSeats.includes('Deleted person') && !openSeats.includes('Bea Quinn') && !openSeats.includes('deleted_'), "Bea's seats stay open, shown as Deleted person");

        await visit(page, 'policy', 'Policy');
        await dataCard(page).getByRole('button', { name: 'Erase all agent data' }).click();
        await dialog(page).waitFor();
        const name = (await dialog(page).locator('label[for="telemetry-erase-confirm"]').textContent()).replace(/^Type (.*) to confirm$/, '$1');
        const confirm = dialog(page).getByRole('button', { name: 'Erase agent data' });
        await page.locator('#telemetry-erase-confirm').fill(name.toLowerCase());
        check(await confirm.isDisabled(), 'Erase stays off for the name in the wrong case');
        await page.locator('#telemetry-erase-confirm').fill(name);
        check(await confirm.isEnabled(), "Erase turns on for the organization's exact name");
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'erase dialog (light)');
        await shot(page, 'erase-dialog-light.png', false);
        const erased = write(page, /\/telemetry:erase$/);
        await confirm.click();
        const answer = await erased;
        const body = await answer.json();
        check(answer.status() === 200 && body.erased.events > 0, `the erase answered 200 with every event (${JSON.stringify(body.erased)})`);
        await dialog(page).waitFor({ state: 'detached' });
        await settled(page);
        check((await page.locator('main').textContent()).includes('every total built from them.'), 'the Data card says what was erased');
        const overview = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/overview`, ada);
        check(overview.kpis.sessions === 0 && overview.kpis.active_people === 0, `the overview shows no usage after the erase (${JSON.stringify(overview.kpis)})`);
        const left = await apiCall('GET', `/v1/organizations/${orgId}/telemetry/export?data=events`, ada);
        check(left === null, 'an events export after the erase is empty');

        await visit(page, 'audit', 'Audit log');
        const audit = await page.locator('main').textContent();
        for (const label of ['Exported agent data', "Deleted a person's agent data", 'Erased all agent data']) {
          check(audit.includes(label), `the audit log shows "${label}"`);
        }
        await context.close();
      }
      {
        const { context, page } = await open('dark');
        await signIn(page, 'Ada');
        await visit(page, 'policy', 'Policy');
        await dataCard(page).scrollIntoViewIfNeeded();
        await axe(page, 'Policy with the Data card (dark)');
        await csp(page, 'Policy with the Data card (dark)');
        await dataCard(page).screenshot({ path: join(OUT, 'data-card-dark.png') });
        await dataCard(page).getByRole('button', { name: 'Erase all agent data' }).click();
        await dialog(page).waitFor();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
        await axe(page, 'erase dialog (dark)');
        await shot(page, 'erase-dialog-dark.png', false);
        await dialog(page).getByRole('button', { name: 'Cancel' }).click();
        await context.close();
      }
    }

    const offOrigin = [...new Set(tokenRequests)].filter((origin) => origin !== API);
    check(tokenRequests.length > 0 && offOrigin.length === 0, `every request with a token went to the API (${tokenRequests.length} requests${offOrigin.length ? `, also ${offOrigin.join(', ')}` : ''})`);
  } finally {
    await browser?.close();
    try {
      process.kill(-dev.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    await fake.close();
    rmSync(persist, { recursive: true, force: true });
    if (failures.length) writeFileSync(join(OUT, 'wrangler-dev.log'), devLog.join(''));
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ passes, failures }, null, 2));
  console.log(`\n${passes.length} passed, ${failures.length} failed. Output: ${OUT}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
