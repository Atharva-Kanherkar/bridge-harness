#!/usr/bin/env node
// Staging load proof for shared Bridge pages (A12, docs/artifacts.md).
//
//   node scripts/cloud-load.mjs public --url https://bridge-pages-staging.agentclash.dev \
//     --token <public link token> [--rate 1000] [--seconds 300]
//   node scripts/cloud-load.mjs private --url ... --artifact <art_id> --cookie-file <file> \
//     [--rate 100] [--seconds 60]
//
// Public: warm /p/<token>, then hold the rate open-loop: half the requests on
// the clean URL, half with random utm_source, fbclid and ref query strings.
// The clean half must be served from cache (over 99% HIT). The Worker answers
// a query string with one 301 to the bare path, so the junk half must be 301,
// or 429 once the per-IP miss limit (RL_PUBLIC_MISS) trips for this client.
// Private: /a/<id>/pointer with a signed-in cookie and its ticket.
//
// With CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID set, it then reads the
// steady window's Worker CPU quantiles, D1 rows and Durable Object requests
// from Cloudflare GraphQL (analytics lag a few minutes; --settle waits).
//
// It refuses any host that is not a staging host, and production always.

import { readFileSync } from "node:fs";

export const PRODUCTION_HOSTS = ["bridge-pages.agentclash.dev", "bridge-cloud.agentclash.dev"];

/** The host, when this script may load it; otherwise an error message. */
export function guardHost(url) {
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return { error: "--url is not a URL" };
  }
  if (PRODUCTION_HOSTS.includes(host)) return { error: `refusing production host ${host}` };
  if (!/(^|[.-])staging([.-]|$)/.test(host)) return { error: `refusing ${host}: only staging hosts (a "staging" label) may be loaded` };
  return { host };
}

export const usage = `usage: cloud-load.mjs public --url <staging pages origin> --token <public token> [--rate 1000] [--seconds 300]
       cloud-load.mjs private --url <staging pages origin> --artifact <art_id> --cookie-file <file> [--rate 100] [--seconds 60]
       [--mix both|clean|query] [--concurrency 512] [--warmup 5] [--settle 0] [--script <pages worker>] [--d1 <database id>] [--cloud-script <cloud worker>]`;

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (mode !== "public" && mode !== "private") return null;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith("--") || rest[i + 1] === undefined) return null;
    flags[rest[i].slice(2)] = rest[i + 1];
  }
  const number = (name, fallback, max) => {
    const value = Number(flags[name] ?? fallback);
    return Number.isFinite(value) && value >= 0 && value <= max ? value : NaN;
  };
  const options = {
    mode,
    url: flags.url,
    token: flags.token,
    artifact: flags.artifact,
    cookieFile: flags["cookie-file"],
    rate: number("rate", mode === "public" ? 1000 : 100, 5000),
    seconds: number("seconds", mode === "public" ? 300 : 60, 3600),
    concurrency: number("concurrency", 512, 4096),
    warmup: number("warmup", 5, 600),
    settle: number("settle", 0, 1800),
    script: flags.script,
    cloudScript: flags["cloud-script"],
    d1: flags.d1,
    mix: flags.mix ?? "both",
  };
  if (!["both", "clean", "query"].includes(options.mix)) return null;
  if ([options.rate, options.seconds, options.concurrency, options.warmup, options.settle].some(Number.isNaN) || options.rate === 0 || options.seconds === 0) return null;
  if (!options.url) return null;
  if (mode === "public" && !/^[A-Za-z0-9_-]{16,128}$/.test(options.token ?? "")) return null;
  if (mode === "private" && (!/^art_[A-Za-z0-9]{24}$/.test(options.artifact ?? "") || !options.cookieFile)) return null;
  return options;
}

const randomWord = () => Math.random().toString(36).slice(2, 10);

/**
 * The i-th request's URL and half. With `both`, even requests are clean and
 * odd ones carry junk query strings.
 */
export function publicTarget(origin, token, i, mix = "both") {
  const base = `${origin}/p/${token}`;
  if (mix === "clean" || (mix === "both" && i % 2 === 0)) return { half: "clean", url: base };
  return { half: "query", url: `${base}?utm_source=${randomWord()}&fbclid=${randomWord()}&ref=${randomWord()}` };
}

