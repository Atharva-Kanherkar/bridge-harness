// Exercise the dev route with the same Tailwind output and providers as Bridge.
// A new UI family must have a live example. An import alone doesn't count.
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Most controls expose a matching data-slot. Use the accessible contract for
// compositions, portals and families whose public slot has a different name.
const selectors = {
  "app-tabs": '[role=tablist][aria-label="Design system"]',
  dialog: '[data-slot="dialog-popup"]',
  disclosure: '[data-slot="disclosure-row"]',
  "filter-menu": 'button[aria-label^="Date range"]',
  composer: '[data-slot="composer-frame"] [data-slot="composer-field"]',
  "image-preview": '[role=dialog][data-slot="image-preview"]',
  "menu-panel": '[role=menu][aria-label="View options"]',
  "more-menu": 'button[aria-label="More actions"]',
  pane: '[role=alert] h2',
  popover: '[data-slot="popover-popup"]',
  screen: '[data-example="Workflows"] h1',
  "scroll-area": '[data-slot="scroll-area-viewport"]',
  "search-reveal": 'button[aria-label="Search examples"]',
  select: '[data-slot="select-trigger"]',
  skeleton: '[data-skeleton-row]',
  tooltip: '[data-slot="tooltip-popup"]',
};
// Modules that draw nothing of their own, so there is no example to look for.
const drawsNothing = new Set(["kit"]);
const families = (await readdir("src/components/ui", { recursive: true }))
  .filter(file => file.endsWith(".tsx") && !/\.(test|spec)\./.test(file))
  .map(file => file.slice(0, -4))
  .filter(family => !drawsNothing.has(family));
