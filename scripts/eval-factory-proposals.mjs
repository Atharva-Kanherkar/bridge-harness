#!/usr/bin/env node
// Run the Factory proposal eval against a real harness.
//
//   bun run eval:factory-proposals -- --harness claude [--model sonnet]
//       [--mode reply|tool] [--instructions generated|minimal]
//       [--ids single-typo,take-offline] [--repairs 2] [--concurrency 3]
//
// Each case gives the model Bridge's generated instructions
// (factory/proposal_instructions) and a goal, in a fresh empty directory
// with no file, shell or web tools. Its reply is checked through
// `bridge exec --method factory/proposal_check`, the same reading recording
// it does. On problems the repair prompt goes back in the same session, up
// to --repairs times. In tool mode the Bridge MCP server is attached with
// BRIDGE_MCP_FACTORY=1, so the model can check its reply itself first.
// `--instructions minimal` swaps the generated instructions for a one-line
// description, the baseline they improve on.
//
// Needs `cargo build -p bridged -p bridge-client` first. Bridge itself runs
// in a throwaway data dir with a clean environment; the harness CLIs run
// with your own sign-in. Results land in testing/evals/factory-proposals/
// results/ (gitignored), with every failing reply as a corpus candidate.
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { aggregate, scoreCase } from "./eval-factory-proposals/score.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const harness = flag("harness", "claude");
const model = flag("model", undefined);
const mode = flag("mode", "reply");
const repairs = Number(flag("repairs", "2"));
const concurrency = Number(flag("concurrency", "3"));
const ids = flag("ids", undefined)?.split(",");
const instructionSet = flag("instructions", "generated");
if (!["generated", "minimal"].includes(instructionSet)) throw new Error(`--instructions is generated or minimal, not ${instructionSet}`);
if (!["reply", "tool"].includes(mode)) throw new Error(`--mode is reply or tool, not ${mode}`);

/** A built binary, copied aside so a concurrent cargo build can't relink it mid-run. */
function pinned(name, explicit) {
  const target = explicit ? undefined : JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", join(root, "src-tauri/Cargo.toml")], { encoding: "utf8" })).target_directory;
  const binary = explicit ? resolve(explicit) : join(target, "debug", name);
  if (!existsSync(binary)) throw new Error(`build it first: cargo build -p bridged -p bridge-client (looked for ${binary})`);
  const copy = join(mkdtempSync(join(tmpdir(), "factory-eval-bin-")), name);
  copyFileSync(binary, copy);
  chmodSync(copy, 0o755);
  return copy;
}

function run(command, commandArgs, options = {}) {
  return new Promise(done => {
    const child = spawn(command, commandArgs, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 600_000);
    child.on("error", error => { clearTimeout(timer); done({ code: -1, stdout, stderr: `${stderr}${error.message}` }); });
    child.on("close", code => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
}

const lines = text => text.split("\n").map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

// --- Bridge, sandboxed ------------------------------------------------------

const bridge = pinned("bridge", flag("bridge", undefined));
const bridged = pinned("bridged", flag("bridged", undefined));
// A test may leave a stub in target/debug; refuse to run on one.
for (const binary of [bridge, bridged]) {
  if (statSync(binary).size < 1_000_000) throw new Error(`${binary} is not a real build (${statSync(binary).size} bytes); rebuild with cargo build -p bridged -p bridge-client`);
}
const sandbox = mkdtempSync(join(tmpdir(), "factory-eval-home-"));
const dataDir = join(sandbox, "data");
mkdirSync(dataDir);
// A clean environment: nothing of the real Bridge, keychain-free.
const bridgeEnv = { HOME: sandbox, PATH: "/usr/bin:/bin", TMPDIR: tmpdir() };

// One check at a time: each `bridge exec` hosts the daemon for the data dir.
let queue = Promise.resolve();
function exec(method, params) {
  const call = queue.then(async () => {
    const { stdout, stderr } = await run(bridge, ["exec", "--json", "--data-dir", dataDir, "--method", method, "--params", JSON.stringify(params)], { env: bridgeEnv, cwd: sandbox });
    const event = lines(stdout).find(line => line.type === "result" || line.type === "error");
    if (event?.type !== "result") throw new Error(`${method}: ${JSON.stringify(event) ?? stderr.slice(-300)}`);
    return event.result;
  });
  queue = call.catch(() => {});
  return call;
}

// --- Harnesses -------------------------------------------------------------

// The harness CLIs keep your sign-in but nothing that points at a Bridge.
const harnessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("BRIDGE_")));
const factoryServer = { command: bridged, args: ["--bridge-mcp-visualize"], env: { BRIDGE_MCP_FACTORY: "1" } };

async function claudeTurn(prompt, system, session, cwd) {
  const servers = mode === "tool" ? { bridge: { type: "stdio", ...factoryServer } } : {};
  const commandArgs = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: servers }),
    "--append-system-prompt", system, "--setting-sources", "project",
    "--disallowedTools", "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task,Agent,Read,Glob,Grep,TodoWrite", "--max-turns", "10"];
  if (mode === "tool") commandArgs.push("--allowedTools", "mcp__bridge__factory_check_proposal");
  if (session) commandArgs.push("--resume", session);
  if (model) commandArgs.push("--model", model);
  const { code, stdout, stderr } = await run("claude", commandArgs, { cwd, env: harnessEnv });
  let result;
  let reply = "";
  let checks = 0;
  let connected = mode !== "tool";
  for (const event of lines(stdout)) {
    if (event.type === "result") result = event;
    if (event.type === "system" && event.subtype === "init" && mode === "tool") {
      connected = (event.mcp_servers ?? []).some(server => server.name === "bridge" && server.status === "connected");
    }
    for (const part of event.message?.content ?? []) {
      if (part.type === "text" && event.type === "assistant") reply = part.text;
      if (part.type === "tool_use" && part.name === "mcp__bridge__factory_check_proposal") checks += 1;
    }
  }
  const failed = code !== 0 || !result || result.is_error;
  // Without the server the model can't check, so the run says nothing
  // about tool mode.
  const error = !connected && !session
    ? "the bridge MCP server was not connected"
    : failed ? `exit ${code}; ${result ? String(result.result ?? result.subtype).slice(0, 200) : "no result"}; ${stderr.slice(-200)}` : undefined;
  return { reply: typeof result?.result === "string" && result.result ? result.result : reply, session: result?.session_id ?? session, checks, error };
}

