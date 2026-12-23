#!/usr/bin/env node
// Whether the text a reader is on stays still, in real browser engines
// against a real daemon on the bench fixture. Every check reads the page as
// each frame paints it, so a jump that lasts one frame is seen.
//
//   nudge           a small scroll up while replies stream is not undone; following
//                   resumes at the bottom, and only rows that arrive rise in
//   resize-bottom   the newest message stays on screen as the window changes size
//   composer        and as the message box grows
//   open-following  a group opened while replies stream stays where it was clicked
//   open-reading    and so does one opened further up
//   media           images, diagrams and visuals do not move the row being read, and
//                   take no new height the second time they are seen
//   page            an earlier page lands without moving the row being read
//   return          a chat reopens on the same row at the same offset
//   entrance        restored rows are never faint or shifted
//   reduced         with reduced motion nothing fades, slides or grows
//
//   node scripts/bench/chat-switch/steady.mjs --bridged <bridged> --dist <vite dist>
//       --fixture <dir from seed.mjs> --out <results.json> [--artifacts <dir>]
//       [--browsers chromium,webkit] [--connect ws://127.0.0.1:3123/]
//       [--label head] [--record <dir>]
//   node scripts/bench/chat-switch/steady.mjs --report <base.json> <head.json>
//
// `--record` also films a few of these as a person would do them.
// Exits non-zero when a check fails.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openApp } from "./open-app.mjs";
import { serve, startWriter } from "./page.mjs";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const round = value => value === null || value === undefined ? null : Math.round(value * 10) / 10;

/** How far the row being read may move, in pixels. */
const STILL = 2;

// Report: each check on both sides.

