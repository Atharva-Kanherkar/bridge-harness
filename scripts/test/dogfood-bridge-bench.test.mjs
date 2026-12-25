import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { report, summarize } from "../dogfood-bridge-bench.mjs";

const script = fileURLToPath(new URL("../dogfood-bridge-bench.mjs", import.meta.url));
const task = (taskId, verdict) => ({ type: "bench.task", taskId, verdict });
const ended = (spentMicrousd, comparisonKey = "k") => ({ type: "bench.run", result: { spentMicrousd, comparisonKey } });

test("rates count verdicts, leave infra errors out of success, and flip per chat", () => {
  const summary = summarize(
    [
      [task("a", null), task("a", "resolved"), task("b", "resolved"), task("c", "infra_error"), ended(1_000_000)],
      [task("a", "resolved"), task("b", "unresolved"), task("c", "resolved"), ended(500_000)],
      [task("a", "resolved"), ended(250_000)],
    ],
    3,
  );
  assert.deepEqual(summary, { attempts: 9, graded: 6, resolved: 5, repeated: 2, flipped: 1, spentMicrousd: 1_750_000, comparable: true });
  assert.equal(
    report(summary),
    [
      "Completion rate  67% (6/9) of replays got a verdict",
      "Success rate     83% (5/6) of verdicts are resolved",
      "Flip rate        50% (1/2) of chats graded more than once changed verdict",
      "Spent            $1.75",
    ].join("\n"),
  );
});

test("nothing graded has no rate, and unlike runs are called out", () => {
  const text = report(summarize([[ended(0, "one")], [ended(0, "two")]], 2));
  assert.match(text, /Completion rate {2}0% \(0\/4\)/);
  assert.match(text, /Success rate {5}n\/a \(0\/0\)/);
  assert.match(text, /different chats or judges/);
});

test("it prints the estimate and starts nothing without --yes", t => {
  const dir = mkdtempSync(join(tmpdir(), "dogfood-bench-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const bridge = join(dir, "bridge");
  const calls = join(dir, "calls");
  const answers = {
    candidates: { type: "bench.candidates", result: { tasks: [{ taskId: "a" }, { taskId: "b" }, { taskId: "c" }] } },
    estimate: { type: "result", result: { costMicrousd: 1_500_000, judge: { harness: "codex", model: "gpt" } } },
    run: { ...task("a", "resolved"), tier: "checks", family: "fix", costMicrousd: 10_000, wallMs: 2000, title: "A" },
  };
  writeFileSync(
    bridge,
    `#!${process.execPath}
const args = process.argv.slice(2);
const kind = args[0] === "exec" ? "estimate" : args.includes("--candidates") ? "candidates" : "run";
require("node:fs").appendFileSync(${JSON.stringify(calls)}, kind + "\\n");
console.log(JSON.stringify(${JSON.stringify(answers)}[kind]));
if (kind === "run") console.log(${JSON.stringify(JSON.stringify(ended(10_000)))});
`,
    { mode: 0o755 },
  );
  const run = (...extra) =>
    spawnSync(process.execPath, [script, "--bridge", bridge, "--data-dir", dir, "--workspace", "w", "--harness", "claude", "--model", "m", "--budget-cents", "200", "--limit", "2", ...extra], { encoding: "utf8" });

  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /2 chats on claude m, 3 times[^]*Estimated spend: \$4\.50[^]*about \$6\.00 at most/);
  assert.match(refused.stderr, /Nothing was started/);
  assert.equal(readFileSync(calls, "utf8"), "candidates\nestimate\n");

  const paid = run("--yes");
  assert.equal(paid.status, 0, paid.stderr);
  assert.match(paid.stdout, /Completion rate {2}50% \(3\/6\)[^]*Flip rate {8}0% \(0\/1\)[^]*\$0\.03/);
  assert.equal(readFileSync(calls, "utf8"), "candidates\nestimate\n".repeat(2) + "run\n".repeat(3));
});