async function codexTurn(prompt, system, session, cwd) {
  const commandArgs = ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-c", 'approval_policy="never"', "-c", `developer_instructions=${JSON.stringify(system)}`];
  if (mode === "tool") {
    commandArgs.push("-c", `mcp_servers.bridge.command=${JSON.stringify(bridged)}`, "-c", 'mcp_servers.bridge.args=["--bridge-mcp-visualize"]',
      "-c", 'mcp_servers.bridge.env={BRIDGE_MCP_FACTORY="1"}');
  }
  if (model) commandArgs.push("-m", model);
  if (session) commandArgs.push("resume", session);
  commandArgs.push(prompt);
  const { code, stdout, stderr } = await run("codex", commandArgs, { cwd, env: harnessEnv });
  let reply = "";
  let thread = session;
  let completed = false;
  let failure = "";
  let checks = 0;
  for (const event of lines(stdout)) {
    if (event.type === "thread.started") thread = event.thread_id;
    if (event.type === "turn.completed") completed = true;
    if (event.type === "turn.failed" || event.type === "error") failure = JSON.stringify(event).slice(0, 200);
    const item = event.item ?? {};
    if (event.type === "item.completed" && item.type === "agent_message") reply = item.text ?? reply;
    if (event.type === "item.completed" && item.type === "mcp_tool_call" && item.tool === "factory_check_proposal") checks += 1;
  }
  const serverFailed = mode === "tool" && /MCP client for `?bridge`? failed|bridge.*failed to start/i.test(stderr);
  const error = serverFailed
    ? "the bridge MCP server failed to start"
    : code !== 0 || !completed || failure ? `exit ${code}; ${failure || "no turn.completed"}; ${stderr.slice(-200)}` : undefined;
  return { reply, session: thread, checks, error };
}

async function opencodeTurn(prompt, system, session, cwd) {
  const mcp = mode === "tool" ? { bridge: { type: "local", command: [bridged, "--bridge-mcp-visualize"], environment: factoryServer.env, enabled: true } } : {};
  const commandArgs = ["run", "--format", "json"];
  if (session) commandArgs.push("--session", session);
  if (model) commandArgs.push("--model", model);
  commandArgs.push(session ? prompt : `${system}\n\n${prompt}`);
  const { code, stdout, stderr } = await run("opencode", commandArgs, { cwd, env: { ...harnessEnv, OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp, instructions: [] }) } });
  let reply = "";
  let id = session;
  let failure = "";
  let checks = 0;
  for (const event of lines(stdout)) {
    if (event.type === "error") failure = JSON.stringify(event).slice(0, 200);
    id = event.sessionID ?? event.part?.sessionID ?? id;
    const part = event.part ?? {};
    if (part.type === "text" && part.text) reply = part.text;
    if (part.type === "tool" && part.tool === "bridge_factory_check_proposal" && part.state?.status === "completed") checks += 1;
  }
  const error = code !== 0 || failure ? `exit ${code}; ${failure}; ${stderr.slice(-200)}` : undefined;
  return { reply, session: id, checks, error };
}

