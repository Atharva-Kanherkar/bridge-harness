#!/usr/bin/env node
// Checks a live admin console without credentials:
//   GET  <console>/            -> 200 HTML with the strict CSP and the API in connect-src
//   GET  <console>/v1/me       -> 404: the console hostname never serves the API
//   OPTIONS <api>/v1/me from the console's origin -> 204 allowing that origin
//   OPTIONS <api>/v1/me from another origin       -> no CORS header
// It writes nothing and retries, because a new custom domain's certificate can
// take a minute to come up after the first deploy.
//
//   node cloud/scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev
import { pathToFileURL } from 'node:url';

const OTHER_ORIGIN = 'https://smoke-check.invalid';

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
    const preflight = (origin) =>
      call(fetchImpl, `${apiOrigin}/v1/me`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET' },
      });
    const allowed = await preflight(consoleOrigin);
    if (allowed.status !== 204 || allowed.headers.get('access-control-allow-origin') !== consoleOrigin) {
      return `the API's preflight from the console answered ${allowed.status} without allowing it`;
    }
    const other = await preflight(OTHER_ORIGIN);
    if (other.headers.get('access-control-allow-origin') !== null) return 'the API allows another origin';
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