/** The value at quantile q (0..1) of an ascending array, nearest rank. */
export function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil(q * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** Fold the samples of one half into counts and latency quantiles. */
export function summarizeHalf(samples) {
  const statuses = {};
  const cache = {};
  let errors = 0;
  const latencies = [];
  for (const s of samples) {
    statuses[s.status] = (statuses[s.status] ?? 0) + 1;
    cache[s.cache ?? "none"] = (cache[s.cache ?? "none"] ?? 0) + 1;
    if (s.status === 0 || s.status >= 500) errors += 1;
    latencies.push(s.ms);
  }
  latencies.sort((a, b) => a - b);
  const n = samples.length;
  return {
    n,
    statuses,
    cache,
    errors,
    errorRate: n > 0 ? errors / n : 0,
    hitRatio: n > 0 ? (cache.HIT ?? 0) / n : 0,
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    p99: percentile(latencies, 0.99),
  };
}

/**
 * Which checks the run passed. Mixed with junk from the same client, a clean
 * request that lands on an expired entry runs the Worker and meets this
 * client's own miss limit, so a 429 counts there; a clean-only run must hit.
 */
export function verdicts(mode, halves, mix = "both") {
  const out = [];
  if (mode === "public") {
    const clean = halves.clean;
    const query = halves.query;
    if (clean && mix === "clean") out.push({ check: "clean URL served from cache (HIT > 99%)", ok: clean.hitRatio > 0.99, value: clean.hitRatio });
    if (clean && mix === "both") {
      const served = clean.n > 0 ? ((clean.cache.HIT ?? 0) + (clean.statuses[429] ?? 0)) / clean.n : 0;
      out.push({ check: "clean half from cache, or refused by this client's own miss limit (> 99%)", ok: served > 0.99, value: served });
    }
    if (query) {
      const expected = (query.statuses[301] ?? 0) + (query.statuses[429] ?? 0);
      out.push({ check: "query half answered 301 or 429 only", ok: query.n > 0 && expected === query.n, value: query.n > 0 ? expected / query.n : 0 });
    }
    const clean0 = clean ?? { errors: 0, n: 0 };
    const query0 = query ?? { errors: 0, n: 0 };
    const errors = clean0.errors + query0.errors;
    const total = clean0.n + query0.n;
    out.push({ check: "errors (5xx or network) under 0.1%", ok: total > 0 && errors / total < 0.001, value: total > 0 ? errors / total : 0 });
  } else {
    const all = halves.private;
    out.push({ check: "private pointer answered 200", ok: all.n > 0 && (all.statuses[200] ?? 0) === all.n, value: all.n > 0 ? (all.statuses[200] ?? 0) / all.n : 0 });
    out.push({ check: "errors (5xx or network) under 0.1%", ok: all.n > 0 && all.errorRate < 0.001, value: all.errorRate });
  }
  return out;
}

async function one(url, headers) {
  const started = performance.now();
  try {
    const response = await fetch(url, { redirect: "manual", headers });
    // Drain the body so the connection goes back to the pool.
    await response.arrayBuffer();
    return { status: response.status, cache: response.headers.get("cf-cache-status"), ms: performance.now() - started };
  } catch {
    return { status: 0, cache: null, ms: performance.now() - started };
  }
}

/** Open-loop: start `rate` requests a second on a 10 ms clock, never more than `concurrency` in flight. */
async function drive({ rate, seconds, concurrency }, next) {
  const samples = [];
  let inflight = 0;
  let shed = 0;
  let sent = 0;
  const start = performance.now();
  const end = start + seconds * 1000;
  const pending = new Set();
  let lastReport = start;
  while (performance.now() < end) {
    const due = Math.floor(((performance.now() - start) / 1000) * rate);
    while (sent < due) {
      sent += 1;
      if (inflight >= concurrency) {
        shed += 1;
        continue;
      }
      const { half, url, headers } = next(sent);
      inflight += 1;
      const p = one(url, headers).then((sample) => {
        inflight -= 1;
        samples.push({ half, ...sample });
        pending.delete(p);
      });
      pending.add(p);
    }
    if (performance.now() - lastReport > 10_000) {
      lastReport = performance.now();
      const elapsed = (lastReport - start) / 1000;
      process.stderr.write(`  ${elapsed.toFixed(0)} s: ${samples.length} done, ${inflight} in flight, ${shed} shed\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await Promise.all(pending);
  return { samples, shed, sent, wallSeconds: (performance.now() - start) / 1000 };
}

async function graphql(token, query) {
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = await response.json();
  if (body.errors?.length) throw new Error(`graphql: ${JSON.stringify(body.errors).slice(0, 300)}`);
  return body.data;
}

/** Server-side numbers for the window, from Cloudflare GraphQL. */
export function windowQuery(accountId, from, to, { script, cloudScript, d1 }) {
  const range = `datetime_geq: "${from}", datetime_lt: "${to}"`;
  return `{ viewer { accounts(filter: { accountTag: "${accountId}" }) {
    pages: workersInvocationsAdaptive(limit: 5, filter: { ${range}, scriptName: "${script}" }) { sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP95 cpuTimeP99 } }
    ${cloudScript ? `objects: durableObjectsInvocationsAdaptiveGroups(limit: 50, filter: { ${range}, scriptName: "${cloudScript}" }) { sum { requests } }` : ""}
    ${d1 ? `d1: d1AnalyticsAdaptiveGroups(limit: 5, filter: { ${range}, databaseId: "${d1}" }) { sum { readQueries rowsRead } }` : ""}
  } } }`;
}

const pct = (value) => `${(value * 100).toFixed(2)}%`;
const ms = (value) => (value === null ? "n/a" : `${value.toFixed(1)} ms`);

export function renderReport(options, run, halves, checks, server) {
  const mix = options.mode === "public" ? `, ${options.mix ?? "both"}` : "";
  const lines = [`## ${options.mode} load${mix}, ${new URL(options.url).host}`, ""];
  lines.push(`Target ${options.rate}/s for ${options.seconds} s; sent ${run.sent}, finished ${run.samples.length}, shed by the client ${run.shed}, wall ${run.wallSeconds.toFixed(1)} s (${(run.samples.length / run.wallSeconds).toFixed(0)}/s achieved).`, "");
  lines.push("| Half | Requests | Statuses | cf-cache-status | p50 | p95 | p99 |", "|---|---:|---|---|---:|---:|---:|");
  for (const [name, h] of Object.entries(halves)) {
    const statuses = Object.entries(h.statuses).map(([k, v]) => `${k}: ${v}`).join(", ");
    const cache = Object.entries(h.cache).map(([k, v]) => `${k}: ${v}`).join(", ");
    lines.push(`| ${name} | ${h.n} | ${statuses} | ${cache} | ${ms(h.p50)} | ${ms(h.p95)} | ${ms(h.p99)} |`);
  }
  lines.push("");
  for (const c of checks) lines.push(`- ${c.ok ? "PASS" : "FAIL"} ${c.check} (${pct(c.value)})`);
  if (server) {
    lines.push("", `Server side, ${server.from} to ${server.to} (Cloudflare GraphQL):`);
    const pages = server.data?.viewer?.accounts?.[0]?.pages?.[0];
    if (pages) lines.push(`- pages Worker invocations ${pages.sum.requests}, errors ${pages.sum.errors}, CPU p50 ${pages.quantiles.cpuTimeP50} us, p95 ${pages.quantiles.cpuTimeP95} us, p99 ${pages.quantiles.cpuTimeP99} us`);
    else lines.push("- pages Worker: no invocations recorded in the window");
    const objects = server.data?.viewer?.accounts?.[0]?.objects;
    if (objects) lines.push(`- Durable Object requests on the cloud Worker: ${objects.reduce((n, o) => n + o.sum.requests, 0)}`);
    const d1 = server.data?.viewer?.accounts?.[0]?.d1;
    if (d1) lines.push(`- D1 (whole database, every Worker): ${d1.reduce((n, o) => n + o.sum.readQueries, 0)} read queries, ${d1.reduce((n, o) => n + o.sum.rowsRead, 0)} rows read`);
  }
  return lines.join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error(usage);
    process.exit(2);
  }
  const guard = guardHost(options.url);
  if (guard.error) {
    console.error(guard.error);
    process.exit(2);
  }
  const origin = new URL(options.url).origin;
  let next;
  if (options.mode === "public") {
    const warm = await one(`${origin}/p/${options.token}`, {});
    if (warm.status !== 200) throw new Error(`warm-up answered ${warm.status}: is the link public and published?`);
    next = (i) => publicTarget(origin, options.token, i, options.mix);
  } else {
    const cookie = readFileSync(options.cookieFile, "utf8").trim();
    const url = `${origin}/a/${options.artifact}/pointer`;
    const warm = await one(url, { cookie });
    if (warm.status !== 200) throw new Error(`warm-up answered ${warm.status}: does the cookie file hold a session and ticket for this artifact?`);
    next = () => ({ half: "private", url, headers: { cookie } });
  }
  if (options.warmup > 0) {
    process.stderr.write(`warming for ${options.warmup} s\n`);
    // At the full rate, so the connection pool is open before the window starts.
    await drive({ ...options, seconds: options.warmup }, next);
  }
  const from = new Date();
  process.stderr.write(`steady window from ${from.toISOString()}\n`);
  const run = await drive(options, next);
  const to = new Date();
  const halves = {};
  const names = options.mode === "private" ? ["private"] : options.mix === "both" ? ["clean", "query"] : [options.mix];
  for (const name of names) halves[name] = summarizeHalf(run.samples.filter((s) => s.half === name));
  const checks = verdicts(options.mode, halves, options.mix);
  let server = null;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (token && account && options.script) {
    if (options.settle > 0) {
      process.stderr.write(`waiting ${options.settle} s for analytics to settle\n`);
      await new Promise((resolve) => setTimeout(resolve, options.settle * 1000));
    }
    const window = { from: from.toISOString(), to: to.toISOString() };
    server = { ...window, data: await graphql(token, windowQuery(account, window.from, window.to, options)) };
  }
  console.log(renderReport(options, run, halves, checks, server));
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