const turn = { claude: claudeTurn, codex: codexTurn, opencode: opencodeTurn }[harness];
if (!turn) throw new Error(`unknown harness ${harness}`);

// --- Cases -----------------------------------------------------------------

let cases = JSON.parse(readFileSync(join(root, "testing/evals/factory-proposals/cases.json"), "utf8"));
if (ids) cases = cases.filter(testCase => ids.includes(testCase.id));

const instructions = {};
for (const kind of ["blueprint", "prototypeTake"]) instructions[kind] = (await exec("factory/proposal_instructions", { kind })).instructions;
// The baseline: what a hand-written prompt typically says.
const MINIMAL = {
  blueprint: "Reply with a Blueprint as JSON in a ```bridge-factory-blueprint fenced block: version 1, title, goal, summary, and tasks, each with a key, title, risk (low, medium, high or critical) and dependsOn.",
  prototypeTake: "Reply with a prototype take as JSON in a ```bridge-factory-prototype fenced block: version 1, title, summary, approach, tradeoffs and estimatedTasks.",
};
if (instructionSet === "minimal") Object.assign(instructions, MINIMAL);

function promptFor(testCase) {
  const ask = testCase.kind === "blueprint" ? "Write the Blueprint for this goal." : "Write one prototype take for this goal.";
  return `The person's goal:\n${testCase.goal}\n\n${ask}`;
}

async function runCase(testCase) {
  const cwd = mkdtempSync(join(tmpdir(), `factory-eval-${testCase.id}-`));
  const system = instructions[testCase.kind];
  const attempts = [];
  let answer = await turn(promptFor(testCase), system, undefined, cwd);
  for (let round = 0; round <= repairs; round += 1) {
    if (answer.error) return { testCase, attempts, error: answer.error };
    const result = await exec("factory/proposal_check", { kind: testCase.kind, reply: answer.reply });
    attempts.push({ ...result, reply: answer.reply, checks: answer.checks });
    if (result.valid || round === repairs) break;
    answer = await turn(result.repairPrompt, system, answer.session, cwd);
  }
  return { testCase, attempts };
}

const outcomes = [];
let next = 0;
async function worker() {
  while (next < cases.length) {
    const testCase = cases[next];
    next += 1;
    const outcome = await runCase(testCase).catch(error => ({ testCase, attempts: [], error: String(error) }));
    outcomes.push(outcome);
    const last = outcome.attempts.at(-1);
    const status = outcome.error ? `error: ${outcome.error.slice(0, 120)}` : last?.valid ? `valid after ${outcome.attempts.length - 1} repair(s)` : `invalid: ${last?.problems.map(note => note.code).join(", ")}`;
    console.log(`${testCase.id}: ${status}`);
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));

const scored = outcomes.filter(outcome => !outcome.error);
const scores = scored.map(outcome => scoreCase(outcome.testCase, outcome.attempts));
const summary = { harness, model: model ?? "default", mode, instructions: instructionSet, ...aggregate(scores), errored: outcomes.filter(outcome => outcome.error).map(outcome => ({ id: outcome.testCase.id, error: outcome.error })) };
summary.toolChecks = scored.reduce((sum, outcome) => sum + (outcome.attempts[0]?.checks ?? 0), 0);

const results = join(root, "testing/evals/factory-proposals/results");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const name = `${stamp}-${harness}-${(model ?? "default").replace(/[^a-z0-9.-]/gi, "_")}-${mode}-${instructionSet}`;
mkdirSync(join(results, "candidates"), { recursive: true });
writeFileSync(join(results, `${name}.json`), JSON.stringify({ summary, scores, outcomes: outcomes.map(({ testCase, attempts, error }) => ({ id: testCase.id, error, attempts })) }, null, 2));
// Every reply that was not accepted as written is a corpus candidate.
for (const outcome of scored) {
  outcome.attempts.forEach((attempt, index) => {
    if (!attempt.valid || attempt.repairs.length > 0) writeFileSync(join(results, "candidates", `${name}-${outcome.testCase.id}-${index}.md`), attempt.reply);
  });
}
console.log(JSON.stringify(summary, null, 2));
console.log(`results: ${join(results, `${name}.json`)}`);
