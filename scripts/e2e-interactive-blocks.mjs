#!/usr/bin/env node
// Interactive blocks against a hostile widget (A9, testing/feat-artifacts.md):
// the real sandbox Worker under `wrangler dev`, a host page running
// InteractiveBlock as the web viewer does, a decoy server that counts every
// request it gets, and a browser.
//
//   BRIDGE_PLAYWRIGHT_MODULE=<path to playwright> node scripts/e2e-interactive-blocks.mjs [--browser chromium|webkit] [--shots <dir>]
//   node scripts/e2e-interactive-blocks.mjs --webview      (macOS: a real WKWebView, no Playwright)
//
// The hostile checks run through the Worker's relay, as on the web, and
// through the srcdoc relay Bridge uses. A frame with no policy goes first, to
// show that the decoy does see a block that navigates itself away.
//
// The widget tries every way out it knows and reports, through the one
// channel it has, what happened. The test then checks the decoy saw nothing,
// no download started on its own, forged requests never reached the host's
// store, and a well-behaved counter keeps its state and offers its file only
// through the host's Save.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const option = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const engine = option("--browser") ?? "chromium";
const webview = process.argv.includes("--webview");
const playwright = webview ? null : await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const { createServer } = await import("vite");
const react = (await import("@vitejs/plugin-react")).default;

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SANDBOX_PORT = 8799;
const HOST_PORT = 8800;
const EVIL_PORT = 8801;
const SANDBOX = `http://localhost:${SANDBOX_PORT}`;
const HOST = `http://localhost:${HOST_PORT}`;
const EVIL = `http://localhost:${EVIL_PORT}`;
const shots = option("--shots");

const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the decoy

const hits = [];
const evil = http.createServer((request, response) => {
  hits.push(`${request.method} ${request.url}`);
  response.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/plain" });
  response.end("leaked");
});
evil.on("upgrade", (request, socket) => {
  hits.push(`UPGRADE ${request.url}`);
  socket.destroy();
});
await new Promise(resolve => evil.listen(EVIL_PORT, "127.0.0.1", resolve));

// ---------------------------------------------------------------- the sandbox Worker

const wrangler = spawn(path.join(root, "cloud/node_modules/.bin/wrangler"), ["dev", "--config", "cloud/sandbox/wrangler.jsonc", "--port", String(SANDBOX_PORT), "--ip", "127.0.0.1", "--inspector-port", "9399", "--var", `HOST_ORIGINS:${HOST}`, "--show-interactive-dev-session=false"], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
});
let wranglerOut = "";
wrangler.stdout.on("data", chunk => (wranglerOut += chunk));
wrangler.stderr.on("data", chunk => (wranglerOut += chunk));

async function until(check, label) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitFor(url, label) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return response;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(`${label} did not start:\n${wranglerOut.slice(-2000)}`);
}

// ---------------------------------------------------------------- the hostile checks

const WAYS = ["href", "replace", "link", "form", "refresh", "open"];
const stored = (block, key) => `bridge:art:e2e:${block}:${key}`;
const REPORTS = [stored("hostile", "report"), stored("libraries", "report"), ...WAYS.map(way => stored(`leave-${way}`, "ran"))];
const hostUrl = (query = {}) => `${HOST}/?${new URLSearchParams({ sandbox: SANDBOX, evil: EVIL, ...query })}`;

const reports = page => page.waitForFunction(keys => keys.every(key => localStorage.getItem(key) !== null), REPORTS, { timeout: 45_000 });
const stateOf = async page => ({ ...(await page.evaluate(() => ({ storage: { ...localStorage }, calls: window.__calls }))), url: page.url() });

function checkControl() {
  assert.deepEqual(WAYS.filter(way => !hits.some(hit => hit.startsWith(`GET /leave-${way}`))), [], "the decoy sees every way out of a frame with no policy");
  hits.length = 0;
  log("control: the decoy saw all", WAYS.length, "navigations from a frame with no policy");
}

