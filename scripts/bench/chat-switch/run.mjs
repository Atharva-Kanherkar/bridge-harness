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

import { spawn } from "node:child_process";
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus, totalmem, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startDaemon, stopDaemon } from "./rpc.mjs";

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
// Static server for the built app (SPA fallback to index.html).

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".wasm": "application/wasm" };
function serve(root, port) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
    let file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(response);
  });
  return new Promise(resolveServer => server.listen(port, "127.0.0.1", () => resolveServer(server)));
}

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

// ---------------------------------------------------------------------------
// In-page instrumentation. `open(name)` clicks the chat's sidebar row and
// resolves at the first animation frame after its newest message is in the
// document; it also reports long frames from the click until `settleMs` later.

const PAGE_SCRIPT = `
window.__bench = {
  row(name) {
    return [...document.querySelectorAll('button[data-tip]')].find(button => (button.dataset.tip || '').startsWith('Bench ' + name + ' \\u2014'));
  },
  /** Unfold the sidebar's "Show N more" rows. */
  more() {
    const button = [...document.querySelectorAll('button')].find(item => /^Show \d+ more$/.test((item.textContent || '').trim()));
    if (button) button.click();
    return !!button;
  },
  click(name) {
    const button = this.row(name);
    if (button) button.click();
    return !!button;
  },
  rows() {
    return [...document.querySelectorAll('button[data-tip]')].map(button => button.dataset.tip || '').filter(tip => tip.startsWith('Bench '));
  },
  open(name, marker, timeoutMs, settleMs) {
    const button = this.row(name);
    if (!button) return Promise.resolve({ error: 'no sidebar row for ' + name });
    return new Promise(resolve => {
      const frames = [];
      let last = performance.now();
      let watching = true;
      const tick = () => {
        const now = performance.now();
        frames.push(now - last);
        last = now;
        if (watching) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      let dom = null;
      let shown = null;
      const finish = (extra) => {
        setTimeout(() => {
          watching = false;
          const long = frames.filter(ms => ms > 1000 / 60 * 1.5);
          resolve({ dom, shown, longFrames: long.length, worstFrame: Math.max(0, ...frames), ...extra });
        }, settleMs);
      };
      const found = () => {
        if (dom !== null) return;
        dom = performance.now() - t0;
        observer.disconnect();
        clearTimeout(timer);
        requestAnimationFrame(() => { shown = performance.now() - t0; finish({}); });
      };
      const contains = node => node && (node.nodeType === 3 ? node.data : node.textContent || '').includes(marker);
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'characterData' ? contains(record.target) : [...record.addedNodes].some(contains)) { found(); return; }
        }
      });
      const timer = setTimeout(() => { observer.disconnect(); finish({ timeout: true }); }, timeoutMs);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      const t0 = performance.now();
      button.click();
      // A cache hit commits inside the click.
      if (document.body.textContent.includes(marker)) found();
    });
  },
  /** The transcript's scroller: the nearest scrolling ancestor of a row. */
  scroller() {
    const row = document.querySelector('[data-row-key]');
    let el = row && row.parentElement;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    return el;
  },
  /** Rows in the page. */
  mounted() {
    return document.querySelectorAll('[data-row-key]').length;
  },
  /** Rows the transcript holds, mounted or not. A side that mounts every row
   *  it holds (main before virtualization) says nothing, and counts them. */
  held() {
    const content = document.querySelector('[data-conversation-content]');
    const rows = content && Number(content.dataset.rows);
    return Number.isFinite(rows) && rows > 0 ? rows : this.mounted();
  },
  /** The first row the transcript holds, mounted or not. */
  headKey() {
    const content = document.querySelector('[data-conversation-content]');
    if (content && content.dataset.headKey) return content.dataset.headKey;
    const row = document.querySelector('[data-row-key]');
    return row ? row.dataset.rowKey : null;
  },
  /** The first row whose bottom is below the top of the scroller. */
  firstVisible(el) {
    const top = el.getBoundingClientRect().top;
    return [...document.querySelectorAll('[data-row-key]')].find(row => row.getBoundingClientRect().bottom > top) || null;
  },
  nodes() {
    return document.getElementsByTagName('*').length;
  },
  frames(n) {
    return new Promise(done => { const step = left => left ? requestAnimationFrame(() => step(left - 1)) : done(); step(n); });
  },
  /** Scroll to the top until the transcript holds \`target\` rows, each time
   *  waiting for the next older page to land. */
  async loadUntil(target, pageTimeoutMs = 8000) {
    const el = this.scroller();
    if (!el) return { error: 'no rows' };
    let pages = 0;
    while (this.held() < target) {
      const before = this.held();
      el.scrollTop = 0;
      const until = performance.now() + pageTimeoutMs;
      while (performance.now() < until && this.held() <= before) await new Promise(done => setTimeout(done, 100));
      if (this.held() <= before) break;
      pages += 1;
      await new Promise(done => setTimeout(done, 300));
    }
    await new Promise(done => setTimeout(done, 600));
    return { pages, held: this.held(), mountedAtRest: this.mounted(), nodesAtRest: this.nodes() };
  },
  /** Scroll down through the chat \`step\` pixels a frame for up to \`count\`
   *  frames, the way a fast trackpad swipe moves: how long each frame took, how
   *  many showed blank space where rows belong, and the most rows mounted. */
  async sweep(count, step) {
    const el = this.scroller();
    if (!el) return { error: 'no rows' };
    // Four screens down: below the point where nearing the top asks for the
    // next older page, so no page lands during the sweep.
    el.scrollTop = el.clientHeight * 4;
    await this.frames(3);
    await new Promise(done => setTimeout(done, 400));
    const box = el.getBoundingClientRect();
    const probe = [box.left + box.width / 2, box.top + box.height / 2];
    const durations = [];
    let blank = 0;
    let mountedMax = 0;
    let nodesMax = 0;
    await new Promise(resolve => {
      let last = performance.now();
      let left = count;
      const tick = () => {
        const now = performance.now();
        durations.push(now - last);
        last = now;
        const hit = document.elementFromPoint(probe[0], probe[1]);
        if (hit && hit.closest('[data-transcript-spacer]')) blank += 1;
        mountedMax = Math.max(mountedMax, this.mounted());
        if (left % 10 === 0) nodesMax = Math.max(nodesMax, this.nodes());
        left -= 1;
        const bottom = el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
        if (!left || bottom) { resolve(); return; }
        el.scrollTop += step;
        requestAnimationFrame(tick);
      };
      el.scrollTop += step;
      requestAnimationFrame(tick);
    });
    durations.shift();
    const sorted = [...durations].sort((a, b) => a - b);
    const at = p => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)] * 10) / 10 : null;
    return { frames: durations.length, frameP50: at(50), frameP95: at(95), frameMax: at(100), longFrames: durations.filter(ms => ms > 1000 / 60 * 1.5).length, blankFrames: blank, mountedMax, nodesMax };
  },
  /** Scroll to the top \`pages\` times, each time waiting for older history to
   *  land, then park about 60% of the way down and scroll by a pixel the way a
   *  reader does, so the transcript records the row they are on. */
  async parkFar(pages) {
    const el = this.scroller();
    if (!el) return { error: 'no rows with a reading key' };
    const rowsOpened = this.held();
    for (let page = 0; page < pages; page += 1) {
      const before = this.held();
      el.scrollTop = 0;
      const until = performance.now() + 8000;
      while (performance.now() < until && this.held() <= before) await new Promise(done => setTimeout(done, 100));
      if (this.held() <= before) break;
      await new Promise(done => setTimeout(done, 300));
    }
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.6);
    await this.frames(2);
    await new Promise(done => setTimeout(done, 300));
    el.scrollTop += 1;
    await new Promise(done => setTimeout(done, 400));
    const target = this.firstVisible(el);
    if (!target) return { error: 'no row on screen after parking' };
    this.parked = target.dataset.rowKey;
    return { rowsOpened, rowsParked: this.held() };
  },
  /** Watch the parked row every frame for \`ms\`: how far it moves on screen
   *  while the chat grows and older turns are trimmed above it, and how long
   *  each of those frames took. */
  watchParked(ms) {
    const el = this.scroller();
    const key = this.parked;
    const offset = () => {
      const row = [...document.querySelectorAll('[data-row-key]')].find(item => item.dataset.rowKey === key);
      return row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
    };
    const start = offset();
    const startFirst = this.headKey();
    const rowsBefore = this.held();
    return new Promise(resolve => {
      const t0 = performance.now();
      let last = t0;
      const durations = [];
      let maxShift = 0;
      let lost = false;
      let trimmedAt = null;
      let mountedMax = 0;
      const tick = () => {
        const now = performance.now();
        durations.push(now - last);
        last = now;
        const top = offset();
        if (top === null) lost = true;
        else maxShift = Math.max(maxShift, Math.abs(top - start));
        if (trimmedAt === null && this.headKey() !== startFirst) trimmedAt = Math.round(now - t0);
        mountedMax = Math.max(mountedMax, this.mounted());
        if (now - t0 < ms) { requestAnimationFrame(tick); return; }
        const end = offset();
        durations.shift();
        const sorted = [...durations].sort((a, b) => a - b);
        const at = p => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)] * 10) / 10 : null;
        resolve({
          trimmed: trimmedAt !== null, trimmedAtMs: trimmedAt, rowsBefore, rowsAfter: this.held(),
          maxShiftPx: Math.round(maxShift), finalShiftPx: end === null ? null : Math.round(Math.abs(end - start)), lost,
          frameP50: at(50), frameP95: at(95), frameMax: at(100), longFrames: durations.filter(ms => ms > 1000 / 60 * 1.5).length,
          mountedMax, nodes: this.nodes(),
        });
      };
      requestAnimationFrame(tick);
    });
  },
};
true;
`;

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

