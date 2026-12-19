import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { guardHost, parseArgs, percentile, publicTarget, renderReport, summarizeHalf, verdicts, windowQuery } from "../cloud-load.mjs";

const script = fileURLToPath(new URL("../cloud-load.mjs", import.meta.url));
const TOKEN = "pubtoken_ABCDEFGHIJKLMNOP";

test("loads only staging hosts and never production", () => {
  assert.deepEqual(guardHost("https://bridge-pages-staging.agentclash.dev"), { host: "bridge-pages-staging.agentclash.dev" });
  assert.deepEqual(guardHost("https://bridge-pages-staging-a12.example.workers.dev/p/x"), { host: "bridge-pages-staging-a12.example.workers.dev" });
  assert.match(guardHost("https://bridge-pages.agentclash.dev").error, /refusing production/);
  assert.match(guardHost("https://example.com").error, /only staging hosts/);
  assert.match(guardHost("https://notstaging.example.com").error, /only staging hosts/);
  assert.match(guardHost("https://example.com/staging").error, /only staging hosts/);
  assert.match(guardHost("nope").error, /not a URL/);
});

test("parses both modes and refuses missing or bad input", () => {
  const pub = parseArgs(["public", "--url", "https://bridge-pages-staging.agentclash.dev", "--token", TOKEN]);
  assert.equal(pub.rate, 1000);
  assert.equal(pub.seconds, 300);
  const priv = parseArgs(["private", "--url", "https://x-staging.dev", "--artifact", `art_${"a".repeat(24)}`, "--cookie-file", "/tmp/c", "--rate", "50"]);
  assert.equal(priv.rate, 50);
  assert.equal(priv.seconds, 60);
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev"]), null);
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev", "--token", "short"]), null);
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev", "--token", TOKEN, "--rate", "0"]), null);
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev", "--token", TOKEN, "--rate", "99999"]), null);
  assert.equal(parseArgs(["private", "--url", "https://x-staging.dev", "--artifact", "art_x", "--cookie-file", "/tmp/c"]), null);
  assert.equal(parseArgs(["hammer", "--url", "https://x-staging.dev"]), null);
});

test("refuses production and a missing token before sending anything", () => {
  const prod = spawnSync(process.execPath, [script, "public", "--url", "https://bridge-pages.agentclash.dev", "--token", TOKEN], { encoding: "utf8" });
  assert.equal(prod.status, 2);
  assert.match(prod.stderr, /refusing production host/);
  const bare = spawnSync(process.execPath, [script, "public", "--url", "https://bridge-pages-staging.agentclash.dev"], { encoding: "utf8" });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /usage: cloud-load\.mjs/);
});

test("mixes clean and junk-query URLs half and half", () => {
  const targets = Array.from({ length: 10 }, (_, i) => publicTarget("https://h", TOKEN, i));
  assert.equal(targets.filter((t) => t.half === "clean").length, 5);
  for (const t of targets) {
    if (t.half === "clean") assert.equal(t.url, `https://h/p/${TOKEN}`);
    else assert.match(t.url, new RegExp(`^https://h/p/${TOKEN}\\?utm_source=[a-z0-9]+&fbclid=[a-z0-9]+&ref=[a-z0-9]+$`));
  }
  assert.notEqual(targets[1].url, targets[3].url);
  assert.ok(Array.from({ length: 6 }, (_, i) => publicTarget("https://h", TOKEN, i, "clean")).every((t) => t.half === "clean"));
  assert.ok(Array.from({ length: 6 }, (_, i) => publicTarget("https://h", TOKEN, i, "query")).every((t) => t.half === "query"));
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev", "--token", TOKEN, "--mix", "clean"]).mix, "clean");
  assert.equal(parseArgs(["public", "--url", "https://x-staging.dev", "--token", TOKEN, "--mix", "some"]), null);
});