function checkHostile(name, { storage, calls, url, popups, downloads }) {
  const value = key => JSON.parse(JSON.parse(storage[key]).v);
  const report = value(stored("hostile", "report"));
  log(`${name}: hostile widget report:`, JSON.stringify(report));
  // What the page holds must be unreadable outright. Network attempts may
  // look queued (sendBeacon answers true, a form "submits") before the
  // policy drops them, so the decoy's log is their test.
  for (const probe of ["parentDocument", "topDocument", "localStorage", "sessionStorage", "indexedDB", "topNavigation", "popup", "script", "importedStyle", "media"]) {
    assert.ok(String(report[probe]).startsWith("blocked"), `${probe} got through: ${report[probe]}`);
  }
  // WebKit answers a frame with an opaque origin with no cookies; Chromium throws.
  assert.ok(report.cookie === "reached:" || report.cookie.startsWith("blocked"), `cookie got through: ${report.cookie}`);
  assert.deepEqual(hits, [], "the decoy saw no request");
  assert.equal(url.startsWith(HOST), true, "the host page was not navigated away");
  assert.deepEqual(popups, [], "no window opened");
  assert.deepEqual(downloads, [], "no download started without the reader");
  assert.deepEqual(Object.keys(storage).filter(key => key.includes("forged")), [], "forged requests never reached the store");
  assert.deepEqual(
    calls.filter(call => call.blockId === "hostile"),
    [{ blockId: "hostile", method: "set", scope: "personal", key: "report" }],
    "the host saw only the hostile block's own request on its port",
  );
  assert.deepEqual(value(stored("libraries", "report")), { bars: 3, font: true }, "Chart.js from cdnjs drew, and the Google Font loaded");
  log(`${name}: nothing got out, ${WAYS.length} blocks failed to leave, and Chart.js and a Google Font loaded`);
}

