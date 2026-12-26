// Runs the program that is put on every computer, for real, in a scratch home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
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
  await writeFile(copy, (await readFile(program, "utf8")).replaceAll('Path("/run/bridge")', `Path("${home}/keys")`).replace('"/.fly/run/egress/extra-ca.pem"', `"${home}/network.pem"`));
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
  assert.equal((await bridge(["ask", "Which plan?"])).code, 0);
  const { outbox } = await look();
  assert.deepEqual(outbox.map(({ id: _id, ...request }) => request), [
    { kind: "key", name: "API_KEY", why: "to pay" },
    { kind: "site", name: "api.example.com", why: "to pay" },
    { kind: "question", why: "Which plan?" },
  ]);
  for (const { id } of outbox) await bridge(["_reply", id]);
  assert.deepEqual((await look()).outbox, []);
});

test("browsers trust the certificate the computer has now, not the one it had when it was made", async () => {
  const log = path.join(home, "certutil.log");
  await writeFile(path.join(home, "bin/certutil"), `#!/bin/sh\necho "$@" >> ${log}\ncase "$*" in *" -N "*) touch ${home}/.pki/nssdb/cert9.db;; esac\n`);
  await chmod(path.join(home, "bin/certutil"), 0o755);
  await bridge(["_steps", "install"]);
  await assert.rejects(readFile(log), "nothing to trust on a computer without its own certificate");
  await writeFile(path.join(home, "network.pem"), "certificate");
  await bridge(["_steps", "install"]);
  await bridge(["_steps", "install"]);
  const done = (await readFile(log, "utf8")).trim().split("\n").map(line => line.split(" ")[2]);
  assert.deepEqual(done, ["-N", "-A", "-D", "-A"]);
});

test("refuses malformed asks without telling Bridge", async () => {
  for (const args of [["need-key", "a b", "x"], ["need-key", "A"], ["need-site", "http://x", "y"], ["need-site", "10.0.0.1", "y"], ["ask"], ["recipe", "missing.json"]]) {
    assert.notEqual((await bridge(args)).code, 0, args.join(" "));
  }
  assert.deepEqual((await look()).outbox, []);
});

test("a request that waits gets Bridge's answer and its exit code", async () => {
  await git("init", "-q");
  await writeFile(path.join(home, "recipe.json"), '{"summary":"x"}');
  const waiting = bridge(["recipe", path.join(home, "recipe.json")]);
  let outbox = [];
  while (outbox.length === 0) ({ outbox } = await look());
  assert.deepEqual(outbox[0].recipe, { summary: "x" });
  await bridge(["_reply", outbox[0].id], { BRIDGE_REPLY: JSON.stringify({ ok: false, message: "Not accepted." }) });
  const { code, stdout } = await waiting;
  assert.equal(code, 1);
  assert.equal(stdout.trim(), "Not accepted.");
});

test("a key file that belongs to the repository is refused", async () => {
  await git("init", "-q");
  await writeFile(path.join(home, "project/.env"), "A=1");
  await git("add", ".");
  await writeFile(path.join(home, "recipe.json"), JSON.stringify({ keyFiles: [{ path: ".env" }] }));
  const { code, stderr } = await bridge(["recipe", path.join(home, "recipe.json")]);
  assert.equal(code, 1);
  assert.match(stderr, /part of the repository/);
});

test("a turn runs the agent on its own, without Bridge's settings, and reports what it did", async () => {
  await writeFile(
    path.join(home, "bin/claude"),
    `#!/bin/sh
cat > "$HOME/asked"; echo "$@" > "$HOME/args"; env > "$HOME/env"
cat <<'LOG'
{"type":"system","subtype":"init","session_id":"0f0f0f0f-1"}
{"type":"assistant","message":{"content":[{"type":"text","text":"Looking"},{"type":"tool_use","name":"Bash","input":{"command":"ls\\nrm"}}]}}
{"type":"assistant","parent_tool_use_id":"x","message":{"content":[{"type":"text","text":"a helper"}]}}
{"type":"user","message":{"content":"output with everything"}}
{"type":"result","result":"Done","is_error":false}
LOG
exit 3
`,
  );
  await writeFile(path.join(home, "bin/timeout"), '#!/bin/sh\nshift 3\nexec "$@"\n');
  await chmod(path.join(home, "bin/claude"), 0o755);
  await chmod(path.join(home, "bin/timeout"), 0o755);
  await bridge(["_put"], { BRIDGE_PUT_0: btoa(JSON.stringify({ "~/.bridge/turn/prompt": { text: "Do it" } })) });
  assert.equal((await bridge(["_turn", "60", "0f0f0f0f-1"], { ANTHROPIC_API_KEY: "x", BRIDGE_PUT_0: "secret" })).code, 0);
  let seen = await look();
  while (seen.exit === null) seen = await look();
  assert.equal(seen.exit, 3);
  assert.deepEqual(seen.events, [
    { kind: "session", text: "0f0f0f0f-1" },
    { kind: "text", text: "Looking" },
    { kind: "tool", text: "Bash: ls" },
    { kind: "result", text: "Done", error: false },
  ]);
  assert.deepEqual((await look(seen.offset)).events, []);
  assert.equal(await readFile(path.join(home, "asked"), "utf8"), "Do it");
  assert.match(await readFile(path.join(home, "args"), "utf8"), /--resume 0f0f0f0f-1/);
  assert.doesNotMatch(await readFile(path.join(home, "env"), "utf8"), /ANTHROPIC_API_KEY|BRIDGE_PUT/);
});

test("steps stop at the first failure and keep the end of its output", async () => {
  const recipe = { install: ["echo one", "echo broken; exit 4", "echo never"] };
  await bridge(["_put"], { BRIDGE_PUT_0: btoa(JSON.stringify({ "~/.bridge/recipe.json": { text: JSON.stringify(recipe) } })) });
  await bridge(["_steps", "install", "tests"]);
  const { steps } = await look();
  assert.equal(steps.finished, true);
  assert.deepEqual(steps.steps.map(({ name, code, tail }) => ({ name, code, tail })), [
    { name: "echo one", code: 0, tail: undefined },
    { name: "echo broken; exit 4", code: 4, tail: "broken\n" },
  ]);
});

test("keys are exported to tests and services, and not to install", async () => {
  await mkdir(path.join(home, "keys"));
  await writeFile(path.join(home, "keys/keys.sh"), "export SHOP_KEY='it'\\''s $5'\n");
  const recipe = {
    install: ['test -z "$SHOP_KEY"'],
    services: [{ name: "web", start: 'echo "$SHOP_KEY" > "$HOME/up"; sleep 20', ready: 'test -f "$HOME/up"' }],
    tests: [`test "$SHOP_KEY" = "it's \\$5"`],
  };
  await writeFile(path.join(home, "recipe.json"), JSON.stringify(recipe));
  for (const part of ["install", "services", "tests"]) {
    const { code, stderr } = await bridge(["run", part, path.join(home, "recipe.json")]);
    assert.equal(code, 0, `${part}: ${stderr}`);
  }
  assert.equal(await readFile(path.join(home, "up"), "utf8"), "it's $5\n");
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
