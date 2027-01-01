// Runs the program that is put on every computer, for real, in a scratch home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const program = path.join(import.meta.dirname, "../src/computer/bridge.py.txt");
let home;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "bridge-computer-"));
  await mkdir(path.join(home, "project"));
  await mkdir(path.join(home, "bin"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

const environment = extra => ({ PATH: `${home}/bin:${process.env.PATH}`, HOME: home, ...extra });

/** The program, with its memory-only folder moved into the scratch home. */
async function bridge(args, env = {}) {
  const copy = path.join(home, "bridge.py");
  await writeFile(copy, (await readFile(program, "utf8")).replaceAll('Path("/run/bridge")', `Path("${home}/keys")`).replace('"/.fly/run/egress/extra-ca.pem"', `"${home}/network.pem"`).replace('"/opt/bridge/servers"', `"${home}/servers"`).replace('"/opt/bridge/codex"', `"${home}/codex"`).replace("time.sleep(0.5)", "time.sleep(0.05)"));
  try {
    const { stdout, stderr } = await run("python3", ["-I", copy, ...args], { env: environment(env), cwd: path.join(home, "project") });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
const git = (...args) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: path.join(home, "project"), env: environment() });
const look = async (offset = 0) => JSON.parse((await bridge(["_poll", String(offset)])).stdout);

test("asks reach Bridge once and leave the outbox when handled", async () => {
  assert.equal((await bridge(["need-key", "API_KEY", "to pay"])).code, 0);
  assert.equal((await bridge(["need-site", "api.example.com", "to pay"])).code, 0);
  assert.match((await bridge(["need-key", "--optional", "MAP_KEY", "to see the map"])).stdout, /does not wait for it/);
  assert.equal((await bridge(["step", "install", " System\n packages "])).code, 0);
  const { outbox } = await look();
  assert.deepEqual(outbox.map(({ id: _id, ...request }) => request), [
    { kind: "key", name: "API_KEY", why: "to pay" },
    { kind: "site", name: "api.example.com", why: "to pay" },
    { kind: "key", name: "MAP_KEY", why: "to see the map", optional: true },
    { kind: "step", step: "install", words: "System packages" },
  ]);
  for (const { id } of outbox) await bridge(["_reply", id]);
  assert.deepEqual((await look()).outbox, []);
});

test("browsers trust the certificate the computer has now, not the one it had when it was made", async () => {
  const log = path.join(home, "certutil.log");
  await writeFile(path.join(home, "bin/certutil"), `#!/bin/sh\necho "$@" >> ${log}\ncase "$*" in *" -N "*) touch ${home}/.pki/nssdb/cert9.db;; esac\n`);
  await chmod(path.join(home, "bin/certutil"), 0o755);
  await bridge(["_build"]);
  await assert.rejects(readFile(log), "nothing to trust on a computer without its own certificate");
  await writeFile(path.join(home, "network.pem"), "certificate");
  await bridge(["_build"]);
  await bridge(["_build"]);
  const done = (await readFile(log, "utf8")).trim().split("\n").map(line => line.split(" ")[2]);
  assert.deepEqual(done, ["-N", "-A", "-D", "-A"]);
});

test("refuses malformed asks without telling Bridge", async () => {
  for (const args of [["need-key", "a b", "x"], ["need-key", "A"], ["need-site", "http://x", "y"], ["need-site", "10.0.0.1", "y"], ["ask", "x"], ["step", "install"], ["step", "clean", "x"], ["step", "test", " "], ["save-setup", "missing.json"]]) {
    assert.notEqual((await bridge(args)).code, 0, args.join(" "));
  }
  assert.deepEqual((await look()).outbox, []);
});

test("a request that waits gets Bridge's answer and its exit code", async () => {
  await git("init", "-q");
  await writeFile(path.join(home, "setup.json"), '{"install":"x"}');
  const waiting = bridge(["save-setup", path.join(home, "setup.json")]);
  let outbox = [];
  while (outbox.length === 0) ({ outbox } = await look());
  assert.deepEqual(outbox[0].setup, { install: "x" });
  await bridge(["_reply", outbox[0].id], { BRIDGE_REPLY: JSON.stringify({ ok: false, message: "Not accepted." }) });
  const { code, stdout } = await waiting;
  assert.equal(code, 1);
  assert.equal(stdout.trim(), "Not accepted.");
});

const put = files => bridge(["_put"], { BRIDGE_PUT_0: btoa(JSON.stringify(files)) });

test("a build runs the install with the keys, stops at its first failure and keeps the end of its output", async () => {
  await mkdir(path.join(home, "keys"));
  await writeFile(path.join(home, "keys/keys.sh"), "export SHOP_KEY='it'\\''s $5'\n");
  const build = async install => {
    await put({ "~/.bridge/setup.json": { text: JSON.stringify({ install }) } });
    await bridge(["_build"]);
    return JSON.parse((await bridge(["_built"])).stdout);
  };
  assert.equal((await bridge(["_built"])).stdout.trim(), "null");
  const { code, tail } = await build('echo one\ntest "$SHOP_KEY" = "it\'s \\$5"\necho two');
  assert.deepEqual({ code, tail }, { code: 0, tail: "one\ntwo\n" });
  const broken = await build('echo one\ntest "$SHOP_KEY" = no\necho never');
  assert.deepEqual({ code: broken.code, tail: broken.tail }, { code: 1, tail: 'one\nfailed: test "$SHOP_KEY" = no\n' });
});

/** Stands in for the Bridge server: writes down what it is asked, and plays `script` as the answer to a message. */
const SERVER = String.raw`#!/usr/bin/env python3
import json, os, shutil, socket, sys, threading
home, data = os.environ["HOME"], sys.argv[2]
note = lambda kind, value: open(home + "/told", "a").write(json.dumps([kind, value]) + "\n")
note("env", dict(os.environ))
state = {"events": [], "status": "ready", "folder": None, "codex": [None, None] if os.path.exists(home + "/installed") else ["cannot_start", "Codex binary is not installed"], "looks": 0, "lists": 0}
os.makedirs(data, exist_ok=True)
open(data + "/daemon.token", "w").write("t")
door = socket.socket(socket.AF_UNIX); door.bind(data + "/bridged.sock"); door.listen()
def serve(method, params):
    if method in ("protocol/handshake", "sessions/start_chat_session"): return {}
    if method == "health/health":
        kind, reason = state["codex"]
        if reason and reason.endswith("starting"): state["codex"] = [None, None]
        state["looks"] += 1
        found = {"lastError": None if state["looks"] > 2 else "Claude discovery has not completed"}
        models = [{"id": name} for name in ("claude-opus-5-5", os.environ.get("ANTHROPIC_CUSTOM_MODEL_OPTION")) if name and state["looks"] > 2]
        codex = next((open(at + "/codex").read().split()[-1] for at in os.environ["PATH"].split(":") if os.path.isfile(at + "/codex") and at.startswith(home)), None)
        opencode = {"id": "opencode", "available": False, "unavailableKind": "not_ready", "unavailableReason": "OpenCode has no connected provider models selected"}
        if os.path.exists(home + "/opencode"): opencode = {"id": "opencode", "available": True, "modelCatalog": {"fetchedAt": 0, "lastError": "no answer" if state["lists"] else None} if os.path.exists(home + "/offline") else {"fetchedAt": state["lists"]}, "models": [{"id": "go/old"}] + [{"id": "go/new"}] * (state["lists"] > 1)}
        return {"adapters": [{"id": "claude", "available": True, "modelCatalog": found, "models": models}, {"id": "codex", "models": [{"id": name} for name in ("gpt-6-luna", codex)], "available": kind is None, "unavailableKind": kind, "unavailableReason": reason}, opencode]}
    if method == "health/refresh_model_catalogs": state["lists"] += 1
    if method == "agents/install_managed_agent":
        note("installs with", shutil.which("npm"))
        open(home + "/installed", "w").close()
    if method in ("state/get_state", "workspaces/create_workspace", "workspaces/connect_workspace_folder"):
        state["folder"] = params.get("path", state["folder"])
        return {"workspaces": [{"id": "w1", "path": state["folder"] or ""}]}
    if method in ("sessions/resolve_chat_settings", "sessions/create_configured_chat_session"): assert set(params["overrides"]["effort"]) == {"value"}, "effort is an object"
    if method == "sessions/resolve_chat_settings":
        model = params["overrides"]["model"]
        assert model["harness"] != "claude" or state["looks"] > 2 and model["model"] in (None, "claude-opus-5-5", os.environ.get("ANTHROPIC_CUSTOM_MODEL_OPTION")), "Selected model is unavailable"
        return {"revision": 7}
    if method == "sessions/create_configured_chat_session": return {"session": {"id": "s1"}}
    if method == "sessions/get_session": return {"session": {"status": state["status"]}}
    if method == "sessions/replay_session_events": return [e for e in state["events"] if e["sequence"] > params["afterSequence"]]
    if method == "sessions/send_turn":
        for event in json.load(open(home + "/script")): state["events"].append({"id": 100 + len(state["events"]), "sequence": len(state["events"]) + 1, **event})
        if not any(e["kind"] == "turn.completed" for e in state["events"]): state["status"] = "working"
    if method == "sessions/interrupt_turn": state["status"] = "ready"
    if method == "memory/list_memory_records": return {"records": [{"id": "r1", "body": "Prices are in cents", "kind": "fact", "rationale": "Said so", "provenance": "agent_proposal"}, {"id": "r2", "body": "x", "kind": "fact", "provenance": "dream"}]}
    return {}
def talk(link):
    lines = link.makefile("rwb")
    for line in lines:
        ask = json.loads(line)
        note(ask["method"], ask.get("params"))
        lines.write(json.dumps({"id": ask["id"], "result": serve(ask["method"], ask.get("params", {}))}).encode() + b"\n"); lines.flush()
while True: threading.Thread(target=talk, args=(door.accept()[0],), daemon=True).start()
`;

/** Bridge's own npm: brings a Codex that knows gpt-9, unless the computer is offline or that Codex does not start. */
const NPM = `#!/bin/sh
newest=$(cat "$HOME/newest" 2>/dev/null || echo 0.9.0)
if [ "$1" = view ]; then echo "$newest"; exit; fi
echo "$@" >> "$HOME/downloads"
mkdir -p "$3/node_modules/.bin" "$3/node_modules/@openai/codex"
printf '#!/bin/sh\n[ ! -e "$HOME/broken" ] # gpt-9' > "$3/node_modules/.bin/codex"
chmod +x "$3/node_modules/.bin/codex"
echo "{\\"version\\":\\"$newest\\"}" > "$3/node_modules/@openai/codex/package.json"
[ ! -e "$HOME/offline" ]
`;
const projectTool = (name, text) => writeFile(path.join(home, "bin", name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });

/** Runs one turn against the stand-in server, and gives what Bridge reads and what the server was told. */
async function turn(script, ask = {}, { agents = { env: {}, files: {} }, during = async () => {} } = {}) {
  const url = "https://example.com/server-";
  const place = path.join(home, "servers", createHash("sha256").update(url).digest("hex").slice(0, 12));
  await mkdir(path.join(place, "bin"), { recursive: true });
  await writeFile(path.join(place, "bin/bridged"), SERVER, { mode: 0o755 });
  await mkdir(path.join(place, "node/bin"), { recursive: true });
  await writeFile(path.join(place, "node/bin/npm"), NPM, { mode: 0o755 });
  await writeFile(path.join(place, "node/bin/node"), "#!/bin/sh\necho v22.0.0\n", { mode: 0o755 });
  await writeFile(path.join(home, "keys/agents.json"), JSON.stringify(agents));
  await writeFile(path.join(home, "script"), JSON.stringify(script));
  await writeFile(path.join(home, "told"), "");
  const options = { server: { url, protocol: { major: 1, minor: 1 } }, harness: "claude", model: null, effort: null, fresh: false, ...ask };
  await put({ "~/.bridge/turn/prompt": { text: "Do it" }, "~/.bridge/turn/ask.json": { text: JSON.stringify(options) } });
  assert.equal((await bridge(["_turn", "60"], { ANTHROPIC_API_KEY: "for the app", BRIDGE_PUT_0: "secret" })).code, 0);
  await during();
  let seen = await look();
  const end = Date.now() + 20_000;
  while (seen.exit === null && Date.now() < end) seen = await look();
  assert.notEqual(seen.exit, null, `the turn never ended: ${await readFile(path.join(home, ".bridge/turn/stderr"), "utf8")}`);
  const told = (await readFile(path.join(home, "told"), "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { ...seen, lines: seen.lines.map(line => JSON.parse(line)), told, asked: method => told.filter(([kind]) => kind === method).map(([, params]) => params) };
}
const DONE = { kind: "turn.completed", status: "completed" };
const codexTurn = model => turn([DONE], { harness: "codex", model });

describe("a turn", () => {
  beforeEach(async () => {
    await mkdir(path.join(home, "keys"));
    await writeFile(path.join(home, "keys/keys.sh"), "export SHOP_KEY='five'\n");
  });
  afterEach(async () => {
    const { pid } = JSON.parse(await readFile(path.join(home, "keys/server.json"), "utf8"));
    process.kill(pid);
  });

  test("runs in Bridge, with the person's sign-in and nothing else to sign in with", async () => {
    const agents = { env: { CLAUDE_CODE_OAUTH_TOKEN: "the plan" }, files: { "codex-auth.json": "{}" } };
    const { exit, asked, heard, codex } = await turn([DONE], { model: "claude-opus-5-6", effort: "low" }, { agents });
    assert.deepEqual({ exit, heard, codex }, { exit: 0, heard: true, codex: null });
    assert.deepEqual(asked("sessions/send_turn"), [{ sessionId: "s1", text: "Do it" }]);
    const [created] = asked("sessions/create_configured_chat_session");
    assert.equal(created.expectedRevision, 7);
    assert.deepEqual([created.overrides.access, created.overrides.createWorktree, created.overrides.model, created.overrides.effort], ["full", false, { harness: "claude", model: "claude-opus-5-6" }, { value: "low" }]);
    const env = asked("env").at(-1);
    assert.deepEqual([env.CLAUDE_CODE_OAUTH_TOKEN, env.ANTHROPIC_API_KEY, env.BRIDGE_PUT_0, env.SHOP_KEY], ["the plan", undefined, undefined, undefined]);
    assert.equal((await run("bash", ["-c", "echo $SHOP_KEY"], { env: { ...env, HOME: home } })).stdout, "five\n", "the project's keys are in every shell the agent starts");
    assert.equal(await readFile(path.join(home, ".codex/auth.json"), "utf8"), "{}");
  });

  test("shows a person what happened, once, and leaves out pictures and what is Bridge's to say", async () => {
    const long = "x".repeat(20_000);
    const { lines } = await turn([
      { kind: "user.message", text: "Do it" },
      { kind: "turn.started" },
      { kind: "command.completed", itemId: "c", text: long, data: { content: [{ type: "image", source: "AAAA" }] }, providerMeta: { a: 1 } },
      DONE,
      { kind: "assistant.message", role: "assistant", text: "Done" },
    ]);
    const [output, said, ...more] = lines.flatMap(line => line.events ?? [line]);
    assert.match(output.text, /^x{8000}\n… 4000 characters left out …\nx{8000}$/);
    assert.deepEqual(output.data.content, [{ type: "text", text: "[picture]" }]);
    assert.equal(output.providerMeta, undefined);
    assert.equal(said.text, "Done");
    assert.deepEqual(more, [{ type: "bridge_memory", body: "Prices are in cents", kind: "fact", rationale: "Said so" }]);
    assert.deepEqual((await turn([DONE])).lines, [], "a proposal is handed on once");
  });

  test("keeps its server and conversation, and starts them again only for a reason", async () => {
    const agents = { env: { A: "1" }, files: {} };
    await turn([DONE], {}, { agents });
    const second = await turn([DONE], {}, { agents });
    assert.deepEqual([second.asked("env").length, second.asked("sessions/create_configured_chat_session").length], [0, 0]);
    const other = await turn([DONE], { harness: "codex", model: "gpt-6-luna" }, { agents });
    assert.deepEqual(other.asked("agents/install_managed_agent"), [{ agentId: "codex" }]);
    assert.deepEqual(other.asked("sessions/update_chat_model"), [{ sessionId: "s1", harness: "codex", model: "gpt-6-luna", effort: null }]);
    const signedIn = await turn([DONE], { harness: "codex", model: "gpt-6-luna" }, { agents: { env: { A: "2" }, files: {} } });
    assert.deepEqual([signedIn.asked("env").length, signedIn.asked("sessions/create_configured_chat_session").length], [1, 0]);
    assert.equal((await turn([DONE], { fresh: true })).asked("sessions/create_configured_chat_session").length, 1);
  });

  test("waits until the agent named its models, which a server that just started does not have yet", async () => {
    const { exit, told } = await turn([DONE], { model: "claude-opus-5-5" });
    const asked = told.map(([kind]) => kind);
    assert.equal(exit, 0);
    assert.equal(asked.slice(0, asked.indexOf("sessions/resolve_chat_settings")).filter(kind => kind === "health/health").length, 4, "three looks until the list is there, and one to read it");
  });

  test("runs a model the person picked though Claude Code does not list it here, and starts again for that once", async () => {
    const first = await turn([DONE], { model: "claude-opus-5-5" });
    assert.deepEqual(first.asked("env").map(env => env.ANTHROPIC_CUSTOM_MODEL_OPTION), [undefined]);
    assert.deepEqual(first.asked("env").map(env => env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX), ["64000"]);
    const start = Date.now();
    const newer = await turn([DONE], { model: "claude-opus-5-6" });
    assert.ok(Date.now() - start < 10_000, "a server that ended is not waited for");
    assert.deepEqual([newer.exit, newer.asked("env").map(env => env.ANTHROPIC_CUSTOM_MODEL_OPTION)], [0, ["claude-opus-5-6"]]);
    assert.deepEqual(newer.asked("sessions/update_chat_model").map(({ model }) => model), ["claude-opus-5-6"]);
    for (const model of ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5-6"]) assert.deepEqual((await turn([DONE], { model })).asked("env"), []);
    const about = path.join(home, "keys/server.json");
    process.kill(JSON.parse(await readFile(about, "utf8")).pid);
    await rm(about);
    const woken = await turn([DONE], { model: "claude-opus-5-6" });
    assert.deepEqual(woken.asked("env").map(env => env.ANTHROPIC_CUSTOM_MODEL_OPTION), ["claude-opus-5-6"], "once, also after the computer stopped");
  });

  test("gets a newer Codex for a model that the one here does not know, and only then", async () => {
    const downloads = async () => (await readFile(path.join(home, "downloads"), "utf8").catch(() => "")).split("\n").length - 1;
    await projectTool("npm", "exit 1");
    await codexTurn("gpt-6-luna");
    assert.equal(await downloads(), 0);
    for (const trouble of ["offline", "broken"]) {
      await writeFile(path.join(home, trouble), "");
      const { exit, stderr, asked } = await codexTurn("gpt-9");
      assert.deepEqual([exit, stderr, asked("sessions/send_turn").length], [1, "The Codex on this computer does not know this model, and a newer one could not be installed.\n", 0]);
      await rm(path.join(home, trouble));
    }
    await writeFile(path.join(home, "newest"), "1.0.0");
    await codexTurn("gpt-8");
    assert.equal(await downloads(), 2, "another major version is another program");
    await rm(path.join(home, "newest"));
    const newer = await codexTurn("gpt-9");
    assert.deepEqual([newer.exit, newer.asked("env").length, newer.asked("sessions/update_chat_model").map(({ model }) => model)], [0, 1, ["gpt-9"]]);
    for (const model of ["gpt-9", "gpt-6-luna", "gpt-10"]) assert.deepEqual((await codexTurn(model)).asked("env"), []);
    assert.equal(await downloads(), 3, "the newest is not downloaded again for a model it does not know either");
    assert.deepEqual((await readdir(home)).filter(name => name.startsWith(".codex-")), [], "no half download stays");
  });

  test("installs agents with its own npm, whatever the project did to its one", async () => {
    await projectTool("npm", "exit 1");
    const { exit, asked } = await codexTurn("gpt-6-luna");
    assert.equal(exit, 0);
    assert.match(asked("installs with")[0], /\/servers\/\w+\/node\/bin\/npm$/);
    assert.equal(asked("env").at(-1).PATH.split(":")[1], path.join(home, "bin"), "the project's own tools come first again");
  });

  for (const [what, node] of [["too old for the agents", "echo v16.20.2"], ["broken", "exit 1"]]) {
    test(`runs agents on its own Node when the project's is ${what}, and gives the project's to their shells`, async () => {
      await projectTool("node", node);
      const { exit, asked } = await turn([DONE]);
      assert.equal(exit, 0);
      const env = { ...asked("env")[0], HOME: home };
      assert.equal((await run("env", ["node", "--version"], { env })).stdout, "v22.0.0\n");
      const shell = await run("bash", ["-c", "command -v node; echo $SHOP_KEY"], { env });
      assert.equal(shell.stdout, `${home}/bin/node\nfive\n`);
      assert.deepEqual((await turn([DONE])).asked("env"), [], "once");
    });
  }

  test("waits for today's list of OpenCode's models, and says so when a model is not on it", async () => {
    await writeFile(path.join(home, "opencode"), "");
    for (const [model, expected] of [
      ["go/old", [0, "", 0]],
      ["go/new", [0, "", 2]],
      ["other/model", [1, "OpenCode cannot use other/model with its sign-in for the cloud. Pick another model, or sign in to that provider.\n", 3]],
    ]) {
      const { exit, stderr, asked } = await turn([DONE], { harness: "opencode", model });
      assert.deepEqual([exit, stderr, asked("health/refresh_model_catalogs").length], expected);
    }
  });

  test("says at once that OpenCode could not read its list, and does not blame the sign-in", async () => {
    for (const name of ["opencode", "offline"]) await writeFile(path.join(home, name), "");
    const start = Date.now();
    const { exit, stderr } = await turn([DONE], { harness: "opencode", model: "go/new" });
    assert.deepEqual([exit, stderr], [1, "OpenCode could not read today's list of models: no answer\n"]);
    assert.ok(Date.now() - start < 10_000);
  });

  test("says why an agent cannot work here", async () => {
    const { exit, stderr, asked } = await turn([DONE], { harness: "opencode" });
    assert.deepEqual([exit, stderr, asked("agents/install_managed_agent").length, asked("sessions/send_turn").length], [1, "OpenCode has no connected provider models selected\n", 0, 0]);
  });

  test("answers a question with words, since nobody can fill in a form", async () => {
    const { asked } = await turn([{ kind: "question.requested", data: { questions: [{ id: "color" }, {}] } }, DONE]);
    const [{ eventId, action, answers }] = asked("approvals/resolve_question");
    assert.deepEqual([eventId, action, Object.keys(answers).toSorted()], [100, "answer", ["1", "color"]]);
  });

  test("says why it failed, but not when the agent got over it", async () => {
    const problem = { kind: "error", text: "API Error: 401" };
    assert.deepEqual((({ exit, stderr }) => ({ exit, stderr }))(await turn([problem, { ...DONE, status: "failed" }])), { exit: 1, stderr: "API Error: 401\n" });
    assert.equal((await turn([problem, DONE])).exit, 0);
  });

  test("stops when the person says so", async () => {
    const { exit, asked } = await turn([{ kind: "command.started", title: "sleep" }], {}, {
      during: async () => {
        while (!(await look()).lines.length);
        await bridge(["_stop"]);
      },
    });
    assert.equal(exit, 130);
    assert.equal(asked("sessions/interrupt_turn").length, 1);
  });

  test("starts the app first, once, with the keys", async () => {
    const log = path.join(home, "order");
    await writeFile(path.join(home, "bin/tmux"), `#!/bin/sh\necho "tmux $1 $*" | sed 's/^tmux \\([a-z-]*\\) .* -n \\([a-z]*\\) .*/\\1 \\2/' >> ${log}\n`, { mode: 0o755 });
    const setup = { install: "", start: `echo "start $SHOP_KEY" >> ${log}`, terminals: [{ name: "web", command: "x" }, { name: "worker", command: "y" }] };
    await put({ "~/.bridge/setup.json": { text: JSON.stringify(setup) } });
    await turn([DONE]);
    await turn([DONE]);
    assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["start five", "new-session web", "new-window worker"]);
  });
});

test("the server is downloaded once, and never used when it arrived damaged", async () => {
  const kept = path.join(home, "served");
  await mkdir(path.join(kept, "bin"), { recursive: true });
  await writeFile(path.join(kept, "bin/bridged"), "the server");
  await run("tar", ["-czf", path.join(home, "archive"), "-C", kept, "."]);
  await writeFile(path.join(home, "bin/curl"), `#!/bin/sh\necho x >> ${home}/downloads\nfor last; do :; done\nwhile [ "$1" != -o ]; do shift; done\ncase "$last" in *.sha256) cp ${home}/sum "$2";; *) cp ${home}/archive "$2";; esac\n`, { mode: 0o755 });
  await put({ "~/.bridge/server.json": { text: JSON.stringify({ url: "https://example.com/server-" }) } });
  await writeFile(path.join(home, "sum"), "0000  archive");
  assert.notEqual((await bridge(["_server"])).code, 0);
  assert.deepEqual(await readdir(path.join(home, "servers")), []);
  await writeFile(path.join(home, "sum"), createHash("sha256").update(await readFile(path.join(home, "archive"))).digest("hex"));
  for (let time = 0; time < 2; time++) assert.deepEqual(await bridge(["_server"]), { code: 0, stdout: "", stderr: "" });
  const [place] = await readdir(path.join(home, "servers"));
  assert.equal(await readFile(path.join(home, "servers", place, "bin/bridged"), "utf8"), "the server");
  assert.equal((await readFile(path.join(home, "downloads"), "utf8")).length, 8, "two files, twice");
});

test("packs what the commits changed, with links marked as links", async () => {
  await git("init", "-q", "-b", "main");
  await writeFile(path.join(home, "project/a.txt"), "one");
  await writeFile(path.join(home, "project/gone.txt"), "bye");
  await git("add", ".");
  await git("commit", "-qm", "start");
  const base = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(home, "project/a.txt"), "two");
  await writeFile(path.join(home, "project/sp ace é.txt"), "new");
  await rm(path.join(home, "project/gone.txt"));
  await symlink("/etc/passwd", path.join(home, "project/link"));
  await git("add", "-A");
  await git("commit", "-qm", "change");
  const { files } = JSON.parse((await bridge(["_pack", base])).stdout);
  assert.deepEqual(files, [
    { path: "a.txt", mode: "100644", status: "M", data: btoa("two") },
    { path: "gone.txt", mode: "000000", status: "D" },
    { path: "link", mode: "120000", status: "A" },
    { path: "sp ace é.txt", mode: "100644", status: "A", data: btoa("new") },
  ]);
});

test("a pull request needs committed work and real pictures", async () => {
  await git("init", "-q", "-b", "main");
  await writeFile(path.join(home, "project/a.txt"), "one");
  await git("add", ".");
  await git("commit", "-qm", "start");
  await writeFile(path.join(home, "body.md"), "why");
  const body = path.join(home, "body.md");
  assert.match((await bridge(["pr", "--title", "x", "--body", body, "--media", body])).stderr, /not a picture or video/);
  await writeFile(path.join(home, "project/a.txt"), "two");
  assert.match((await bridge(["pr", "--title", "x", "--body", body])).stderr, /not committed/);
  assert.deepEqual(await readdir(home).then(names => names.includes(".bridge")), false);
});