function report(paths) {
  const sides = paths.map(path => JSON.parse(readFileSync(path, "utf8")));
  const lines = ["## Does the text stay still", ""];
  for (const run of sides.at(-1)) {
    const others = sides.map(side => side.find(item => item.browser === run.browser));
    lines.push(`### ${run.browser} ${run.version ?? ""}`.trim(), "", `| Check | ${others.map(side => side?.label ?? "missing").join(" | ")} |`, `|---|${others.map(() => "---").join("|")}|`);
    const names = [...new Set(others.flatMap(side => side?.checks.map(check => check.name) ?? []))];
    for (const name of names) {
      const cells = others.map(side => {
        const check = side?.checks.find(item => item.name === name);
        if (!check) return "not run";
        const { name: _name, pass, trace: _trace, ...detail } = check;
        return `${pass ? "pass" : "**fail**"}: ${Object.entries(detail).map(([key, value]) => `${key} ${JSON.stringify(value)}`).join(", ").replaceAll("|", "\\|")}`;
      });
      lines.push(`| ${name} | ${cells.join(" | ")} |`);
    }
    for (const side of others) {
      if (side?.error) lines.push("", `${side.label} failed: \`${side.error}\``);
      if (side?.errors?.length) lines.push("", `${side.label} page errors: ${side.errors.length}`, "", ...side.errors.slice(0, 3).map(error => `- \`${String(error).slice(0, 300)}\``));
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (flag("--report")) {
  console.log(report(argv.slice(argv.indexOf("--report") + 1).map(path => resolve(path))));
  process.exit(0);
}

const bridged = resolve(flag("--bridged"));
const dist = resolve(flag("--dist"));
const fixtureDir = resolve(flag("--fixture"));
const outPath = resolve(flag("--out", "steady.json"));
const artifacts = resolve(flag("--artifacts", join(tmpdir(), "chat-steady")));
const browsers = String(flag("--browsers", "chromium,webkit")).split(",").filter(Boolean);
const label = flag("--label", "head");
const connect = flag("--connect");
const recordDir = flag("--record") ? resolve(flag("--record")) : null;
const fixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8"));
const APP_PORT = 5800 + Math.floor(Math.random() * 200);
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;

// In the page: what each frame painted.

const STEADY_SCRIPT = `
window.__steady = {
  /** Calls \`read\` as each frame is about to paint, after the page's own
   *  resize observers have moved what they move: a probe that changes size every
   *  frame, observed deeper in the document than anything in the app, wakes a
   *  second one, whose callback is the last thing before the paint. */
  watch(read) {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;contain:strict;pointer-events:none';
    let inner = probe;
    for (let depth = 0; depth < 60; depth += 1) { const next = document.createElement('div'); inner.append(next); inner = next; }
    const last = document.createElement('div');
    inner.append(last);
    document.documentElement.append(probe);
    const out = [];
    const t0 = performance.now();
    let on = true;
    let wide = false;
    const first = new ResizeObserver(() => { last.style.width = wide ? '20px' : '10px'; });
    const second = new ResizeObserver(() => { if (on) { const value = read(); if (value !== undefined) out.push([Math.round(performance.now() - t0), value]); } });
    first.observe(inner);
    second.observe(last);
    const tick = () => {
      if (!on) return;
      wide = !wide;
      inner.style.width = wide ? '20px' : '10px';
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return () => { on = false; first.disconnect(); second.disconnect(); probe.remove(); return out; };
  },
  rowTop(key) {
    const el = window.__bench.scroller();
    const row = el && [...el.querySelectorAll('[data-row-key]')].find(item => item.dataset.rowKey === key);
    return row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
  },
  gap() {
    const el = window.__bench.scroller();
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : null;
  },
  /** Rows on screen: key, top, height, and whether it is faint or shifted. */
  onScreen() {
    const el = window.__bench.scroller();
    if (!el) return [];
    const box = el.getBoundingClientRect();
    const out = [];
    for (const row of el.querySelectorAll('[data-row-key]')) {
      const rect = row.getBoundingClientRect();
      if (!rect.height || rect.bottom <= box.top || rect.top >= box.bottom) continue;
      const style = getComputedStyle(row);
      const faint = Number(style.opacity) < 0.99;
      const moved = style.transform !== 'none' && !/^matrix\\(1, 0, 0, 1, 0, 0\\)$/.test(style.transform);
      out.push({ key: row.dataset.rowKey, entry: row.dataset.entryId || row.dataset.anchorEntry || '', top: rect.top - box.top, height: rect.height, rising: faint || moved, image: !!row.querySelector('img[src^="data:image"]') });
    }
    return out;
  },
  /** The first row on screen and where it sits. */
  reading() {
    const el = window.__bench.scroller();
    const row = el && window.__bench.firstVisible(el);
    return row ? { key: row.dataset.rowKey, top: row.getBoundingClientRect().top - el.getBoundingClientRect().top } : null;
  },
  /** Start a named watch; \`stop(name)\` returns what it saw. */
  runs: {},
  start(name, read) { this.runs[name] = this.watch(read); },
  stop(name) { const stop = this.runs[name]; delete this.runs[name]; return stop ? stop() : []; },
  startTop(name, key) { this.start(name, () => this.rowTop(key)); },
  startGap(name) { this.start(name, () => this.gap()); },
  startRows(name) { this.start(name, () => this.onScreen()); },
  /** Park \`fraction\` of the way down and nudge by a pixel, as a reader does. */
  async park(fraction) {
    const bench = window.__bench;
    const el = bench.scroller();
    bench.to(el, Math.round((el.scrollHeight - el.clientHeight) * fraction));
    await bench.frames(2);
    await new Promise(done => setTimeout(done, 400));
    bench.to(el, el.scrollTop + 1);
    await new Promise(done => setTimeout(done, 700));
    return this.reading();
  },
  async bottom() {
    const el = window.__bench.scroller();
    for (let turn = 0; turn < 6 && this.gap() > 1; turn += 1) { window.__bench.to(el, el.scrollHeight); await new Promise(done => setTimeout(done, 250)); }
    return this.gap();
  },
  /** Mark the last (or the middlest) closed group on screen, for a click. */
  pickToggle(where) {
    const el = window.__bench.scroller();
    const box = el.getBoundingClientRect();
    document.querySelector('[data-steady-toggle]')?.removeAttribute('data-steady-toggle');
    const middle = box.top + box.height / 2;
    const found = [...el.querySelectorAll('[data-activity-group] > button')].filter(item => {
      const rect = item.getBoundingClientRect();
      return rect.top > box.top + 40 && rect.bottom < box.bottom - 120;
    });
    const toggle = where === 'last' ? found.at(-1) : found.sort((a, b) => Math.abs(a.getBoundingClientRect().top - middle) - Math.abs(b.getBoundingClientRect().top - middle))[0];
    toggle?.setAttribute('data-steady-toggle', '');
    return toggle ? { expanded: toggle.getAttribute('aria-expanded'), top: toggle.getBoundingClientRect().top - box.top, height: toggle.parentElement.getBoundingClientRect().height } : null;
  },
  toggle() {
    const el = window.__bench.scroller();
    const toggle = document.querySelector('[data-steady-toggle]');
    return toggle ? { top: toggle.getBoundingClientRect().top - el.getBoundingClientRect().top, height: toggle.parentElement.getBoundingClientRect().height } : null;
  },
  startToggle(name) { this.start(name, () => this.toggle()); },
};
true;
`;

/** The farthest a watched value got from where it began. */
const farthest = (samples, from) => samples.reduce((most, [, value]) => value === null ? most : Math.max(most, Math.abs(value - from)), 0);
/** Every change of a watched value, for a failed check. */
const changes = samples => samples.filter(([, value], index) => index === 0 || JSON.stringify(value) !== JSON.stringify(samples[index - 1][1])).slice(0, 24).map(([at, value]) => [at, typeof value === "number" ? round(value) : value]);

/** Open a chat and wait until some of it is on screen: its newest message, or
 *  the row it was left on. */
async function openChat(page, name, marker = `[[bench:${name}:`) {
  for (let folds = 0; folds < 6 && !await page.evaluate(chat => !!window.__bench.row(chat), name); folds += 1) {
    await page.evaluate(() => window.__bench.more());
    await sleep(300);
  }
  if (!await page.evaluate(chat => window.__bench.click(chat), name)) throw new Error(`no sidebar row for ${name}`);
  await page.waitForFunction(text => document.body.textContent.includes(text), marker, { timeout: 30_000 });
  await sleep(1800);
}

/** Click the marked toggle where it is: `page.click` would first scroll it
 *  clear of the message box. */
async function clickToggle(page) {
  const point = await page.evaluate(() => {
    const box = document.querySelector("[data-steady-toggle]").getBoundingClientRect();
    return [box.left + Math.min(60, box.width / 2), box.top + box.height / 2];
  });
  await page.mouse.click(...point);
}

async function overTranscript(page) {
  const point = await page.evaluate(() => {
    const box = window.__bench.scroller().getBoundingClientRect();
    return [box.left + box.width / 2, box.top + box.height / 2];
  });
  await page.mouse.move(...point);
}


async function checkBrowser(kind, playwright) {
  const result = { browser: kind, label, checks: [], errors: [] };
  const check = (name, pass, detail = {}) => {
    result.checks.push({ name, pass: !!pass, ...detail });
    console.log(`${label} ${kind}: ${pass ? "pass" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
  };
  const apps = [];
  const open = async (name, context) => {
    const app = await openApp({ kind, playwright, connect, bridged, fixtureDir, fixture, origin: APP_ORIGIN, logPath: join(artifacts, `${kind}-${name}-bridged.log`), context, scripts: [STEADY_SCRIPT] });
    apps.push(app);
    result.version = app.version;
    result.errors.push(...app.errors);
    app.page.on("pageerror", error => result.errors.push(`${error?.name}: ${error?.message} ${error?.stack ?? ""} (${page?.url().split("#")[0]}, after ${result.checks.at(-1)?.name ?? "opening"})`));
    return app;
  };
  let stopWriter = () => {};
  let page;
  const step = async (name, run) => {
    try {
      await run();
    } catch (error) {
      check(name, false, { error: String(error?.message ?? error).split("\n")[0].slice(0, 300) });
      await page.screenshot({ path: join(artifacts, `${kind}-${name}-failure.png`) }).catch(() => undefined);
    } finally {
      stopWriter();
      stopWriter = () => {};
    }
  };
  const rising = samples => {
    const seen = new Set();
    for (const [, rows] of samples) for (const row of rows) if (row.rising) seen.add(row.key);
    return seen;
  };

  try {
    const app = await open("main");
    page = app.page;

    await step("media", async () => {
      await openChat(page, "media");
      // Up through the chat and back up through it again, stopping at each
      // place long enough for everything on screen to arrive.
      const known = new Set();
      const pass = async () => {
        const seen = { moved: 0, again: 0, images: 0, imageRows: 0, grew: 0, rows: 0, worst: null };
        for (const fraction of [0.95, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.25]) {
          await page.evaluate(() => {
            window.__steady.startRows("rows");
            window.__steady.start("where", () => [Math.round(window.__bench.scroller().scrollTop), window.__steady.reading()?.key ?? null]);
          });
          const reading = await page.evaluate(async at => {
            const el = window.__bench.scroller();
            window.__bench.to(el, Math.round((el.scrollHeight - el.clientHeight) * at));
            await window.__bench.frames(4);
            return window.__steady.reading();
          }, fraction);
          await sleep(1400);
          const [samples, where] = await page.evaluate(() => [window.__steady.stop("rows"), window.__steady.stop("where")]);
          const heights = new Map();
          const before = seen.moved;
          let from = null;
          for (const [at, rows] of samples) {
            for (const row of rows) {
              const known = heights.get(row.key) ?? { first: row.height, last: row.height, image: row.image };
              known.last = row.height;
              heights.set(row.key, known);
              if (reading && row.key === reading.key) {
                from ??= row.top;
                const moved = Math.abs(row.top - from);
                if (moved > seen.moved) { seen.moved = moved; seen.worst = { fraction, at, key: row.key }; }
              }
            }
          }
          if (seen.moved > STILL && seen.moved > before) {
            seen.worst.tops = changes(samples.map(([at, rows]) => { const row = rows.find(item => item.key === reading.key); return [at, row ? [round(row.top), round(row.height)] : null]; }));
            seen.worst.where = changes(where);
          }
          for (const [key, row] of heights) {
            const change = Math.abs(row.last - row.first);
            if (known.has(key)) seen.again = Math.max(seen.again, change);
            known.add(key);
            seen.rows += 1;
            seen.grew = Math.max(seen.grew, change);
            if (row.image) { seen.imageRows += 1; seen.images = Math.max(seen.images, change); }
          }
        }
        return seen;
      };
      const first = await pass();
      await page.evaluate(() => window.__steady.bottom());
      await sleep(800);
      const second = await pass();
      check("media", first.moved <= STILL && second.moved <= STILL && first.imageRows > 0 && first.images <= 1 && second.again <= 1, {
        rowMovedPx: round(first.moved), rowMovedAgainPx: round(second.moved), imageRows: first.imageRows, imageGrewPx: round(first.images), grewFirstPx: round(first.grew), grewAgainPx: round(second.again),
        ...(first.moved > STILL ? { trace: first.worst } : second.moved > STILL ? { trace: second.worst } : {}),
      });
      await page.evaluate(() => window.__steady.park(0.6));
      for (const scheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: scheme });
        await sleep(600);
        await page.screenshot({ path: join(artifacts, `${kind}-media-${scheme}.png`) });
      }
      await page.emulateMedia({ colorScheme: "light" });
    });

    const back = async (name, entryPrefix, other) => {
      const before = await page.evaluate(() => window.__steady.reading());
      await openChat(page, other);
      await page.evaluate(() => window.__steady.startRows("back"));
      await page.evaluate(chat => window.__bench.click(chat), name);
      await sleep(2500);
      const samples = await page.evaluate(() => window.__steady.stop("back"));
      const frames = samples.filter(([, rows]) => rows.some(row => row.entry.startsWith(entryPrefix)));
      const tops = frames.map(([at, rows]) => [at, rows.find(row => row.key === before.key)?.top ?? null]);
      return { before, frames: frames.length, lost: tops.filter(([, top]) => top === null).length, moved: farthest(tops, before.top), rose: rising(frames).size, tops };
    };

    await step("return", async () => {
      await page.evaluate(() => window.__steady.park(0.55));
      const media = await back("media", "media-", "medium-02");
      await openChat(page, "long");
      const loaded = await page.evaluate(() => window.__bench.loadUntil(300));
      await page.evaluate(() => window.__steady.park(0.4));
      const long = await back("long", "long-", "medium-03");
      const good = side => side.frames > 5 && side.lost === 0 && side.moved <= STILL;
      check("return", good(media) && good(long), { mediaMovedPx: round(media.moved), mediaFramesElsewhere: media.lost, longMovedPx: round(long.moved), longFramesElsewhere: long.lost, held: loaded.held, ...(good(media) ? {} : { trace: changes(media.tops) }), ...(good(long) ? {} : { traceLong: changes(long.tops) }) });
      check("entrance", media.rose === 0 && long.rose === 0, { mediaRowsRising: media.rose, longRowsRising: long.rose });
    });

    await step("open-reading", async () => {
      await page.evaluate(() => window.__steady.park(0.5));
      let picked = await page.evaluate(() => window.__steady.pickToggle("middle"));
      for (let turn = 0; turn < 8 && !picked; turn += 1) {
        await page.evaluate(() => { const el = window.__bench.scroller(); window.__bench.to(el, el.scrollTop + 300); });
        await sleep(500);
        picked = await page.evaluate(() => window.__steady.pickToggle("middle"));
      }
      if (!picked) throw new Error("no group on screen");
      const moves = [];
      const heights = [];
      for (let click = 0; click < 2; click += 1) {
        await page.evaluate(() => window.__steady.startToggle("toggle"));
        await clickToggle(page);
        await sleep(900);
        const samples = await page.evaluate(() => window.__steady.stop("toggle"));
        moves.push(farthest(samples.map(([at, value]) => [at, value?.top ?? null]), picked.top));
        heights.push(samples.at(-1)?.[1]?.height ?? null);
      }
      check("open-reading", moves.every(move => move <= 1) && heights[0] > heights[1], { movedOpenPx: round(moves[0]), movedClosePx: round(moves[1]), heightPx: heights.map(round) });
    });

    await step("page", async () => {
      const held = await page.evaluate(() => window.__bench.held());
      const reading = await page.evaluate(async () => {
        const el = window.__bench.scroller();
        window.__bench.to(el, Math.round(el.clientHeight * 2.5));
        await window.__bench.frames(3);
        const now = window.__steady.reading();
        window.__steady.startRows("page");
        return now;
      });
      let grown = held;
      for (let wait = 0; wait < 60 && grown <= held; wait += 1) { await sleep(150); grown = await page.evaluate(() => window.__bench.held()); }
      await sleep(1500);
      const samples = await page.evaluate(() => window.__steady.stop("page"));
      const tops = samples.map(([at, rows]) => [at, rows.find(row => row.key === reading.key)?.top ?? null]);
      const moved = farthest(tops, reading.top);
      const lost = tops.filter(([, top]) => top === null).length;
      const rose = rising(samples).size;
      check("page", grown > held && moved <= STILL && lost === 0 && rose === 0, { heldBefore: held, heldAfter: grown, movedPx: round(moved), framesElsewhere: lost, rowsRising: rose, ...(moved > STILL || lost ? { trace: changes(tops) } : {}) });
    });

    await step("resize-bottom", async () => {
      await openChat(page, "medium-04");
      const start = await page.evaluate(() => window.__steady.bottom());
      await sleep(1600);
      const gaps = {};
      const traces = {};
      for (const [name, size] of [["narrower", { width: 900, height: 900 }], ["shorter", { width: 900, height: 640 }], ["back", { width: 1440, height: 900 }]]) {
        await page.evaluate(() => window.__steady.startGap("gap"));
        await page.setViewportSize(size);
        await sleep(1500);
        const samples = await page.evaluate(() => window.__steady.stop("gap"));
        gaps[name] = round(farthest(samples, 0));
        gaps[`${name}End`] = round(samples.at(-1)?.[1]);
        if (gaps[name] > STILL) traces[name] = changes(samples);
      }
      check("resize-bottom", start <= 1 && Object.values(gaps).every(gap => gap <= STILL), { startGapPx: round(start), ...gaps, ...(Object.keys(traces).length ? { trace: traces } : {}) });
    });

    await step("composer", async () => {
      await page.evaluate(() => window.__steady.bottom());
      await sleep(1600);
      const height = () => page.evaluate(() => window.__bench.scroller().clientHeight);
      const before = await height();
      await page.click("textarea");
      await page.evaluate(() => window.__steady.startGap("gap"));
      for (let line = 0; line < 6; line += 1) {
        await page.keyboard.type(`line ${line + 1}`);
        await page.keyboard.press("Shift+Enter");
        await sleep(120);
      }
      await sleep(600);
      const samples = await page.evaluate(() => window.__steady.stop("gap"));
      const after = await height();
      await page.screenshot({ path: join(artifacts, `${kind}-composer.png`) });
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
      await page.evaluate(() => document.activeElement?.blur?.());
      const worst = farthest(samples, 0);
      check("composer", after < before && worst <= STILL, { transcriptShrankPx: before - after, gapPx: round(worst), endGapPx: round(samples.at(-1)?.[1]) });
    });

    await step("open-following", async () => {
      await openChat(page, "media");
      await page.evaluate(() => window.__steady.bottom());
      await sleep(800);
      const picked = await page.evaluate(() => window.__steady.pickToggle("last"));
      if (!picked) throw new Error("no group on screen at the bottom");
      await page.evaluate(() => window.__steady.startToggle("toggle"));
      await clickToggle(page);
      await sleep(100);
      stopWriter = startWriter(app.dataDir, fixture.sessions.media, 4);
      await sleep(3000);
      const samples = await page.evaluate(() => window.__steady.stop("toggle"));
      const moved = farthest(samples.map(([at, value]) => [at, value?.top ?? null]), picked.top);
      const lost = samples.filter(([, value]) => value === null).length;
      const jump = await page.evaluate(() => !!document.querySelector('button[aria-label="Jump to latest message"]'));
      await page.screenshot({ path: join(artifacts, `${kind}-open-following.png`) });
      check("open-following", moved <= STILL && lost === 0 && jump, { movedPx: round(moved), framesGone: lost, offersJump: jump, openedPx: round((samples.at(-1)?.[1]?.height ?? 0) - (samples[0]?.[1]?.height ?? 0)) });
    });

    await step("nudge", async () => {
      await openChat(page, "medium-05");
      await page.evaluate(() => window.__steady.bottom());
      await overTranscript(page);
      stopWriter = startWriter(app.dataDir, fixture.sessions["medium-05"], 5);
      await page.evaluate(() => window.__steady.startRows("arriving"));
      await sleep(2000);
      const arriving = rising(await page.evaluate(() => window.__steady.stop("arriving"))).size;
      const following = await page.evaluate(() => window.__steady.gap());
      for (let turn = 0; turn < 3; turn += 1) { await page.mouse.wheel(0, -30); await sleep(160); }
      await sleep(250);
      const reading = await page.evaluate(() => { const now = window.__steady.reading(); window.__steady.startTop("top", now.key); return now; });
      await sleep(2000);
      const tops = await page.evaluate(() => window.__steady.stop("top"));
      const away = await page.evaluate(() => window.__steady.gap());
      const jump = await page.evaluate(() => !!document.querySelector('button[aria-label="Jump to latest message"]'));
      const moved = farthest(tops, reading.top);
      const gone = tops.filter(([, top]) => top === null).length;
      await page.mouse.wheel(0, 5000);
      await sleep(1500);
      const again = await page.evaluate(() => window.__steady.gap());
      check("nudge", following <= STILL && moved <= STILL && gone === 0 && away > 80 && jump && again <= STILL && arriving > 0, { followingGapPx: round(following), movedPx: round(moved), framesGone: gone, awayPx: round(away), offersJump: jump, backGapPx: round(again), arrivingRowsRose: arriving, ...(moved > STILL ? { trace: changes(tops) } : {}) });
    });

    const still = await open("reduced", { reducedMotion: "reduce" });
    page = still.page;
    await step("reduced", async () => {
      await openChat(page, "media");
      await page.evaluate(() => window.__steady.bottom());
      const picked = await page.evaluate(() => window.__steady.pickToggle("last"));
      if (!picked) throw new Error("no group on screen at the bottom");
      await page.evaluate(() => window.__steady.startToggle("toggle"));
      await clickToggle(page);
      await sleep(600);
      const opened = await page.evaluate(() => window.__steady.stop("toggle"));
      const heights = [...new Set([picked.height, ...opened.map(([, value]) => value?.height)].map(round))];
      await openChat(page, "medium-06");
      await page.evaluate(() => window.__steady.bottom());
      stopWriter = startWriter(still.dataDir, fixture.sessions["medium-06"], 4);
      await page.evaluate(() => window.__steady.startRows("rows"));
      await sleep(2500);
      const samples = await page.evaluate(() => window.__steady.stop("rows"));
      const arrived = new Set(samples.flatMap(([, rows]) => rows.map(row => row.key))).size - samples[0][1].length;
      const rose = rising(samples).size;
      const smooth = await page.evaluate(() => getComputedStyle(window.__bench.scroller()).scrollBehavior);
      check("reduced", rose === 0 && arrived > 0 && heights.length === 2 && smooth === "auto", { arrived, rowsRising: rose, groupHeightsPx: heights.slice(0, 8), scrollBehavior: smooth });
    });
  } catch (error) {
    result.error = String(error?.stack ?? error).slice(0, 2000);
    console.error(`${label} ${kind}: ${result.error}`);
  } finally {
    stopWriter();
    for (const app of apps) await app.close();
  }
  return result;
}

// Films: the same moves at a person's pace, with a pointer and a caption.

const FILM_SCRIPT = `
window.__film = {
  caption(text) {
    let el = document.getElementById('film-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'film-caption';
      el.style.cssText = 'position:fixed;left:524px;top:56px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;background:#111;color:#fff;font:600 15px system-ui;pointer-events:none;box-shadow:0 2px 12px #0006';
      document.body.append(el);
    }
    el.textContent = window.__film.side + ' \\u00b7 ' + text;
    el.style.background = window.__film.color;
    el.style.display = text ? '' : 'none';
  },
  pointer() {
    if (document.getElementById('film-pointer')) return;
    const el = document.createElement('div');
    el.id = 'film-pointer';
    el.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:#e0483bcc;border:2px solid #fff;box-sizing:border-box;z-index:2147483647;pointer-events:none;box-shadow:0 1px 6px #0008';
    document.body.append(el);
    addEventListener('mousemove', event => { el.style.transform = 'translate(' + event.clientX + 'px,' + event.clientY + 'px)'; }, true);
  },
};
true;
`;

const FILMS = {
  async nudge(app) {
    const { page } = app;
    await openChat(page, "medium-05");
    await page.evaluate(() => window.__steady.bottom());
    await overTranscript(page);
    const stop = startWriter(app.dataDir, fixture.sessions["medium-05"], 5);
    const from = Date.now();
    await page.evaluate(() => window.__film.caption("Replies are arriving"));
    await sleep(2000);
    await page.evaluate(() => window.__film.caption("Scroll up a little to read"));
    for (let turn = 0; turn < 3; turn += 1) { await page.mouse.wheel(0, -30); await sleep(250); }
    await sleep(5000);
    stop();
    return from;
  },
  async "open-following"(app) {
    const { page } = app;
    await openChat(page, "media");
    await page.evaluate(() => window.__steady.bottom());
    await sleep(600);
    await page.evaluate(() => window.__steady.pickToggle("last"));
    const from = Date.now();
    await page.evaluate(() => window.__film.caption("Open the group while replies arrive"));
    const point = await page.evaluate(() => { const box = document.querySelector("[data-steady-toggle]").getBoundingClientRect(); return [box.left + 60, box.top + box.height / 2]; });
    await page.mouse.move(...point, { steps: 12 });
    await sleep(900);
    await clickToggle(page);
    const stop = startWriter(app.dataDir, fixture.sessions.media, 3);
    await sleep(4500);
    stop();
    return from;
  },
  async composer(app) {
    const { page } = app;
    await openChat(page, "medium-04");
    await page.evaluate(() => window.__steady.bottom());
    await sleep(1500);
    const from = Date.now();
    await page.evaluate(() => window.__film.caption("Write a longer message"));
    await page.click("textarea");
    for (let line = 0; line < 7; line += 1) {
      await page.keyboard.type(`A longer message, line ${line + 1}`, { delay: 12 });
      await page.keyboard.press("Shift+Enter");
      await sleep(180);
    }
    await sleep(1500);
    return from;
  },
  async media(app) {
    const { page } = app;
    await openChat(page, "media");
    await page.evaluate(() => window.__steady.park(0.62));
    await sleep(1500);
    await page.evaluate(() => window.__steady.bottom());
    await sleep(600);
    const from = Date.now();
    await page.evaluate(() => window.__film.caption("Jump back up to images and diagrams"));
    for (const fraction of [0.86, 0.74, 0.62]) {
      await page.evaluate(at => { const el = window.__bench.scroller(); window.__bench.to(el, Math.round((el.scrollHeight - el.clientHeight) * at)); }, fraction);
      await sleep(1500);
    }
    return from;
  },
};

async function film(kind, playwright) {
  mkdirSync(recordDir, { recursive: true });
  const cuts = [];
  for (const [name, play] of Object.entries(FILMS)) {
    const size = { width: 1100, height: 760 };
    let app;
    try {
      app = await openApp({ kind, playwright, connect, bridged, fixtureDir, fixture, origin: APP_ORIGIN, logPath: join(artifacts, `${kind}-film-${name}-bridged.log`), context: { viewport: size, recordVideo: { dir: join(recordDir, "raw"), size } }, scripts: [STEADY_SCRIPT, FILM_SCRIPT] });
      const video = app.page.video();
      const born = await app.page.evaluate(() => performance.timeOrigin);
      await app.page.evaluate(([side, color]) => {
        Object.assign(window.__film, { side, color });
        window.__film.pointer();
        document.querySelector('nav[aria-label="Overview"] button[aria-label^="Close"], nav[aria-label="Overview"] button[aria-label^="Hide"]')?.click();
      }, label === "base" ? ["Before", "#8a3030"] : ["After", "#2a6b43"]);
      const from = await play(app);
      const until = Date.now();
      await app.page.screenshot({ path: join(recordDir, `${label}-${kind}-${name}.png`) });
      await app.context.close();
      const path = join(recordDir, `${label}-${kind}-${name}.webm`);
      await video.saveAs(path);
      cuts.push({ name, file: `${label}-${kind}-${name}.webm`, startSeconds: Math.max(0, (from - born) / 1000), seconds: (until - from) / 1000 });
      console.log(`${label} ${kind}: filmed ${name}`);
    } catch (error) {
      console.error(`${label} ${kind}: film ${name} failed: ${String(error?.message ?? error).split("\n")[0]}`);
    } finally {
      await app?.close();
    }
  }
  rmSync(join(recordDir, "raw"), { recursive: true, force: true });
  writeFileSync(join(recordDir, `${label}-${kind}.json`), JSON.stringify(cuts, null, 2));
}

async function main() {
  rmSync(artifacts, { recursive: true, force: true });
  mkdirSync(artifacts, { recursive: true });
  const playwright = await import("playwright");
  const server = await serve(dist, APP_PORT);
  const results = [];
  try {
    for (const kind of browsers) results.push(await checkBrowser(kind, playwright).catch(error => ({ browser: kind, label, checks: [], errors: [], error: String(error?.stack ?? error).slice(0, 2000) })));
    writeFileSync(outPath, JSON.stringify(results, null, 2));
    if (recordDir) await film(browsers.at(-1), playwright);
  } finally {
    server.close();
  }
  const failed = results.some(run => run.error || run.checks.some(item => !item.pass));
  process.exit(failed ? 1 : 0);
}

setTimeout(() => { console.error("steady checks timed out"); process.exit(2); }, 20 * 60_000).unref();
main().catch(error => { console.error(error); process.exit(1); });
