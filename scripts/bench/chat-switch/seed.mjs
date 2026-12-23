#!/usr/bin/env node
// Build the synthetic fixture the chat-switch benchmark runs against.
//
//   node scripts/bench/chat-switch/seed.mjs --bridged <path to bridged> --out <dir>
//       [--files 20000] [--long-turns 450] [--medium 10] [--medium-turns 40]
//
// Writes, under <dir>:
//   repo/   a scratch Git repository with many tracked files and an untracked
//           build directory, so Git reads cost what they cost in a large checkout
//   data/   a bench data directory: one workspace on that repository and the
//           fixture chats below, every message synthetic
//   home/   the HOME the bench daemon runs under (empty: no provider accounts)
//   fixture.json  session ids by fixture name and the size of each
//
// Fixtures: `long` (many turns of tool-heavy history), `medium-NN`, `busy`
// (moderate history; the runner streams into it), `new` (no messages) and
// `media` (attached images, diagrams and visuals that take their height late).
// Every chat's newest assistant reply carries a `[[bench:<name>:last]]` marker
// the runner waits for, and nothing else in it means anything.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { startDaemon, stopDaemon } from "./rpc.mjs";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : fallback;
};
const bridged = flag("--bridged");
const out = resolve(flag("--out", join(process.env.HOME, ".cache/chat-bench/fixture")));
const FILES = Number(flag("--files", 20000));
const LONG_TURNS = Number(flag("--long-turns", 450));
const MEDIUM = Number(flag("--medium", 10));
const MEDIUM_TURNS = Number(flag("--medium-turns", 40));
const BUSY_TURNS = Number(flag("--busy-turns", 40));
if (!bridged) throw new Error("--bridged <path> is required");

// Deterministic content: the same seed gives byte-identical fixtures.
let state = 0x9e3779b9;
function random() {
  state ^= state << 13; state >>>= 0;
  state ^= state >> 17;
  state ^= state << 5; state >>>= 0;
  return state / 0x100000000;
}
const VOCAB = "agent build cache change check commit config daemon diff entry error event file fixture forest git handler index layout merge module output page parser patch path policy render request result review row scope script session snapshot source state stream table test token transcript turn update view window worker workspace".split(" ");
function sentence(words) {
  const parts = [];
  for (let index = 0; index < words; index += 1) parts.push(VOCAB[Math.floor(random() * VOCAB.length)]);
  const text = parts.join(" ");
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
}
function prose(sentences) {
  const out = [];
  for (let index = 0; index < sentences; index += 1) out.push(sentence(8 + Math.floor(random() * 10)));
  return out.join(" ");
}
function codeBlock(lines) {
  const body = [];
  for (let index = 0; index < lines; index += 1) body.push(`  const ${VOCAB[index % VOCAB.length]}${index} = read("${VOCAB[(index * 7) % VOCAB.length]}");`);
  return `\`\`\`ts\nfunction step() {\n${body.join("\n")}\n}\n\`\`\``;
}
function output(lines) {
  const body = [];
  for (let index = 0; index < lines; index += 1) body.push(`${String(index).padStart(4, "0")} ${sentence(9)}`);
  return body.join("\n");
}

function makeRepo(path) {
  if (existsSync(join(path, ".git"))) return;
  mkdirSync(path, { recursive: true });
  for (let index = 0; index < FILES; index += 1) {
    const dir = join(path, "src", `pkg${index % 200}`, `mod${Math.floor(index / 200) % 25}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `file${index}.ts`), `export const value${index} = ${index};\n`);
  }
  const git = (...args) => execFileSync("git", args, { cwd: path, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "bench", GIT_AUTHOR_EMAIL: "bench@example.invalid", GIT_COMMITTER_NAME: "bench", GIT_COMMITTER_EMAIL: "bench@example.invalid" } });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "bench fixture");
  // Untracked build output, the shape that made `git status` slow in #1536.
  for (let index = 0; index < 3000; index += 1) {
    const dir = join(path, "target", `out${index % 30}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `artifact${index}.o`), "x".repeat(64));
  }
}

