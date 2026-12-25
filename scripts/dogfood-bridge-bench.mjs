#!/usr/bin/env node
// Run Bridge Bench on real, signed-in models several times over the same chats,
// and say how often a run finishes, succeeds and changes its mind.
//
//   node scripts/dogfood-bridge-bench.mjs --data-dir <dir> --workspace <id>
//        --harness claude --model claude-haiku-5-5 --budget-cents 200
//        [--limit 5] [--repeats 3] [--bridge <path to the bridge CLI>] [--yes]
//
// This spends money on your accounts. Without --yes it prints the estimate and
// stops. The free, deterministic version of the same flow is
// src-tauri/bridge-client/tests/bench.rs.
import { execFileSync, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dollars = microusd => `$${(microusd / 1e6).toFixed(2)}`;
const rate = (part, whole) => `${whole ? `${((100 * part) / whole).toFixed(0)}%` : "n/a"} (${part}/${whole})`;

/** `runs` holds each run's JSON lines; `chats` is how many each was given. */
export function summarize(runs, chats) {
  const verdicts = new Map();
  let resolved = 0;
  let graded = 0;
  let spentMicrousd = 0;
  const keys = new Set();
  for (const lines of runs) {
    for (const line of lines) {
      if (line.type === "bench.run") {
        spentMicrousd += line.result.spentMicrousd;
        keys.add(line.result.comparisonKey);
      }
      if (line.type !== "bench.task" || !["resolved", "unresolved"].includes(line.verdict)) continue;
      graded += 1;
      if (line.verdict === "resolved") resolved += 1;
      verdicts.set(line.taskId, [...(verdicts.get(line.taskId) ?? []), line.verdict]);
    }
  }
  const repeated = [...verdicts.values()].filter(all => all.length > 1);
  return {
    attempts: runs.length * chats,
    graded,
    resolved,
    repeated: repeated.length,
    flipped: repeated.filter(all => new Set(all).size > 1).length,
    spentMicrousd,
    comparable: keys.size <= 1,
  };
}

export function report(summary) {
  return [
    `Completion rate  ${rate(summary.graded, summary.attempts)} of replays got a verdict`,
    `Success rate     ${rate(summary.resolved, summary.graded)} of verdicts are resolved`,
    `Flip rate        ${rate(summary.flipped, summary.repeated)} of chats graded more than once changed verdict`,
    `Spent            ${dollars(summary.spentMicrousd)}`,
    ...(summary.comparable ? [] : ["The runs had different chats or judges, so these rates mix unlike runs."]),
  ].join("\n");
}

async function main() {
  const { values: flags } = parseArgs({
    options: {
      "data-dir": { type: "string", default: process.env.BRIDGE_DATA_DIR },
      workspace: { type: "string" },
      harness: { type: "string" },
      model: { type: "string" },
      "budget-cents": { type: "string" },
      limit: { type: "string", default: "5" },
      repeats: { type: "string", default: "3" },
      bridge: { type: "string", default: join(root, "src-tauri/target/debug/bridge") },
      yes: { type: "boolean", default: false },
    },
  });
  for (const name of ["data-dir", "workspace", "harness", "model", "budget-cents"]) {
    if (!flags[name]) throw new Error(`--${name} is required`);
  }
  const [budgetCents, limit, repeats] = ["budget-cents", "limit", "repeats"].map(name => {
    const value = Number(flags[name]);
    if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number above zero`);
    return value;
  });
  const { harness, model } = flags;
  const ask = (...args) => JSON.parse(execFileSync(flags.bridge, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 })).result;
  const scope = ["--json", "--data-dir", flags["data-dir"]];

  const taskIds = ask("bench", ...scope, "--workspace", flags.workspace, "--candidates").tasks.slice(0, limit).map(task => task.taskId);
  if (!taskIds.length) throw new Error("no chat here can be replayed; `bridge bench --json --candidates` says why");
  const estimate = ask("exec", ...scope, "--method", "bench/bench_estimate", "--params", JSON.stringify({ taskIds, harness, model }));
  const judge = estimate.judge ? `${estimate.judge.harness} ${estimate.judge.model}` : "nobody, so only tests grade";
  console.log(`${taskIds.length} chats on ${harness} ${model}, ${repeats} times. Judge: ${judge}.`);
  console.log(
    `Estimated spend: ${estimate.costMicrousd === null ? "unknown, because these chats recorded no usage or the model has no list price" : `${dollars(estimate.costMicrousd * repeats)} at list price, without the simulated person and the judge`}. ` +
      `Each run stops at about ${dollars(budgetCents * 1e4)}, so about ${dollars(budgetCents * 1e4 * repeats)} at most.`,
  );
  if (!flags.yes) {
    console.error("Nothing was started. Add --yes to spend it.");
    process.exitCode = 1;
    return;
  }

  const runs = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    const args = ["bench", ...scope, "--workspace", flags.workspace, "--harness", harness, "--model", model, "--limit", String(limit), "--budget-cents", String(budgetCents)];
    const child = spawn(flags.bridge, args, { stdio: ["ignore", "pipe", "inherit"] });
    const ended = new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
    const lines = [];
    runs.push(lines);
    for await (const text of createInterface({ input: child.stdout })) {
      const line = JSON.parse(text);
      lines.push(line);
      if (line.type === "bench.task" && (line.verdict || line.error)) {
        console.log(`${repeat}/${repeats}  ${line.verdict ?? "stopped"}  ${line.tier ?? "-"}  ${line.family}  ${dollars(line.costMicrousd)}  ${Math.round(line.wallMs / 1000)}s  ${line.title}${line.error ? `  (${line.error})` : ""}`);
      }
    }
    if ((await ended) !== 0) process.exitCode = 1;
  }
  console.log(`\n${report(summarize(runs, taskIds.length))}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main().catch(error => {
    console.error(`dogfood-bridge-bench: ${error.message}`);
    process.exitCode = 1;
  });
}
