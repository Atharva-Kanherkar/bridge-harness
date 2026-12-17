#!/usr/bin/env node
// Checks a live bridge-pages deployment (and bridge-viewer behind its
// /assets/* route) without credentials. It writes nothing:
//   GET /health                       -> 200
//   GET /a/<unknown artifact>         -> 200 generic signed-out shell, private, no-store
//   GET the shell's script            -> 200, immutable (bridge-viewer)
//   GET /p/<unknown token>            -> 404, s-maxage=5
// It retries, because a new route can take a minute to come up.
//
//   node cloud/scripts/pages-smoke.mjs https://bridge-pages-staging.agentclash.dev
import { pathToFileURL } from 'node:url';

const UNKNOWN_ARTIFACT = 'art_000000000000000000000000';
const UNKNOWN_TOKEN = `pub_${'A'.repeat(43)}`;

async function get(fetchImpl, url) {
  return fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
}

/** One pass of every check: null when the deployment looks right, else what failed. */
export async function checkOnce(base, fetchImpl = globalThis.fetch) {
  try {
    const health = await get(fetchImpl, `${base}/health`);
    if (health.status !== 200) return `/health answered ${health.status}`;

    const shell = await get(fetchImpl, `${base}/a/${UNKNOWN_ARTIFACT}`);
    if (shell.status !== 200) return `/a/:id answered ${shell.status}, expected the signed-out shell`;
    if (shell.headers.get('cache-control') !== 'private, no-store, no-transform') return '/a/:id is not private, no-store';
    const html = await shell.text();
    if (!html.includes('<title>Bridge Page</title>') || !html.includes('"mode":"signed_out"')) return '/a/:id is not the generic signed-out shell';

    const script = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    if (!script) return 'the shell names no viewer script';
    const asset = await get(fetchImpl, `${base}${script}`);
    if (asset.status !== 200) return `the viewer script answered ${asset.status}`;
    if (!(asset.headers.get('cache-control') ?? '').includes('immutable')) return 'the viewer script is not immutable';

    const link = await get(fetchImpl, `${base}/p/${UNKNOWN_TOKEN}`);
    if (link.status !== 404) return `/p/:token answered ${link.status}, expected 404`;
    if (link.headers.get('cache-control') !== 'public, max-age=0, s-maxage=5') return '/p/:token 404 has the wrong cache-control';
    return null;
  } catch (error) {
    return `request failed (${error?.name ?? 'Error'})`;
  }
}

export async function smokeCheck(baseUrl, { fetch: fetchImpl = globalThis.fetch, attempts = 6, delayMs = 10_000, log = () => {} } = {}) {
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
    console.log('usage: node cloud/scripts/pages-smoke.mjs <base-url>');
    process.exit(2);
  }
  const result = await smokeCheck(base, { log: (line) => console.log(line) });
  console.log(result.ok ? `pages smoke ok: ${new URL(base).origin}` : `pages smoke failed: ${result.problem}`);
  process.exit(result.ok ? 0 : 1);
}
