// Drives the Bench app in the browser preview with a fresh Playwright profile:
// the model picker to a running benchmark, its evidence, a run stopped halfway,
// a comparison and the share card, then the same start from the keyboard alone.
// Starts its own preview. Saves light and dark screenshots when given a folder.
//
//   node scripts/smoke-bridge-bench.mjs [screenshot dir]
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";

const { chromium } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const shots = process.argv[2];
const server = await createServer({ server: { host: "127.0.0.1", port: 1477, strictPort: false, watch: null } });
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.BRIDGE_PLAYWRIGHT_BROWSER });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  if (shots) await mkdir(shots, { recursive: true });
  const shoot = async name => {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
  };
  const button = (name, exact = true) => page.getByRole("button", { name, exact });

  // Bench is in beta: the picker does not offer it until it is on.
  await page.goto(base, { timeout: 60_000 });
  await page.getByRole("button", { name: /^New Chat/ }).first().click({ timeout: 60_000 });
  await page.getByRole("button", { name: /^(Chat|Orchestrator) model: / }).first().click();
  await page.getByRole("dialog", { name: "Choose a model" }).waitFor();
  assert.equal(await button("Benchmark this model").count(), 0, "a beta app is offered before it is on");
  await page.evaluate(() => localStorage.setItem("bridge.apps.mock.v1", JSON.stringify({ off: [], on: ["bench"], pins: [] })));

  await page.goto(base);
  await page.getByRole("button", { name: /^New Chat/ }).first().click();

  // From the model picker, the setup opens with that model and spends nothing.
  await page.getByRole("button", { name: /^(Chat|Orchestrator) model: / }).first().click();
  await button("Benchmark this model").waitFor();
  await shoot("picker");
  await button("Benchmark this model").click();
  await page.getByRole("heading", { name: "New benchmark" }).waitFor();
  await page.locator('[data-tile="Estimated cost"]').filter({ hasText: "$" }).waitFor();
  await shoot("setup");

  // It runs: every chat has its row from the start, and the rows never move.
  await button("Start benchmark").click();
  const rows = page.locator("[data-bench-task]");
  await rows.first().waitFor();
  const picked = await rows.count();
  const top = async () => Math.round((await rows.first().boundingBox()).y);
  const started = await top();
  await page.locator('[data-phase="replaying"]').waitFor();
  await page.locator('[data-verdict="resolved"]').nth(1).waitFor();
  assert.equal(await rows.count(), picked, "a row appeared or left while results arrived");
  assert.equal(await top(), started, "the rows moved while results arrived");
  await shoot("running");

  // Stop keeps what was graded and starts nothing more.
  await button("Stop").click();
  await page.getByText("You stopped this run.", { exact: false }).waitFor();
  const graded = await page.locator("[data-bench-task] [data-verdict]").count();
  await page.waitForTimeout(2_500);
  assert.equal(await page.locator("[data-bench-task] [data-verdict]").count(), graded, "a chat was graded after the run was stopped");

  // A finished run opens to its evidence.
  await button("Benchmarks").click();
  await page.locator("[data-bench-run]").first().waitFor();
  await shoot("history");
  await page.locator('[data-bench-run="run-opus"]').getByRole("button").click();
  await page.locator('[data-tile="Success rate"]').filter({ hasText: "7 of 8" }).waitFor();
  await shoot("report");
  await page.locator('[data-bench-task="task-5"]').getByRole("button").click();
  await page.locator('[data-tier="hidden_tests"]').filter({ hasText: "Failed" }).waitFor();
  await page.getByText("What you accepted").first().waitFor();
  await page.getByText("Started from commit", { exact: false }).waitFor();
  assert.equal(await page.getByText("Decided the result").count(), 1);
  await shoot("evidence");

  // Runs over the same chats compare; the rest are refused with a reason.
  await page.getByRole("button", { name: "Claude Opus", exact: true }).click();
  await button("Compare").click();
  await page.locator("[data-compared-run]").nth(1).waitFor();
  assert.equal(await page.locator("[data-compared-run]").count(), 2);
  await page.locator('[data-refused-run="run-haiku"]').filter({ hasText: "Ran on other chats" }).waitFor();
  await shoot("compare");
  await page.getByRole("checkbox", { name: /GPT Terra, medium, 3d ago/ }).click();
  await page.getByText("Test results only", { exact: false }).waitFor();
  await shoot("compare-tests");

  // The card copies, and names nothing of the person's work.
  await page.getByRole("button", { name: "Claude Opus", exact: true }).click();
  await button("Share").click();
  await page.locator("[data-share-card]").waitFor();
  await shoot("share");
  await button("Copy text").click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /Claude Opus .*7 of 8 resolved/);
  assert.doesNotMatch(copied, /supervisor|sidebar|src\/|\.ts/);
  await button("Copy text").waitFor();
  await button("Copy image").click();
  await button("Copied").waitFor();
  const png = Buffer.from(await page.evaluate(async () => {
    const blob = await (await navigator.clipboard.read())[0].getType("image/png");
    return [...new Uint8Array(await blob.arrayBuffer())];
  }));
  assert.ok(png.length > 10_000, `the card image is ${png.length} bytes`);
  if (shots) await writeFile(join(shots, "card.png"), png);
  await page.keyboard.press("Escape");

  // Picking chats in the sidebar, which an app screen hides.
  await page.goto(base);
  const chat = page.locator("[data-chat-row]").first();
  await chat.hover();
  await chat.getByRole("button", { name: /^Chat actions for/ }).click();
  await page.getByRole("menuitem", { name: "Select for a benchmark" }).click();
  await page.locator("[data-chat-row]").nth(1).getByRole("treeitem").or(page.locator("[data-chat-row]").nth(1).getByRole("checkbox")).first().click();
  await page.getByText("2 picked").waitFor();
  await shoot("picking");
  await button("Benchmark").click();
  await page.getByRole("heading", { name: "New benchmark" }).waitFor();
  await shoot("picked");

  // From a chat, only its own project's chats are offered until asked for all.
  await page.goto(base);
  const model = page.getByRole("button", { name: /^(Chat|Orchestrator) model: / }).first();
  await chat.waitFor();
  // A chat in the middle of a turn cannot change its model.
  for (const row of await page.locator("[data-chat-row]").all()) {
    await row.getByRole("treeitem").or(row.getByRole("button")).first().click();
    await model.waitFor();
    if (await model.isEnabled()) break;
  }
  await model.click();
  await button("Benchmark this model").click();
  await page.getByText(/^From chats in /).waitFor();
  await shoot("project");
  await button("All projects").click();
  await page.getByText(/^From chats in /).waitFor({ state: "detached" });

  // A narrow window keeps the evidence tier, under the title.
  await page.setViewportSize({ width: 700, height: 900 });
  await button("Benchmarks").click();
  await page.locator('[data-bench-run="run-opus"]').getByRole("button").click();
  await page.locator("[data-narrow-tier]").first().waitFor();
  await shoot("narrow");
  await page.setViewportSize({ width: 1280, height: 900 });

  // From the model picker to a result with no pointer.
  const press = async (target, key = "Enter") => {
    await target.waitFor();
    for (let tabs = 0; !await target.evaluate(node => node === document.activeElement); tabs += 1) {
      assert.ok(tabs < 150, `Tab never reaches ${target}`);
      await page.keyboard.press("Tab");
    }
    await page.keyboard.press(key);
  };
  await page.goto(base);
  await press(page.getByRole("button", { name: /^New Chat/ }).first());
  await press(page.getByRole("button", { name: /^(Chat|Orchestrator) model: / }).first());
  await press(button("Benchmark this model"));
  await press(button("Start benchmark"));
  await page.locator('[data-verdict="resolved"]').first().waitFor();
  await press(rows.first().getByRole("button"), "Space");
  await page.getByRole("heading", { name: "Request" }).waitFor();

  // The search for a counterexample is off until a person turns it on, and
  // what it finds overrides tests that passed.
  await page.goto(base);
  await page.getByRole("button", { name: /^Account menu for/ }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Search settings" }).fill("counterexamples");
  await page.keyboard.press("Enter");
  const search = page.getByRole("switch", { name: "Search for counterexamples" });
  assert.equal(await search.getAttribute("aria-checked"), "false");
  await search.click();
  await page.locator('[role="switch"][aria-label="Search for counterexamples"][aria-checked="true"]').waitFor();
  await search.scrollIntoViewIfNeeded();
  await shoot("search-setting");
  await button("Back to app").click();
  await page.getByRole("button", { name: /^New Chat/ }).first().click();
  await page.getByRole("button", { name: /^(Chat|Orchestrator) model: / }).first().click();
  await button("Benchmark this model").click();
  await button("Start benchmark").click();
  const found = page.locator('[data-bench-task="task-4"]');
  await found.locator('[data-verdict="counterexample"]').waitFor({ timeout: 60_000 });
  await shoot("search-run");
  await found.getByRole("button").click();
  await page.locator('[data-tier="hidden_tests"]').filter({ hasText: "Passed" }).waitFor();
  await page.locator('[data-tier="proof"]').filter({ hasText: "Failed" }).waitFor();
  await shoot("search-evidence");

  assert.deepEqual(errors, []);
  console.log("PASS model picker, live run, stop, evidence, comparison, share card, sidebar picking, keyboard only and a counterexample; no page errors");
} finally {
  await browser?.close();
  await server.close();
}
