#!/usr/bin/env node
// Checks a live Bridge Cloud deployment without credentials:
//   GET /v1/me with no token        -> 401 {"error":"unauthorized"}, cache-control: no-store
//   GET a telemetry export, DELETE a person's telemetry, POST an erase, each
//     with no token -> 401 {"error":"unauthorized"}, cache-control: no-store
//   GET /v1/smoke-unknown-path      -> 404 {"error":"not_found"}
// It writes nothing: a call with no token is refused before any handler. It retries, because a new custom domain's certificate can
// take a minute to come up after the first deploy.
//
//   node cloud/scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev
import { pathToFileURL } from 'node:url';

const DEVICE = 'dev_smoke_check_01';
/** An organization id of the right shape that no one holds: each route is matched, then refused before any read. */
const SMOKE_ORG = `org_${'0'.repeat(32)}`;
/** The telemetry data routes (#1436), each with its method. */
export const SMOKE_DATA_ROUTES = [
  ['GET', `/v1/organizations/${SMOKE_ORG}/telemetry/export?data=events`],
  ['DELETE', `/v1/organizations/${SMOKE_ORG}/telemetry/people/user_smoke`],
  ['POST', `/v1/organizations/${SMOKE_ORG}/telemetry:erase`],
];

async function expectJson(fetchImpl, url, status, body, { noStore = false, method = 'GET' } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: { 'x-bridge-device': DEVICE },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const path = `${method} ${new URL(url).pathname}`;
  if (response.status !== status) return `${path} answered ${response.status}, expected ${status}`;
  if (noStore && !(response.headers.get('cache-control') ?? '').includes('no-store')) {
    return `${path} is missing cache-control: no-store`;
  }
  let parsed;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    return `${path} did not answer JSON`;
  }
  if (JSON.stringify(parsed) !== JSON.stringify(body)) {
    return `${path} answered an unexpected body, expected ${JSON.stringify(body)}`;
  }
  return null;
}

/** One pass of both checks: null when the deployment looks right, else what failed. */
export async function checkOnce(base, fetchImpl = globalThis.fetch) {
  try {
    const me = await expectJson(fetchImpl, `${base}/v1/me`, 401, { error: 'unauthorized' }, { noStore: true });
    if (me) return me;
    for (const [method, path] of SMOKE_DATA_ROUTES) {
      const problem = await expectJson(fetchImpl, `${base}${path}`, 401, { error: 'unauthorized' }, { noStore: true, method });
      if (problem) return problem;
    }
    return await expectJson(fetchImpl, `${base}/v1/smoke-unknown-path`, 404, { error: 'not_found' });
  } catch (error) {
    return `request failed (${error?.name ?? 'Error'})`;
  }
}

export async function smokeCheck(
  baseUrl,
  { fetch: fetchImpl = globalThis.fetch, attempts = 6, delayMs = 10_000, log = () => {} } = {},
) {
  const base = new URL(baseUrl).origin;
  let problem = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    problem = await checkOnce(base, fetchImpl);
    if (problem === null) return { ok: true, attempts: attempt };
    log(`attempt ${attempt} of ${attempts}: ${problem}`);
    if (attempt < attempts) await new Promise((done) => setTimeout(done, delayMs));
  }
  return { ok: false, problem };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2];
  if (!base) {
    console.log('usage: node cloud/scripts/smoke.mjs <base-url>');
    process.exit(2);
  }
  const result = await smokeCheck(base, { log: (line) => console.log(line) });
  console.log(result.ok ? `smoke ok: ${new URL(base).origin}` : `smoke failed: ${result.problem}`);
  process.exit(result.ok ? 0 : 1);
}
