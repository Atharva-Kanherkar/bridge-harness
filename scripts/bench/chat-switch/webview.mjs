#!/usr/bin/env node
// The long-chat transcript in real browser engines: Chromium, and WebKit (the
// engine of the macOS app's webview), against a real daemon on the bench
// fixture. Checks what a reader relies on while most of a long chat is not in
// the page:
//
//   bounded     rows in the page stay a small number as the chat holds more
//   smooth      a smooth scroll to the top is not cut short on the way
//   resize      resizing the window keeps the reader's row where it was
//   expand      opening and closing an activity group keeps its toggle still
//   jump        a search hit far from the reader is brought on screen
//   focus       a focused control keeps focus after scrolling far away
//   tab         Tab from the last control drawn moves into the next row drawn
//   retain      a scroll straight into rows not drawn yet keeps its row as history is trimmed
//   selection   selected text stays selected after scrolling far away
//   pinned      a reader at the bottom stays there while replies stream in
//   complete    a short chat past one history page loads its start unasked, and no
//               loading placeholder is left above its first message
//
//   node scripts/bench/chat-switch/webview.mjs --bridged <bridged> --dist <vite dist>
//       --fixture <dir from seed.mjs> --out <results.json> [--artifacts <dir>]
//       [--browsers chromium,webkit] [--rows 600] [--connect ws://127.0.0.1:3123/]
//   node scripts/bench/chat-switch/webview.mjs --report <results.json>
//
// Exits non-zero when a check fails.

import { cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PAGE_SCRIPT, serve, startWriter } from "./page.mjs";
import { startDaemon, stopDaemon } from "./rpc.mjs";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};

const sleep = ms => new Promise(done => setTimeout(done, ms));

/** Rows the page may hold at once, whatever the chat holds. */
const BOUND = 200;

// ---------------------------------------------------------------------------
// Report: the results as a Markdown summary.

