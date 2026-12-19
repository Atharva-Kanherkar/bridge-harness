#!/usr/bin/env node
// Weekly cost report for shared Bridge pages (A12, docs/artifacts.md).
//
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
//     node scripts/cloud-cost-report.mjs --env staging [--days 7]
//
// Workers Analytics Engine only sees requests where our code ran, so a public
// page served from Workers Cache leaves no event there. The report therefore
// joins three sources:
//   1. zone HTTP analytics for the pages host: every edge request, by cache
//      status (cached hits included);
//   2. the ARTIFACTS_AE dataset: private views, ticket mints, cache misses,
//      uploads, publishes, socket connects and reports;
//   3. Workers, Durable Object, D1 and R2 analytics for usage and storage.
// Prices are list prices before the plan's included allowances, so the total
// is an upper bound. Every price is a flag.
//
// The token needs Account Analytics read and Zone Analytics read.

const API = "https://api.cloudflare.com/client/v4";

export const ENVIRONMENTS = {
  staging: {
    host: "bridge-pages-staging.agentclash.dev",
    zone: "agentclash.dev",
    pagesScript: "bridge-pages-staging",
    cloudScript: "bridge-cloud-staging",
    dataset: "bridge_artifacts_staging",
    d1: "845a2dab-a164-44bb-9816-4a3c6f158779",
    bucket: "bridge-pages-staging",
  },
  production: {
    host: "bridge-pages.agentclash.dev",
    zone: "agentclash.dev",
    pagesScript: "bridge-pages-production",
    cloudScript: "bridge-cloud-production",
    dataset: "bridge_artifacts_production",
    d1: null,
    bucket: "bridge-pages-production",
  },
};

/** USD list prices (Workers Paid, December 2026), before included allowances. */
export const DEFAULT_PRICES = {
  workerRequestsPerMillion: 0.3,
  workerCpuMsPerMillion: 0.02,
  doRequestsPerMillion: 0.15,
  doGbSecondsPerMillion: 12.5,
  d1RowsReadPerMillion: 0.001,
  d1RowsWrittenPerMillion: 1.0,
  r2GbMonth: 0.015,
};

const PRICE_FLAGS = {
  "price-worker-requests": "workerRequestsPerMillion",
  "price-worker-cpu-ms": "workerCpuMsPerMillion",
  "price-do-requests": "doRequestsPerMillion",
  "price-do-gb-s": "doGbSecondsPerMillion",
  "price-d1-read": "d1RowsReadPerMillion",
  "price-d1-write": "d1RowsWrittenPerMillion",
  "price-r2-gb-month": "r2GbMonth",
};

const OVERRIDES = ["host", "zone", "pages-script", "cloud-script", "dataset", "d1", "bucket"];

export const usage = `usage: cloud-cost-report.mjs --env staging|production [--days 7]
         [--host <pages host>] [--zone <zone name>] [--pages-script <name>] [--cloud-script <name>]
         [--dataset <AE dataset>] [--d1 <database id>] [--bucket <R2 bucket>]
         [--${Object.keys(PRICE_FLAGS).join(" <usd>] [--")} <usd>]
env:   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID`;

/** The options, or null when they do not parse. */
export function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (!arg.startsWith("--") || argv[i + 1] === undefined) return null;
    flags[arg.slice(2)] = argv[i + 1];
    i += 1;
  }
  const base = ENVIRONMENTS[flags.env ?? "staging"];
  if (!base) return null;
  const days = Number(flags.days ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 31) return null;
  const options = { env: flags.env ?? "staging", days, ...base, prices: { ...DEFAULT_PRICES } };
  for (const name of OVERRIDES) {
    if (flags[name] !== undefined) options[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = flags[name];
  }
  for (const [flag, key] of Object.entries(PRICE_FLAGS)) {
    if (flags[flag] === undefined) continue;
    const value = Number(flags[flag]);
    if (!Number.isFinite(value) || value < 0) return null;
    options.prices[key] = value;
  }
  const known = new Set(["env", "days", ...OVERRIDES, ...Object.keys(PRICE_FLAGS)]);
  if (Object.keys(flags).some((flag) => !known.has(flag))) return null;
  return options;
}

/** One-day windows ending at `end`: adaptive datasets cap a query's range. */
export function dayWindows(end, days) {
  const out = [];
  for (let i = days; i > 0; i -= 1) {
    out.push({ from: new Date(end.getTime() - i * 86_400_000).toISOString(), to: new Date(end.getTime() - (i - 1) * 86_400_000).toISOString() });
  }
  return out;
}

