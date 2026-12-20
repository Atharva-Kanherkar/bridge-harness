import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkpointOf, createCommitRules, globCovers, MAX_RULES, reminderFor, sanitizeRules } from "../commit-rules.mjs";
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
  ];
  for (const [command, expected] of cases) assert.deepEqual(checkpointOf(command, "/repo"), expected, command);
});

test("a commit hears the rules covering its files, staged, unstaged or new", async () => {
  const dir = repository();
  try {
    write(dir, "src/app/page.tsx", "export default 1\n");
    write(dir, "docs/a.md", "doc\n");
    const rules = createCommitRules();
    rules.set([tsx, sql]);
    const out = await rules.hook(bash("git add -A && git commit -m wip", dir));
    assert.equal(out.continue, true);
    const context = out.hookSpecificOutput.additionalContext;
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined, "never decides a permission");
    assert.match(context, /cover files in this commit/);
    assert.ok(context.includes(tsx.line), context);
    assert.ok(!context.includes(sql.line), "a rule whose files are untouched stays out");

    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "page");
    write(dir, "db/schema.sql", "create table t();\n");
    git(dir, "add", "db/schema.sql");
    const staged = await rules.hook(bash("git commit -m schema", dir));
    assert.ok(staged.hookSpecificOutput.additionalContext.includes(sql.line));
    assert.ok(!staged.hookSpecificOutput.additionalContext.includes(tsx.line), "the earlier commit is not this one");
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
    const out = await rules.hook(bash("gh pr create --fill", dir));
    assert.match(out.hookSpecificOutput.additionalContext, /cover files in this pull request/);
    assert.ok(out.hookSpecificOutput.additionalContext.includes(tsx.line));
    assert.ok(!out.hookSpecificOutput.additionalContext.includes(sql.line));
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
    const out = await rules.hook(bash("git add . && git commit -m init", dir));
    assert.ok(out.hookSpecificOutput.additionalContext.includes(sql.line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
  assert.deepEqual(await rules.hook(bash("git commit -m x", "/repo")), { continue: true }, "an emptied list stops the reminders");
  assert.equal(calls, 0);
});

test("a git failure or a slow git read lets the command run with no reminder", async () => {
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