function report(path) {
  const runs = JSON.parse(readFileSync(path, "utf8"));
  const lines = ["## Long transcript in real browsers", ""];
  for (const run of runs) {
    lines.push(`### ${run.browser} ${run.version ?? ""}`.trim(), "");
    if (run.error) lines.push(`Run failed: \`${run.error}\``, "");
    const scroll = run.metrics?.scroll;
    if (scroll) {
      lines.push("| Rows held | Rows in page at rest | Most rows in page while scrolling | DOM nodes at rest | Frame p50 | Frame p95 | Frame max | Long frames | Blank frames |");
      lines.push("|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
      lines.push(`| ${scroll.held} | ${scroll.mountedAtRest} | ${scroll.mountedMax} | ${scroll.nodesAtRest} | ${scroll.frameP50} ms | ${scroll.frameP95} ms | ${scroll.frameMax} ms | ${scroll.longFrames} of ${scroll.frames} | ${scroll.blankFrames} |`, "");
    }
    lines.push("| Check | Result | Detail |", "|---|---|---|");
    for (const check of run.checks ?? []) {
      const { name, pass, ...detail } = check;
      lines.push(`| ${name} | ${pass ? "pass" : "**fail**"} | ${Object.entries(detail).map(([key, value]) => `${key} ${JSON.stringify(value)}`).join(", ")} |`);
    }
    if (run.errors?.length) lines.push("", `Page errors: ${run.errors.length}`, "", ...run.errors.slice(0, 5).map(error => `- \`${String(error).slice(0, 300)}\``));
    lines.push("");
  }
  return lines.join("\n");
}

if (flag("--report")) {
  console.log(report(resolve(flag("--report"))));
  process.exit(0);
}

const bridged = resolve(flag("--bridged"));
const dist = resolve(flag("--dist"));
const fixtureDir = resolve(flag("--fixture"));
const outPath = resolve(flag("--out", "webview.json"));
const artifacts = resolve(flag("--artifacts", join(tmpdir(), "chat-webview")));
const browsers = String(flag("--browsers", "chromium,webkit")).split(",").filter(Boolean);
const ROWS = Number(flag("--rows", 600));
// A Playwright browser server to drive instead of launching browsers here: the
// runner's OS can be newer than the Playwright release supports, so CI runs
// the engines in Playwright's own container and connects to them.
const CONNECT = flag("--connect");
const fixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8"));

const APP_PORT = 5600 + Math.floor(Math.random() * 200);
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;

// ---------------------------------------------------------------------------
// In-page reads, on top of the bench instrumentation.

/** Where row `key` sits below the top of the transcript, in pixels. */
function rowTop(key) {
  const el = window.__bench.scroller();
  const row = [...document.querySelectorAll("[data-row-key]")].find(item => item.dataset.rowKey === key);
  return row && el ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
}

/** Park `fraction` of the way down and nudge by a pixel the way a reader
 *  scrolls, so the transcript records the row on top. */
async function park(fraction) {
  const bench = window.__bench;
  const el = bench.scroller();
  bench.to(el, Math.round((el.scrollHeight - el.clientHeight) * fraction));
  await bench.frames(2);
  await new Promise(done => setTimeout(done, 400));
  bench.to(el, el.scrollTop + 1);
  await new Promise(done => setTimeout(done, 600));
  const row = bench.firstVisible(el);
  return row ? { key: row.dataset.rowKey, scrollHeight: el.scrollHeight } : null;
}

/** Scroll to the bottom and settle there. Returns how far from the bottom the
 *  reader ended, with a trace of the scroll offset every frame on the way. */
async function toBottom() {
  const el = window.__bench.scroller();
  const gap = () => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight);
  const trace = [];
  const t0 = performance.now();
  let watching = true;
  const tick = () => {
    const spacers = [...(el.firstElementChild?.querySelectorAll(":scope > [data-transcript-spacer]") ?? [])].map(item => Math.round(item.getBoundingClientRect().height));
    const rows = el.firstElementChild?.querySelectorAll(":scope > [data-row-key]") ?? [];
    trace.push([Math.round(performance.now() - t0), Math.round(el.scrollTop), gap(), Math.round(el.scrollHeight), spacers.join("/"), rows[0]?.dataset.rowKey?.slice(-14) ?? "", rows.length]);
    if (watching) requestAnimationFrame(tick);
  };
  // Every script write to the scroller on the way, with where it came from:
  // a move back that no script made is the engine's own.
  const writes = [];
  const at = () => Math.round(performance.now() - t0);
  const from = () => (new Error().stack || "").split("\n").slice(2, 6).map(line => line.trim().slice(-90)).join(" < ");
  const proto = Element.prototype;
  const scrollTo = proto.scrollTo;
  const intoView = proto.scrollIntoView;
  const top = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  proto.scrollTo = function (...args) {
    if (this === el) writes.push([at(), "scrollTo", Math.round(args[0]?.top ?? args[1] ?? -1), from()]);
    return scrollTo.apply(this, args);
  };
  proto.scrollIntoView = function (...args) {
    writes.push([at(), "scrollIntoView", this.closest?.("[data-row-key]")?.dataset.rowKey ?? this.tagName, from()]);
    return intoView.apply(this, args);
  };
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get() { return top.get.call(this); },
    set(value) { writes.push([at(), "scrollTop", Math.round(value), from()]); top.set.call(this, value); },
  });
  const events = [];
  const onEvent = event => events.push([at(), event.type, Math.round(el.scrollTop)]);
  el.addEventListener("scroll", onEvent);
  const active = document.activeElement;
  try {
    window.__bench.to(el, el.scrollHeight);
    requestAnimationFrame(tick);
    await new Promise(done => setTimeout(done, 800));
    window.__bench.to(el, el.scrollHeight);
    await new Promise(done => setTimeout(done, 400));
  } finally {
    watching = false;
    proto.scrollTo = scrollTo;
    proto.scrollIntoView = intoView;
    delete el.scrollTop;
    el.removeEventListener("scroll", onEvent);
  }
  writes.push(["active", active?.tagName, active?.getAttribute?.("aria-label") ?? "", el.contains(active)]);
  writes.push(["events", JSON.stringify(events.slice(0, 20))]);
  // Every point where the offset changed, so the trace stays short.
  const moves = trace.filter((point, index) => index === 0 || point.slice(1).join() !== trace[index - 1].slice(1).join()).slice(0, 40);
  return { gapPx: gap(), moves, writes: writes.slice(-18) };
}