/** The GraphQL query for one day. `zoneTag` may be null (a workers.dev host). */
export function dayQuery(options, accountId, zoneTag, window) {
  const range = `datetime_geq: "${window.from}", datetime_lt: "${window.to}"`;
  const date = window.from.slice(0, 10);
  const zone = zoneTag
    ? `zones(filter: { zoneTag: "${zoneTag}" }) {
      pages: httpRequestsAdaptiveGroups(limit: 50, filter: { ${range}, clientRequestHttpHost: "${options.host}", clientRequestPath_like: "/p/%" }) { count sum { edgeResponseBytes } dimensions { cacheStatus } }
      private: httpRequestsAdaptiveGroups(limit: 50, filter: { ${range}, clientRequestHttpHost: "${options.host}", clientRequestPath_like: "/a/%" }) { count sum { edgeResponseBytes } dimensions { cacheStatus } }
    }`
    : "";
  const d1 = options.d1
    ? `d1: d1AnalyticsAdaptiveGroups(limit: 5, filter: { date: "${date}", databaseId: "${options.d1}" }) { sum { rowsRead rowsWritten } }
      d1Size: d1StorageAdaptiveGroups(limit: 5, filter: { date: "${date}", databaseId: "${options.d1}" }) { max { databaseSizeBytes } }`
    : "";
  return `{ viewer {
    ${zone}
    accounts(filter: { accountTag: "${accountId}" }) {
      pagesWorker: workersInvocationsAdaptive(limit: 5, filter: { ${range}, scriptName: "${options.pagesScript}" }) { sum { requests errors cpuTimeUs } }
      cloudWorker: workersInvocationsAdaptive(limit: 5, filter: { ${range}, scriptName: "${options.cloudScript}" }) { sum { requests errors cpuTimeUs } }
      objects: durableObjectsInvocationsAdaptiveGroups(limit: 50, filter: { ${range}, scriptName: "${options.cloudScript}" }) { sum { requests } dimensions { namespaceId } }
      objectTime: durableObjectsPeriodicGroups(limit: 200, filter: { ${range} }) { sum { activeTime } dimensions { namespaceId } }
      r2: r2StorageAdaptiveGroups(limit: 5, filter: { ${range}, bucketName: "${options.bucket}" }) { max { objectCount payloadSize } }
      ${d1}
    }
  } }`;
}

/** The Analytics Engine SQL statements: totals by event, and the top owners by bytes in. */
export function aeQueries(options) {
  const where = `timestamp > NOW() - INTERVAL '${options.days}' DAY AND blob1 = '${options.env}'`;
  return {
    events: `SELECT blob2 AS event, SUM(_sample_interval * double1) AS n, SUM(_sample_interval * double2) AS bytes_out, SUM(_sample_interval * double3) AS bytes_in FROM ${options.dataset} WHERE ${where} GROUP BY event ORDER BY event FORMAT JSON`,
    owners: `SELECT blob3 AS owner, SUM(_sample_interval * double3) AS bytes_in, SUM(_sample_interval * double1) AS uploads FROM ${options.dataset} WHERE ${where} AND blob2 IN ('asset_commit', 'bundle_publish') GROUP BY owner ORDER BY bytes_in DESC LIMIT 20 FORMAT JSON`,
  };
}

const sumOf = (rows, pick) => (rows ?? []).reduce((total, row) => total + (Number(pick(row)) || 0), 0);

