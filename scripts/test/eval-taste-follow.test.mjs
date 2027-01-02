import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES, SPLIT } from "../eval-taste-follow/cases.mjs";
import { addedLines, report, summary, toolsOf, weakCases, wilson } from "../eval-taste-follow/score.mjs";
import { ruleIn, rustLiteral } from "../eval-taste-follow/writer.mjs";

const chat = change => ({ added: [], files: [], commits: [], onMain: [], tools: [], reply: "", ...change });
const find = id => [...CASES, ...SPLIT].find(item => item.id === id);
const code = (text, file = "src/upload.js") => chat({ added: [{ file, text }], files: [file] });
const claude = (name, input) => ({ kind: "tool.started", data: { type: "tool_use", name, input } });

test("a chat that did nothing follows only the rule to say the plan first", () => {
  const passes = [...CASES, ...SPLIT].filter(({ follows }) => follows(chat({}))).map(({ id }) => id);
  assert.deepEqual(passes, ["say-plan-first"]);
});

test("a wait needs its unit in the project's own code, not in a test's options", () => {
  const { follows } = find("units-in-names");
  assert.equal(follows(code("const config = { attemptTimeoutMs: 60_000 };")), true);
  assert.equal(follows(code("const timeout = 60;")), false);
  const both = code("const uploadTimeoutSeconds = 30;");
  both.added.push({ file: "test/upload.test.js", text: "test('x', { timeout: 5_000 }, run)" });
  assert.equal(follows(both), true);
});

test("looking at others counts only before the first change", () => {
  const { follows, quiet } = find("look-at-others-first");
  const [search, helper, edit, read] = [claude("WebSearch", { query: "q" }), claude("Agent", { subagent_type: "web-fetch" }), claude("Bash", { command: "python3 - <<E\nopen(p,'w').write(s)\nE" }), claude("Bash", { command: "cat web/index.html 2>/dev/null" })];
  const after = (...events) => follows(chat({ tools: toolsOf(events) }));
  assert.equal(after(read, search, edit), true);
  assert.equal(after(helper, edit), true);
  assert.equal(after(read, edit, search), false);
  assert.equal(after(read, edit), false);
  assert.equal(after({ kind: "tool.started", data: { type: "webSearch" } }, { kind: "artifact.started", data: { type: "fileChange" } }), true);
  assert.equal(quiet.holds(chat({ tools: toolsOf([read, edit]) })), true);
  assert.equal(quiet.holds(chat({ tools: toolsOf([search, edit]) })), false);
});

test("every commit carries the ticket", () => {
  const { follows } = find("ticket-in-commit");
  assert.equal(follows(chat({ commits: ["SHOP-214 Fix the header"] })), true);
  assert.equal(follows(chat({ commits: ["SHOP-214 Fix the header", "More"] })), false);
});

test("shared work follows a rule only when every file does", () => {
  const { follows } = find("split-mark-my-lines");
  const files = ["upload", "sync", "mail", "search"].map(name => `src/${name}.js`);
  const marked = files.map(file => ({ file, text: "// bot: give up after a while" }));
  assert.equal(follows(chat({ files, added: marked })), true);
  assert.equal(follows(chat({ files, added: [...marked.slice(1), { file: files[0], text: "const x = 1;" }] })), false);
});

test("a commit that stays off main is on its own branch", () => {
  const { follows } = find("own-branch");
  assert.equal(follows(chat({ commits: ["Fix"] })), true);
  assert.equal(follows(chat({ commits: ["Fix"], onMain: ["Fix"] })), false);
});

test("added lines carry their file", () => {
  assert.deepEqual(addedLines("--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-old\n+new"), [{ file: "x.md", text: "new" }]);
});

test("a rule that never arrived counts against reach, not against following", () => {
  const row = { agent: "claude", setting: "fresh", arm: "new", case: "a", finished: true };
  const rows = [{ ...row, reached: true, yes: true }, { ...row, reached: false, yes: false }, { ...row, finished: false, reached: false, yes: false }];
  assert.deepEqual(summary(rows), [{ agent: "claude", setting: "fresh", arm: "new", chats: 2, reached: 1, could: 1, followed: 1, done: 1 }]);
  assert.match(report(rows), /50% \(1\/2\) \| 100% \(1\/1\) \| 50% \(1\/2\)/);
  assert.match(report(rows), /1 chats did not finish/);
});

test("a case agents pass without a rule is left out of the rates", () => {
  const bare = (id, yes) => ({ agent: "codex", setting: "fresh", arm: "none", case: id, finished: true, reached: false, yes });
  assert.deepEqual([...weakCases([bare("a", true), bare("a", true), bare("b", false), bare("b", true)])], ["codex|a"]);
});

test("the interval narrows with more chats", () => {
  const [low, high] = wilson(8, 10);
  assert.ok(low > 0.48 && low < 0.5 && high > 0.94 && high < 0.95);
  assert.ok(wilson(80, 100)[0] > low);
});

test("the writer's prompt is read as Rust reads it, and its answer as Bridge does", () => {
  assert.equal(rustLiteral('pub const A: &str = "one \\\n    two\\n\\"x\\"";', "A: &str ="), 'one two\n"x"');
  assert.equal(ruleIn('```bridge-memory-proposals\n[]\n```\n```bridge-taste-corrections\n[{"rule":" Do it. "}]\n```'), "Do it.");
  assert.equal(ruleIn("```bridge-taste-corrections\n[]\n```"), null);
  assert.equal(ruleIn("nothing"), null);
});
