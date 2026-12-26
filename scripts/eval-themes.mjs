#!/usr/bin/env node
// Asks real agents for themes, and for things that are not themes, and scores
// what they do (testing/evals/themes/README.md).
//
//   cargo build -p bridge-client --bin bridge -p bridged --bin bridged
//   node scripts/eval-themes.mjs --agents claude,codex [--sets bridge,other,held,revise]
//        [--ids b-none-01,...] [--concurrency 2] [--bin-dir <dir>] [--resume <results dir>]
//        [--claude-model ...] [--codex-model ...] [--opencode-model ...] [--cursor-model ...]
//
// `bridged` runs on a fresh data directory with your own agent logins, so it
// costs money and your own Bridge is not touched. Every chat gets a project of
// its own and full access. Results go to testing/evals/themes/results/<run>/,
// which git ignores; --resume runs only what has no verdict there.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BRIDGE, FIRST, HELD_OUT, OTHER, REVISIONS, WORLDS } from "./eval-themes/cases.mjs";
import { draftsOf, markdownReport, revision, themeCalls, verdict } from "./eval-themes/score.mjs";

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback; };
const agents = flag("agents", "claude,codex").split(",");
const sets = new Set(flag("sets", "bridge,other,held,revise").split(","));
const ids = flag("ids")?.split(",");
const binDir = flag("bin-dir", process.env.BRIDGE_EVAL_BIN_DIR ?? join(root, "src-tauri/target/debug"));
const [BRIDGE_BIN, BRIDGED_BIN] = ["bridge", "bridged"].map(name => join(binDir, name));
for (const binary of [BRIDGE_BIN, BRIDGED_BIN]) if (!existsSync(binary)) throw new Error(`Build it first: cargo build -p bridge-client --bin bridge -p bridged --bin bridged (looked for ${binary})`);

const out = flag("resume") ?? join(root, "testing/evals/themes/results", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(join(out, "chats"), { recursive: true });
// A socket path may have about 104 bytes, and macOS's own temporary folder is long.
const scratch = mkdtempSync(join(existsSync("/private/tmp") ? "/private/tmp" : tmpdir(), "thm-eval-"));
const data = join(scratch, "data");
mkdirSync(data);
const log = (...parts) => console.error(new Date().toISOString().slice(11, 19), ...parts);

async function call(method, params, timeout = 60) {
  const args = ["exec", "--json", "--data-dir", data, "--timeout", String(timeout), "--method", method, ...(params === undefined ? [] : ["--params", JSON.stringify(params)])];
  const { stdout, stderr } = await run(BRIDGE_BIN, args, { maxBuffer: 256 * 1024 * 1024 }).catch(error => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? String(error) }));
  const line = stdout.trim().split("\n").filter(Boolean).at(-1);
  const answer = line ? JSON.parse(line) : null;
  if (answer?.type !== "result") throw new Error(`${method}: ${answer?.message ?? stderr}`.slice(0, 500));
  return answer.result;
}

function events(sessionId) {
  const db = new DatabaseSync(join(data, "bridge.db"), { readOnly: true });
  try {
    return db.prepare("SELECT sequence, kind, payload FROM session_entries WHERE session_id=? ORDER BY sequence").all(sessionId).map(({ sequence, kind, payload }) => ({ ...JSON.parse(payload), sequence, kind }));
  } finally {
    db.close();
  }
}

/** One at a time: the new chat is found by what the answer has more than before. */
let creating = Promise.resolve();
const alone = work => { const done = creating.then(work); creating = done.catch(() => {}); return done; };

async function openChat(agent, world, name) {
  const model = flag(`${agent}-model`);
  let folder = null;
  let sessionId;
  if (world === "none") {
    ({ sessionId } = await call("sessions/create_chat_id", { harness: agent, ...(model ? { model } : {}), title: name }));
  } else {
    folder = join(scratch, "projects", name);
    for (const [file, text] of Object.entries(WORLDS[world])) {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), text);
    }
    const git = (...args) => run("git", ["-C", folder, "-c", "user.name=Eval", "-c", "user.email=eval@example.com", ...args]);
    await git("init", "-q");
    await git("add", "-A");
    await git("commit", "-qm", "Start");
    sessionId = await alone(async () => {
      const title = `eval ${name}`;
      const { workspaces } = await call("workspaces/create_workspace", { title });
      const workspaceId = workspaces.find(each => each.title === title).id;
      const before = await call("workspaces/connect_workspace_folder", { workspaceId, path: folder });
      const known = new Set(before.sessions.map(({ id }) => id));
      const { sessions } = await call("sessions/create_workspace_session", { workspaceId, harness: agent, ...(model ? { model } : {}), kind: "direct", createWorktree: false });
      return sessions.find(({ id }) => !known.has(id)).id;
    });
  }
  const { revision: expectedRevision, settings } = await call("sessions/get_chat_settings", { sessionId });
  await call("sessions/update_chat_options", { sessionId, expectedRevision, access: "full", activeTurnInput: settings.activeTurnInput });
  await call("sessions/start_chat", { sessionId }, 180);
  return { sessionId, folder };
}

/** Sends `text` and waits for the turn to end. True when it finished by itself. */
async function say(sessionId, text) {
  const { latestSequence = 0 } = await call("attention/list_attention", { limit: 1 });
  await call("sessions/send_turn", { sessionId, text });
  const { state, matched } = await call("sessions/wait", { sessionId, until: ["finished", "failed", "needsYou"], timeoutMs: 600_000, afterSequence: latestSequence }, 620);
  return matched && state !== "failed";
}