/** Fold the per-day GraphQL answers and the AE rows into one summary. Pure. */
export function summarize(days, ae, options) {
  const cache = {};
  let pagesRequests = 0;
  let pagesBytes = 0;
  let privateRequests = 0;
  let zoneSeen = false;
  const totals = { pagesWorker: 0, pagesErrors: 0, pagesCpuUs: 0, cloudWorker: 0, cloudErrors: 0, cloudCpuUs: 0, doRequests: 0, doActiveUs: 0, d1Read: 0, d1Written: 0 };
  let r2 = { objectCount: 0, payloadSize: 0 };
  let d1Size = 0;
  for (const day of days) {
    const zone = day.viewer?.zones?.[0];
    if (zone) {
      zoneSeen = true;
      for (const group of zone.pages ?? []) {
        const status = group.dimensions?.cacheStatus ?? "unknown";
        cache[status] = (cache[status] ?? 0) + group.count;
        pagesRequests += group.count;
        pagesBytes += group.sum?.edgeResponseBytes ?? 0;
      }
      privateRequests += sumOf(zone.private, (g) => g.count);
    }
    const account = day.viewer?.accounts?.[0] ?? {};
    totals.pagesWorker += sumOf(account.pagesWorker, (r) => r.sum?.requests);
    totals.pagesErrors += sumOf(account.pagesWorker, (r) => r.sum?.errors);
    totals.pagesCpuUs += sumOf(account.pagesWorker, (r) => r.sum?.cpuTimeUs);
    totals.cloudWorker += sumOf(account.cloudWorker, (r) => r.sum?.requests);
    totals.cloudErrors += sumOf(account.cloudWorker, (r) => r.sum?.errors);
    totals.cloudCpuUs += sumOf(account.cloudWorker, (r) => r.sum?.cpuTimeUs);
    totals.doRequests += sumOf(account.objects, (r) => r.sum?.requests);
    // Periodic groups cannot filter by script: keep the namespaces this script called.
    const namespaces = new Set((account.objects ?? []).map((r) => r.dimensions?.namespaceId));
    totals.doActiveUs += sumOf(
      (account.objectTime ?? []).filter((r) => namespaces.has(r.dimensions?.namespaceId)),
      (r) => r.sum?.activeTime,
    );
    totals.d1Read += sumOf(account.d1, (r) => r.sum?.rowsRead);
    totals.d1Written += sumOf(account.d1, (r) => r.sum?.rowsWritten);
    // Storage is a level, not a flow: keep the latest day that reported it.
    const bucket = account.r2?.[0]?.max;
    if (bucket && bucket.objectCount !== undefined) r2 = { objectCount: bucket.objectCount, payloadSize: bucket.payloadSize ?? 0 };
    const size = account.d1Size?.[0]?.max?.databaseSizeBytes;
    if (size !== undefined) d1Size = size;
  }
  const events = Object.fromEntries((ae?.events ?? []).map((row) => [row.event, { n: Number(row.n), bytesOut: Number(row.bytes_out), bytesIn: Number(row.bytes_in) }]));
  const owners = (ae?.owners ?? []).map((row) => ({ owner: row.owner, bytesIn: Number(row.bytes_in), uploads: Number(row.uploads) }));

  const p = options.prices;
  // Workers Cache hits never run the Worker but are billed as Workers
  // requests all the same (spike R1 in docs/artifacts.md).
  const cachedHits = cache.hit ?? 0;
  const workerRequests = totals.pagesWorker + totals.cloudWorker + cachedHits;
  const cpuMs = (totals.pagesCpuUs + totals.cloudCpuUs) / 1000;
  // A Durable Object bills 128 MB for each second it is active.
  const doGbSeconds = (totals.doActiveUs / 1e6) * 0.125;
  const cost = {
    workerRequests: (workerRequests / 1e6) * p.workerRequestsPerMillion,
    workerCpu: (cpuMs / 1e6) * p.workerCpuMsPerMillion,
    doRequests: (totals.doRequests / 1e6) * p.doRequestsPerMillion,
    doDuration: (doGbSeconds / 1e6) * p.doGbSecondsPerMillion,
    d1Reads: (totals.d1Read / 1e6) * p.d1RowsReadPerMillion,
    d1Writes: (totals.d1Written / 1e6) * p.d1RowsWrittenPerMillion,
    r2Storage: (r2.payloadSize / 1e9) * p.r2GbMonth * (options.days / 30),
  };
  const total = Object.values(cost).reduce((a, b) => a + b, 0);
  const publicViews = zoneSeen ? pagesRequests : (events.public_cache_miss?.n ?? 0);
  const views = publicViews + (events.private_view?.n ?? 0);
  const hits = cache.hit ?? 0;
  return {
    env: options.env,
    days: options.days,
    host: options.host,
    zoneSeen,
    pages: { requests: pagesRequests, bytes: pagesBytes, cache, hitRatio: pagesRequests > 0 ? hits / pagesRequests : null, privateRequests },
    workers: { ...totals, cachedHits, cpuMs, doGbSeconds },
    events,
    owners,
    storage: { r2, d1Size },
    views,
    cost,
    total,
    perThousandViews: views > 0 ? (total / views) * 1000 : null,
    missOriginRatio: publicViews > 0 && events.public_cache_miss ? events.public_cache_miss.n / publicViews : null,
  };
}

const usd = (value) => (value === null ? "n/a" : value < 0.01 && value > 0 ? `$${value.toFixed(6)}` : `$${value.toFixed(2)}`);
const int = (value) => Math.round(value).toLocaleString("en-US");
const pct = (value) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const bytes = (value) => (value >= 1e9 ? `${(value / 1e9).toFixed(2)} GB` : value >= 1e6 ? `${(value / 1e6).toFixed(2)} MB` : `${(value / 1e3).toFixed(1)} KB`);

