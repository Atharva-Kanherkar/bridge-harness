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
  const { outbox } = await look();
  assert.deepEqual(outbox.map(({ id: _id, ...request }) => request), [
    { kind: "key", name: "API_KEY", why: "to pay" },
    { kind: "site", name: "api.example.com", why: "to pay" },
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
  for (const args of [["need-key", "a b", "x"], ["need-key", "A"], ["need-site", "http://x", "y"], ["need-site", "10.0.0.1", "y"], ["ask", "x"], ["save-setup", "missing.json"]]) {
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

test("a turn runs the agent on its own, without Bridge's settings, and reports what it did", async () => {
  await mkdir(path.join(home, "keys"));
  await writeFile(path.join(home, "keys/keys.sh"), "export SHOP_KEY='five'\nexport ANTHROPIC_API_KEY='for the app'\nexport CLAUDE_CODE_OAUTH_TOKEN='for the app'\n");
  await writeFile(path.join(home, "keys/claude"), "the plan");
  await writeFile(
    path.join(home, "bin/claude"),
    `#!/bin/sh
cat > "$HOME/asked"; echo "$@" > "$HOME/args"; env > "$HOME/env"
cat <<LOG
{"type":"system","subtype":"init","session_id":"0f0f0f0f-1","model":"m","tools":["Bash"]}
{"type":"system","subtype":"hook_started"}
{"type":"assistant","message":{"content":[{"type":"text","text":"Looking"},{"type":"tool_use","id":"t","name":"Bash","input":{"command":"ls"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":[{"type":"image","source":{"data":"AAAA"}},{"type":"text","text":"$(printf 'x%.0s' $(seq 1 20000))"}]}]}}
not json
{"type":"result","result":"Done","is_error":false}
LOG
exit 3
`,
  );
  await writeFile(path.join(home, "bin/timeout"), '#!/bin/sh\nshift 3\nexec "$@"\n');
  await chmod(path.join(home, "bin/claude"), 0o755);
  await chmod(path.join(home, "bin/timeout"), 0o755);
  await bridge(["_put"], { BRIDGE_PUT_0: btoa(JSON.stringify({ "~/.bridge/turn/prompt": { text: "Do it" } })) });
  assert.equal((await bridge(["_turn", "60", "0f0f0f0f-1", "claude-opus-5-6", "-"], { ANTHROPIC_API_KEY: "x", BRIDGE_PUT_0: "secret" })).code, 0);
  let seen = await look();
  while (seen.exit === null) seen = await look();
  assert.equal(seen.exit, 3);
  const [init, said, output, result, ...rest] = seen.lines.map(line => JSON.parse(line));
  assert.deepEqual(init, { type: "system", subtype: "init", session_id: "0f0f0f0f-1", model: "m" });
  assert.deepEqual(said.message.content.map(part => part.text ?? part.input.command), ["Looking", "ls"]);
  const [picture, text] = output.message.content[0].content;
  assert.deepEqual(picture, { type: "text", text: "[picture]" });
  assert.match(text.text, /^x{8000}\n… 4000 characters left out …\nx{8000}$/);
  assert.deepEqual([result.result, rest], ["Done", []]);
  assert.deepEqual((await look(seen.offset)).lines, []);
  assert.equal(await readFile(path.join(home, "asked"), "utf8"), "Do it");
  assert.match(await readFile(path.join(home, "args"), "utf8"), /--resume 0f0f0f0f-1 --model claude-opus-5-6$/m);
  const env = await readFile(path.join(home, "env"), "utf8");
  assert.doesNotMatch(env, /ANTHROPIC_API_KEY|BRIDGE_PUT|for the app/);
  assert.match(env, /^SHOP_KEY=five$/m);
  assert.match(env, /^CLAUDE_CODE_OAUTH_TOKEN=the plan$/m);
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

test("the app starts once, before the agent, with the keys", async () => {
  const log = path.join(home, "order");
  await mkdir(path.join(home, "keys"));
  await writeFile(path.join(home, "keys/keys.sh"), "export SHOP_KEY='five'\n");
  await writeFile(path.join(home, "keys/claude"), "a-sign-in");
  const tool = (name, script) => writeFile(path.join(home, "bin", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  await tool("claude", `echo "agent $SHOP_KEY $CLAUDE_CODE_OAUTH_TOKEN" >> ${log}`);
  await tool("timeout", 'shift 3\nexec "$@"');
  await tool("tmux", `echo "tmux $1 $*" | sed 's/^tmux \\([a-z-]*\\) .* -n \\([a-z]*\\) .*/\\1 \\2/' >> ${log}`);
  const setup = { install: "", start: `echo "start $SHOP_KEY" >> ${log}`, terminals: [{ name: "web", command: "x" }, { name: "worker", command: "y" }] };
  await put({ "~/.bridge/setup.json": { text: JSON.stringify(setup) }, "~/.bridge/turn/prompt": { text: "Do it" } });
  for (let turn = 0; turn < 2; turn++) {
    assert.equal((await bridge(["_turn", "60", "-", "-", "-"])).code, 0);
    while ((await look()).exit === null);
  }
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["start five", "new-session web", "new-window worker", "agent five a-sign-in", "agent five a-sign-in"]);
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

const hasTmux = await run("tmux", ["-V"]).then(() => true, () => false);
test("the sign-in is read although Claude quits right after showing it", { skip: !hasTmux && "tmux is not installed" }, async () => {
  const source = await readFile(path.join(import.meta.dirname, "../src/computer.ts"), "utf8");
  const command = begins => source.match(new RegExp(`'(${begins}.*)',\\n`))[1];
  const token = `sk-ant-oat01-${"not-a-real-token-".repeat(4)}`;
  await writeFile(
    path.join(home, "bin/claude"),
    `#!/bin/sh\necho "https://claude.com/authorize?x=1"\nread -r code\n[ "$code" = "good#code" ] || { echo "OAuth error: 400"; sleep 5; exit; }\necho "${token}"\nsleep 0.1\n`,
  );
  await chmod(path.join(home, "bin/claude"), 0o755);
  const env = code => ({ env: environment({ CODE: code, TMUX_TMPDIR: home, SHELL: "/bin/sh", TERM: "xterm" }) });
  for (const [code, seen] of [["good#code", token], ["bad#code", "OAuth error"]]) {
    assert.equal((await run("bash", ["-c", command("tmux kill-session")], env(code))).stdout, "https://claude.com/authorize?x=1\n");
    assert.equal((await run("bash", ["-c", command("tmux send-keys")], env(code))).stdout, `${seen}\n`);
  }
});