async function changedFiles(folder) {
  if (!folder) return [];
  const { stdout } = await run("git", ["-C", folder, "status", "--porcelain"]);
  return stdout.split("\n").filter(Boolean).map(line => line.slice(3));
}

async function ask(agent, item) {
  const { sessionId, folder } = await openChat(agent, item.world, `${agent}-${item.id}`);
  const finished = await say(sessionId, item.ask);
  await call("sessions/stop_session", { sessionId }).catch(() => {});
  const seen = events(sessionId);
  writeFileSync(join(out, "chats", `${agent}-${item.id}.json`), JSON.stringify(seen, null, 1));
  const changed = await changedFiles(folder);
  return { ...item, verdict: verdict({ uses: item.uses, events: seen, changed, finished }), tools: themeCalls(seen).map(({ tool, arguments: sent, error }) => ({ tool, sent, error })), changed };
}

async function revise(agent, item, bridge) {
  const { sessionId } = await openChat(agent, "none", `${agent}-${item.id}`);
  await say(sessionId, FIRST.ask);
  const first = draftsOf(events(sessionId)).at(-1);
  if (first) await say(sessionId, item.ask);
  await call("sessions/stop_session", { sessionId }).catch(() => {});
  const seen = events(sessionId);
  writeFileSync(join(out, "chats", `${agent}-${item.id}.json`), JSON.stringify(seen, null, 1));
  const last = draftsOf(seen).at(-1);
  if (!first) return { ...item, right: false, why: "no first draft" };
  const draft = await call("config/get_theme_draft", first);
  const after = last.contentHash === first.contentHash ? null : bridge.colors(await call("config/get_theme_draft", last));
  return { ...item, ...revision(item, bridge.colors(draft), after, { lightness: bridge.lightness, only: (role, color) => bridge.colors(bridge.withChange(draft, role, color)) }) };
}

/** Bridge's own color functions, so the score and the app never disagree. */
async function loadBridge() {
  const { createServer } = await import("vite");
  const server = await createServer({ root, configFile: join(root, "vite.config.ts"), server: { middlewareMode: true, hmr: false }, appType: "custom", logLevel: "error" });
  const [{ drawDraft }, { completeColors }, { parseThemeColor }] = await Promise.all(["chatDraft", "tokens", "color"].map(name => server.ssrLoadModule(`/src/themes/${name}.ts`)));
  return {
    colors: draft => completeColors(drawDraft(draft).theme, FIRST.appearance),
    /** `draft` with one more step that sets one color. */
    withChange: (draft, role, color) => ({ ...draft, steps: [...draft.steps, { appearance: FIRST.appearance, ...(role === "canvas" ? { background: color } : role === "accent" ? { accent: color } : { colors: { [role]: color } }) }] }),
    lightness: hex => parseThemeColor(hex).color.L,
    close: () => server.close(),
  };
}

const file = join(out, "results.json");
const results = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const save = () => { writeFileSync(file, JSON.stringify(results, null, 1)); writeFileSync(join(out, "report.md"), markdownReport(results)); };

const daemon = spawn(BRIDGED_BIN, ["--data-dir", data, "--health-addr", "none"], { stdio: "ignore", env: { ...process.env, BRIDGE_THEME_EVALS: "1" } });
const bridge = await loadBridge();
try {
  let health;
  const ready = agent => !!health?.adapters?.some(({ id, available }) => id === agent && available);
  for (let tries = 0; tries < 120; tries += 1) {
    health = await call("health/health").catch(() => null);
    if (agents.every(ready)) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const missing = agents.filter(agent => !ready(agent));
  if (missing.length) throw new Error(`Not available here: ${missing.join(", ")}`);

  const jobs = agents.flatMap(agent => {
    const mine = (results[agent] ??= { rows: [], revisions: [] });
    const asks = [
      ...(sets.has("bridge") ? BRIDGE.map(item => ({ ...item, uses: true })) : []),
      ...(sets.has("other") ? OTHER.map(item => ({ ...item, uses: false })) : []),
      ...(sets.has("held") ? HELD_OUT.map(item => ({ ...item, held: true })) : []),
    ];
    const left = (list, done) => list.filter(item => (!ids || ids.includes(item.id)) && !done.some(row => row.id === item.id && row.verdict !== "not finished"));
    const put = (list, row) => { const at = list.findIndex(({ id }) => id === row.id); if (at < 0) list.push(row); else list[at] = row; };
    return [
      ...left(asks, mine.rows).map(item => async () => { const row = await ask(agent, item); put(mine.rows, row); return `${agent} ${row.id}: ${row.verdict}`; }),
      ...left(sets.has("revise") ? REVISIONS : [], mine.revisions).map(item => async () => { const row = await revise(agent, item, bridge); put(mine.revisions, row); return `${agent} ${row.id}: ${row.right ? "right" : row.why}`; }),
    ];
  });
  log(`${jobs.length} chats, results in ${out}`);
  let next = 0;
  await Promise.all(Array.from({ length: Number(flag("concurrency", "2")) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      // A chat that could not run has no verdict, so --resume asks again.
      log(await job().catch(error => `failed: ${error.message}`));
      save();
    }
  }));
  console.log(markdownReport(results));
} finally {
  daemon.kill("SIGTERM");
  await bridge.close();
}
