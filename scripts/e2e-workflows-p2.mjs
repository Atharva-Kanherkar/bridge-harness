#!/usr/bin/env node
// Workflows Phase 2 end to end, in the real React UI linked to a real
// `bridged --listen` (testing/feat-workflows-p2-e2e.md). Fully offline:
// only the models and CLIs are fake (testing/fixtures/workflow-e2e).
// Walks from a fresh install in both light and dark color schemes:
//   Templates -> Customize -> project + 3 steps (Claude -> Codex -> Claude)
//   -> Save & Repo file card -> Approve -> Slack event via production ingress
//   -> Inbox pending write approval -> Allow once -> Finished result in Inbox
//   -> Multi-step Run view -> Detail view with event label & steps list.
//
//   BRIDGED_BIN=<path to bridged> node scripts/e2e-workflows-p2.mjs [--out <dir>]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { chromium } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const bridged = process.env.BRIDGED_BIN;
assert.ok(bridged && fs.existsSync(bridged), "set BRIDGED_BIN to a built bridged");
const outIndex = process.argv.indexOf("--out");
const out = outIndex > 0 ? path.resolve(process.argv[outIndex + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), "workflows-p2-shots-"));
fs.mkdirSync(out, { recursive: true });

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const waitFor = async (check, what, ms = 60_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** One-shot JSON-RPC call over bridged's Unix socket. */
function rpcCall(socketPath, token, method, params = null) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buffer = "";
    let step = "handshake";
    const send = (obj) => sock.write(`${JSON.stringify(obj)}\n`);
    sock.on("error", reject);
    sock.on("connect", () => {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol/handshake",
        params: {
          protocolVersion: { major: 1, minor: 76 },
          client: { name: "workflows-p2-ui-e2e", version: "0" },
          authToken: token,
        },
      });
    });
    sock.on("data", chunk => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        if (step === "handshake" && frame.id === 1) {
          if (frame.error) { sock.destroy(); reject(new Error(JSON.stringify(frame.error))); return; }
          step = "call";
          const req = { jsonrpc: "2.0", id: 2, method };
          if (params !== null) req.params = params;
          send(req);
        } else if (step === "call" && frame.id === 2) {
          sock.destroy();
          if (frame.error) reject(new Error(JSON.stringify(frame.error)));
          else resolve(frame.result);
          return;
        }
      }
    });
  });
}

async function selectOption(page, triggerLabel, optionText) {
  await page.getByLabel(triggerLabel, { exact: true }).click();
  await page.getByRole("option", { name: optionText }).first().click();
}

const e2e = path.join(repoRoot, "testing/fixtures/workflow-e2e");
const vitePort = await freePort();
const origin = `http://127.0.0.1:${vitePort}`;
const children = [];
const stopAll = () => { for (const child of children) child.kill("SIGTERM"); };
process.on("exit", stopAll);

const vite = spawn(path.join(repoRoot, "node_modules/.bin/vite"), ["--port", String(vitePort), "--strictPort", "--host", "127.0.0.1"], {
  cwd: repoRoot,
  stdio: ["ignore", "pipe", "pipe"],
});
children.push(vite);
await waitFor(async () => { try { return (await fetch(origin)).ok; } catch { return false; } }, "vite dev server", 60_000);

const browser = await chromium.launch({ headless: true });
const results = [];

