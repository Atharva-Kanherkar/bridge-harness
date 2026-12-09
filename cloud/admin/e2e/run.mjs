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
      token: fake.token(user.id),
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
  await apiCall('POST', `/v1/organizations/${orgId}/teams`, who.ada, { name: 'Marketing' });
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
  return { orgId, orgOwner, ada: who.ada };
}

async function settled(page) {
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await page.waitForTimeout(300);
}

const SCREENS = [
  ['teams', 'Teams'],
  ['people', 'People'],
  ['sign-in', 'Sign-in and directory'],
  ['policy', 'Policy'],
  ['rules', 'Rules'],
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
    const { orgId, ada } = await seed(fake, persist);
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

    async function visit(page, slug, title) {
      await page.getByRole('navigation', { name: 'Console' }).getByRole('link', { name: title, exact: true }).click();
      await page.waitForURL(`${CONSOLE}/${orgId}/${slug}`);
      await page.getByRole('heading', { level: 1, name: title }).waitFor();
      await settled(page);
    }

    // A member who runs no organization is offered to create one, and the page asks for nothing else.
    // In the second theme she creates it and lands on it.
    for (const scheme of ['light', 'dark']) {
      const { context, page } = await open(scheme);
      const calls = [];
      page.on('request', (request) => {
        if (new URL(request.url()).origin === API && request.method() !== 'OPTIONS') calls.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await signIn(page, 'Dee');
      check((await page.locator('h1').textContent()) === 'Create an organization', `a member is offered to create an organization (${scheme})`);
      check((await page.locator('main').textContent()).includes('You already belong to Acme.'), `the create page names the organization she is in (${scheme})`);
      check(JSON.stringify(calls) === JSON.stringify(['POST /v1/devices', 'GET /v1/me']), `the create page asks for nothing else (${calls.join(', ')})`);
      await axe(page, `create organization (${scheme})`);
      await csp(page, `create organization (${scheme})`);
      await page.screenshot({ path: join(OUT, `create-org-${scheme}.png`), fullPage: true });
      if (scheme === 'dark') {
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
        check((await page.locator('header').textContent()).includes('Dee Labs'), 'the new organization opens with its name in the header');
        await page.getByRole('navigation', { name: 'Console' }).getByRole('link', { name: 'People', exact: true }).click();
        await page.getByRole('heading', { level: 1, name: 'People' }).waitFor();
        await settled(page);
        check((await page.locator('main').textContent()).includes('dee@acme.test'), 'People lists the creator');
        await page.screenshot({ path: join(OUT, 'create-org-created-dark.png'), fullPage: true });
      }
      await context.close();
    }

    // The org owner in light: every screen, a role change, a policy change, an export.
    {
      const { context, page } = await open('light');
      await signIn(page, 'Ada');
      check(page.url() === `${CONSOLE}/${orgId}/teams`, 'sign-in lands on the organization');
      for (const [slug, title] of SCREENS) {
        await visit(page, slug, title);
        await axe(page, `${title} (light)`);
        await csp(page, title);
      }
      await visit(page, 'teams', 'Teams');
      check((await page.getByRole('list', { name: 'Teams' }).textContent()).includes('Store 12'), 'teams show the tree');
      await page.screenshot({ path: join(OUT, 'teams-light.png'), fullPage: true });

      await visit(page, 'people', 'People');
      const patch = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/members/'));
      await page.getByRole('combobox', { name: 'Role for Cy Young' }).click();
      await page.getByRole('option', { name: 'Admin', exact: true }).click();
      check((await patch).status() === 200, 'role change answered 200');
      await settled(page);
      check((await page.getByRole('combobox', { name: 'Role for Cy Young' }).textContent()).includes('Admin'), 'the row shows the new role');
      await page.screenshot({ path: join(OUT, 'people-light.png'), fullPage: true });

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
      await visit(page, 'people', 'People');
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

      // Settings: rename the organization; the header follows.
      await visit(page, 'settings', 'Settings');
      await page.getByLabel('Name', { exact: true }).fill('Acme Corp');
      const renamed = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/v1\/organizations\/[^/]+$/.test(new URL(r.url()).pathname));
      await page.getByRole('button', { name: 'Save' }).click();
      check((await renamed).status() === 200, 'renaming the organization answered 200');
      await page.getByText('Renamed to Acme Corp.').waitFor();
      check((await page.locator('header').textContent()).includes('Acme Corp'), 'the header shows the new name');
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
      await visit(page, 'people', 'People');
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

      // An owner starts a second organization from the header and the picker offers both.
      await page.getByRole('button', { name: 'New organization' }).click();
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
      const pickerText = await page.getByRole('combobox', { name: 'Organization' }).textContent();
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
