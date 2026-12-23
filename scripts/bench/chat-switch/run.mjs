#!/usr/bin/env node
// Measure chat switching in a real browser against a real daemon.
//
//   node scripts/bench/chat-switch/run.mjs --label head --bridged <bridged> --dist <vite dist>
//       --fixture <dir from seed.mjs> --out <results.json> [--chrome <path>] [--rounds 3] [--warm 30]
//
// Copies the fixture's data directory, starts `bridged --listen` on the copy,
// serves the built app, links a headless Chrome to the daemon, and switches
// chats from the sidebar the way a reader does. Each switch is timed from the
// click to the first frame that shows the chat's newest message (the
// `[[bench:<name>:last]]` marker the seeder wrote), with the WebSocket bytes
// it cost and the frames that ran long while it settled.
//
// Scenarios, in order, on one page load:
//   first    every fixture chat opened once, nothing cached
//   evicted  the same chats again, round after round; the client cache holds
//            fewer chats than the cycle, so each reopen starts from nothing
//   warm     back and forth between two chats the cache holds
// The same scenarios then run again while a writer appends to another chat
// (`busy`), the daemon's database under write load.
//
//   mentions a chat in the same checkout is clicked and `@` typed; timed from
//            the click to the file suggestions, with the scans it took
//
// Last, on a page load of its own, the hover scenarios. A real pointer moves
// to a chat's row before the click, over chats the cache does not hold:
//   none         the click alone, the same chats without a pointer
//   hover        the pointer rests on the row, then clicks
//   hover-early  the click lands just after the row's 90 ms of rest
//   sweeps       the pointer or the keyboard crosses every row and clicks
//                nothing, so every byte read is wasted

import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, totalmem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHistoryCapture } from "./history-capture.mjs";
import { PAGE_SCRIPT, serve, startWriter } from "./page.mjs";
import { connect, startDaemon, stopDaemon } from "./rpc.mjs";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const label = flag("--label", "run");
const bridged = resolve(flag("--bridged"));
const dist = resolve(flag("--dist"));
const fixtureDir = resolve(flag("--fixture"));
const outPath = resolve(flag("--out", `chat-switch-${label}.json`));
const chromePath = flag("--chrome", process.env.CHROME_PATH ?? "google-chrome");
const ROUNDS = Number(flag("--rounds", 3));
const WARM = Number(flag("--warm", 30));
const SETTLE_MS = Number(flag("--settle", 900));
const TIMEOUT_MS = Number(flag("--timeout", 20000));
// Rows held when the scroll scenario measures, and its sweep: frames, and
// pixels a frame (about 5,400 px a second, a fast trackpad swipe).
const SCROLL_TARGETS = String(flag("--scroll-rows", "100,1000")).split(",").map(Number).filter(Boolean);
const SWEEP_FRAMES = Number(flag("--sweep-frames", 120));
const SWEEP_STEP = Number(flag("--sweep-step", 90));
const IDLE_MS = Number(flag("--idle-ms", 60_000));
const HOVER_ROUNDS = Number(flag("--hover-rounds", 2));
const HOVER_REST_MS = 300;
const HOVER_EARLY_MS = 100;
const artifacts = resolve(flag("--artifacts", join(tmpdir(), `chat-switch-${label}`)));
const fixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8"));
// Scratch space outside the artifacts: the data directory copy and the
// browser profile. Short, so the daemon's socket path fits.
const work = mkdtempSync(join(tmpdir(), "csb-"));

const DAEMON_PORT = 4400 + Math.floor(Math.random() * 200);
const APP_PORT = 5400 + Math.floor(Math.random() * 200);
const DEBUG_PORT = 9300 + Math.floor(Math.random() * 200);
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;

// ---------------------------------------------------------------------------
// A small CDP client over Node's built-in WebSocket.