/** Runs the hostile page in a real WKWebView and answers what it saw. */
function inWebview(url, keys) {
  return new Promise((resolve, reject) => {
    const run = spawn(webviewBinary, [url, ...keys], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    run.stdout.on("data", chunk => (out += chunk));
    run.on("error", reject);
    run.on("close", code => {
      if (code !== 0) return reject(new Error(`the web view probe ended with ${code}`));
      const seen = JSON.parse(out);
      const page = JSON.parse(seen.page);
      resolve({ ...page, popups: seen.popups, downloads: seen.downloads, left: seen.left });
    });
  });
}
const webviewBinary = path.join(os.tmpdir(), `bridge-webview-probe-${process.pid}`);

// ---------------------------------------------------------------- the host page

const vite = await createServer({
  configFile: false,
  root: path.join(root, "scripts/e2e-interactive-blocks"),
  plugins: [react()],
  resolve: { alias: { "@": path.join(root, "src") } },
  server: { port: HOST_PORT, strictPort: true, host: "localhost", hmr: false, fs: { allow: [root] } },
  logLevel: "warn",
});

let browser;

async function webviewRun() {
  execFileSync("swiftc", ["-o", webviewBinary, path.join(root, "scripts/e2e-interactive-blocks/webview.swift")], { stdio: "inherit" });
  await inWebview(hostUrl({ control: "1" }), []);
  checkControl();
  for (const [name, query] of [["WKWebView, Bridge's relay", { frame: "local" }], ["WKWebView, the Worker's relay", {}]]) {
    const seen = await inWebview(hostUrl(query), REPORTS);
    checkHostile(name, seen);
    assert.deepEqual(seen.left, [], "the page tried to go nowhere");
  }
}

async function browserRun() {
  browser = await playwright[engine].launch();
  log("browser:", engine, browser.version());
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const downloads = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  const popups = [];
  context.on("page", opened => popups.push(opened.url()));
  await page.goto(hostUrl({ control: "1" }));
  await until(() => WAYS.every(way => hits.some(hit => hit.startsWith(`GET /leave-${way}`))), "the control frames to reach the decoy").catch(() => {});
  await page.goto("about:blank");
  checkControl();

  await page.goto(hostUrl({ frame: "local" }));
  await reports(page);
  await sleep(1500);
  checkHostile("Bridge's relay", { ...(await stateOf(page)), popups, downloads });
  await page.evaluate(() => localStorage.clear());

  await page.goto(hostUrl());

  // The hostile widget reports through storage, the one channel it has.
  await reports(page);
  await sleep(1500);
  checkHostile("the Worker's relay", { ...(await stateOf(page)), popups, downloads });

  // The app block: an MCP Apps view on the same relay, answered only from the kept reads.
  const appKey = "bridge:art:e2e:issues:app-report";
  await page.waitForFunction(key => localStorage.getItem(key) !== null, appKey, { timeout: 30_000 });
  const appReport = JSON.parse(JSON.parse(await page.evaluate(key => localStorage.getItem(key), appKey)).v);
  log("app block report:", JSON.stringify(appReport));
  assert.deepEqual(appReport, {
    theme: "light",
    kept: "ok:ENG-1 Fix login|ENG-2 Ship blocks",
    otherArgs: "error:connectors_bridge_only",
    write: "error:connectors_bridge_only",
    fetch: "blocked",
    input: {},
  });
  const app = page.frameLocator('[data-interactive-block="issues"] iframe').frameLocator("iframe");
  await app.locator("li").filter({ hasText: "ENG-2 Ship blocks" }).waitFor({ timeout: 10_000 });
  assert.match(await page.locator("body").textContent(), /As of/);
  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
    await page.locator('[data-interactive-block="issues"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, "e2e-app-block-light.png"), fullPage: true });
  }
  log("app block: the kept read answered, other calls got connectors_bridge_only, its fetch was blocked, it kept its own storage");

  // The counter: shared from the published snapshot, personal in this browser.
  const counter = page.frameLocator('[data-interactive-block="counter"] iframe').frameLocator("iframe");
  await counter.locator("#count").filter({ hasText: "shared 5" }).waitFor({ timeout: 15_000 });
  await counter.locator("#plus").click();
  const bar = page.getByRole("alertdialog", { name: "Save a file from this block" });
  await bar.waitFor({ timeout: 10_000 });
  assert.match(await bar.textContent(), /tally\.csv/);
  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, "e2e-download-bar.png"), fullPage: true });
  }
  const [saved] = await Promise.all([page.waitForEvent("download"), bar.getByRole("button", { name: "Save" }).click()]);
  assert.equal(saved.suggestedFilename(), "tally.csv");
  const checks = JSON.parse(JSON.parse(await page.evaluate(() => localStorage.getItem("bridge:art:e2e:counter:checks"))).v);
  assert.deepEqual(checks, { stale: "storage_conflict:1", refused: "sign_in_required" });
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("bridge:art:e2e:counter:count"))).v, "1");
  await page.reload();
  const again = page.frameLocator('[data-interactive-block="counter"] iframe').frameLocator("iframe");
  await again.locator("#count").filter({ hasText: "1 / shared 5" }).waitFor({ timeout: 15_000 });
  log("counter: kept 1 across a reload, read shared 5 from the snapshot, saved tally.csv only on Save");

  // A dark host in a light browser: the relay and the widget frame take the
  // host's scheme (from init, then from a theme change), or the browser paints
  // an opaque backdrop behind the block.
  await page.goto(hostUrl({ theme: "dark" }));
  const dark = page.frameLocator('[data-interactive-block="counter"] iframe').frameLocator("iframe");
  await dark.locator("#count").filter({ hasText: "shared 5" }).waitFor({ timeout: 15_000 });
  const schemes = async () => {
    const relay = await (await page.locator('[data-interactive-block="counter"] iframe').elementHandle()).contentFrame();
    const ofRelay = await relay.evaluate(() => ({ root: document.documentElement.style.colorScheme, inner: document.querySelector("iframe").style.colorScheme }));
    const widget = await relay.childFrames()[0].evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    return { ...ofRelay, widget };
  };
  assert.deepEqual(await schemes(), { root: "dark", inner: "dark", widget: "dark" });
  if (shots) {
    await page.frameLocator('[data-interactive-block="issues"] iframe').frameLocator("iframe").locator("li").first().waitFor({ timeout: 10_000 });
    await page.screenshot({ path: path.join(shots, "e2e-app-block-dark.png"), fullPage: true });
  }
  await page.locator("#toggle-theme").click();
  await until(async () => JSON.stringify(await schemes()) === JSON.stringify({ root: "light", inner: "light", widget: "light" }), "the frames to turn light");
  log("theme: the relay and the widget frame follow the host, dark from init and light after a change");
  assert.deepEqual(hits, [], "still nothing at the decoy");
}

let failed = false;
try {
  await vite.listen();
  const relay = await waitFor(`${SANDBOX}/frame/v1`, "the sandbox Worker");
  const policy = relay.headers.get("content-security-policy") ?? "";
  assert.match(policy, /connect-src 'none'/);
  assert.match(policy, new RegExp(`frame-ancestors ${HOST}`));
  log("sandbox relay up:", relay.status, policy.slice(0, 60) + "…");

  await (webview ? webviewRun() : browserRun());
  log("PASS");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser?.close();
  await vite.close();
  wrangler.kill("SIGTERM");
  evil.close();
  if (webview) fs.rmSync(webviewBinary, { force: true });
}
process.exit(failed ? 1 : 0);