try {
  for (const scheme of ["light", "dark"]) {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `workflows-p2-${scheme}-`)));
    const repo = path.join(scratch, "demo-repo");
    const home = path.join(scratch, "home");
    const data = path.join(scratch, "data");
    const sock = path.join(scratch, "d.sock");
    const ingress = path.join(scratch, "ingress.json");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(ingress, JSON.stringify({ items: [] }));
    git(repo, "init", "-q", "-b", "main");
    for (const [k, v] of [["user.email", "e2e@bridge.test"], ["user.name", "Bridge E2E"], ["commit.gpgsign", "false"]]) {
      git(repo, "config", k, v);
    }
    fs.writeFileSync(path.join(repo, "README.md"), "# Demo Repo\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    const daemonPort = await freePort();
    const env = {
      HOME: home,
      USER: os.userInfo().username,
      TMPDIR: os.tmpdir(),
      LANG: "en_US.UTF-8",
      PATH: [
        path.join(e2e, "bin"),
        path.join(e2e, "gh-bin"),
        path.join(e2e, "codex-bin"),
        path.dirname(process.execPath),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(":"),
      BRIDGE_CLAUDE_SIDECAR: path.join(e2e, "sidecar.mjs"),
      BRIDGE_E2E_INGRESS: ingress,
    };

    const daemon = spawn(
      bridged,
      ["--data-dir", data, "--socket", sock, "--health-addr", "none", "--listen", `127.0.0.1:${daemonPort}`, "--allowed-origin", origin],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(daemon);
    let daemonLog = "";
    daemon.stdout.on("data", chunk => { daemonLog += chunk; });
    daemon.stderr.on("data", chunk => { daemonLog += chunk; });
    await waitFor(() => daemonLog.includes("WebSocket") && fs.existsSync(path.join(data, "daemon.token")) && fs.existsSync(sock), `bridged (${scheme})`);
    const token = fs.readFileSync(path.join(data, "daemon.token"), "utf8").trim();

    // Register the real git repository as a project (as "Add project" does).
    await rpcCall(sock, token, "projects/add_project", { path: repo });

    const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, colorScheme: scheme });
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));

    await page.goto(`${origin}/#bridge-daemon=${encodeURIComponent(`ws://127.0.0.1:${daemonPort}`)}&bridge-token=${encodeURIComponent(token)}`);
    // Ensure theme follows colorScheme even if app defaults otherwise.
    await page.evaluate((mode) => {
      document.documentElement.classList.toggle("dark", mode === "dark");
    }, scheme);

    // 1. Open Apps -> Workflows -> Templates -> Customize "Triage each Slack mention".
    await page.getByText("Apps", { exact: true }).first().click({ timeout: 30_000 });
    await page.getByText("Workflows", { exact: true }).first().click({ timeout: 15_000 });
    await page.getByRole("tab", { name: "Templates" }).click({ timeout: 30_000 });
    const card = page.getByRole("article", { name: "Triage each Slack mention" });
    await card.waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(out, `${scheme}-1-templates.png`) });
    await card.getByRole("button", { name: "Customize" }).click();

    // 2. Customize into a project-bound 3-step multi-agent workflow.
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 15_000 });
    await dialog.getByLabel("Workflow name").fill("Slack Mention to Worktree");
    await selectOption(page, "Workflow project", "demo-repo");
    await dialog.getByLabel("Channel filter").fill("eng");
    await dialog.getByLabel("Workflow instructions").fill("E2E:p2-triage Triage the Slack mention.");

    // Step 2: Codex in worktree.
    await dialog.getByRole("button", { name: "Add a step" }).click();
    await dialog.getByRole("checkbox", { name: "Work in a worktree" }).click();
    await dialog.getByRole("checkbox", { name: "Step 2 works in the worktree" }).click();
    await selectOption(page, "Step 2 agent", /Codex/);
    await dialog.getByLabel("Step 2 instructions").fill("Patch CODEX_FIX.md in the worktree.");

    // Step 3: Claude with Linear write-ask.
    await dialog.getByRole("button", { name: "Add a step" }).click();
    await dialog.getByRole("checkbox", { name: "Write claude.ai Linear" }).click();
    await dialog.getByRole("checkbox", { name: "Step 1 uses claude.ai Linear" }).click();
    await dialog.getByRole("checkbox", { name: "Step 3 uses claude.ai Linear" }).click();
    await dialog.getByLabel("Step 3 instructions").fill("E2E:step-write File one Linear issue.");

    const saveBtn = dialog.getByRole("button", { name: "Approve and save" });
    await waitFor(async () => !(await saveBtn.isDisabled()), "Approve and save enabled", 15_000);
    await saveBtn.click();
    await dialog.waitFor({ state: "hidden", timeout: 30_000 });

    // 3. Verify WorkflowDetail: 3 steps across Claude -> Codex -> Claude + exported Repo file card.
    await page.getByText(".bridge/workflows/slack-mention-to-worktree.toml").waitFor({ timeout: 30_000 });
    await page.getByText(/3 steps · claude → codex → claude/).waitFor({ timeout: 15_000 });
    assert.ok(fs.existsSync(path.join(repo, ".bridge/workflows/slack-mention-to-worktree.toml")), "repo file exists on disk");
    await page.screenshot({ path: path.join(out, `${scheme}-2-detail.png`) });

    // 4. Deliver a Slack mention through production ingress; the real daemon trigger loop fires it.
    const arrived = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(ingress, JSON.stringify({
      items: [{
        channelId: "C-eng",
        channelLabel: "#eng",
        messageTs: "500.1",
        author: "Priya",
        kind: "mention",
        text: "checkout retries fail under load",
        permalink: "https://app.slack.com/p5001",
        receivedAt: arrived,
      }],
    }));
    await waitFor(async () => {
      await rpcCall(sock, token, "connectors/connector_refresh", { family: "slack" });
      const inbox = await rpcCall(sock, token, "connectors/connector_inbox", { viewing: false });
      return (inbox.items ?? []).some(item => item.channelId === "C-eng" && item.author === "Priya");
    }, "Slack mention arrival", 60_000);

    // 5. Go to Inbox tab and wait for Step 3's write approval card ("Allow once").
    await page.getByRole("button", { name: "Workflows", exact: true }).click();
    await page.getByRole("tab", { name: /Inbox/ }).click();
    const allowBtn = page.getByRole("button", { name: "Allow once" });
    await allowBtn.waitFor({ timeout: 90_000 });
    await page.screenshot({ path: path.join(out, `${scheme}-3-inbox-approval.png`) });
    await allowBtn.click();

    // 6. Wait for the finished result in Inbox -> Results with event title & New badge.
    const resultRow = page.getByRole("button", { name: /Slack Mention to Worktree · succeeded/ });
    await resultRow.waitFor({ timeout: 90_000 });
    assert.match(await resultRow.innerText(), /#eng · Priya/);
    await page.screenshot({ path: path.join(out, `${scheme}-4-inbox-result.png`) });

    // 7. Open the run: verify all 3 steps across Claude and Codex are shown.
    await resultRow.click();
    const stepsList = page.getByLabel("Steps");
    await stepsList.waitFor({ timeout: 30_000 });
    const stepsText = await stepsList.innerText();
    assert.match(stepsText, /Claude/);
    assert.match(stepsText, /Codex/);
    assert.match(stepsText, /Codex patched CODEX_FIX\.md/);
    assert.ok(!fs.existsSync(path.join(repo, "CODEX_FIX.md")), "main checkout untouched by Codex worktree edit");
    await page.screenshot({ path: path.join(out, `${scheme}-5-run-view.png`) });

    // 8. Back to WorkflowDetail: verify Last runs labels the event run with the event title (not "schedule").
    await page.getByRole("button", { name: "Slack Mention to Worktree" }).click();
    await page.getByText("#eng · Priya").first().waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(out, `${scheme}-6-detail-after-run.png`) });

    results.push({ scheme, errors });
    await page.close();
    daemon.kill("SIGTERM");
    await new Promise(resolve => daemon.on("exit", resolve));
  }
} finally {
  await browser.close();
  stopAll();
}

console.log(JSON.stringify({ out, results }, null, 2));
for (const entry of results) {
  assert.equal(entry.errors.length, 0, `page errors in ${entry.scheme}: ${entry.errors.join("; ")}`);
}
