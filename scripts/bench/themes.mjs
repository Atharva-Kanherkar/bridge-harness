#!/usr/bin/env node
// Measures themes in a real browser (testing/feat-themes-picker.md).
//
//   node scripts/bench/themes.mjs --dist dist                    A6: 200 switches in a long chat
//   node scripts/bench/themes.mjs --dist dist --drag             B6: drag a color for 10 s over a long chat
//   node scripts/bench/themes.mjs --dist dist --drafts           D5: a chat proposes 100 themes in a long chat
//   node scripts/bench/themes.mjs --together                     A7: every surface and window, 100 switches
//   node scripts/bench/themes.mjs --dist dist --starts --core <link> [--write <link>]   A8, A9
//   node scripts/bench/themes.mjs --dist dist --unchanged <base dist>                   G1
//   ... --browser webkit|chromium (webkit is what the Mac app draws with)
//
// Exits 1 when a threshold is missed.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const playwright = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const arg = name => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined; };
const has = name => process.argv.includes(`--${name}`);
const browserName = arg("browser") ?? "webkit";
const palettes = JSON.parse(readFileSync(path.join(root, "src/themes/palettes.json"), "utf8"));
const DARK = ["grove", "ocean", "ember", "iris"];
const at = (values, share) => [...values].sort((a, b) => a - b)[Math.ceil(share * values.length) - 1];
const line = values => !values.length ? "none" : `p50 ${at(values, 0.5).toFixed(1)}  p95 ${at(values, 0.95).toFixed(1)}  max ${at(values, 1).toFixed(1)} ms  (n=${values.length})`;
let failed = false;
const check = (what, good, seen) => { console.log(`${good ? "ok  " : "FAIL"} ${what}: ${seen}`); if (!good) failed = true; };

const children = [];
process.on("exit", () => children.forEach(child => child.kill("SIGTERM")));
async function serve(...args) {
  const port = await new Promise(resolve => { const server = net.createServer().listen(0, "127.0.0.1", () => { const { port: free } = server.address(); server.close(() => resolve(free)); }); });
  const child = spawn(path.join(root, "node_modules/.bin/vite"), [...args, "--host", "127.0.0.1", "--port", String(port), "--strictPort"], { cwd: root, stdio: "ignore" });
  children.push(child);
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 60_000; ;) {
    try { if ((await fetch(url)).ok) return url; } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error("Vite did not start");
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}
const serveDist = dist => serve("preview", "--outDir", path.resolve(dist));

const browser = await playwright[browserName].launch();
console.log(`${browserName} ${browser.version()}`);
const open = async (context, url) => { const page = await context.newPage(); page.on("pageerror", error => console.log("page error", error.message)); await page.goto(url); return page; };

/** What the app itself painted, read back from storage. */
const paintedOn = page => page.evaluate(() => JSON.parse(localStorage.getItem("bridge.palette")));

async function switches() {
  const url = await serveDist(arg("dist"));
  const context = await browser.newContext({ colorScheme: "dark", viewport: { width: 1440, height: 900 } });
  const page = await open(context, `${url}/?mockLoad=chats:80,running:0,turns:300`);
  await page.getByText("Load chat 1", { exact: true }).first().click();
  await page.waitForTimeout(1500);
  const before = await page.evaluate(() => document.querySelectorAll("*").length);
  // The picker makes the themes; then back to the chat, where they are put on as paint() in src/themes/active.ts does it.
  await page.keyboard.press("Control+Alt+KeyA");
  const themes = [];
  const group = page.getByRole("radiogroup", { name: "In dark mode" });
  for (const name of ["Grove", "Ocean", "Ember", "Iris"]) {
    await group.getByRole("radio", { name }).click();
    themes.push(await paintedOn(page));
  }
  await page.getByText("Back to app", { exact: true }).click();
  await page.waitForTimeout(1500);
  const { elements, times, plain, wrong } = await page.evaluate(async themes => {
    const frame = () => new Promise(resolve => requestAnimationFrame(() => { const { port1, port2 } = new MessageChannel(); port1.onmessage = resolve; port2.postMessage(0); }));
    const times = [];
    for (let index = 0; index < 200; index += 1) {
      await frame();
      const start = performance.now();
      document.documentElement.dataset.still = "";
      for (const [name, value] of Object.entries(themes[index % 4].values)) document.documentElement.style.setProperty(name, value);
      document.documentElement.dataset.palette = themes[index % 4].key;
      await frame();
      times.push(performance.now() - start);
      delete document.documentElement.dataset.still;
    }
    // Every color of the last theme, as the page and each look read it.
    const wrong = [undefined, "app", "chat", "classic"].flatMap(look => {
      const probe = document.createElement("div");
      if (look) probe.dataset.look = look;
      document.body.append(probe);
      const css = getComputedStyle(probe);
      const off = Object.entries(themes[199 % 4].values).filter(([name, value]) => name.startsWith("--dark-") && !name.startsWith("--dark-more-") && css.getPropertyValue(`--${name.slice(7)}`).trim() !== value).map(([name]) => `${look} ${name}`);
      probe.remove();
      return off;
    });
    // What this machine needs for a change Bridge always had: light to dark, without a theme.
    const root = document.documentElement;
    delete root.dataset.painted;
    delete root.dataset.palette;
    const plain = [];
    for (let index = 0; index < 200; index += 1) {
      await frame();
      const start = performance.now();
      root.classList.toggle("dark");
      await frame();
      plain.push(performance.now() - start);
    }
    return { elements: document.querySelectorAll("*").length, times, plain, wrong };
  }, themes);
  console.log(`     light to dark and back without a theme: ${line(plain)}`);
  check("the chat is long enough", elements >= 2000, `${elements} elements (${before} before)`);
  check("colors of the theme that are not on the page", wrong.length === 0, `${wrong.length} ${wrong.slice(0, 5).join(", ")}`);
  check("A6 switch to painted, p95 at most 100 ms", at(times, 0.95) <= 100, line(times));
}

