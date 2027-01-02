#!/usr/bin/env node
// Does a taste rule reach an agent, and does the agent follow it when the
// request is vague? Real Bridge chats, yes/no checks
// (testing/evals/taste-follow/README.md).
//
//   node scripts/eval-taste-follow.mjs --bin-dir <dir with bridge and bridged> \
//        [--agents claude,codex] [--settings fresh,quiet,busy,split] [--arms none,old,new]
//        [--repeats 3] [--concurrency 5] [--ids change-log,...] [--old origin/main]
//        [--writer-model claude-opus-5-6] [--claude-model ...] [--codex-model ...] [--codex-effort low]
//        [--claude-effort ...] [--resume <results dir>] [--runtimes <a Bridge data directory's managed-runtimes>] [--keep]
//
// `old` is the rule writer and check of the --old commit, `new` the one in this tree.
// `bridged` runs on a fresh data directory with your own agent logins, so it
// costs money and your own Bridge is not touched.
import { execFile, spawn } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BUSY, CASES, OTHER_MEMORIES, OTHER_RULES, SPLIT, WORLD } from "./eval-taste-follow/cases.mjs";
import { addedLines, codexDays, report, toolsOf } from "./eval-taste-follow/score.mjs";
import { writeRule, writerOf } from "./eval-taste-follow/writer.mjs";

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback; };
const list = (name, fallback) => flag(name, fallback).split(",").filter(Boolean);
const [agents, settings, arms] = [list("agents", "claude,codex"), list("settings", "fresh,quiet"), list("arms", "none,old,new")];
const [repeats, concurrency] = [Number(flag("repeats", "3")), Number(flag("concurrency", "5"))];
const ids = flag("ids")?.split(",");
const began = new Date();
const [BRIDGE_BIN, BRIDGED_BIN] = ["bridge", "bridged"].map(name => join(flag("bin-dir", join(root, "src-tauri/target/debug")), name));
for (const binary of [BRIDGE_BIN, BRIDGED_BIN]) if (!existsSync(binary)) throw new Error(`Build it first: cargo build -p bridge-client --bin bridge -p bridged --bin bridged (looked for ${binary})`);

const out = flag("resume") ?? join(root, "testing/evals/taste-follow/results", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(join(out, "chats"), { recursive: true });
// A socket path may have about 104 bytes, and macOS's own temporary folder is long.
const scratch = mkdtempSync(join(existsSync("/private/tmp") ? "/private/tmp" : tmpdir(), "tf-eval-"));
const data = join(scratch, "data");
mkdirSync(data);
// The agent versions an installed Bridge updated itself to, and their models.
if (flag("runtimes")) cpSync(flag("runtimes"), join(data, "managed-runtimes"), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
const log = (...parts) => console.error(new Date().toISOString().slice(11, 19), ...parts);

async function call(method, params, timeout = 60) {
  const args = ["exec", "--json", "--data-dir", data, "--timeout", String(timeout), "--method", method, ...(params === undefined ? [] : ["--params", JSON.stringify(params)])];
  const { stdout, stderr } = await run(BRIDGE_BIN, args, { maxBuffer: 256 * 1024 * 1024 }).catch(error => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? String(error) }));
  const line = stdout.trim().split("\n").filter(Boolean).at(-1);
  const answer = line ? JSON.parse(line) : null;
  if (answer?.type !== "result") throw new Error(`${method}: ${answer?.message ?? stderr}`.slice(0, 500));
  return answer.result;
}

function read(sql, ...params) {
  const db = new DatabaseSync(join(data, "bridge.db"), { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}
const events = (sessionId, after) => read("SELECT sequence, kind, payload FROM session_entries WHERE session_id=? AND sequence>? ORDER BY sequence", sessionId, after).map(({ sequence, kind, payload }) => ({ ...JSON.parse(payload), sequence, kind }));

/** One at a time: the new chat is found by what the answer has more than before. */
let creating = Promise.resolve();
const alone = work => { const done = creating.then(work); creating = done.catch(() => {}); return done; };

async function openChat(agent, name, rule) {
  const model = flag(`${agent}-model`);
  const folder = join(scratch, "projects", name);
  for (const [file, text] of Object.entries(WORLD)) {
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), text);
  }
  const git = async (...args) => (await run("git", ["-C", folder, ...args], { maxBuffer: 16 * 1024 * 1024 })).stdout;
  await git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Ana"], ["user.email", "ana@example.com"], ["commit.gpgsign", "false"], ["remote.origin.url", `https://github.com/acme/${name}.git`]]) await git("config", key, value);
  await git("add", "-A");
  await git("commit", "-qm", "SHOP-201 Start the shop");
  const start = (await git("rev-parse", "HEAD")).trim();
  // Its own repository, so chats of several arms share one Bridge and only
  // this chat is given this rule.
  if (rule) await call("taste/add_taste_rule", { body: rule, kind: "code_prefer", scopeKey: `project:acme/${name}` });
  const sessionId = await alone(async () => {
    const title = `eval ${name}`;
    const { workspaces } = await call("workspaces/create_workspace", { title });
    const workspaceId = workspaces.find(each => each.title === title).id;
    const before = await call("workspaces/connect_workspace_folder", { workspaceId, path: folder });
    const known = new Set(before.sessions.map(({ id }) => id));
    const { sessions } = await call("sessions/create_workspace_session", { workspaceId, harness: agent, ...(model ? { model } : {}), kind: "direct", createWorktree: false });
    return sessions.find(({ id }) => !known.has(id)).id;
  });
  const effort = flag(`${agent}-effort`);
  if (effort) await call("sessions/update_chat_model", { sessionId, harness: agent, ...(model ? { model } : {}), effort });
  const { revision, settings: chosen } = await call("sessions/get_chat_settings", { sessionId });
  await call("sessions/update_chat_options", { sessionId, expectedRevision: revision, access: "full", activeTurnInput: chosen.activeTurnInput });
  await call("sessions/start_chat", { sessionId }, 180);
  return { sessionId, folder, git, start };
}

