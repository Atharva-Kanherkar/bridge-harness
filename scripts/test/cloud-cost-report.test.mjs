import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { aeQueries, dayQuery, dayWindows, DEFAULT_PRICES, parseArgs, renderMarkdown, summarize } from "../cloud-cost-report.mjs";

const script = fileURLToPath(new URL("../cloud-cost-report.mjs", import.meta.url));

test("parses the environment, days, overrides and prices, and refuses junk", () => {
  const staging = parseArgs([]);
  assert.equal(staging.env, "staging");
  assert.equal(staging.days, 7);
  assert.equal(staging.dataset, "bridge_artifacts_staging");
  const custom = parseArgs(["--env", "production", "--days", "3", "--host", "x.workers.dev", "--pages-script", "p", "--price-worker-requests", "0.5"]);
  assert.equal(custom.host, "x.workers.dev");
  assert.equal(custom.pagesScript, "p");
  assert.equal(custom.prices.workerRequestsPerMillion, 0.5);
  assert.equal(custom.prices.d1RowsReadPerMillion, DEFAULT_PRICES.d1RowsReadPerMillion);
  assert.equal(parseArgs(["--env", "moon"]), null);
  assert.equal(parseArgs(["--days", "0"]), null);
  assert.equal(parseArgs(["--days", "40"]), null);
  assert.equal(parseArgs(["--price-d1-read", "-1"]), null);
  assert.equal(parseArgs(["--bogus", "1"]), null);
  assert.equal(parseArgs(["--days"]), null);
  assert.deepEqual(parseArgs(["--help"]), { help: true });
});

test("splits the window into whole days and builds queries for them", () => {
  const windows = dayWindows(new Date("2026-12-19T12:00:00Z"), 2);
  assert.deepEqual(windows, [
    { from: "2026-12-17T12:00:00.000Z", to: "2026-12-18T12:00:00.000Z" },
    { from: "2026-12-18T12:00:00.000Z", to: "2026-12-19T12:00:00.000Z" },
  ]);
  const options = parseArgs([]);
  const query = dayQuery(options, "acct", "zone1", windows[0]);
  assert.match(query, /zoneTag: "zone1"/);
  assert.match(query, /clientRequestPath_like: "\/p\/%"/);
  assert.match(query, /d1AnalyticsAdaptiveGroups/);
  assert.doesNotMatch(dayQuery(options, "acct", null, windows[0]), /zones\(/);
  const sql = aeQueries(options);
  assert.match(sql.events, /FROM bridge_artifacts_staging WHERE timestamp > NOW\(\) - INTERVAL '7' DAY AND blob1 = 'staging'/);
  assert.match(sql.owners, /blob2 IN \('asset_commit', 'bundle_publish'\)/);
});

const day = (hit, miss) => ({
  viewer: {
    zones: [
      {
        pages: [
          { count: hit, sum: { edgeResponseBytes: hit * 1000 }, dimensions: { cacheStatus: "hit" } },
          { count: miss, sum: { edgeResponseBytes: miss * 1000 }, dimensions: { cacheStatus: "miss" } },
        ],
        private: [{ count: 50, dimensions: { cacheStatus: "dynamic" } }],
      },
    ],
    accounts: [
      {
        pagesWorker: [{ sum: { requests: miss + 50, errors: 1, cpuTimeUs: 2_000_000 } }],
        cloudWorker: [{ sum: { requests: 1_000_000, errors: 0, cpuTimeUs: 1_000_000_000 } }],
        objects: [{ sum: { requests: 2_000_000 }, dimensions: { namespaceId: "ns_room" } }],
        objectTime: [
          { sum: { activeTime: 8_000_000_000 }, dimensions: { namespaceId: "ns_room" } },
          { sum: { activeTime: 99_000_000_000 }, dimensions: { namespaceId: "ns_other_app" } },
        ],
        r2: [{ max: { objectCount: 10, payloadSize: 30e9 } }],
        d1: [{ sum: { rowsRead: 5_000_000, rowsWritten: 1_000_000 } }],
        d1Size: [{ max: { databaseSizeBytes: 1e6 } }],
      },
    ],
  },
});

test("adds the days up, keeps only this script's objects, and costs it at the given prices", () => {
  const options = parseArgs(["--days", "2"]);
  const ae = {
    events: [
      { event: "private_view", n: "100", bytes_out: "0", bytes_in: "0" },
      { event: "private_ticket_mint", n: "20", bytes_out: "0", bytes_in: "0" },
      { event: "public_cache_miss", n: "10", bytes_out: "5000", bytes_in: "0" },
    ],
    owners: [{ owner: "own_1", bytes_in: "2048", uploads: "3" }],
  };
  const s = summarize([day(990, 5), day(990, 5)], ae, options);
  assert.equal(s.pages.requests, 1990);
  assert.deepEqual(s.pages.cache, { hit: 1980, miss: 10 });
  assert.equal(s.pages.hitRatio, 1980 / 1990);
  assert.equal(s.pages.privateRequests, 100);
  assert.equal(s.workers.doRequests, 4_000_000);
  // Only ns_room: 2 days x 8,000 s x 0.125 GB.
  assert.equal(s.workers.doGbSeconds, 2000);
  assert.equal(s.views, 1990 + 100);
  const expected = {
    // Invocations plus the 1,980 cached hits, which bill as requests too.
    workerRequests: ((2 * (55 + 1_000_000) + 1980) / 1e6) * 0.3,
    workerCpu: (2 * 1_002_000 / 1e6) * 0.02,
    doRequests: 4 * 0.15,
    doDuration: (2000 / 1e6) * 12.5,
    d1Reads: 10 * 0.001,
    d1Writes: 2 * 1,
    r2Storage: 30 * 0.015 * (2 / 30),
  };
  for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(s.cost[key] - value) < 1e-9, `${key}: ${s.cost[key]} vs ${value}`);
  const total = Object.values(expected).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(s.total - total) < 1e-9);
  assert.ok(Math.abs(s.perThousandViews - (total / 2090) * 1000) < 1e-9);
  assert.equal(s.missOriginRatio, 10 / 1990);

  const md = renderMarkdown(s);
  assert.match(md, /^# Shared pages cost, staging, last 2 days/);
  assert.match(md, /\| hit \| 1,980 \|/);
  assert.match(md, /Hit ratio 99\.5%/);
  assert.match(md, /Ticket reuse: 80\.0% of private views skipped the full check\./);
  assert.match(md, /\| own_1 \| 3 \| 2\.0 KB \|/);
  assert.match(md, /\| \*\*Total\*\* \| \| \*\*\$3\.31\*\* \|/);
});

test("says when a host has no zone analytics, and counts misses as views then", () => {
  const options = parseArgs(["--host", "a.workers.dev", "--days", "1"]);
  const s = summarize([{ viewer: { accounts: [{}] } }], { events: [{ event: "public_cache_miss", n: "7", bytes_out: "0", bytes_in: "0" }], owners: [] }, options);
  assert.equal(s.zoneSeen, false);
  assert.equal(s.views, 7);
  assert.match(renderMarkdown(s), /No zone analytics for `a\.workers\.dev`/);
});

test("prints help without credentials and exits 2 without them", () => {
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" };
  const help = spawnSync(process.execPath, [script, "--help"], { env, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: cloud-cost-report\.mjs/);
  const bare = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID/);
});