async function drag() {
  const url = await serveDist(arg("dist"));
  const context = await browser.newContext({ colorScheme: "dark", viewport: { width: 1440, height: 900 } });
  const page = await open(context, `${url}/?mockLoad=chats:80,running:0,turns:300`);
  await page.getByText("Load chat 1", { exact: true }).first().click();
  await page.waitForTimeout(1500);
  await page.keyboard.press("Control+Alt+KeyA");
  await page.getByRole("button", { name: "New theme" }).click();
  await page.getByText("Back to app", { exact: true }).click();
  await page.waitForTimeout(1500);
  await page.getByRole("dialog", { name: "New theme" }).getByRole("button", { name: "Pick Background" }).click();
  await page.waitForTimeout(500);
  const box = await page.getByRole("slider", { name: /strength/ }).boundingBox();
  await page.evaluate(() => {
    const seen = window.dragSeen = { times: [], perFrame: [], writes: 0, moves: 0 };
    let waiting = null, sheets = 0;
    // Playwright's WebKit on a Mac counts its events from another moment than its clock.
    const began = ({ timeStamp }) => Math.abs(performance.now() - timeStamp) < 60_000 ? timeStamp : performance.now();
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (...args) { seen.writes += 1; return write.apply(this, args); };
    document.addEventListener("pointermove", event => { seen.moves += 1; waiting ??= began(event); }, true);
    new MutationObserver(() => {
      sheets += 1;
      if (sheets > 1) return;
      const { port1, port2 } = new MessageChannel();
      const from = waiting;
      waiting = null;
      port1.onmessage = () => { if (from !== null) seen.times.push(performance.now() - from); };
      // After this frame is laid out and painted.
      port2.postMessage(0);
    }).observe(document.documentElement, { attributeFilter: ["style"] });
    const frame = () => { if (sheets) seen.perFrame.push(sheets); sheets = 0; requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  });
  // Where the time goes, for whoever has to make this faster.
  const cdp = browserName === "chromium" ? await context.newCDPSession(page) : null;
  const spent = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  await cdp?.send("Performance.enable");
  const idle = cdp && await spent();
  await page.mouse.move(box.x + 5, box.y + 5);
  await page.mouse.down();
  const end = Date.now() + 10_000;
  for (let step = 0; Date.now() < end; step += 1) await page.mouse.move(box.x + box.width * (0.5 + 0.45 * Math.sin(step / 40)), box.y + box.height * (0.5 + 0.45 * Math.cos(step / 57)));
  await page.mouse.up();
  if (cdp) {
    const busy = await spent();
    console.log("     of 10 s:", ["ScriptDuration", "RecalcStyleDuration", "LayoutDuration", "TaskDuration"].map(name => `${name.replace("Duration", "")} ${(busy[name] - idle[name]).toFixed(1)} s`).join(", "));
  }
  await page.waitForTimeout(300);
  const seen = await page.evaluate(() => ({ ...window.dragSeen, elements: document.querySelectorAll("*").length }));
  check("the chat is long enough", seen.elements >= 2000, `${seen.elements} elements, ${seen.moves} pointer moves`);
  check("B6 input to paint, p95 at most 100 ms", seen.times.length > 100 && at(seen.times, 0.95) <= 100, line(seen.times));
  check("B6 repaints in one frame, at most 1", Math.max(...seen.perFrame) === 1, `${Math.max(...seen.perFrame)} over ${seen.perFrame.length} frames`);
  check("B6 writes to storage", seen.writes === 0, `${seen.writes}`);
}

async function drafts() {
  const url = await serveDist(arg("dist"));
  const context = await browser.newContext({ colorScheme: "dark", viewport: { width: 1440, height: 900 } });
  const page = await open(context, `${url}/?mockLoad=chats:80,running:6,turns:300,drafts:100`);
  await page.getByText("Load chat 1", { exact: true }).first().click();
  await page.waitForTimeout(2500);
  const seen = await page.evaluate(async () => {
    const drawn = new Map();
    const stalls = [];
    let last = performance.now();
    const beat = setInterval(() => { const now = performance.now(); stalls.push(now - last - 10); last = now; }, 10);
    const look = () => {
      for (const card of document.querySelectorAll("[data-theme-draft]")) {
        const name = card.getAttribute("aria-label").replace("Theme draft ", "");
        if (drawn.has(name)) continue;
        drawn.set(name, 0);
        const { port1, port2 } = new MessageChannel();
        // After the frame with the card is painted.
        requestAnimationFrame(() => { port1.onmessage = () => drawn.set(name, performance.now()); port2.postMessage(0); });
      }
    };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
    // A card below the fold is not drawn yet, and Playwright's WebKit opens a
    // long chat above its end. So the chat is held at its end, where a person
    // who waits for an answer is.
    const scroller = [...document.querySelectorAll("div")].find(each => each.className.includes?.("overscroll-y-none"));
    let holding = true;
    const hold = () => { if (!holding) return; scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" }); requestAnimationFrame(hold); };
    hold();
    // What six streaming chats cost on this machine without any draft.
    await new Promise(resolve => setTimeout(resolve, 500));
    stalls.length = 0;
    await new Promise(resolve => setTimeout(resolve, 10_000));
    const before = stalls.splice(0);
    window.dispatchEvent(new Event("bridge.mockDrafts"));
    const end = performance.now() + 60_000;
    const fromEnd = [];
    while (!(drawn.get("Theme 100") > 0) && performance.now() < end) {
      fromEnd.push(Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    holding = false;
    clearInterval(beat);
    const answers = performance.getEntriesByType("mark").filter(({ name }) => name.startsWith("Theme "));
    return { elements: document.querySelectorAll("*").length, stalls, before, fromEnd, answers: answers.length, waits: answers.filter(({ name }) => drawn.get(name) > 0).map(({ name, startTime }) => drawn.get(name) - startTime) };
  });
  check("the chat is long enough", seen.elements >= 2000, `${seen.elements} elements`);
  const shot = arg("shot");
  if (shot) await page.screenshot({ path: shot });
  console.log(`     px from the end of the chat: ${line(seen.fromEnd)}, first ${seen.fromEnd.slice(0, 12).join(" ")}`);
  console.log(`     stalls in the 10 s before the first draft: ${line(seen.before)}`);
  check("D5 drafts with a card", seen.waits.length === 100, `${seen.waits.length} of ${seen.answers}`);
  check("D5 answer to card, p95 at most 200 ms", at(seen.waits, 0.95) <= 200, line(seen.waits));
  check("D5 longest stall, at most 100 ms", Math.max(...seen.stalls) <= 100, line(seen.stalls));
}

async function together() {
  const url = arg("url") ?? await serve();
  const context = await browser.newContext({ colorScheme: "dark", viewport: { width: 1400, height: 1000 } });
  const main = await open(context, `${url}/?preview=themes`);
  await main.waitForSelector('main[data-ready="true"]', { timeout: 60_000 });
  const others = [await open(context, `${url}/?window=meter`), await open(context, `${url}/?window=quick`)];
  await main.waitForSelector('[data-surface="mermaid"] svg', { timeout: 60_000 });
  await main.waitForTimeout(3000);
  /** What each place draws with now. */
  const surfaces = {
    main: () => main.evaluate(() => getComputedStyle(document.body).getPropertyValue("--foreground").trim()),
    terminal: () => main.evaluate(() => window.previewTerminal.options.theme.foreground),
    mermaid: () => main.evaluate(() => /fill:\s*(#[0-9a-f]{6})/i.exec(document.querySelector('[data-surface="mermaid"] svg style')?.textContent ?? "")?.[1] ?? "none"),
    meter: () => others[0].evaluate(() => getComputedStyle(document.body).getPropertyValue("--foreground").trim()),
    quick: () => others[1].evaluate(() => getComputedStyle(document.body).getPropertyValue("--foreground").trim()),
  };
  const marks = async () => {
    const found = {};
    for (const frame of main.frames()) {
      const text = await frame.evaluate(() => { const mark = document.getElementById("mark"); return mark && [mark.textContent, getComputedStyle(mark).color]; }).catch(() => null);
      if (text) found[text[0]] = `#${text[1].match(/\d+/g).slice(0, 3).map(part => Number(part).toString(16).padStart(2, "0")).join("")}`;
    }
    return found;
  };
  const read = async () => ({ ...Object.fromEntries(await Promise.all(Object.entries(surfaces).map(async ([name, get]) => [name, (await get()).toLowerCase()]))), ...await marks() });
  const start = await read();
  console.log("surfaces:", Object.keys(start).join(", "));
  check("all eight places are open", Object.keys(start).length === 8, Object.keys(start).length);
  let stale = 0;
  const times = [];
  for (const half of ["dark", "light"]) {
    await main.evaluate(mode => window.previewThemes.mode(mode), half);
    // The colors each theme gives, read once everything has settled.
    for (let index = 0; index < 50; index += 1) {
      const id = DARK[index % 4];
      const began = Date.now();
      await main.evaluate(([half, id]) => window.previewThemes.pick(half, id), [half, id]);
      const ink = await main.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--foreground").trim());
      let now;
      let left;
      do {
        now = await read();
        left = Object.entries(now).filter(([, color]) => color !== ink);
      } while (left.length && Date.now() - began < 3000);
      times.push(Date.now() - began);
      if (left.length) { stale += 1; if (stale < 4) console.log("old colors in", half, id, ink, left); }
    }
  }
  check("A7 places left with old colors", stale === 0, stale);
  check("A7 everything changed, p95 at most 500 ms", at(times, 0.95) <= 500, `${line(times)}, the reading itself included`);
}

/** Records the background of every frame from the first one on. */
const RECORD = () => {
  const frames = (window.themeFrames = []);
  const step = () => {
    if (document.body && document.styleSheets.length) {
      const css = getComputedStyle(document.documentElement);
      const ground = css.getPropertyValue("--background").trim();
      if (ground) frames.push([performance.now(), ground, document.documentElement.dataset.palette ?? ""]);
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  // When the core's answer about themes arrived.
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        if (!window.themesAnswered && typeof data === "string" && data.includes('"damaged":[')) window.themesAnswered = performance.now();
      });
    }
  };
};

async function starts() {
  const url = arg("url") ?? await serveDist(arg("dist"));
  const link = arg("core") ? `${url}/${new URL(arg("core")).hash}${new URL(arg("core")).search}` : url;
  const setup = await browser.newContext({ colorScheme: "dark" });
  const first = await open(setup, link);
  await first.waitForFunction(() => document.querySelector("#root")?.childElementCount > 0);
  await first.keyboard.press("Control+Alt+KeyA");
  const group = first.getByRole("radiogroup", { name: "In dark mode" });
  const ground = id => palettes.builtIn.find(theme => theme.id === id).variants.dark.canvas;
  await group.getByRole("radio", { name: "Ember" }).click();
  const older = await paintedOn(first);
  await group.getByRole("radio", { name: "Ocean" }).click();
  const newest = await paintedOn(first);
  await first.waitForTimeout(500);
  const state = await setup.storageState();
  const run = async copy => {
    const context = await browser.newContext({ colorScheme: "dark", storageState: state });
    await context.addInitScript(RECORD);
    await context.addInitScript(value => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      if (value === null) localStorage.removeItem("bridge.palette");
      else localStorage.setItem("bridge.palette", value);
    }, copy);
    const page = await open(context, link);
    await page.waitForFunction(() => document.querySelector("#root")?.childElementCount > 0, null, { timeout: 20_000 });
    return { context, page };
  };
  let flashes = 0;
  let frames = 0;
  for (let index = 0; index < 50; index += 1) {
    const { context, page } = await run(JSON.stringify(newest));
    await page.waitForTimeout(150);
    const seen = await page.evaluate(() => window.themeFrames);
    frames += seen.length;
    flashes += seen.filter(([, color]) => color !== ground("ocean")).length;
    await context.close();
  }
  check("A8 frames with another background in 50 cold starts", flashes === 0 && frames >= 50, `${flashes} of ${frames} frames`);

  const gone = { ...older, key: "gone", values: { ...older.values, "--dark-background": "#123456" }, grounds: { dark: "#123456" } };
  const waits = [];
  const totals = [];
  let opened = 0;
  for (const [name, copy] of Object.entries({ missing: null, damaged: '{"key":"x","css":', "of a deleted theme": JSON.stringify(gone), "older than the choice": JSON.stringify(older) })) {
    let good = 0;
    for (let index = 0; index < 20; index += 1) {
      const { context, page } = await run(copy);
      const right = await page.waitForFunction(color => {
        const last = window.themeFrames.at(-1);
        return last && last[1] === color && window.themeFrames.find(frame => frame[1] === color)[0];
      }, ground("ocean"), { timeout: 5000 }).then(handle => handle.jsonValue(), () => null);
      if (right !== null) {
        good += 1;
        waits.push(Math.max(0, right - await page.evaluate(() => window.themesAnswered)));
        totals.push(right);
      }
      await context.close();
    }
    opened += good;
    console.log(`     a copy that is ${name}: ${good} of 20 in the stored theme`);
  }
  check("A9 bad starts that opened in the stored theme", opened === 80, `${opened} of 80`);
  check("A9 from the core's answer to the stored theme, p95 at most 500 ms", at(waits, 0.95) <= 500, line(waits));
  console.log(`     from the start of the page: ${line(totals)}`);
}

async function unchanged() {
  const names = [...new Set([...readFileSync(path.join(root, "src/index.css"), "utf8").matchAll(/^\s+--([a-zA-Z0-9-]+):/gm)].map(match => `--${match[1]}`))];
  const read = async dist => {
    const url = await serveDist(dist);
    const found = {};
    for (const mode of ["light", "dark"]) for (const skin of ["graphite", "vibrancy"]) for (const contrast of ["no-preference", "more"]) {
      const context = await browser.newContext({ colorScheme: mode, contrast });
      await context.addInitScript(value => localStorage.setItem("bridge.skin", value), skin);
      const page = await open(context, url);
      // The placeholder that shows while Bridge loads has the corners of the chat look.
      await page.waitForFunction(() => document.querySelector("#root")?.childElementCount > 0 && document.body.dataset.look === "app");
      Object.assign(found, await page.evaluate(([names, key]) => {
        const out = {};
        for (const look of [null, "app", "chat", "classic"]) {
          const probe = document.createElement("div");
          if (look) probe.dataset.look = look;
          document.body.append(probe);
          const css = getComputedStyle(probe);
          for (const name of names) out[`${key} ${look} ${name}`] = css.getPropertyValue(name).trim();
        }
        // Every rule that fades something, drawn.
        for (const sheet of document.styleSheets) for (const rule of sheet.cssRules) {
          const walk = rule => {
            if (rule.cssRules?.length) for (const inner of rule.cssRules) walk(inner);
            const plain = rule.selectorText && /^\.(?:text|bg|fill|opacity)-[a-z0-9\\/.-]+$/i.exec(rule.selectorText);
            if (!plain) return;
            const probe = document.createElement("div");
            probe.className = rule.selectorText.slice(1).replaceAll("\\", "");
            document.body.append(probe);
            const css = getComputedStyle(probe);
            out[`${key} ${probe.className}`] = [css.color, css.backgroundColor, css.fill, css.opacity].join(" | ");
            probe.remove();
          };
          walk(rule);
        }
        return out;
      }, [names, `${mode} ${skin} ${contrast}`]));
      await context.close();
    }
    return found;
  };
  const [base, head] = [await read(arg("unchanged")), await read(arg("dist"))];
  const same = Object.keys(base).filter(key => key in head);
  const changed = same.filter(key => base[key] !== head[key]);
  for (const key of changed.slice(0, 10)) console.log("    ", key, base[key], "->", head[key]);
  console.log(`     ${names.length} variables, ${same.filter(key => !key.includes("--")).length} drawn utilities, light and dark, solid and see-through, normal and more contrast`);
  check("G1 values that differ from the base", changed.length === 0 && same.length > 1000, `${changed.length} of ${same.length}`);
}

try {
  if (has("together")) await together();
  else if (has("drag")) await drag();
  else if (has("drafts")) await drafts();
  else if (has("starts")) await starts();
  else if (has("unchanged")) await unchanged();
  else await switches();
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
