// Opens the built app in one browser engine against a real daemon on a private
// copy of the bench fixture. Shared by the real-browser checks.

import { cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGE_SCRIPT } from "./page.mjs";
import { startDaemon, stopDaemon } from "./rpc.mjs";

const sleep = ms => new Promise(done => setTimeout(done, ms));

/**
 * @param kind      `chromium` or `webkit`
 * @param connect   a Playwright server to drive instead of launching a browser here
 * @param logPath   where the daemon's output goes
 * @param context   extra Playwright context options
 * @param scripts   page scripts to add beside the bench instrumentation
 */
export async function openApp({ kind, playwright, connect, bridged, fixtureDir, fixture, origin, logPath, context: contextOptions = {}, scripts = [] }) {
  const work = mkdtempSync(join(tmpdir(), "csw-"));
  const root = join(work, "root");
  const dataDir = join(root, "d");
  mkdirSync(root, { recursive: true });
  cpSync(join(fixtureDir, "data"), dataDir, { recursive: true });
  cpSync(join(fixtureDir, "bin"), join(root, "bin"), { recursive: true, verbatimSymlinks: true });
  for (const stale of ["bridged.sock", "daemon.token", "daemon.lock", "bridged.pid"]) rmSync(join(dataDir, stale), { force: true });
  const daemonPort = 4600 + Math.floor(Math.random() * 200);
  const daemon = await startDaemon({ bridged, root, dataDir, listen: `127.0.0.1:${daemonPort}`, allowedOrigin: origin, log: openSync(logPath, "w"), handshake: false });
  let browser;
  const errors = [];
  let context;
  const close = async () => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await stopDaemon(daemon);
    rmSync(work, { recursive: true, force: true });
  };
  try {
    browser = connect ? await playwright[kind].connect(connect, { timeout: 120_000 }) : await playwright[kind].launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", ...contextOptions });
    for (const content of [PAGE_SCRIPT, ...scripts]) await context.addInitScript({ content });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error?.stack ?? error)));
    const token = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
    await page.goto(`${origin}/#bridge-daemon=${encodeURIComponent(`ws://127.0.0.1:${daemonPort}`)}&bridge-token=${encodeURIComponent(token)}`);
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
    return { page, context, version: browser.version(), dataDir, errors, close };
  } catch (error) {
    await close();
    throw error;
  }
}