/** The summary as Markdown. Pure. */
export function renderMarkdown(s) {
  const lines = [`# Shared pages cost, ${s.env}, last ${s.days} days`, ""];
  lines.push(`Estimated total **${usd(s.total)}** at list prices before allowances; **${usd(s.perThousandViews)}** per 1,000 views (${int(s.views)} views).`, "");
  lines.push("## Public pages at the edge", "");
  if (!s.zoneSeen) {
    lines.push(`No zone analytics for \`${s.host}\` (a workers.dev host has none), so cached hits are not counted here.`, "");
  } else {
    lines.push(`| Cache status | Requests |`, `|---|---:|`);
    for (const [status, n] of Object.entries(s.pages.cache).toSorted((a, b) => b[1] - a[1])) lines.push(`| ${status} | ${int(n)} |`);
    lines.push(`| **all /p/** | **${int(s.pages.requests)}** |`, "");
    lines.push(`Hit ratio ${pct(s.pages.hitRatio)}; edge egress ${bytes(s.pages.bytes)} (free); /a/ requests ${int(s.pages.privateRequests)}.`, "");
  }
  lines.push("## Worker-run events (Analytics Engine)", "");
  const names = Object.keys(s.events);
  if (names.length === 0) lines.push("No events in the window.", "");
  else {
    lines.push("| Event | Count | Bytes out | Bytes in |", "|---|---:|---:|---:|");
    for (const name of names.toSorted()) {
      const e = s.events[name];
      lines.push(`| ${name} | ${int(e.n)} | ${bytes(e.bytesOut)} | ${bytes(e.bytesIn)} |`);
    }
    lines.push("");
    const mints = s.events.private_ticket_mint?.n ?? 0;
    const privateViews = s.events.private_view?.n ?? 0;
    if (privateViews > 0) lines.push(`Ticket reuse: ${pct(1 - Math.min(1, mints / privateViews))} of private views skipped the full check.`);
    if (s.missOriginRatio !== null) lines.push(`Public origin ratio: ${pct(s.missOriginRatio)} of public requests ran the Worker.`);
    lines.push("");
  }
  if (s.owners.length > 0) {
    lines.push("## Top owners by uploaded bytes", "", "| Owner | Uploads | Bytes |", "|---|---:|---:|");
    for (const o of s.owners) lines.push(`| ${o.owner} | ${int(o.uploads)} | ${bytes(o.bytesIn)} |`);
    lines.push("");
  }
  const w = s.workers;
  lines.push("## Usage and estimated cost", "", "| Item | Usage | USD |", "|---|---:|---:|");
  lines.push(`| Worker requests (pages + cloud + ${int(w.cachedHits)} cached hits, billed alike) | ${int(w.pagesWorker + w.cloudWorker + w.cachedHits)} | ${usd(s.cost.workerRequests)} |`);
  lines.push(`| Worker CPU | ${int(w.cpuMs)} ms | ${usd(s.cost.workerCpu)} |`);
  lines.push(`| Durable Object requests | ${int(w.doRequests)} | ${usd(s.cost.doRequests)} |`);
  lines.push(`| Durable Object duration | ${int(w.doGbSeconds)} GB-s | ${usd(s.cost.doDuration)} |`);
  lines.push(`| D1 rows read (whole database) | ${int(w.d1Read)} | ${usd(s.cost.d1Reads)} |`);
  lines.push(`| D1 rows written (whole database) | ${int(w.d1Written)} | ${usd(s.cost.d1Writes)} |`);
  lines.push(`| R2 stored (${int(s.storage.r2.objectCount)} objects) | ${bytes(s.storage.r2.payloadSize)} | ${usd(s.cost.r2Storage)} |`);
  lines.push(`| **Total** | | **${usd(s.total)}** |`, "");
  lines.push(`Worker errors: pages ${int(w.pagesErrors)}, cloud ${int(w.cloudErrors)}. D1 size ${bytes(s.storage.d1Size)}.`);
  return lines.join("\n");
}

async function cf(token, path, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options?.help) return console.log(usage);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!options || !token || !accountId) {
    console.error(options ? "Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID." : usage);
    process.exit(2);
  }
  let zoneTag = null;
  if (!options.host.endsWith(".workers.dev")) {
    const zones = await cf(token, `/zones?name=${encodeURIComponent(options.zone)}`);
    zoneTag = zones.result?.[0]?.id ?? null;
  }
  const days = [];
  for (const window of dayWindows(new Date(), options.days)) {
    const answer = await cf(token, "/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: dayQuery(options, accountId, zoneTag, window) }) });
    if (answer.errors?.length) throw new Error(`graphql: ${JSON.stringify(answer.errors).slice(0, 300)}`);
    days.push(answer.data);
  }
  const sql = aeQueries(options);
  const ae = {};
  for (const [name, statement] of Object.entries(sql)) {
    const response = await fetch(`${API}/accounts/${accountId}/analytics_engine/sql`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: statement });
    const text = await response.text();
    // A dataset nothing has written to yet does not exist; report it as empty.
    if (!response.ok) {
      if (/unknown dataset|does not exist|not found/i.test(text)) ae[name] = [];
      else throw new Error(`analytics engine: ${response.status} ${text.slice(0, 300)}`);
    } else ae[name] = JSON.parse(text).data ?? [];
  }
  console.log(renderMarkdown(summarize(days, ae, options)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