/** One turn's entries, in the kinds and payload shapes real Claude turns store. */
function turnEntries(name, turn, last) {
  const turnId = `${name}-turn-${turn}`;
  const marker = last ? ` [[bench:${name}:last]]` : "";
  const entries = [
    ["turn.started", { status: "working", data: { turnId, turnIndex: turn } }],
    ["user.message", { role: "user", status: "completed", text: `${prose(2 + Math.floor(random() * 3))} [[bench:${name}:u${turn}]]`, data: { delivery: "direct" } }],
    ["session.status", { status: "requesting", data: { type: "system", subtype: "status", status: "requesting" } }],
    ["reasoning.completed", { status: "completed", text: prose(4), data: {} }],
  ];
  const commands = 3 + Math.floor(random() * 3);
  for (let index = 0; index < commands; index += 1) {
    const callId = `${turnId}-cmd-${index}`;
    const command = `bun run check --filter ${VOCAB[Math.floor(random() * VOCAB.length)]}`;
    entries.push(["command.started", { itemId: callId, status: "inProgress", title: command, data: { type: "tool_use", id: callId, name: "Bash", input: { command }, phase: "running", command } }]);
    entries.push(["command.completed", { itemId: callId, status: "completed", text: "", data: { tool_use_id: callId, type: "tool_result", content: "", is_error: false, durationMs: 400 + Math.floor(random() * 4000), command, aggregatedOutput: output(30 + Math.floor(random() * 60)) } }]);
  }
  entries.push(["assistant.message", { itemId: `${turnId}-reply`, role: "assistant", status: "completed", text: `${prose(5)}\n\n${codeBlock(6 + Math.floor(random() * 10))}\n\n${prose(4)} [[bench:${name}:t${turn}]]${marker}`, data: {} }]);
  entries.push(["turn.completed", { status: "completed", data: { result: "success" } }]);
  return entries;
}

/** A new chat's one turn, heavy with tool output: past a history page's 1 MB,
 *  yet a few rows on screen, so there is nothing to scroll. */
function heavyTurnEntries(name) {
  const turnId = `${name}-turn-1`;
  const entries = [
    ["user.message", { role: "user", status: "completed", text: `${sentence(12)} [[bench:${name}:u1]]`, data: { delivery: "direct" } }],
    ["turn.started", { status: "working", data: { turnId, turnIndex: 1 } }],
  ];
  for (let index = 0; index < 24; index += 1) {
    const callId = `${turnId}-cmd-${index}`;
    const command = `bun run check --step ${index}`;
    entries.push(["command.started", { itemId: callId, status: "inProgress", title: command, data: { type: "tool_use", id: callId, name: "Bash", input: { command }, phase: "running", command } }]);
    entries.push(["command.completed", { itemId: callId, status: "completed", text: "", data: { tool_use_id: callId, type: "tool_result", content: "", is_error: false, durationMs: 900, command, aggregatedOutput: output(1200) } }]);
  }
  entries.push(["assistant.message", { itemId: `${turnId}-reply`, role: "assistant", status: "completed", text: `${sentence(12)} [[bench:${name}:last]]`, data: {} }]);
  entries.push(["turn.completed", { status: "completed", data: { result: "success" } }]);
  return entries;
}