const shots = process.env.BRIDGE_DESIGN_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await createServer({
  server: { host: "127.0.0.1", port: 1421, strictPort: false, watch: null },
  optimizeDeps: { entries: ["index.html", "src/previews/DesignSystemPreview.tsx"] },
});
// Parts drawn on one line must look like one set. Each trait may have one value
// per row; a trait a part does not have (no text, no border, no icon) is left out.
async function checkTogether(page, theme) {
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(motion => motion instanceof CSSTransition).map(motion => motion.finished));
  });
  const rows = await page.locator("[data-together]").evaluateAll(nodes => nodes.map(row => {
    const traits = { height: {}, corner: {}, centre: {}, text: {}, border: {}, stroke: {} };
    const note = (trait, value, name) => (traits[trait][value] ??= []).push(name);
    const top = row.getBoundingClientRect().top;
    for (const child of row.children) {
      if (!child.getClientRects().length || child.getBoundingClientRect().width <= 1) continue;
      const part = child.matches('[data-slot="tabs"]') ? child.querySelector('[data-slot="tabs-list"]') : child;
      const name = part.getAttribute("aria-label") ?? part.textContent.trim();
      const label = `${part.dataset.slot} ${name}`.trim();
      const box = part.getBoundingClientRect();
      const style = getComputedStyle(part);
      note("height", box.height, label);
      note("corner", style.borderRadius, label);
      note("centre", box.top + box.height / 2 - top, label);
      const words = part.querySelector("input:not([aria-hidden])") ?? (part.textContent.trim() ? part : null);
      if (words) note("text", getComputedStyle(words).fontSize, label);
      if (style.borderTopWidth !== "0px") note("border", style.borderTopColor, label);
      for (const icon of part.querySelectorAll("svg")) note("stroke", getComputedStyle(icon).strokeWidth, label);
    }
    return { row: row.dataset.together, traits };
  }));
  assert.deepEqual(rows.map(row => row.row), ["control", "control-sm"], "The rows of the combined example");
  for (const { row, traits } of rows) for (const [trait, values] of Object.entries(traits)) {
    assert.equal(Object.keys(values).length, 1, `${theme} ${row}: ${trait} differs ${JSON.stringify(values)}`);
  }
  const faded = await page.locator(":disabled, [data-disabled]").evaluateAll(nodes => {
    const strengths = {};
    for (const node of nodes) {
      const box = node.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      let strength = 1;
      for (let part = node; part; part = part.parentElement) strength *= Number(getComputedStyle(part).opacity);
      (strengths[strength.toFixed(2)] ??= []).push(`${node.dataset.slot ?? node.tagName} ${node.textContent.trim()}`.trim());
    }
    return strengths;
  });
  assert.equal(Object.keys(faded).length, 1, `${theme}: disabled parts fade differently ${JSON.stringify(faded)}`);
}
let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({ colorScheme: "light", reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const tab = name => page.getByRole("tab", { name, exact: true });
  await page.goto(server.resolvedUrls.local[0] + "?preview=design-system-next", { timeout: 60000 });
  await page.locator('html[data-kit="next"] [data-together]').first().waitFor({ timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  await checkTogether(page, "light");
  await button("Dark").click();
  await page.locator('html[data-theme="dark"]').waitFor();
  await checkTogether(page, "dark");
  console.log("next: parts used together agree in light and dark");

  await page.goto(server.resolvedUrls.local[0] + "?preview=design-system", { timeout: 60000 });
  await tab("Components").waitFor({ timeout: 60000 });

  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await button("Dark").click();
    await page.locator(`html[data-theme="${theme}"]`).waitFor();
    const missing = new Set(families);
    async function checkCoverage() {
      const found = await page.evaluate(entries => entries.filter(([, selector]) =>
        [...document.querySelectorAll(selector)].some(node => node.getClientRects().length > 0)
      ).map(([key]) => key), [...missing].map(key => [key, selectors[key] ?? `[data-slot="${key}"]`]));
      for (const key of found) missing.delete(key);
    }
    for (const width of [1280, 760, 540, 420]) {
      await page.setViewportSize({ width, height: 920 });
      for (const layer of ["Components", "Patterns", "Screens", "Foundations"]) {
        await tab(layer).click();
        const label = `${theme} ${width}px ${layer}`;
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        const overflow = await page.evaluate(() =>
          [...document.querySelectorAll('[data-slot="app-page-scroll"], [data-slot="app-toolbar"], [data-example]')]
            .filter(node => node.scrollWidth > node.clientWidth + 1)
            .map(node => [node.dataset.example ?? node.dataset.slot, node.scrollWidth - node.clientWidth]));
        assert.deepEqual(overflow, [], label + " overflows horizontally");
        if (shots) await page.screenshot({ path: join(shots, `${theme}-${width}-${layer}.png`) });
        if (layer === "Components") {
          const metrics = await page.locator('[data-examples="buttons"]').evaluate(node => {
            const buttons = [...node.querySelectorAll("button")];
            const boxes = buttons.map(b => b.getBoundingClientRect());
            const style = getComputedStyle(buttons[0]);
            return {
              overlap: boxes.some((a, i) => boxes.slice(i + 1).some(b =>
                a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)),
              sizes: boxes.slice(0, 4).map(box => box.height),
              radius: style.borderRadius, font: style.fontSize, icon: buttons[0].querySelector("svg").getBoundingClientRect().width,
              muted: getComputedStyle(document.body).getPropertyValue("--muted-foreground").trim(),
            };
          });
          assert.deepEqual(metrics, { overlap: false, sizes: [29, 24, 29, 29], radius: "4px", font: "13px", icon: 14,
            muted: theme === "dark" ? "#9d9da3" : "#66666b" }, label);
        }
        if (width !== 1280) continue;
        await checkCoverage();
        if (layer === "Components") {
          await page.getByRole("radio", { name: "Normal" }).focus();
          await page.keyboard.press("ArrowRight");
          assert.equal(await page.getByRole("radio", { name: "Dense" }).getAttribute("aria-checked"), "true");
          await button("Settings").hover();
          await page.locator(selectors.tooltip).waitFor();
          await checkCoverage();
          await page.mouse.move(0, 0);
          await page.getByRole("combobox", { name: "Report interval" }).click();
          await page.getByRole("option", { name: "Monthly" }).click();
          assert.match(await page.getByRole("combobox", { name: "Report interval" }).innerText(), /Monthly/);
        }
        if (layer === "Patterns") {
          for (const [trigger, key] of [["View options", "menu-panel"], ["Open dialog", "dialog"], ["Open popover", "popover"]]) {
            await button(trigger).click();
            await page.locator(selectors[key]).waitFor();
            await checkCoverage();
            await page.keyboard.press("Escape");
            await page.locator(selectors[key]).waitFor({ state: "hidden" });
            await page.waitForFunction(text => document.activeElement?.textContent === text, trigger);
          }
          await button("Open sample picture").click();
          await page.locator('[data-slot="image-preview"]').waitFor();
          await checkCoverage();
          await page.keyboard.press("Escape");
          await page.locator('[data-slot="image-preview"]').waitFor({ state: "hidden" });
          await button("Frame").click();
          await page.locator('[data-slot="card-frame"]').waitFor();
          await button("Expand").click();
          await page.locator('[data-example="Activity card"] [data-slot="scroll-area-viewport"]').waitFor();
          await button("Show notification").click();
          await button("Dismiss notification").click();
          await checkCoverage();
        }
        if (layer === "Screens") {
          await page.getByRole("switch", { name: "Report failures" }).click();
          await button("Discard").click();
          await page.locator(".cm-editor").waitFor();
          await button("Build report").click();
          await page.getByText("How did the build go?").waitFor();
          await page.getByLabel("Message Bridge").fill("Local preview");
          await button("Send").click();
          await page.getByText("Preview only. Nothing was sent.").waitFor();
        }
      }
      console.log(`${theme} ${width}px: all four layers`);
    }
    await button("Search examples").click();
    const search = page.getByRole("search").locator("input");
    await search.fill("checkbox");
    await page.locator('[data-example="Choices"]').waitFor();
    assert.equal(await page.locator("[data-example]").count(), 1);
    await search.press("Escape");
    await tab("Foundations").waitFor();
    assert.deepEqual([...missing], [], "Missing rendered UI families. Add examples and, if needed, selectors.");
    console.log(`${theme}: ${families.length} UI modules exercised`);
  }
  assert.equal(await page.evaluate(() => localStorage.getItem("bridge.theme")), null);
  assert.deepEqual(errors, [], "Uncaught gallery errors");
} finally {
  await browser?.close();
  await server.close();
}
