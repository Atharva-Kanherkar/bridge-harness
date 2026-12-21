import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkpointOf, checkWithFile, commandsIn, createCommitRules, decide, emptyState, globCovers, MAX_RULES, remember, reminderFor, sanitizeRules, withLock } from "../commit-rules.mjs";
import { codexHookOutput } from "../commit-check.mjs";
import { BridgeTeamRules } from "../opencode-plugin/index.mjs";
import { buildOptions } from "../options.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "../../../testing/fixtures/taste-rule-globs.json"), "utf8"));

const tsx = { id: "pbk_tsx_rule", line: "[pbk_tsx_] team rule (Platform) (paths: src/**/*.tsx): Prefer: Components export one default", globs: ["src/**/*.tsx"] };
const sql = { id: "pbk_sql_rule", line: "[pbk_sql_] required team rule (Acme) (paths: db/**): Prefer: Queries go through the repository layer", globs: ["db/**"] };

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repository() {
  const dir = mkdtempSync(join(tmpdir(), "commit-rules-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "bridge-test@example.invalid");
  git(dir, "config", "user.name", "Bridge Test");
  git(dir, "config", "commit.gpgsign", "false");
  write(dir, "README.md", "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "seed");
  return dir;
}

function write(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const bash = (command, cwd) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd, tool_use_id: "t1", session_id: "s", transcript_path: "/dev/null" });

test("rule globs match paths as the shared fixture says", () => {
  assert.ok(fixture.cases.length >= 20);
  for (const { glob, path, matches } of fixture.cases) {
    assert.equal(globCovers(glob, path), matches, `${glob} against ${path}`);
  }
});

test("a commit or a pull request is found in the command, through chains, cd and git -C", () => {
  const cases = [
    ["git commit -m 'x'", { kind: "commit", dir: "/repo" }],
    ["git add -A && git commit -m \"a && b\"", { kind: "commit", dir: "/repo" }],
    ["git -C sub commit -am x", { kind: "commit", dir: "/repo/sub" }],
    ["cd web && git --no-pager -c user.name=x commit", { kind: "commit", dir: "/repo/web" }],
    ["GIT_AUTHOR_NAME=x git commit --amend --no-edit", { kind: "commit", dir: "/repo" }],
    ["git push && gh pr create --fill", { kind: "pr", dir: "/repo" }],
    ["gh pr create --title t --body-file b.md", { kind: "pr", dir: "/repo" }],
    ["git status", null],
    ["git log --grep commit", null],
    ["echo git commit", null],
    ["gh pr view 12", null],
    ["", null],
    ["echo \"git commit -m x\" > notes.md", null],
    ["cat <<'EOF' > notes.md\nrun git commit -m example to save\nEOF", null],
    ["cat <<-EOF\n\tgit commit -m example\n\tEOF\nls", null],
    ["grep -q x <<< 'git commit' && ls", null],
    ["# git commit later\nls", null],
    ["git commit -m \"$(cat <<'EOF'\nfix: a && b; c\nEOF\n)\"", { kind: "commit", dir: "/repo" }],
    ["cat <<'EOF' > notes.md\ngit commit -m example\nEOF\ngit commit -m real", { kind: "commit", dir: "/repo" }],
  ];
  for (const [command, expected] of cases) {
    const found = checkpointOf(command, "/repo");
    assert.deepEqual(found && { kind: found.kind, dir: found.dir }, expected, command);
  }
});

test("a shell line splits into the commands that would run, with what each writes", () => {
  assert.deepEqual(commandsIn("printf 'a; b' > src/a.ts 2>&1 && git add src/a.ts | tee -a log.txt"), [
    { words: ["printf", "a; b"], writes: ["src/a.ts"] },
    { words: ["git", "add", "src/a.ts"], writes: [] },
    { words: ["tee", "-a", "log.txt"], writes: [] },
  ]);
  assert.deepEqual(commandsIn("cat <<EOF >> out.md\ngit commit\nEOF\necho done # git commit"), [
    { words: ["cat"], writes: ["out.md"] },
    { words: ["echo", "done"], writes: [] },
  ]);
  assert.deepEqual(commandsIn(null), []);
});

test("what a commit carries: its options, pathspecs, earlier git add calls and written files", () => {
  const commit = checkpointOf("cd web && printf x > src/a.ts && git add -A && git commit -am 'a b' --author 'A <a@example.org>' -- lib/x.rs", "/repo");
  assert.equal(commit.all, true);
  assert.deepEqual(commit.specs, ["lib/x.rs"], "a message or an author is never a path");
  assert.deepEqual(commit.adds, [{ dir: "/repo/web", all: true, update: false, specs: [] }]);
  assert.deepEqual(commit.writes, [{ dir: "/repo/web", path: "src/a.ts" }]);
  assert.deepEqual(checkpointOf("git commit -m x", "/repo").specs, []);
  assert.equal(checkpointOf("git commit --message=x", "/repo").all, false);
  const pr = checkpointOf("gh pr create --base release -t 'x' -H me:feature", "/repo");
  assert.deepEqual({ base: pr.base, head: pr.head }, { base: "release", head: "feature" });
  assert.deepEqual(checkpointOf("gh pr create -Bmain --fill", "/repo").base, "main");
});

const denied = (out) => out.hookSpecificOutput?.permissionDecision === "deny" ? out.hookSpecificOutput.permissionDecisionReason : null;

test("the first commit a rule covers is paused once, and the retry runs with a note", async () => {
  const dir = repository();
  try {
    write(dir, "src/app/page.tsx", "export default 1\n");
    write(dir, "docs/a.md", "doc\n");
    const rules = createCommitRules();
    rules.set([tsx, sql]);
    const first = await rules.hook(bash("git add -A && git commit -m wip", dir));
    assert.equal(first.continue, true);
    assert.equal(first.hookSpecificOutput.hookEventName, "PreToolUse");
    const reason = denied(first);
    assert.match(reason, /^Bridge paused this commit once, before it ran\. This is not an error\./);
    assert.match(reason, /run the same command again; it will go through/);
    assert.ok(reason.includes(tsx.line), reason);
    assert.ok(!reason.includes(sql.line), "a rule whose files are untouched stays out");

    const retry = await rules.hook(bash("git add -A && git commit -m wip", dir));
    assert.equal(denied(retry), null, "paused once per rule");
    assert.match(retry.hookSpecificOutput.additionalContext, /cover files in this commit/);
    assert.ok(retry.hookSpecificOutput.additionalContext.includes(tsx.line));

    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "page");
    write(dir, "db/schema.sql", "create table t();\n");
    git(dir, "add", "db/schema.sql");
    const staged = await rules.hook(bash("git commit -m schema", dir));
    assert.ok(denied(staged).includes(sql.line), "a new rule pauses for itself");
    assert.ok(!denied(staged).includes(tsx.line), "the earlier commit is not this one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pull request is checked against its merge base with main", async () => {
  const dir = repository();
  try {
    git(dir, "checkout", "-qb", "feature");
    write(dir, "src/button.tsx", "export default 2\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "button");
    const rules = createCommitRules();
    rules.set([tsx, sql]);
    const reason = denied(await rules.hook(bash("gh pr create --fill", dir)));
    assert.match(reason, /^Bridge paused this pull request once/);
    assert.ok(reason.includes(tsx.line));
    assert.ok(!reason.includes(sql.line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a first commit on an unborn branch still lists its files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-rules-"));
  try {
    git(dir, "init", "-q");
    write(dir, "db/init.sql", "x\n");
    const rules = createCommitRules();
    rules.set([sql]);
    assert.ok(denied(await rules.hook(bash("git add . && git commit -m init", dir))).includes(sql.line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file the command writes and commits in one go counts, though it is not on disk yet", async () => {
  const dir = repository();
  try {
    mkdirSync(join(dir, "web"), { recursive: true });
    const rules = createCommitRules();
    rules.set([tsx]);
    const command = "mkdir -p src/app && printf 'export default 1\\n' > src/app/page.tsx && git add src/app/page.tsx && git commit -m page";
    assert.ok(denied(await rules.hook(bash(command, dir))).includes(tsx.line));
    const inSub = createCommitRules();
    inSub.set([{ ...tsx, globs: ["web/src/**/*.tsx"] }]);
    assert.ok(denied(await inSub.hook(bash("printf x > src/a.tsx && git add -A && git commit -m a", join(dir, "web")))), "relative to the repository's top");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a decision pauses only for rules not yet paused for", () => {
  const state = { paused: new Set(["pbk_tsx_rule"]), shown: new Set(["pbk_tsx_rule"]) };
  assert.deepEqual(decide([tsx, sql], ["src/a.tsx", "db/x.sql"], "commit", state).ids, ["pbk_sql_rule"]);
  const note = decide([tsx], ["src/a.tsx"], "commit", state);
  assert.equal(note.action, "note");
  assert.ok(note.text.includes(tsx.line));
  assert.equal(decide([tsx], ["lib/a.rs"], "commit", emptyState()), null);
});

test("past the caps, the retry of the same command is a note with the rest, never a second pause", () => {
  const nine = Array.from({ length: 9 }, (_, n) => ({ id: `pbk_${n}`, line: `[pbk_${n}] team rule: Prefer: rule ${n}`, globs: ["src/**"] }));
  const long = [1, 2].map((n) => ({ id: `pbk_long${n}`, line: `[pbk_long${n}] ${"x".repeat(1_500)}`, globs: ["src/**"] }));
  for (const rules of [nine, long]) {
    const state = emptyState();
    const first = decide(rules, ["src/a.rs"], "commit", state);
    remember(state, first);
    assert.equal(first.action, "pause");
    assert.deepEqual(first.ids, rules.map((rule) => rule.id), "every covering rule is paused for");
    assert.ok(first.shown.length < rules.length, "the caps held");
    assert.match(first.text, /more team rules? covers? these files/);
    const left = rules.at(-1);
    assert.ok(!first.text.includes(left.line));
    const retry = decide(rules, ["src/a.rs"], "commit", state);
    remember(state, retry);
    assert.equal(retry.action, "note", "the same command goes through");
    assert.ok(retry.text.split("\n")[1].includes(left.id), "the note starts with what the pause left out");
    assert.equal(decide(rules, ["src/a.rs"], "commit", state).action, "note");
  }
});

test("no rules, other tools and other commands run no git at all", async () => {
  let calls = 0;
  const run = async () => { calls += 1; return ""; };
  const rules = createCommitRules({ run });
  assert.deepEqual(await rules.hook(bash("git commit -m x", "/repo")), { continue: true }, "no rules yet");
  rules.set([tsx]);
  assert.deepEqual(await rules.hook({ ...bash("git commit", "/repo"), tool_name: "Edit" }), { continue: true });
  assert.deepEqual(await rules.hook(bash("npm test", "/repo")), { continue: true });
  assert.equal(calls, 0);
  rules.set([]);
  assert.deepEqual(await rules.hook(bash("git commit -m x", "/repo")), { continue: true }, "an emptied list stops the check");
  assert.equal(calls, 0);
});

test("a git failure or a slow git read lets the command run untouched", async () => {
  const logged = [];
  const failing = createCommitRules({ run: async () => { throw new Error("not a git repository"); }, log: (line) => logged.push(line) });
  failing.set([tsx]);
  assert.deepEqual(await failing.hook(bash("git commit -m x", "/repo")), { continue: true });
  assert.match(logged[0], /team rules not checked/);

  const slow = createCommitRules({ run: (_dir, _args, timeout) => new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), Math.max(timeout, 0) + 5)), timeoutMs: 20, log: () => {} });
  slow.set([tsx]);
  const started = Date.now();
  assert.deepEqual(await slow.hook(bash("gh pr create", "/repo")), { continue: true });
  assert.ok(Date.now() - started < 1_000);
});

test("a reminder holds at most eight rules and says how many more there are", () => {
  const many = Array.from({ length: 11 }, (_, n) => ({ id: `pbk_${n}`, line: `[pbk_${n}] team rule: Prefer: rule ${n}`, globs: ["src/**"] }));
  const text = reminderFor(many, ["src/a.rs"], "commit");
  assert.equal(text.split("\n").filter((line) => line.startsWith("[pbk_")).length, MAX_RULES);
  assert.match(text, /3 more team rules cover these files/);
  const long = [{ id: "pbk_long", line: "x".repeat(2_400), globs: ["src/**"] }, tsx];
  const alone = reminderFor(long, ["src/a.tsx"], "pr");
  assert.ok(alone.includes("x".repeat(2_400)), "a long first rule still goes");
  assert.match(alone, /1 more team rule covers these files/);
  assert.equal(reminderFor([tsx], ["lib/a.rs"], "commit"), null);
});

test("a malformed commit_rules frame leaves no rule behind", () => {
  assert.deepEqual(sanitizeRules(null), []);
  assert.deepEqual(sanitizeRules([{ id: 1 }, { id: "a", line: "l", globs: ["  "] }, { id: "b", line: "l", globs: "src/**" }]), []);
  assert.deepEqual(sanitizeRules([{ id: "a", line: "l", globs: ["src/**", 3, ""] }]), [{ id: "a", line: "l", globs: ["src/**"] }]);
});

test("a chat gets the Bash commit hook; a briefing never does", () => {
  const rules = createCommitRules();
  const base = { sessionId: "11111111-1111-4111-8111-111111111111", model: "sonnet", cwd: "/tmp/bridge", instructions: "x", writeMode: "Isolated" };
  const chat = buildOptions(base, null, rules);
  const entry = chat.hooks.PreToolUse.find((matcher) => matcher.hooks.includes(rules.hook));
  assert.equal(entry?.matcher, "Bash");
  const briefing = buildOptions({ ...base, briefing: { kind: "connector_ingress", scope: [] } }, null, rules);
  assert.ok(!(briefing.hooks?.PreToolUse ?? []).some((matcher) => matcher.hooks.includes(rules.hook)));
  assert.equal(buildOptions(base).hooks?.PreToolUse?.some((matcher) => matcher.matcher === "Bash") ?? false, false, "no hook without rules to hold");
});

function rulesFile(rules) {
  const dir = mkdtempSync(join(tmpdir(), "commit-rules-file-"));
  const path = join(dir, "chat.json");
  writeFileSync(path, JSON.stringify(rules));
  return { dir, path };
}

test("the Codex hook pauses once through the rules file, then notes", async () => {
  const repo = repository();
  const file = rulesFile([tsx]);
  try {
    write(repo, "src/app/page.tsx", "export default 1\n");
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git add -A && git commit -m page" }, cwd: repo });
    const env = { BRIDGE_COMMIT_RULES: file.path };
    const first = JSON.parse(await codexHookOutput(input, env));
    assert.equal(first.hookSpecificOutput.permissionDecision, "deny");
    assert.ok(first.hookSpecificOutput.permissionDecisionReason.includes(tsx.line));
    assert.deepEqual(JSON.parse(readFileSync(`${file.path}.paused`, "utf8")), { paused: ["pbk_tsx_rule"], shown: ["pbk_tsx_rule"] }, "a new process remembers the pause");
    assert.ok(!existsSync(`${file.path}.lock`), "the lock is released");
    const second = JSON.parse(await codexHookOutput(input, env));
    assert.equal(second.hookSpecificOutput.permissionDecision, undefined);
    assert.ok(second.hookSpecificOutput.additionalContext.includes(tsx.line));
    assert.equal(await codexHookOutput(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: repo }), env), "");
    assert.equal(await codexHookOutput(input, {}), "", "no rules file: the command runs");
    writeFileSync(file.path, "{not json");
    assert.equal(await codexHookOutput(input, env), "", "a bad file: the command runs");
    assert.equal(await codexHookOutput("not json", env), "");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(file.dir, { recursive: true, force: true });
  }
});

test("the Codex shell gate starts node only for a chat with rules and a commit-like command", () => {
  const repo = repository();
  const file = rulesFile([tsx]);
  const script = join(here, "../commit-check.sh");
  const gate = (env, command) => execFileSync("/bin/sh", [script], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: repo }),
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
  try {
    write(repo, "src/app/page.tsx", "export default 1\n");
    const node = process.execPath;
    assert.equal(gate({ BRIDGE_COMMIT_NODE: node }, "git commit -m x"), "", "no rules file");
    assert.equal(gate({ BRIDGE_COMMIT_RULES: file.path, BRIDGE_COMMIT_NODE: node }, "ls src"), "", "not a commit");
    assert.equal(gate({ BRIDGE_COMMIT_RULES: file.path, BRIDGE_COMMIT_NODE: "/nonexistent/node" }, "git commit -m x"), "", "no node");
    const out = JSON.parse(gate({ BRIDGE_COMMIT_RULES: file.path, BRIDGE_COMMIT_NODE: node }, "git add -A && git commit -m x"));
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(file.dir, { recursive: true, force: true });
  }
});

test("the OpenCode plugin stops a covered commit once, then lets it run", async () => {
  const repo = repository();
  const file = rulesFile([tsx]);
  const saved = process.env.BRIDGE_COMMIT_RULES;
  process.env.BRIDGE_COMMIT_RULES = file.path;
  try {
    write(repo, "src/app/page.tsx", "export default 1\n");
    const plugin = await BridgeTeamRules({ directory: repo });
    const before = plugin["tool.execute.before"];
    const commit = { args: { command: "git add -A && git commit -m page" } };
    await assert.rejects(before({ tool: "bash" }, commit), (error) => error.message.startsWith("Bridge paused this commit once") && error.message.includes(tsx.line));
    await before({ tool: "bash" }, commit);
    await before({ tool: "edit" }, commit);
    await before({ tool: "bash" }, { args: { command: "ls" } });
  } finally {
    if (saved === undefined) delete process.env.BRIDGE_COMMIT_RULES;
    else process.env.BRIDGE_COMMIT_RULES = saved;
    rmSync(repo, { recursive: true, force: true });
    rmSync(file.dir, { recursive: true, force: true });
  }
});

test("the OpenCode plugin is its own package, so OpenCode never loads the Claude sidecar's main", () => {
  const dir = new URL("../opencode-plugin/", import.meta.url);
  const own = JSON.parse(readFileSync(new URL("package.json", dir), "utf8"));
  assert.equal(own.main, "index.mjs");
  assert.equal(own.type, "module");
  assert.equal(own.dependencies, undefined, "nothing for OpenCode to install");
});

test("a plain commit takes the index: a staged change counts, an unstaged one does not", async () => {
  const dir = repository();
  try {
    write(dir, "src/a.tsx", "export default 1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "a");
    write(dir, "src/a.tsx", "export default 2\n");
    git(dir, "add", "src/a.tsx");
    git(dir, "restore", "--worktree", "--source=HEAD", "src/a.tsx");
    const staged = createCommitRules();
    staged.set([tsx]);
    assert.ok(denied(await staged.hook(bash("git commit -m a", dir))).includes(tsx.line), "staged, working copy back at HEAD");

    git(dir, "reset", "-q");
    write(dir, "src/a.tsx", "export default 3\n");
    write(dir, "README.md", "changed\n");
    git(dir, "add", "README.md");
    const readme = createCommitRules();
    readme.set([tsx]);
    assert.deepEqual(await readme.hook(bash("git commit -m readme", dir)), { continue: true }, "only README is in the commit");
    assert.ok(denied(await readme.hook(bash("git commit -am all", dir))).includes(tsx.line), "-a takes the unstaged change, and the pause was not spent");

    const pathspec = createCommitRules();
    pathspec.set([tsx]);
    assert.ok(denied(await pathspec.hook(bash("git commit -m page -- src/a.tsx", dir))), "a commit pathspec");
    const added = createCommitRules();
    added.set([tsx]);
    assert.ok(denied(await added.hook(bash("git add src && git commit -m page", dir))), "a git add before it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a move counts both sides", async () => {
  const dir = repository();
  try {
    write(dir, "src/old.tsx", "export default 1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "old");
    mkdirSync(join(dir, "lib"), { recursive: true });
    git(dir, "mv", "src/old.tsx", "lib/new.ts");
    const rules = createCommitRules();
    rules.set([tsx]);
    assert.ok(denied(await rules.hook(bash("git commit -m move", dir))).includes(tsx.line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a heredoc that mentions git commit is not a commit, and the real one still gets the first pause", async () => {
  const dir = repository();
  try {
    write(dir, "src/app/page.tsx", "export default 1\n");
    git(dir, "add", "-A");
    const rules = createCommitRules();
    rules.set([tsx]);
    assert.deepEqual(await rules.hook(bash("cat <<'EOF' > notes.md\nThen run git commit -m example\nEOF", dir)), { continue: true });
    assert.ok(denied(await rules.hook(bash("git commit -m page", dir))).includes(tsx.line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pull request with --base compares with that base, a stacked branch included", async () => {
  const dir = repository();
  try {
    git(dir, "checkout", "-qb", "release");
    write(dir, "src/release.tsx", "export default 1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "release");
    git(dir, "checkout", "-qb", "docs");
    write(dir, "README.md", "docs\n");
    git(dir, "commit", "-qam", "docs");
    const onRelease = createCommitRules();
    onRelease.set([tsx]);
    assert.deepEqual(await onRelease.hook(bash("gh pr create --base release --fill", dir)), { continue: true }, "only README is new on release");
    const onMain = createCommitRules();
    onMain.set([tsx]);
    assert.ok(denied(await onMain.hook(bash("gh pr create --fill", dir))), "against main the release change is in it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two file-backed checks at once: one pause per rule, and neither drops the other's ids", async () => {
  const file = rulesFile([tsx, sql]);
  try {
    // Both collect their files before either decides.
    const slow = (files) => async (_dir, args) => {
      await new Promise((done) => setTimeout(done, 30));
      return args.includes("--cached") ? `${files}\0` : "";
    };
    const same = await Promise.all([1, 2].map(() => checkWithFile({ command: "git commit -m x", cwd: "/repo", rulesPath: file.path, run: slow("src/a.tsx") })));
    assert.deepEqual(same.map((verdict) => verdict.action).sort(), ["note", "pause"]);

    rmSync(`${file.path}.paused`);
    const different = await Promise.all([
      checkWithFile({ command: "git commit -m x", cwd: "/repo", rulesPath: file.path, run: slow("src/a.tsx") }),
      checkWithFile({ command: "git commit -m y", cwd: "/repo", rulesPath: file.path, run: slow("db/x.sql") }),
    ]);
    assert.deepEqual(different.map((verdict) => verdict.action), ["pause", "pause"]);
    assert.deepEqual(JSON.parse(readFileSync(`${file.path}.paused`, "utf8")).paused.sort(), ["pbk_sql_rule", "pbk_tsx_rule"]);
  } finally {
    rmSync(file.dir, { recursive: true, force: true });
  }
});

test("a lock another check holds is waited for, a stale one is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-rules-lock-"));
  const lock = join(dir, "chat.json.lock");
  try {
    writeFileSync(lock, "");
    await assert.rejects(withLock(lock, () => "ran", { waitMs: 60 }), /did not finish/);
    assert.ok(existsSync(lock), "a live lock is left alone");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(lock, old, old);
    assert.equal(await withLock(lock, () => "ran", { waitMs: 60 }), "ran");
    assert.ok(!existsSync(lock), "released after");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
