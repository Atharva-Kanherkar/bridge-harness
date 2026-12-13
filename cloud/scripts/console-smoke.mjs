#!/usr/bin/env node
// Checks a live admin console without credentials:
//   GET  <console>/            -> 200 HTML with the strict CSP and the API in connect-src
//   GET  <console>/v1/me       -> 404: the console hostname never serves the API
//   OPTIONS <api>/v1/me from the console's origin -> 204 allowing that origin
//   OPTIONS <api>/v1/me from another origin       -> no CORS header
//   OPTIONS each telemetry data route (export, person delete, erase) the same way
//   GET a telemetry export from the console's origin, no token -> 401 that
//     allows that origin and exposes content-disposition, so the console can
//     name the file
// It writes nothing and retries, because a new custom domain's certificate can
// take a minute to come up after the first deploy.
//
//   node cloud/scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev
import { pathToFileURL } from 'node:url';

const OTHER_ORIGIN = 'https://smoke-check.invalid';
const ORG = `org_${'0'.repeat(32)}`;
/** The telemetry data routes (#1436), each with the method the console sends. */
const DATA_ROUTES = [
  ['GET', `/v1/organizations/${ORG}/telemetry/export?data=events`],
  ['DELETE', `/v1/organizations/${ORG}/telemetry/people/user_smoke`],
  ['POST', `/v1/organizations/${ORG}/telemetry:erase`],
];

async function call(fetchImpl, url, init = {}) {
  return fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...init });
}

/** One pass of every check: null when the console looks right, else what failed. */
export async function checkConsoleOnce(consoleOrigin, apiOrigin, fetchImpl = globalThis.fetch) {
  try {
    const page = await call(fetchImpl, `${consoleOrigin}/`);
    if (page.status !== 200) return `console / answered ${page.status}, expected 200`;
    const csp = page.headers.get('content-security-policy') ?? '';
    if (!csp.includes("default-src 'none'") || !csp.includes(`connect-src ${apiOrigin} `)) {
      return 'console / is missing its content security policy';
    }
    if (!(await page.text()).includes('name="bridge-console"')) return 'console / is not the console page';
    const api = await call(fetchImpl, `${consoleOrigin}/v1/me`);
    if (api.status !== 404) return `console /v1/me answered ${api.status}, expected 404`;
    const preflight = (origin, path = '/v1/me', method = 'GET') =>
      call(fetchImpl, `${apiOrigin}${path}`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': method },
      });
    for (const [method, path] of [['GET', '/v1/me'], ...DATA_ROUTES]) {
      const where = path.split('?')[0];
      const allowed = await preflight(consoleOrigin, path, method);
      if (allowed.status !== 204 || allowed.headers.get('access-control-allow-origin') !== consoleOrigin) {
        return `the API's preflight of ${method} ${where} from the console answered ${allowed.status} without allowing it`;
      }
      const other = await preflight(OTHER_ORIGIN, path, method);
      if (other.headers.get('access-control-allow-origin') !== null) return `the API allows another origin on ${where}`;
    }
    const exported = await call(fetchImpl, `${apiOrigin}${DATA_ROUTES[0][1]}`, {
      headers: { origin: consoleOrigin, 'x-bridge-device': 'dev_smoke_check_01' },
    });
    if (exported.status !== 401) return `an export with no token answered ${exported.status}, expected 401`;
    if (!(exported.headers.get('cache-control') ?? '').includes('no-store')) return 'an export with no token is missing cache-control: no-store';
    if (exported.headers.get('access-control-allow-origin') !== consoleOrigin) return 'an export answer does not allow the console';
    const exposed = (exported.headers.get('access-control-expose-headers') ?? '').toLowerCase().split(/\s*,\s*/);
    if (!exposed.includes('content-disposition')) return 'an export answer does not expose content-disposition';
    return null;
  } catch (error) {
    return `request failed (${error?.name ?? 'Error'})`;
  }
}

export async function consoleSmokeCheck(
  consoleUrl,
  apiUrl,
  { fetch: fetchImpl = globalThis.fetch, attempts = 6, delayMs = 10_000, log = () => {} } = {},
) {
  const consoleOrigin = new URL(consoleUrl).origin;
  const apiOrigin = new URL(apiUrl).origin;
  let problem = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    problem = await checkConsoleOnce(consoleOrigin, apiOrigin, fetchImpl);
    if (problem === null) return { ok: true, attempts: attempt };
    log(`attempt ${attempt} of ${attempts}: ${problem}`);
    if (attempt < attempts) await new Promise((done) => setTimeout(done, delayMs));
  }
  return { ok: false, problem };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [consoleUrl, apiUrl] = process.argv.slice(2);
  if (!consoleUrl || !apiUrl) {
    console.log('usage: node cloud/scripts/console-smoke.mjs <console-url> <api-url>');
    process.exit(2);
  }
  const result = await consoleSmokeCheck(consoleUrl, apiUrl, { log: (line) => console.log(line) });
  console.log(result.ok ? `console smoke ok: ${new URL(consoleUrl).origin}` : `console smoke failed: ${result.problem}`);
  process.exit(result.ok ? 0 : 1);
}
