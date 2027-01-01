#!/usr/bin/env node
// Fails when the composer's controls row paints one control over another
// (issue #1565, testing/fix-composer-zoom-overlap-1565.md, E2E). jsdom does
// no layout, so this measures the real row in a browser: it opens the
// development-only `/?preview=composer-row` fixture, which draws the composer
// as a chat with the model picker and as an imported chat without one, and
// walks the composer's width from 720px down to 320px. At every width, in both
// composers, no two controls may intersect, every control must sit inside the
// composer, and no label's text may run past its own control. The row below
// the composer (the project menu and mode switch, or a started chat's labels)
// is held to the same rules. Every width is walked three times: with the
// access control's words shown, folded into its shield, and naming User
// approval (feat-access-signal.md).
//
//   BRIDGE_PLAYWRIGHT_MODULE=<path to playwright> node scripts/check-composer-row.mjs \
//     [--url http://127.0.0.1:5173] [--browsers chromium,webkit] [--out <screenshot dir>]
//
// Without --url it starts its own Vite dev server on a free port.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const { chromium, webkit } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const arg = name => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : undefined; };
const browsers = (arg("browsers") ?? "chromium,webkit").split(",").map(name => ({ chromium, webkit })[name] ?? assert.fail(`unknown browser ${name}`));
const out = arg("out") ? path.resolve(arg("out")) : undefined;
if (out) fs.mkdirSync(out, { recursive: true });
const WIDTHS = Array.from({ length: (720 - 320) / 4 + 1 }, (_, index) => 720 - index * 4);
const TOLERANCE = 0.5;

const freePort = () => new Promise(resolve => { const server = net.createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
let vite;
let url = arg("url");
if (!url) {
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  vite = spawn(path.join(repoRoot, "node_modules/.bin/vite"), ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
  process.on("exit", () => vite.kill("SIGTERM"));
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(url)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("Vite did not start");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

// Runs in the page: the row's controls and the problems at the current width.
function measure(TOLERANCE_PX) {
  const problems = [];
  const cases = [...document.querySelectorAll("[data-composer-case]")];
  const rect = element => element.getBoundingClientRect();
  const visible = element => { const box = rect(element); return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden"; };
  const name = element => (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 40);
  const results = [];
  for (const section of cases) {
    const form = section.querySelector("form");
    const submit = form.querySelector('button[type="submit"]');
    // The controls row is the Send button's cluster's parent.
    const row = submit.parentElement.parentElement;
    // The model slot's plain label is a control too: it is what overflowed.
    const controls = [...row.querySelectorAll("button, summary, [data-composer-harness-label]")]
      .filter(element => visible(element) && !element.parentElement.closest("button, summary"))
      // Popovers float above the row; only what sits in the row counts. A
      // closed <details> still reports boxes for its panel in WebKit.
      .filter(element => !element.closest('.u-glass-popover, [role="dialog"], [role="menu"]'))
      .filter(element => element.tagName === "SUMMARY" || !element.closest("details:not([open])"));
    const strip = section.querySelector('[aria-label="Chat context"]');
    if (strip) controls.push(...[...strip.querySelectorAll("button, [data-chat-mode], [data-chat-location]")].filter(visible));
    const formBox = rect(form);
    for (const control of controls) {
      const box = rect(control);
      if (box.left < formBox.left - TOLERANCE_PX || box.right > formBox.right + TOLERANCE_PX) problems.push(`${section.dataset.composerCase}: "${name(control)}" leaves the composer (${box.left.toFixed(1)}..${box.right.toFixed(1)} vs ${formBox.left.toFixed(1)}..${formBox.right.toFixed(1)})`);
      // Text that runs past its own control paints over the next one.
      for (const text of control.querySelectorAll("span")) {
        // Folded words are clipped to nothing; only their own box has a width.
        if (text.closest('[data-access-words="folded"]')) continue;
        if (!visible(text) || getComputedStyle(text).overflow === "hidden" || getComputedStyle(text).textOverflow === "ellipsis") continue;
        const inner = rect(text);
        if (inner.right > box.right + TOLERANCE_PX || inner.left < box.left - TOLERANCE_PX) problems.push(`${section.dataset.composerCase}: the text of "${name(control)}" runs past it`);
      }
    }
    for (let a = 0; a < controls.length; a += 1) {
      for (let b = a + 1; b < controls.length; b += 1) {
        const one = rect(controls[a]);
        const two = rect(controls[b]);
        const x = Math.min(one.right, two.right) - Math.max(one.left, two.left);
        const y = Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top);
        if (x > TOLERANCE_PX && y > TOLERANCE_PX) problems.push(`${section.dataset.composerCase}: "${name(controls[a])}" overlaps "${name(controls[b])}" by ${x.toFixed(1)}px`);
      }
    }
    results.push({ id: section.dataset.composerCase, formWidth: Math.round(formBox.width), controls: controls.map(name) });
  }
  return { problems, results };
}

let failures = 0;
for (const browserType of browsers) {
  const browser = await browserType.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  page.on("pageerror", error => console.error(`[${browserType.name()}] page error: ${error.message}`));
  await page.goto(`${url}/?preview=composer-row`);
  await page.waitForSelector('[data-composer-case="no-picker"] form button[type="submit"]');
  // Let the tools control load its mock state and the fonts settle.
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  for (const words of ["shown", "folded", "approval"]) {
    if (words === "folded") {
      await page.evaluate(() => localStorage.setItem("bridge.access.fullNoticed.v1", "1"));
      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);
    }
    if (words === "approval") {
      await page.goto(`${url}/?preview=composer-row&access=ask`);
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);
    }
    await page.waitForSelector(`[data-access-words="${words === "folded" ? "folded" : "shown"}"]`, { state: "attached" });
    for (const width of WIDTHS) {
      await page.evaluate(async next => {
        for (const frame of document.querySelectorAll("[data-composer-width]")) frame.style.width = `${next}px`;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, width);
      const { problems, results } = await page.evaluate(measure, TOLERANCE);
      for (const result of results) assert.equal(result.formWidth, width, `the ${result.id} composer should be ${width}px wide, was ${result.formWidth}px`);
      if (problems.length) {
        failures += problems.length;
        console.log(`FAIL ${browserType.name()} ${width}px, access words ${words}`);
        for (const problem of problems) console.log(`  ${problem}`);
        if (out) await page.screenshot({ path: path.join(out, `${browserType.name()}-${width}-${words}.png`), fullPage: true });
      }
    }
  }
  if (out) for (const width of [720, 600, 440, 360, 320]) {
    await page.goto(`${url}/?preview=composer-row&width=${width}`);
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: path.join(out, `${browserType.name()}-${width}-final.png`), fullPage: true });
  }
  console.log(`${browserType.name()}: checked ${WIDTHS.length} widths in both composers, access words shown, folded and User approval`);
  await browser.close();
}
if (failures) {
  console.log(`${failures} overlap problem(s)`);
  process.exit(1);
}
console.log("no overlap at any width");
process.exit(0);