class Cdp {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.socket.addEventListener("message", event => {
      const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      if (message.id && this.pending.has(message.id)) {
        const { resolve: done, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message}`));
        else done(message.result);
      } else if (message.method) {
        for (const handler of this.handlers.get(message.method) ?? []) handler(message.params);
      }
    });
    this.opened = new Promise((done, reject) => {
      this.socket.addEventListener("open", done, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((done, reject) => {
      this.pending.set(id, { resolve: done, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, handler) {
    this.handlers.set(method, [...this.handlers.get(method) ?? [], handler]);
  }
  async evaluate(expression, { awaitPromise = true, timeout } = {}) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, ...(timeout ? { timeout } : {}) });
    if (result.exceptionDetails) throw new Error(`page threw: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    return result.result.value;
  }
  close() { try { this.socket.close(); } catch { /* closed */ } }
}

async function launchChrome() {
  const profile = join(work, "chrome");
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(profile, { recursive: true });
  const child = spawn(chromePath, [
    "--headless=new", `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking",
    "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
    "--window-size=1440,900", "--no-sandbox", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = targets.find(target => target.type === "page");
      if (page) return { child, page };
    } catch { /* not up yet */ }
    await new Promise(done => setTimeout(done, 200));
  }
  child.kill("SIGKILL");
  throw new Error(`chrome did not start: ${stderr.slice(-2000)}`);
}


function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index] * 10) / 10;
}
function summarize(samples) {
  const ok = samples.filter(sample => sample.shown !== null && sample.shown !== undefined);
  const shown = ok.map(sample => sample.shown);
  return {
    count: samples.length,
    timeouts: samples.length - ok.length,
    p50: percentile(shown, 50),
    p95: percentile(shown, 95),
    max: percentile(shown, 100),
    domP50: percentile(ok.map(sample => sample.dom), 50),
    longFramesPerSwitch: ok.length ? Math.round(ok.reduce((sum, sample) => sum + sample.longFrames, 0) / ok.length * 100) / 100 : null,
    worstFrame: ok.length ? Math.round(Math.max(...ok.map(sample => sample.worstFrame))) : null,
    wsBytesP50: percentile(samples.map(sample => sample.wsBytes), 50),
    wsBytesP95: percentile(samples.map(sample => sample.wsBytes), 95),
  };
}


async function main() {
  rmSync(artifacts, { recursive: true, force: true });
  mkdirSync(artifacts, { recursive: true });
  // Every run starts from the same database.
  const root = join(work, "root");
  const dataDir = join(root, "d");
  mkdirSync(root, { recursive: true });
  cpSync(join(fixtureDir, "data"), dataDir, { recursive: true });
  cpSync(join(fixtureDir, "bin"), join(root, "bin"), { recursive: true, verbatimSymlinks: true });
  for (const stale of ["bridged.sock", "daemon.token", "daemon.lock", "bridged.pid"]) rmSync(join(dataDir, stale), { force: true });

  const daemonLog = join(artifacts, "bridged.log");
  const log = openSync(daemonLog, "w");
  // No handshake here: the app speaks its own side's protocol version.
  const daemon = await startDaemon({ bridged, root, dataDir, listen: `127.0.0.1:${DAEMON_PORT}`, allowedOrigin: APP_ORIGIN, log, handshake: false });
  const server = await serve(dist, APP_PORT);
  const chrome = await launchChrome();
  const cdp = new Cdp(chrome.page.webSocketDebuggerUrl);
  await cdp.opened;
  const results = { label, startedAt: new Date().toISOString(), machine: { cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryGb: Math.round(totalmem() / 1e9), node: process.version }, fixture: fixture.sizes, scenarios: {}, samples: {} };
  let wsBytes = 0;
  let trafficCapture = null;
  const frameId = payload => {
    try { return JSON.parse(payload).id; } catch { return undefined; }
  };
  let historyCapture = null;
  // Scans of the checkout for `@file` suggestions, and what they sent back.
  let scanCapture = null;
  const failures = [];
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    cdp.on("Network.webSocketFrameReceived", params => {
      const payload = params.response?.payloadData ?? "";
      wsBytes += Buffer.byteLength(payload, "utf8");
      historyCapture?.received(payload);
      if (scanCapture?.out.size && scanCapture.out.delete(frameId(payload))) scanCapture.bytes += Buffer.byteLength(payload, "utf8");
      if (!trafficCapture) return;
      trafficCapture.rxBytes += Buffer.byteLength(payload, "utf8");
      try {
        const frame = JSON.parse(payload);
        if (typeof frame.method === "string" && frame.id === undefined) {
          trafficCapture.notifications[frame.method] = (trafficCapture.notifications[frame.method] ?? 0) + 1;
        }
      } catch { /* non-JSON frame */ }
    });
    cdp.on("Network.webSocketFrameSent", params => {
      const payload = params.response?.payloadData ?? "";
      wsBytes += Buffer.byteLength(payload, "utf8");
      historyCapture?.sent(payload);
      if (scanCapture && payload.includes("workspaces/list_workspace_files")) {
        scanCapture.scans += 1;
        scanCapture.out.add(frameId(payload));
      }
      if (!trafficCapture) return;
      trafficCapture.txBytes += Buffer.byteLength(payload, "utf8");
      try {
        const frame = JSON.parse(payload);
        if (typeof frame.method === "string" && frame.id !== undefined) {
          trafficCapture.requests[frame.method] = (trafficCapture.requests[frame.method] ?? 0) + 1;
        }
      } catch { /* non-JSON frame */ }
    });
    cdp.on("Runtime.exceptionThrown", params => failures.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text));

    const token = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
    const link = `${APP_ORIGIN}/#bridge-daemon=${encodeURIComponent(`ws://127.0.0.1:${DAEMON_PORT}`)}&bridge-token=${encodeURIComponent(token)}`;
    // Wait for the sidebar to list the fixture chats, clearing first-run
    // screens on the way.
    const loadApp = async () => {
      await cdp.send("Page.navigate", { url: link });
      const started = Date.now();
      let listed = [];
      while (Date.now() - started < 60_000) {
        await cdp.evaluate(PAGE_SCRIPT);
        listed = await cdp.evaluate("window.__bench.rows()");
        if (await cdp.evaluate(`window.__bench.listed(${Object.keys(fixture.sessions).length - 1})`)) break;
        await cdp.evaluate(`(() => {
          const labels = ['Use recommended defaults', 'Skip', 'Not now', 'Continue', 'Get started', 'Close'];
          const button = [...document.querySelectorAll('button')].find(item => labels.includes((item.textContent || '').trim()));
          if (button) button.click();
          return !!button;
        })()`);
        await new Promise(done => setTimeout(done, 500));
      }
      if (!listed.length) throw new Error("the sidebar never listed the fixture chats");
      return listed;
    };
    const rows = await loadApp();
    console.log(`${label}: sidebar lists ${rows.length} bench chats`);

    const markerFor = name => `[[bench:${name}:last]]`;
    // A row folded under "Show N more" (the sidebar reorders as chats get
    // activity) is unfolded first, outside the timed window.
    const reveal = async (name) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await cdp.evaluate(`!!window.__bench.row(${JSON.stringify(name)})`)) break;
        await cdp.evaluate("window.__bench.more()");
        await new Promise(done => setTimeout(done, 300));
      }
    };
    const open = async (name) => {
      await reveal(name);
      const before = wsBytes;
      const sample = await cdp.evaluate(`window.__bench.open(${JSON.stringify(name)}, ${JSON.stringify(markerFor(name))}, ${TIMEOUT_MS}, ${SETTLE_MS})`, { timeout: TIMEOUT_MS + SETTLE_MS + 5000 });
      if (sample?.error) throw new Error(sample.error);
      return { name, ...sample, wsBytes: wsBytes - before };
    };
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
      const { metrics } = await cdp.send("Performance.getMetrics");
      const value = key => metrics.find(metric => metric.name === key)?.value ?? null;
      return { jsHeapUsedMb: Math.round(value("JSHeapUsedSize") / 1e5) / 10, nodes: value("Nodes") };
    };