test("percentile is nearest rank", () => {
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(xs, 0.5), 50);
  assert.equal(percentile(xs, 0.95), 95);
  assert.equal(percentile(xs, 0.99), 99);
  assert.equal(percentile(xs, 1), 100);
  assert.equal(percentile([7], 0.99), 7);
  assert.equal(percentile([], 0.5), null);
});

test("summarizes a known sample and judges it", () => {
  const clean = [
    ...Array.from({ length: 999 }, (_, i) => ({ status: 200, cache: "HIT", ms: i + 1 })),
    { status: 200, cache: "MISS", ms: 2000 },
  ];
  const query = [...Array.from({ length: 900 }, () => ({ status: 301, cache: null, ms: 5 })), ...Array.from({ length: 100 }, () => ({ status: 429, cache: null, ms: 5 }))];
  const halves = { clean: summarizeHalf(clean), query: summarizeHalf(query) };
  assert.equal(halves.clean.hitRatio, 0.999);
  assert.equal(halves.clean.p50, 500);
  assert.equal(halves.clean.p99, 990);
  assert.deepEqual(halves.query.statuses, { 301: 900, 429: 100 });
  assert.deepEqual(verdicts("public", halves).map((v) => v.ok), [true, true, true]);
  // Mixed with junk, a clean refill refused by this client's own limit still counts.
  const limited = { clean: summarizeHalf([...Array.from({ length: 97 }, () => ({ status: 200, cache: "HIT", ms: 1 })), ...Array.from({ length: 3 }, () => ({ status: 429, cache: "BYPASS", ms: 1 }))]), query: halves.query };
  assert.deepEqual(verdicts("public", limited).map((v) => v.ok), [true, true, true]);
  // Clean only, those same 429s fail the cache check.
  assert.deepEqual(verdicts("public", { clean: limited.clean }, "clean").map((v) => [v.check.slice(0, 9), v.ok]), [["clean URL", false], ["errors (5", true]]);

  const bad = { clean: summarizeHalf([{ status: 200, cache: "MISS", ms: 1 }, { status: 503, cache: null, ms: 1 }]), query: summarizeHalf([{ status: 200, cache: null, ms: 1 }]) };
  assert.equal(bad.clean.errors, 1);
  assert.deepEqual(verdicts("public", bad).map((v) => v.ok), [false, false, false]);
  const priv = { private: summarizeHalf([{ status: 200, cache: null, ms: 3 }, { status: 0, cache: null, ms: 9 }]) };
  assert.deepEqual(verdicts("private", priv).map((v) => v.ok), [false, false]);

  const report = renderReport({ mode: "public", url: "https://s-staging.dev", rate: 10, seconds: 1 }, { sent: 2000, samples: [...clean, ...query], shed: 0, wallSeconds: 2 }, halves, verdicts("public", halves), null);
  assert.match(report, /\| clean \| 1000 \| 200: 1000 \| HIT: 999, MISS: 1 \| 500\.0 ms \| 950\.0 ms \| 990\.0 ms \|/);
  assert.match(report, /^## public load, both, s-staging\.dev/);
  assert.match(report, /- PASS clean half from cache, or refused by this client's own miss limit \(> 99%\) \(99\.90%\)/);
});

test("asks GraphQL for the window's CPU, objects and D1", () => {
  const q = windowQuery("acct", "2026-12-19T00:00:00Z", "2026-12-19T00:05:00Z", { script: "pages", cloudScript: "cloud", d1: "db" });
  assert.match(q, /scriptName: "pages" \}\) \{ sum \{ requests errors subrequests \} quantiles \{ cpuTimeP50 cpuTimeP95 cpuTimeP99 \}/);
  assert.match(q, /durableObjectsInvocationsAdaptiveGroups.*scriptName: "cloud"/s);
  assert.match(q, /databaseId: "db"/);
  assert.doesNotMatch(windowQuery("a", "x", "y", { script: "p" }), /durableObjects|d1Analytics/);
});