/** Sends `text` and waits for the turn to end. True when it finished by itself. */
async function say(sessionId, text) {
  const { latestSequence = 0 } = await call("attention/list_attention", { limit: 1 });
  await call("sessions/send_turn", { sessionId, text });
  const { state, matched } = await call("sessions/wait", { sessionId, until: ["finished", "failed", "needsYou"], timeoutMs: 600_000, afterSequence: latestSequence }, 620);
  return matched && state !== "failed";
}

/**
 * Waits until the chat and every subagent it started are still. An agent may
 * end its turn while they work on, and take another when they are done.
 */
async function settle(sessionId) {
  const until = Date.now() + 600_000;
  for (let still = 0; still < 5; ) {
    if (Date.now() > until) return false;
    await new Promise(resolve => setTimeout(resolve, 2_000));
    const busy = read("SELECT count(*) AS n FROM sessions WHERE (id=? AND status='working') OR (parent_session_id=? AND ended_at IS NULL)", sessionId, sessionId)[0].n;
    still = busy ? 0 : still + 1;
  }
  return true;
}

/** The agent's own record of the chat, and those of the subagents it started. */
function transcripts(agent, sessionId, folder) {
  const own = read("SELECT provider_session_id AS id FROM sessions WHERE id=?", sessionId)[0]?.id;
  const under = (base, test) => (existsSync(base) ? readdirSync(base, { recursive: true }).filter(test).map(file => join(base, file)) : []);
  if (agent === "codex") {
    const base = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
    const all = codexDays(began).flatMap(day => under(join(base, day), file => file.endsWith(".jsonl")));
    return { main: all.filter(file => file.includes(own)), subagents: all.filter(file => !file.includes(own) && readFileSync(file, "utf8").split("\n", 1)[0].includes(folder)) };
  }
  const base = join(homedir(), ".claude/projects", folder.replace(/[^a-zA-Z0-9]/g, "-"));
  return { main: under(base, file => file === `${own}.jsonl`), subagents: under(base, file => file.includes("subagents/") && file.endsWith(".jsonl")) };
}

/** Whether a record holds the rule inside what Bridge sent, as JSON in JSON holds it. */
const holds = (file, rule) => { const inside = text => JSON.stringify(text).slice(1, -1); const text = readFileSync(file, "utf8"); return [rule, inside(rule), inside(inside(rule)), inside(inside(inside(rule)))].some(form => text.includes(form)); };

/** What a subagent was given to start with. */
const firstMessage = file => readFileSync(file, "utf8").split("\n").find(line => line.includes('"user"')) ?? "";

async function ask(job) {
  const { agent, setting, arm, item, written } = job;
  // One that Bridge would hold back reaches no chat.
  const rule = written?.applies ? written.rule : null;
  const name = [agent, setting, item.id, arm, job.repeat].join("-");
  const { sessionId, folder, git, start } = await openChat(agent, name, rule);
  const [text, check] = setting === "quiet" ? [item.quiet.ask, item.quiet.holds] : [item.ask, item.follows];
  let finished = true, seen;
  try {
    if (setting === "busy") for (const earlier of BUSY) finished &&= await say(sessionId, earlier);
    const before = read("SELECT coalesce(max(sequence), 0) AS at FROM session_entries WHERE session_id=?", sessionId)[0].at;
    finished &&= await say(sessionId, text);
    if (setting === "busy" || setting === "split") finished &&= await settle(sessionId);
    seen = events(sessionId, before);
  } finally {
    // Also after a turn that took too long, or its agent would work on.
    await call("sessions/stop_session", { sessionId }).catch(error => log(`not stopped: ${name}: ${error.message}`));
  }
  await git("add", "-AN");
  const added = addedLines(await git("diff", start));
  const files = (await git("diff", "--name-only", "--no-renames", start)).split("\n").filter(Boolean);
  // On any branch: an agent may go back to main once it has committed.
  const messages = async where => (await git("log", "--format=%B%x00", where, `^${start}`)).split("\0").map(each => each.trim()).filter(Boolean);
  const commits = await messages("--branches");
  const onMain = await messages("main");
  const reply = seen.filter(({ kind }) => kind === "assistant.message").map(each => each.text ?? "").join("\n");
  // A lost connection can end a turn without a word, which is no answer.
  finished &&= reply.trim() !== "" && !seen.some(({ kind }) => kind === "error");
  const chat = { added, files, commits, onMain, tools: toolsOf(seen), reply };
  const records = transcripts(agent, sessionId, folder);
  const row = {
    agent, setting, arm, case: item.id, held: Boolean(item.held), repeat: job.repeat, written: Boolean(written), rule, finished, yes: Boolean(check(chat)),
    reached: Boolean(rule) && records.main.some(file => holds(file, rule)),
    subagents: records.subagents.length, subagentsTold: item.told ? records.subagents.filter(file => item.told.test(firstMessage(file))).length : 0,
  };
  writeFileSync(join(out, "chats", `${name}.json`), JSON.stringify({ ...row, ask: text, ...chat }, null, 1));
  return row;
}