    const cycle = ["long", ...Object.keys(fixture.sessions).filter(name => name.startsWith("medium-"))];
    const runScenarios = async (suffix) => {
      // Somewhere neutral first (the chat with no messages), so the first
      // open is a switch, not a cold page.
      await cdp.evaluate(`window.__bench.click("new")`);
      await new Promise(done => setTimeout(done, SETTLE_MS));
      const first = [];
      if (!suffix) for (const name of cycle) first.push(await open(name));
      const evicted = [];
      for (let round = 0; round < ROUNDS; round += 1) for (const name of cycle) evicted.push(await open(name));
      const warm = [];
      for (let index = 0; index < WARM; index += 1) warm.push(await open(index % 2 ? "medium-01" : "long"));
      if (first.length) results.samples[`first${suffix}`] = first;
      results.samples[`evicted${suffix}`] = evicted;
      results.samples[`warm${suffix}`] = warm;
      if (first.length) results.scenarios[`first${suffix}`] = summarize(first);
      results.scenarios[`evicted${suffix}`] = summarize(evicted);
      results.scenarios[`warm${suffix}`] = summarize(warm);
      results.scenarios[`heap${suffix}`] = await heap();
    };

    await runScenarios("");
    console.log(`${label}: quiet scenarios done`);
    const stopWriter = startWriter(dataDir, fixture.sessions.busy);
    try { await runScenarios("+writer"); } finally { stopWriter(); }
    console.log(`${label}: write-load scenarios done`);
    // The view a reader left: open the newest activity group in `long`,
    // switch away and back, and record whether it is still open. Screenshots
    // in both themes are the before and after for the pull request.
    const lastGroup = "[...document.querySelectorAll('[data-activity-group] > button')].at(-1)";
    await open("long");
    results.viewState = { openedBefore: await cdp.evaluate(`(() => { const toggle = ${lastGroup}; if (!toggle) return null; if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); return true; })()`) };
    await new Promise(done => setTimeout(done, 500));
    await open("medium-01");
    await open("long");
    await new Promise(done => setTimeout(done, 500));
    results.viewState.expandedAfterReturn = await cdp.evaluate(`(() => { const toggle = ${lastGroup}; return toggle ? toggle.getAttribute('aria-expanded') : null; })()`);
    // The group sits above the newest message, so bring it on screen for the
    // screenshots; the measurement above is already taken.
    await cdp.evaluate(`(() => { ${lastGroup}?.scrollIntoView({ block: 'start' }); })()`);
    await new Promise(done => setTimeout(done, 300));
    for (const scheme of ["light", "dark"]) {
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await new Promise(done => setTimeout(done, 400));
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, `return-${scheme}.png`), Buffer.from(shot.data, "base64"));
    }
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    // Scrolling through `long` with about 100 and then about 1,000 rows held:
    // what is in the page at rest, and how a fast sweep down through it runs.
    results.scroll = [];
    try {
      await open("medium-01");
      await open("long");
      for (const target of SCROLL_TARGETS) {
        const loaded = await cdp.evaluate(`window.__bench.loadUntil(${target})`, { timeout: 300_000 });
        if (loaded?.error) throw new Error(loaded.error);
        const sweep = await cdp.evaluate(`window.__bench.sweep(${SWEEP_FRAMES}, ${SWEEP_STEP})`, { timeout: 60_000 });
        results.scroll.push({ target, ...loaded, ...sweep, ...(await heap()) });
        console.log(`${label}: scroll at ${loaded.held} rows held done`);
      }
    } catch (error) {
      results.scroll.push({ error: String(error?.message ?? error) });
    }
    // A long chat trimmed above a reader who scrolled far back: the row they
    // are on must hold still while older turns leave. Measurement only: a
    // side without reading keys (main) reports why it has no number.
    try {
      await open("long");
      results.trim = await cdp.evaluate("window.__bench.parkFar(6)", { timeout: 90_000 });
      if (!results.trim?.error) {
        const stopTrimWriter = startWriter(dataDir, fixture.sessions.long);
        try {
          Object.assign(results.trim, await cdp.evaluate("window.__bench.watchParked(9000)", { timeout: 20_000 }));
        } finally { stopTrimWriter(); }
      }
    } catch (error) {
      results.trim = { ...(results.trim ?? {}), error: String(error?.message ?? error) };
    }
    // Idle traffic with one chat open: 60 s quiet, then 60 s while another chat
    // in the same workspace receives writes and state changes.
    if (IDLE_MS > 0) {
      const measureIdle = async (phase, whileMeasuring) => {
        const capture = { txBytes: 0, rxBytes: 0, requests: {}, notifications: {} };
        const started = Date.now();
        trafficCapture = capture;
        let extra = {};
        try {
          extra = (await whileMeasuring?.()) ?? {};
        } finally {
          trafficCapture = null;
        }
        const totalRequests = Object.values(capture.requests).reduce((sum, count) => sum + count, 0);
        const totalNotifications = Object.values(capture.notifications).reduce((sum, count) => sum + count, 0);
        return {
          phase,
          durationMs: Date.now() - started,
          wsBytes: capture.txBytes + capture.rxBytes,
          txBytes: capture.txBytes,
          rxBytes: capture.rxBytes,
          totalRequests,
          totalNotifications,
          requests: capture.requests,
          notifications: capture.notifications,
          ...extra,
        };
      };
      results.idle = {};
      try {
        await open("long");
        // Let the open's initial digest/details settle before the quiet window starts.
        await new Promise(done => setTimeout(done, 2500));
        results.idle.quiet = await measureIdle("quiet", async () => {
          await new Promise(done => setTimeout(done, IDLE_MS));
        });
        console.log(`${label}: idle quiet done (${results.idle.quiet.totalRequests} reqs, ${Math.round(results.idle.quiet.wsBytes / 1024)} KB)`);
        results.idle.busy = await measureIdle("busy", async () => {
          const stopBusyWriter = startWriter(dataDir, fixture.sessions.busy);
          const rpc = await connect(dataDir);
          let archived = false;
          let stateChanges = 0;
          let stateErrors = 0;
          let stopped = false;
          const nudge = async () => {
            if (stopped) return;
            try {
              if (archived) {
                await rpc.call("sessions/unarchive_chat", { sessionId: fixture.sessions.busy });
                archived = false;
              } else {
                await rpc.call("sessions/archive_chat", { sessionId: fixture.sessions.busy });
                archived = true;
              }
              stateChanges += 1;
            } catch {
              stateErrors += 1;
            }
          };
          // Kick once early, then every 3 s, while the writer appends to `busy`.
          let inflight = nudge();
          const timer = setInterval(() => { inflight = inflight.then(nudge); }, 3000);
          try {
            await new Promise(done => setTimeout(done, IDLE_MS));
          } finally {
            stopped = true;
            clearInterval(timer);
            stopBusyWriter();
            await inflight.catch(() => undefined);
            if (archived) await rpc.call("sessions/unarchive_chat", { sessionId: fixture.sessions.busy }).catch(() => undefined);
            rpc.close();
          }
          return { stateChanges, stateErrors };
        });
        console.log(`${label}: idle busy done (${results.idle.busy.totalRequests} reqs, ${Math.round(results.idle.busy.wsBytes / 1024)} KB)`);
      } catch (error) {
        results.idle.error = String(error?.message ?? error);
      }
    }
    try {
      // The idle phase leaves `long` open, and the cycle starts there.
      await reveal("new");
      await cdp.evaluate(`window.__bench.click("new")`);
      await new Promise(done => setTimeout(done, SETTLE_MS));
      scanCapture = { scans: 0, bytes: 0, out: new Set() };
      const samples = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        for (const name of cycle) {
          await reveal(name);
          const sample = await cdp.evaluate(`window.__bench.mention(${JSON.stringify(name)}, ${TIMEOUT_MS}, ${SETTLE_MS})`, { timeout: TIMEOUT_MS + SETTLE_MS + 5000 });
          if (sample?.error) throw new Error(sample.error);
          samples.push(sample.suggested);
        }
      }
      results.mentions = { samples, scans: scanCapture.scans, bytes: scanCapture.bytes };
      console.log(`${label}: mentions done (${results.mentions.scans} scans in ${samples.length} switches)`);
    } catch (error) {
      results.mentions = { error: String(error?.message ?? error) };
    }
    scanCapture = null;
    if (HOVER_ROUNDS > 0) {
      const mediums = cycle.filter(name => name !== "long");
      const pause = ms => new Promise(done => setTimeout(done, ms));
      const movePointer = point => cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      // Off the sidebar, over the transcript.
      const parkPointer = () => movePointer({ x: 900, y: 450 });
      // Navigating to the same link only changes the hash, so leave it first.
      const freshPage = async () => {
        await cdp.send("Page.navigate", { url: "about:blank" });
        await pause(300);
        await loadApp();
        for (let folds = 0; folds < 5 && await cdp.evaluate("window.__bench.more()"); folds += 1) await pause(300);
        await parkPointer();
        await cdp.evaluate(`window.__bench.click("new")`);
        await pause(SETTLE_MS);
      };
      const hoverOpen = async (name, restMs) => {
        historyCapture = createHistoryCapture();
        if (restMs) {
          const point = await cdp.evaluate(`window.__bench.point(${JSON.stringify(name)})`);
          if (!point) throw new Error(`no sidebar row for ${name}`);
          await movePointer(point);
          await pause(restMs);
        }
        const outcome = historyCapture.click(fixture.sessions[name]);
        const sample = await open(name);
        const read = historyCapture.totals();
        await parkPointer();
        return { ...sample, ...outcome(), historyReads: read.reads, historyBytes: read.bytes };
      };
      const sweep = async (stepMs, visit) => {
        await freshPage();
        historyCapture = createHistoryCapture();
        await cdp.evaluate("window.__bench.startFrames()");
        for (const name of mediums) {
          await visit(name);
          await pause(stepMs);
        }
        await parkPointer();
        await cdp.evaluate("document.activeElement?.blur()");
        await pause(SETTLE_MS);
        const frames = await cdp.evaluate("window.__bench.stopFrames()");
        return { rows: mediums.length, ...historyCapture.totals(), ...frames };
      };
      const pointAt = async name => movePointer(await cdp.evaluate(`window.__bench.point(${JSON.stringify(name)})`));
      const focusOn = name => cdp.evaluate(`window.__bench.focus(${JSON.stringify(name)})`);
      const hoverScenarios = async () => {
        const samples = { none: [], hover: [], "hover-early": [] };
        await freshPage();
        for (let round = 0; round < HOVER_ROUNDS; round += 1) {
          for (const [kind, restMs] of [["none", 0], ["hover", HOVER_REST_MS], ["hover-early", HOVER_EARLY_MS]]) {
            for (const name of mediums) samples[kind].push(await hoverOpen(name, restMs));
          }
        }
        const sweeps = {
          "pointer, 30 ms a row": await sweep(30, pointAt),
          "pointer, 150 ms a row": await sweep(150, pointAt),
          "keyboard, 30 ms a row": await sweep(30, focusOn),
        };
        return { samples, sweeps };
      };
      results.hover = {};
      try {
        results.hover.quiet = await hoverScenarios();
        const stopHoverWriter = startWriter(dataDir, fixture.sessions.busy);
        try { results.hover["+writer"] = await hoverScenarios(); } finally { stopHoverWriter(); }
        console.log(`${label}: hover scenarios done`);
      } catch (error) {
        results.hover.error = String(error?.message ?? error);
      }
      historyCapture = null;
    }
  } catch (error) {
    failures.push(String(error?.stack ?? error));
    try {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "failure.png"), Buffer.from(shot.data, "base64"));
      writeFileSync(join(artifacts, "failure.txt"), String(await cdp.evaluate("document.body.innerText", { awaitPromise: false })));
    } catch { /* page gone */ }
  } finally {
    results.failures = failures;
    results.finishedAt = new Date().toISOString();
    writeFileSync(outPath, JSON.stringify(results, null, 2));
    cdp.close();
    chrome.child.kill("SIGKILL");
    server.close();
    await stopDaemon(daemon);
    rmSync(work, { recursive: true, force: true });
  }
  console.log(JSON.stringify(results.scenarios, null, 2));
  if (!Object.keys(results.scenarios).length) process.exit(1);
}

main().catch(error => { console.error(error); process.exit(1); });