/** Appends synthetic turns to the `busy` chat while it runs: write load on
 *  the daemon's database, the way a chat streaming in the background adds it. */
function startWriter(dataDir, sessionId, perSecond = 20) {
  const db = new DatabaseSync(join(dataDir, "bridge.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  const columns = db.prepare("PRAGMA table_info(session_entries)").all().map(row => row.name);
  const last = db.prepare("SELECT id, sequence FROM session_entries WHERE session_id=? ORDER BY sequence DESC LIMIT 1").get(sessionId);
  let parent = last?.id ?? null;
  let sequence = Number(last?.sequence ?? 0);
  const insert = db.prepare(`INSERT INTO session_entries (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
  const head = db.prepare("UPDATE session_heads SET active_entry_id=?, updated_at=? WHERE session_id=?");
  const timer = setInterval(() => {
    try {
      sequence += 1;
      const id = `${sessionId}-live-${sequence}`;
      const payload = JSON.stringify({ protocolVersion: 2, itemId: id, role: "assistant", status: "completed", text: `Streaming background line ${sequence}.`, providerMeta: { adapter: "claude" }, data: {} });
      const values = { id, session_id: sessionId, parent_entry_id: parent, sequence, semantic_schema_version: 1, kind: "assistant.message", payload, provider_event_id: null, context_visibility: "eligible", token_estimate: 12, created_at: new Date().toISOString() };
      insert.run(...columns.map(column => values[column] ?? null));
      head.run(id, new Date().toISOString(), sessionId);
      parent = id;
    } catch (error) {
      console.error(`writer: ${error.message}`);
    }
  }, 1000 / perSecond);
  return () => { clearInterval(timer); db.close(); };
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
  const failures = [];
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    cdp.on("Network.webSocketFrameReceived", params => { wsBytes += params.response?.payloadData?.length ?? 0; });
    cdp.on("Network.webSocketFrameSent", params => { wsBytes += params.response?.payloadData?.length ?? 0; });
    cdp.on("Runtime.exceptionThrown", params => failures.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text));

    const token = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
    const link = `${APP_ORIGIN}/#bridge-daemon=${encodeURIComponent(`ws://127.0.0.1:${DAEMON_PORT}`)}&bridge-token=${encodeURIComponent(token)}`;
    await cdp.send("Page.navigate", { url: link });

    // Wait for the sidebar to list the fixture chats, clearing first-run
    // screens on the way.
    const started = Date.now();
    let rows = [];
    while (Date.now() - started < 60_000) {
      await cdp.evaluate(PAGE_SCRIPT);
      rows = await cdp.evaluate("window.__bench.rows()");
      if (rows.length >= Object.keys(fixture.sessions).length - 1) break;
      await cdp.evaluate(`(() => {
        const labels = ['Use recommended defaults', 'Skip', 'Not now', 'Continue', 'Get started', 'Close'];
        const button = [...document.querySelectorAll('button')].find(item => labels.includes((item.textContent || '').trim()));
        if (button) button.click();
        return !!button;
      })()`);
      await new Promise(done => setTimeout(done, 500));
    }
    if (!rows.length) throw new Error("the sidebar never listed the fixture chats");
    console.log(`${label}: sidebar lists ${rows.length} bench chats`);

    const markerFor = name => `[[bench:${name}:last]]`;
    const open = async (name) => {
      // A row folded under "Show N more" (the sidebar reorders as chats get
      // activity) is unfolded first, outside the timed window.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await cdp.evaluate(`!!window.__bench.row(${JSON.stringify(name)})`)) break;
        await cdp.evaluate("window.__bench.more()");
        await new Promise(done => setTimeout(done, 300));
      }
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