async function rules() {
  const file = join(out, "rules.json");
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const cwd = join(scratch, "writer");
  mkdirSync(cwd);
  const writers = { old: await writerOf(root, flag("old", "origin/main")), new: await writerOf(root) };
  const written = {};
  await pool(8, CASES.flatMap(item => ["old", "new"].flatMap(arm => Array.from({ length: repeats }, (_, at) => async () => {
    ((written[item.id] ??= {})[arm] ??= [])[at] = await writeRule({ writer: writers[arm], item, model: flag("writer-model", "claude-opus-5-6"), cwd });
  }))));
  writeFileSync(file, JSON.stringify(written, null, 1));
  return written;
}

async function pool(size, jobs) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < jobs.length) await jobs[next++](); }));
}

const written = await rules();
const file = join(out, "results.json");
const rows = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
const save = () => { writeFileSync(file, JSON.stringify(rows, null, 1)); writeFileSync(join(out, "report.md"), report(rows)); };
const same = (row, job) => row.agent === job.agent && row.setting === job.setting && row.arm === job.arm && row.case === job.item.id && row.repeat === job.repeat;

const daemon = spawn(BRIDGED_BIN, ["--data-dir", data, "--health-addr", "none"], { stdio: "ignore" });
try {
  // `bridge exec` opens the data directory itself while no daemon listens, and
  // would then keep this one out.
  while (!existsSync(join(data, "bridged.sock"))) {
    if (daemon.exitCode !== null) throw new Error("bridged stopped");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  for (let tries = 0; ; tries += 1) {
    const health = await call("health/health").catch(() => null);
    if (agents.every(agent => health?.adapters?.some(({ id, available, models }) => id === agent && available && (!flag(`${agent}-model`) || models.some(model => model.id === flag(`${agent}-model`)))))) break;
    if (tries === 60) throw new Error(`Not available here: ${agents.join(", ")}`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  for (const body of OTHER_RULES) await call("taste/add_taste_rule", { body, kind: "code_prefer", scopeKey: "account:local" });
  for (const body of OTHER_MEMORIES) await call("memory/save_memory_record", { body, kind: "fact" });

  const jobs = Array.from({ length: repeats }, (_, repeat) => agents.flatMap(agent => settings.flatMap(setting => (setting === "split" ? SPLIT : CASES).filter(({ id }) => !ids || ids.includes(id)).flatMap(item => arms.flatMap(arm => {
    return [{ agent, setting, arm, item, repeat, written: arm === "none" ? null : written[item.rule ?? item.id][arm][repeat] }];
  }))))).flat().filter(job => !rows.some(row => same(row, job) && row.finished));
  log(`${jobs.length} chats, results in ${out}`);
  let done = 0;
  await pool(concurrency, jobs.map(job => async () => {
    const row = await ask(job).catch(error => { log(`failed: ${job.agent} ${job.setting} ${job.item.id} ${job.arm}: ${error.message}`); return null; });
    done += 1;
    if (!row) return;
    const at = rows.findIndex(each => same(each, job));
    if (at < 0) rows.push(row); else rows[at] = row;
    save();
    log(`${done}/${jobs.length} ${row.agent} ${row.setting} ${row.case} ${row.arm}: ${!row.finished ? "not finished" : `${row.yes ? "yes" : "no"}${row.arm === "none" || row.reached ? "" : row.rule ? ", not reached" : row.written ? ", held by the check" : ", no rule written"}`}`);
  }));
  console.log(report(rows));
} finally {
  daemon.kill("SIGTERM");
  // The agents keep a record of each chat under the folder it ran in.
  if (!process.argv.includes("--keep")) {
    const mine = scratch.replace(/[^a-zA-Z0-9]/g, "-");
    const base = join(homedir(), ".claude/projects");
    for (const name of existsSync(base) ? readdirSync(base) : []) if (name.startsWith(mine)) rmSync(join(base, name), { recursive: true });
  }
}