/** A PNG of this size, one flat color with a lighter band, as a data URI. */
function png(width, height, [red, green, blue]) {
  const chunk = (type, body) => {
    const data = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(data));
    return Buffer.concat([size, data, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = 1 + width * 3;
  const pixels = Buffer.alloc(line * height);
  for (let y = 0; y < height; y += 1) {
    const lift = Math.floor(y / 24) % 2 ? 24 : 0;
    for (let x = 0; x < width; x += 1) pixels.set([Math.min(255, red + lift), Math.min(255, green + lift), Math.min(255, blue + lift)], y * line + 1 + x * 3);
  }
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

/** A visual whose content arrives late, so its height does too. */
const lateVisual = turn => `<!doctype html><html><body style="margin:0;font:14px system-ui"><h3 style="margin:0 0 8px">Visual ${turn}</h3><div id="rows"></div><script>setTimeout(()=>{document.getElementById("rows").innerHTML=Array.from({length:${6 + turn % 5}},(_,i)=>'<p style="margin:0;padding:12px;border-top:1px solid #8884">Row '+(i+1)+'</p>').join("")},400)</script></body></html>`;

const lateDiagram = turn => `\`\`\`mermaid\nflowchart TD\n${Array.from({ length: 4 + turn % 4 }, (_, index) => `  s${index}["${VOCAB[(turn * 5 + index) % VOCAB.length]} ${turn}"] --> s${index + 1}["${VOCAB[(turn * 5 + index + 1) % VOCAB.length]} ${turn}"]`).join("\n")}\n\`\`\``;

/** One turn whose content takes its height late: an attached image, then a
 *  diagram, a visual or code. The last turn is a group of plain commands and a
 *  short reply, so the group is folded and on screen with the newest message. */
function mediaTurnEntries(name, turn, last) {
  const turnId = `${name}-turn-${turn}`;
  const sizes = [[640, 360], [300, 520], [1200, 500], [420, 420]];
  const [width, height] = sizes[turn % sizes.length];
  const attachments = last ? [] : [{ dataUri: png(width, height, [60 + (turn * 37) % 140, 80 + (turn * 53) % 120, 120 + (turn * 29) % 100]) }];
  const entries = [
    ["turn.started", { status: "working", data: { turnId, turnIndex: turn } }],
    ["user.message", { role: "user", status: "completed", text: `${sentence(12)} [[bench:${name}:u${turn}]]`, data: { delivery: "direct", attachments } }],
  ];
  for (let index = 0; index < (last ? 8 : 2); index += 1) {
    const callId = `${turnId}-cmd-${index}`;
    const name = VOCAB[(turn + index) % VOCAB.length];
    const command = last ? `./scripts/${name}.sh --all` : `bun run check --filter ${name}`;
    entries.push(["command.started", { itemId: callId, status: "inProgress", title: command, data: { type: "tool_use", id: callId, name: "Bash", input: { command }, phase: "running", command } }]);
    entries.push(["command.completed", { itemId: callId, status: "completed", text: "", data: { tool_use_id: callId, type: "tool_result", content: "", is_error: false, durationMs: 800, command, aggregatedOutput: output(20) } }]);
  }
  if (!last && turn % 3 === 1) {
    const callId = `${turnId}-visual`;
    const call = { type: "tool_use", id: callId, name: "mcp__bridge__html_render", input: { title: `Visual ${turn}`, height: 160, html: lateVisual(turn) } };
    entries.push(["tool.started", { itemId: callId, status: "inProgress", title: "html_render", data: { ...call, phase: "running" } }]);
    entries.push(["tool.completed", { itemId: callId, status: "completed", text: "", data: { ...call, tool_use_id: callId, content: "Shown.", is_error: false } }]);
  }
  const middle = last ? "" : turn % 3 === 0 ? `\n\n${lateDiagram(turn)}` : turn % 3 === 2 ? `\n\n${codeBlock(12)}` : "";
  entries.push(["assistant.message", { itemId: `${turnId}-reply`, role: "assistant", status: "completed", text: `${prose(last ? 5 : 3)}${middle}${last ? "" : `\n\n${prose(2)}`} [[bench:${name}:t${turn}]]${last ? ` [[bench:${name}:last]]` : ""}`, data: {} }]);
  entries.push(["turn.completed", { status: "completed", data: { result: "success" } }]);
  return entries;
}

const TURN_ENTRIES = { heavy: heavyTurnEntries, media: mediaTurnEntries };

function writeHistory(db, sessionId, name, turns, columns) {
  const start = Date.parse("2026-12-01T00:00:00.000Z");
  let sequence = 0;
  let parent = null;
  let bytes = 0;
  const insert = db.prepare(`INSERT INTO session_entries (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
  db.exec("BEGIN");
  for (let turn = 1; turn <= turns; turn += 1) {
    for (const [kind, body] of (TURN_ENTRIES[name] ?? turnEntries)(name, turn, turn === turns)) {
      sequence += 1;
      const id = `${name}-e${sequence}`;
      const payload = JSON.stringify({ protocolVersion: 2, itemId: null, role: null, title: null, text: null, providerMeta: { adapter: "claude" }, ...body });
      bytes += payload.length;
      const createdAt = new Date(start + sequence * 1000).toISOString();
      const values = { id, session_id: sessionId, parent_entry_id: parent, sequence, semantic_schema_version: 1, kind, payload, provider_event_id: null, context_visibility: "eligible", token_estimate: Math.ceil(payload.length / 4), created_at: createdAt };
      insert.run(...columns.map(column => values[column] ?? null));
      parent = id;
    }
  }
  if (parent) {
    db.prepare("INSERT INTO session_heads (session_id, active_entry_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET active_entry_id=excluded.active_entry_id, updated_at=excluded.updated_at")
      .run(sessionId, parent, new Date(start + sequence * 1000).toISOString());
  }
  db.exec("COMMIT");
  return { entries: sequence, payloadBytes: bytes, turns };
}

async function main() {
  rmSync(join(out, "data"), { recursive: true, force: true });
  rmSync(join(out, "home"), { recursive: true, force: true });
  mkdirSync(join(out, "data"), { recursive: true });
  mkdirSync(join(out, "bin"), { recursive: true });
  const nodeLink = join(out, "bin", "node");
  if (!existsSync(nodeLink)) symlinkSync(process.execPath, nodeLink);
  const repo = join(out, "repo");
  console.log(`repo: ${FILES} tracked files`);
  makeRepo(repo);
  const dataDir = join(out, "data");

  const logPath = flag("--log");
  const daemon = await startDaemon({ bridged, root: out, dataDir, log: logPath ? openSync(logPath, "w") : undefined });
  const { client } = daemon;
  let state = await client.result("workspaces/create_workspace", { title: "bench-repo" });
  const workspace = state.workspaces.find(item => item.title === "bench-repo");
  state = await client.result("workspaces/connect_workspace_folder", { workspaceId: workspace.id, path: repo });
  if (state?.workspaces && !state.workspaces.some(item => item.id === workspace.id && item.path)) throw new Error("the bench workspace did not connect to its folder");
  await stopDaemon(daemon);

  // Chats are written straight into the store, the way the daemon's own tests
  // seed them: creating one through the daemon needs a working provider, and
  // the bench must never start one. `claude` is only a label here.
  const names = ["long", ...Array.from({ length: MEDIUM }, (_, index) => `medium-${String(index + 1).padStart(2, "0")}`), "busy", "new", "heavy", "media"];
  const ids = Object.fromEntries(names.map(name => [name, `bench-${name}`]));
  const harness = "claude";
  const db = new DatabaseSync(join(dataDir, "bridge.db"));
  const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all();
  const sessionValues = (name, index) => ({
    id: ids[name], workspace_id: workspace.id, harness, label: `Bench ${name}`, title: `Bench ${name}`, title_source: "user",
    status: "ready", metric_source: "reported", kind: "direct", cwd: repo,
    started_at: new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 60_000).toISOString(),
    created_at: new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 60_000).toISOString(),
  });
  const missing = sessionColumns.filter(column => column.notnull && column.dflt_value === null && !column.pk && !(column.name in sessionValues("long", 0)));
  if (missing.length) throw new Error(`sessions needs columns the seeder does not fill: ${missing.map(column => column.name).join(", ")}`);
  const known = sessionColumns.map(column => column.name).filter(name => name in sessionValues("long", 0));
  const insertSession = db.prepare(`INSERT INTO sessions (${known.join(",")}) VALUES (${known.map(() => "?").join(",")})`);
  // Oldest first. The sidebar folds a project's oldest chats under "Show
  // more"; `busy` is the one the runner never clicks.
  const age = ["heavy", "media", "busy", "new", ...names.filter(name => name.startsWith("medium-")), "long"];
  names.forEach(name => {
    const values = sessionValues(name, age.indexOf(name));
    insertSession.run(...known.map(column => values[column]));
  });
  const columns = db.prepare("PRAGMA table_info(session_entries)").all().map(row => row.name);
  const sizes = {};
  const turnsFor = name => name === "long" ? LONG_TURNS : name === "busy" ? BUSY_TURNS : name === "new" ? 0 : name === "heavy" ? 1 : name === "media" ? 30 : MEDIUM_TURNS;
  for (const name of names) {
    sizes[name] = turnsFor(name) ? writeHistory(db, ids[name], name, turnsFor(name), columns) : { entries: 0, payloadBytes: 0, turns: 0 };
    console.log(`${name.padEnd(10)} ${String(sizes[name].entries).padStart(6)} entries ${(sizes[name].payloadBytes / 1e6).toFixed(2)} MB`);
  }
  db.close();
  writeFileSync(join(out, "fixture.json"), JSON.stringify({ workspaceId: workspace.id, repo, harness, sessions: ids, sizes, files: FILES }, null, 2));
  console.log(`fixture written to ${out}`);
}

main().catch(error => { console.error(error); process.exit(1); });