/** The row holding `marker`, and whether it is on screen. */
function markerRow(marker) {
  const el = window.__bench.scroller();
  const row = [...el.querySelectorAll("[data-row-key]")].find(item => (item.textContent || "").includes(marker) && !item.querySelector("[data-row-key]"));
  if (!row) return { mounted: false, onScreen: false };
  const box = el.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  return { mounted: true, onScreen: rect.top < box.top + box.height * 0.75 && rect.bottom > box.top + box.height * 0.25, top: Math.round(rect.top - box.top) };
}

// ---------------------------------------------------------------------------

async function checkBrowser(kind, playwright) {
  const result = { browser: kind, checks: [], metrics: {}, errors: [] };
  const check = (name, pass, detail = {}) => {
    result.checks.push({ name, pass: !!pass, ...detail });
    console.log(`${kind}: ${pass ? "pass" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
  };
  const work = mkdtempSync(join(tmpdir(), "csw-"));
  const root = join(work, "root");
  const dataDir = join(root, "d");
  mkdirSync(root, { recursive: true });
  cpSync(join(fixtureDir, "data"), dataDir, { recursive: true });
  cpSync(join(fixtureDir, "bin"), join(root, "bin"), { recursive: true, verbatimSymlinks: true });
  for (const stale of ["bridged.sock", "daemon.token", "daemon.lock", "bridged.pid"]) rmSync(join(dataDir, stale), { force: true });
  const daemonPort = 4600 + Math.floor(Math.random() * 200);
  const log = openSync(join(artifacts, `${kind}-bridged.log`), "w");
  const daemon = await startDaemon({ bridged, root, dataDir, listen: `127.0.0.1:${daemonPort}`, allowedOrigin: APP_ORIGIN, log, handshake: false });
  const browser = CONNECT ? await playwright[kind].connect(CONNECT, { timeout: 120_000 }) : await playwright[kind].launch();
  result.version = browser.version();
  let stopWriter = null;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    await context.addInitScript({ content: PAGE_SCRIPT });
    const page = await context.newPage();
    page.on("pageerror", error => result.errors.push(String(error?.stack ?? error)));
    const shot = async (name) => {
      for (const scheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: scheme });
        await sleep(400);
        await page.screenshot({ path: join(artifacts, `${kind}-${name}-${scheme}.png`) });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    // One check: a failure is recorded with a screenshot, and the next check
    // still runs.
    const step = async (name, run) => {
      try {
        await run();
      } catch (error) {
        check(name, false, { error: String(error?.message ?? error).split("\n")[0].slice(0, 300) });
        await page.screenshot({ path: join(artifacts, `${kind}-${name}-failure.png`) }).catch(() => undefined);
      }
    };

    const token = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
    await page.goto(`${APP_ORIGIN}/#bridge-daemon=${encodeURIComponent(`ws://127.0.0.1:${daemonPort}`)}&bridge-token=${encodeURIComponent(token)}`);
    const started = Date.now();
    let rows = [];
    while (Date.now() - started < 60_000) {
      rows = await page.evaluate(() => window.__bench?.rows() ?? []);
      if (await page.evaluate(total => window.__bench?.listed(total), Object.keys(fixture.sessions).length - 1)) break;
      await page.evaluate(() => {
        const labels = ["Use recommended defaults", "Skip", "Not now", "Continue", "Get started", "Close"];
        const button = [...document.querySelectorAll("button")].find(item => labels.includes((item.textContent || "").trim()));
        if (button) button.click();
      });
      await sleep(500);
    }
    if (!rows.length) throw new Error("the sidebar never listed the fixture chats");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await page.evaluate(() => !!window.__bench.row("long"))) break;
      await page.evaluate(() => window.__bench.more());
      await sleep(300);
    }
    await page.evaluate(() => window.__bench.click("long"));
    await page.waitForFunction(() => document.body.textContent.includes("[[bench:long:last]]"), undefined, { timeout: 30_000 });
    await sleep(1000);

    // bounded: load older pages until the chat holds ROWS rows, then sweep
    // down through it fast.
    const loaded = await page.evaluate(target => window.__bench.loadUntil(target), ROWS);
    if (loaded?.error) throw new Error(loaded.error);
    const sweep = await page.evaluate(([count, step]) => window.__bench.sweep(count, step), [120, 90]);
    result.metrics.scroll = { ...loaded, ...sweep };
    check("bounded", loaded.held >= ROWS * 0.8 && loaded.mountedAtRest <= BOUND && sweep.mountedMax <= BOUND,
      { held: loaded.held, inPageAtRest: loaded.mountedAtRest, mostInPage: sweep.mountedMax, bound: BOUND });

    // smooth: a smooth scroll to the top from halfway down (the Home key, a
    // scroll the app animates) reaches the top, or at least the screens near
    // it where older history is fetched; a page landing there can stop it.
    await step("smooth", async () => {
      await page.evaluate(park, 0.5);
      const smooth = await page.evaluate(async () => {
        const el = window.__bench.scroller();
        const from = el.scrollTop;
        let lowest = from;
        let last = -1;
        let still = 0;
        el.scrollTo({ top: 0, behavior: "smooth" });
        const until = performance.now() + 5000;
        while (performance.now() < until && still < 20) {
          await new Promise(done => requestAnimationFrame(done));
          lowest = Math.min(lowest, el.scrollTop);
          still = Math.abs(el.scrollTop - last) < 0.5 ? still + 1 : 0;
          last = el.scrollTop;
        }
        return { fromPx: Math.round(from), lowestPx: Math.round(lowest), screen: el.clientHeight };
      });
      check("smooth", smooth.fromPx > smooth.screen * 6 && smooth.lowestPx <= smooth.screen * 3,
        { fromPx: smooth.fromPx, lowestPx: smooth.lowestPx, reachedTop: smooth.lowestPx <= 1 });
      await sleep(1500);
    });

    // resize: narrower, then back, with the reader halfway down.
    await step("resize", async () => {
      const parked = await page.evaluate(park, 0.5);
      const before = await page.evaluate(rowTop, parked.key);
      // Every frame for a second: the row's top, the offset, the spacers.
      await page.evaluate(key => {
        const el = window.__bench.scroller();
        const t0 = performance.now();
        const trace = window.__resizeTrace = [];
        let last = "";
        const tick = () => {
          const row = [...el.querySelectorAll("[data-row-key]")].find(item => item.dataset.rowKey === key);
          const spacers = [...(el.firstElementChild?.querySelectorAll(":scope > [data-transcript-spacer]") ?? [])].map(item => Math.round(item.getBoundingClientRect().height)).join("/");
          const point = [row ? Math.round(row.getBoundingClientRect().top - el.getBoundingClientRect().top) : null, Math.round(el.scrollTop), spacers, el.clientWidth];
          const text = JSON.stringify(point);
          if (text !== last && trace.length < 30) trace.push([Math.round(performance.now() - t0), ...point]);
          last = text;
          if (performance.now() - t0 < 1200) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, parked.key);
      await page.setViewportSize({ width: 900, height: 900 });
      await sleep(1000);
      const narrowTrace = await page.evaluate(() => window.__resizeTrace);
      const narrow = await page.evaluate(rowTop, parked.key);
      const narrowHeight = await page.evaluate(() => window.__bench.scroller().scrollHeight);
      await page.setViewportSize({ width: 1440, height: 900 });
      await sleep(1000);
      const wide = await page.evaluate(rowTop, parked.key);
      const shift = value => value === null || before === null ? null : Math.round(Math.abs(value - before) * 10) / 10;
      check("resize", shift(narrow) !== null && shift(narrow) <= 2 && shift(wide) !== null && shift(wide) <= 2 && narrowHeight !== parked.scrollHeight,
        { row: parked.key, shiftNarrowPx: shift(narrow), shiftBackPx: shift(wide), reflowed: narrowHeight !== parked.scrollHeight, ...(shift(narrow) > 2 ? { before, narrowTrace } : {}) });
      await shot("scroll");
    });

    // expand: an activity group's toggle in the middle of the screen.
    await step("expand", async () => {
      const picked = await page.evaluate(async () => {
        const bench = window.__bench;
        const el = bench.scroller();
        const box = el.getBoundingClientRect();
        const toggles = () => [...el.querySelectorAll("[data-activity-group] > button")];
        const inBand = item => {
          const rect = item.getBoundingClientRect();
          return rect.top > box.top + box.height * 0.2 && rect.bottom < box.bottom - box.height * 0.3;
        };
        let toggle = toggles().find(inBand);
        if (!toggle) {
          // None there: the nearest one, scrolled to the middle the way a
          // reader brings it into view.
          const middle = box.top + box.height / 2;
          const distance = item => Math.abs(item.getBoundingClientRect().top - middle);
          const nearest = toggles().sort((a, b) => distance(a) - distance(b))[0];
          if (!nearest) return null;
          bench.to(el, el.scrollTop + nearest.getBoundingClientRect().top - middle);
          await bench.frames(2);
          await new Promise(done => setTimeout(done, 400));
          bench.to(el, el.scrollTop + 1);
          await new Promise(done => setTimeout(done, 500));
          toggle = toggles().find(inBand);
        }
        if (!toggle) return null;
        toggle.setAttribute("data-webview-toggle", "");
        return { expanded: toggle.getAttribute("aria-expanded") };
      });
      if (!picked) check("expand", false, { reason: "no activity group in the middle of the screen" });
      else {
        const measure = () => page.evaluate(() => {
          const toggle = document.querySelector("[data-webview-toggle]");
          if (!toggle) return null;
          return { top: toggle.getBoundingClientRect().top, height: toggle.parentElement.getBoundingClientRect().height, expanded: toggle.getAttribute("aria-expanded") };
        });
        const start = await measure();
        await page.click("[data-webview-toggle]");
        await sleep(900);
        const opened = await measure();
        await page.click("[data-webview-toggle]");
        await sleep(900);
        const closed = await measure();
        const moved = state => state ? Math.round(Math.abs(state.top - start.top) * 10) / 10 : null;
        check("expand", opened && closed && moved(opened) <= 1 && moved(closed) <= 1 && opened.height > start.height,
          { movedOpenPx: moved(opened), movedClosePx: moved(closed), heightPx: [start.height, opened?.height, closed?.height].map(Math.round) });
      }
    });

    // jump: from the bottom to a reply halfway up what the chat holds.
    await step("jump", async () => {
      const fromBottom = await page.evaluate(toBottom);
      const lastTurn = await page.evaluate(() => Number((document.body.textContent.match(/\[\[bench:long:t(\d+)\]\]\s*\[\[bench:long:last\]\]/) || [])[1]));
      const held = await page.evaluate(() => window.__bench.held());
      const turn = Math.max(0, lastTurn - Math.floor(held / 6));
      const marker = `[[bench:long:t${turn}]]`;
      const away = await page.evaluate(markerRow, marker);
      await page.click('button[aria-label="Search this chat"]');
      try {
        await page.fill('input[aria-label="Search this chat"]', `t${turn}`);
        await page.waitForSelector('[data-recall-index="0"]', { timeout: 15_000 });
      } catch (error) {
        // What the search panel said instead of a match.
        const said = await page.evaluate(() => document.querySelector('input[aria-label="Search this chat"]')?.closest("label")?.parentElement?.parentElement?.innerText ?? "no search panel");
        throw new Error(`${String(error?.message ?? error).split("\n")[0]}; panel: ${said.replace(/\s+/g, " ").slice(0, 200)}`);
      }
      await page.click('[data-recall-index="0"]');
      let landed = { mounted: false, onScreen: false };
      for (let wait = 0; wait < 40 && !landed.onScreen; wait += 1) {
        await sleep(200);
        landed = await page.evaluate(markerRow, marker);
      }
      await sleep(500);
      const afterJump = await page.evaluate(() => window.__bench.mounted());
      check("jump", !away.mounted && landed.onScreen && afterJump <= BOUND,
        { turn, startGapPx: fromBottom.gapPx, inPageBefore: away.mounted, onScreenAfter: landed.onScreen, rowTopPx: landed.top ?? null, inPageAfter: afterJump });
      await shot("jump");
    });

    if (await page.$('button[aria-label="Close search"]')) {
      await page.click('button[aria-label="Close search"]');
      await sleep(300);
    }

    // focus: a control on screen, then scroll to the bottom, far below it.
    await step("focus", async () => {
      const focused = await page.evaluate(() => {
        const el = window.__bench.scroller();
        const box = el.getBoundingClientRect();
        const onScreen = item => {
          const rect = item.getBoundingClientRect();
          return rect.height > 0 && rect.top > box.top && rect.bottom < box.bottom;
        };
        const button = [...el.querySelectorAll("[data-activity-group] > button")].find(onScreen) ?? [...el.querySelectorAll("[data-row-key] button")].find(onScreen);
        if (!button) return null;
        button.focus();
        window.__focused = button;
        return { row: button.closest("[data-row-key]")?.dataset.rowKey, focused: document.activeElement === button };
      });
      if (!focused?.focused) check("focus", false, { reason: focused ? "the control did not take focus" : "no control on screen" });
      else {
        const away = await page.evaluate(toBottom);
        await sleep(600);
        const kept = await page.evaluate(() => ({ connected: window.__focused.isConnected, active: document.activeElement === window.__focused }));
        check("focus", kept.connected && kept.active && away.gapPx <= 2, { row: focused.row, ...kept, scrolledAwayGapPx: away.gapPx, ...(away.gapPx > 2 ? { moves: away.moves, writes: away.writes } : {}) });
        await page.evaluate(() => window.__focused?.blur());
      }
    });

    // tab: focus the last control in the last row drawn above a spacer, then
    // press Tab. Focus moves to a control in the transcript, never past it.
    await step("tab", async () => {
      await page.evaluate(park, 0.3);
      const start = await page.evaluate(() => {
        const el = window.__bench.scroller();
        const spacer = [...el.querySelectorAll("[data-transcript-spacer]")].find(item => item.getBoundingClientRect().top > el.getBoundingClientRect().top);
        if (!spacer) return null;
        const rows = [...el.querySelectorAll("[data-row-key]")].filter(row => !row.parentElement.closest("[data-row-key]") && (row.compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING));
        for (const row of rows.reverse()) {
          const controls = [...row.querySelectorAll("button, a[href], [tabindex]:not([tabindex='-1'])")].filter(item => item.getBoundingClientRect().height > 0);
          const control = controls.at(-1);
          if (!control) continue;
          control.focus();
          return { row: row.dataset.rowKey, focused: document.activeElement === control };
        }
        return null;
      });
      if (!start?.focused) { check("tab", false, { reason: start ? "the control did not take focus" : "no control above a spacer" }); return; }
      await sleep(300);
      await page.keyboard.press("Tab");
      await sleep(300);
      const landed = await page.evaluate(() => {
        const active = document.activeElement;
        const el = window.__bench.scroller();
        return { inTranscript: el.contains(active), row: active?.closest?.("[data-row-key]")?.dataset.rowKey ?? null, label: active?.getAttribute?.("aria-label") ?? active?.tagName };
      });
      check("tab", landed.inTranscript && !!landed.row, { from: start.row, to: landed.row, label: landed.label });
      await page.evaluate(() => document.activeElement?.blur?.());
    });

    // retain: one instant scroll into rows not drawn yet, no further scroll,
    // then replies stream in and the oldest held entries are trimmed. The row
    // the scroll landed on stays where it is: what mounted there is what the
    // reader reads, so it is what history retention keeps.
    await step("retain", async () => {
      const read = await page.evaluate(async () => {
        const bench = window.__bench;
        const el = bench.scroller();
        bench.to(el, Math.round((el.scrollHeight - el.clientHeight) * 0.2));
        await new Promise(done => setTimeout(done, 1200));
        const row = bench.firstVisible(el);
        return row ? { key: row.dataset.rowKey, top: row.getBoundingClientRect().top - el.getBoundingClientRect().top } : null;
      });
      if (!read) { check("retain", false, { reason: "no row on screen" }); return; }
      // Every change of the row on top, the offset and the rows held.
      await page.evaluate(() => {
        const bench = window.__bench;
        const el = bench.scroller();
        const t0 = performance.now();
        const trace = window.__retainTrace = [];
        let last = "";
        window.__retainTimer = setInterval(() => {
          const row = bench.firstVisible(el);
          const point = [row?.dataset.rowKey ?? null, Math.round(el.scrollTop), bench.held(), bench.mounted()];
          const text = JSON.stringify(point);
          if (text !== last && trace.length < 40) trace.push([Math.round(performance.now() - t0), ...point]);
          last = text;
        }, 50);
      });
      stopWriter = startWriter(dataDir, fixture.sessions.long);
      await sleep(5000);
      stopWriter();
      stopWriter = null;
      await sleep(1500);
      const trace = await page.evaluate(() => { clearInterval(window.__retainTimer); return window.__retainTrace; });
      const after = await page.evaluate(key => {
        const el = window.__bench.scroller();
        const row = [...el.querySelectorAll("[data-row-key]")].find(item => item.dataset.rowKey === key);
        const first = window.__bench.firstVisible(el);
        return { mounted: !!row, top: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null, onScreenNow: first?.dataset.rowKey ?? null, streamed: (el.textContent || "").includes("Streaming background line") };
      }, read.key);
      const shift = after.top === null ? null : Math.round(Math.abs(after.top - read.top));
      check("retain", after.mounted && shift !== null && shift <= 4, { row: read.key, shiftPx: shift, onScreenNow: after.onScreenNow, streamed: after.streamed, ...(shift === null || shift > 4 ? { trace } : {}) });
    });

    // selection: text in a row at the bottom, then scroll far up.
    await step("selection", async () => {
      // Start below where it ends: moving up never trims history, so only the
      // window can take the selected row away.
      await page.evaluate(park, 0.7);
      const selected = await page.evaluate(() => {
        const el = window.__bench.scroller();
        const box = el.getBoundingClientRect();
        for (const row of el.querySelectorAll("[data-row-key]")) {
          const rect = row.getBoundingClientRect();
          if (rect.bottom < box.top || rect.top > box.bottom || !(row.dataset.rowKey || "").startsWith("row:")) continue;
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (node.data.trim().length < 24) continue;
            const range = document.createRange();
            range.setStart(node, 0);
            range.setEnd(node, 24);
            const at = range.getBoundingClientRect();
            if (!at.height || at.top < box.top || at.bottom > box.bottom) continue;
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            window.__selected = node;
            return { row: row.dataset.rowKey, text: selection.toString() };
          }
        }
        return null;
      });
      if (!selected) check("selection", false, { reason: "no text on screen to select" });
      else {
        await page.evaluate(park, 0.3);
        await sleep(600);
        const kept = await page.evaluate(() => ({ connected: window.__selected.isConnected, text: window.getSelection().toString() }));
        check("selection", kept.connected && kept.text === selected.text, { row: selected.row, connected: kept.connected, same: kept.text === selected.text });
        await page.evaluate(() => window.getSelection().removeAllRanges());
      }
    });

    // pinned: at the bottom while a writer appends replies to this chat.
    await step("pinned", async () => {
      // Diagnosis: the same move with the scroller's CSS smooth scrolling off.
      // If this one holds where the other does not, the engine animated a
      // scroll the page asked to be instant.
      const probe = await page.evaluate(async () => {
        const el = window.__bench.scroller();
        const before = el.scrollTop;
        el.scrollTo({ top: 0, behavior: "instant" });
        const now = el.scrollTop;
        await new Promise(done => setTimeout(done, 300));
        return { before: Math.round(before), afterInstant: Math.round(now), after300: Math.round(el.scrollTop), behavior: getComputedStyle(el).scrollBehavior };
      });
      await sleep(800);
      const plain = await page.evaluate(`(async () => {
        const el = window.__bench.scroller();
        el.style.scrollBehavior = "auto";
        try { return await (${toBottom.toString()})(); } finally { el.style.scrollBehavior = ""; }
      })()`).catch(error => ({ error: String(error).slice(0, 200) }));
      console.log(`${kind}: probe ${JSON.stringify({ probe, plainGapPx: plain.gapPx, plainMoves: plain.moves, plainError: plain.error })}`);
      await page.evaluate(() => { const el = window.__bench.scroller(); el.scrollTo({ top: el.scrollHeight * 0.3, behavior: "instant" }); });
      await sleep(800);
      const start = await page.evaluate(toBottom);
      stopWriter = startWriter(dataDir, fixture.sessions.long);
      const during = await page.evaluate(ms => new Promise(done => {
        const el = window.__bench.scroller();
        const t0 = performance.now();
        let maxGap = 0;
        let mostInPage = 0;
        // After each frame's layout and resize observers: what was painted.
        const tick = () => requestAnimationFrame(() => setTimeout(() => {
          maxGap = Math.max(maxGap, el.scrollHeight - el.scrollTop - el.clientHeight);
          mostInPage = Math.max(mostInPage, window.__bench.mounted());
          if (performance.now() - t0 < ms) tick();
          else done({ maxGapPx: Math.round(maxGap), mostInPage });
        }, 0));
        tick();
      }), 6000);
      stopWriter();
      stopWriter = null;
      await sleep(1500);
      const end = await page.evaluate(() => {
        const el = window.__bench.scroller();
        const rows = el.querySelectorAll("[data-row-key]");
        const last = rows[rows.length - 1];
        const box = el.getBoundingClientRect();
        return {
          gapPx: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
          newestStreamed: !!last && (last.textContent || "").includes("Streaming background line"),
          newestOnScreen: !!last && last.getBoundingClientRect().bottom <= box.bottom + 2,
        };
      });
      check("pinned", start.gapPx <= 2 && end.gapPx <= 2 && end.newestStreamed && end.newestOnScreen && during.mostInPage <= BOUND,
        { startGapPx: start.gapPx, ...end, ...during, ...(start.gapPx > 2 ? { moves: start.moves, writes: start.writes } : {}) });
    });

    await step("complete", async () => {
      for (let folds = 0; folds < 5 && !await page.evaluate(() => !!window.__bench.row("heavy")); folds += 1) {
        await page.evaluate(() => window.__bench.more());
        await sleep(300);
      }
      const opened = await page.evaluate(async () => {
        const placeholder = () => !!document.querySelector('[aria-label="Loading earlier messages"]');
        const shows = marker => document.body.textContent.includes(marker);
        const t0 = performance.now();
        const seen = { firstMessageMs: null, newestMs: null, placeholderFrames: 0 };
        if (!window.__bench.click("heavy")) return { error: "no sidebar row for heavy" };
        while (performance.now() - t0 < 5000) {
          await new Promise(done => requestAnimationFrame(done));
          const at = Math.round(performance.now() - t0);
          if (seen.newestMs === null && shows("[[bench:heavy:last]]")) seen.newestMs = at;
          if (seen.firstMessageMs === null && shows("[[bench:heavy:u1]]")) seen.firstMessageMs = at;
          if (placeholder()) seen.placeholderFrames += 1;
        }
        const el = window.__bench.scroller();
        return { ...seen, placeholderLeft: placeholder(), scrollablePx: el ? Math.round(el.scrollHeight - el.clientHeight) : null };
      });
      await shot("complete");
      check("complete", !opened.error && opened.firstMessageMs !== null && opened.newestMs !== null && !opened.placeholderLeft, opened);
    });
  } catch (error) {
    result.error = String(error?.stack ?? error).slice(0, 2000);
    console.error(`${kind}: ${result.error}`);
  } finally {
    stopWriter?.();
    await browser.close().catch(() => undefined);
    await stopDaemon(daemon);
    rmSync(work, { recursive: true, force: true });
  }
  return result;
}

async function main() {
  rmSync(artifacts, { recursive: true, force: true });
  mkdirSync(artifacts, { recursive: true });
  const playwright = await import("playwright");
  const server = await serve(dist, APP_PORT);
  const results = [];
  try {
    for (const kind of browsers) results.push(await checkBrowser(kind, playwright));
  } finally {
    server.close();
    writeFileSync(outPath, JSON.stringify(results, null, 2));
  }
  const failed = results.some(run => run.error || run.checks.some(item => !item.pass));
  process.exit(failed ? 1 : 0);
}

setTimeout(() => { console.error("webview checks timed out"); process.exit(2); }, 25 * 60_000).unref();
main().catch(error => { console.error(error); process.exit(1); });
