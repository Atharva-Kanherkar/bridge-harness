#!/usr/bin/env node
// Compares desktop apps on one Mac: time to the first window, then CPU, wakeups
// and memory while the app sits idle in front. The apps take turns, and a round
// only counts when the machine was quiet before and after it.
//
//   node scripts/bench-desktop.mjs --app "Bridge=/Applications/Bridge.app" \
//     --app "T3 Code=/Applications/T3 Code.app" --rounds 5 --idle 60 --json out.json
//
// --env "Bridge:BRIDGE_DATA_DIR=/tmp/bench" points one app at a scratch folder.
// Without it the app opens your own data. Nothing is cleared either way.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** A launch settles for this long before the idle minute starts. */
const SETTLE_SECONDS = 30;
export const QUIET = { load: 2.5, gpu: 15 };

export function parseArgs(argv) {
  const options = { apps: [], rounds: 5, idle: 60, settle: SETTLE_SECONDS, json: undefined };
  const env = [];
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--app") {
      const split = value.indexOf("=");
      if (split < 1) throw new Error(`--app takes Name=/path/to/App.app, got ${value}`);
      options.apps.push({ name: value.slice(0, split), path: value.slice(split + 1).replace(/\/$/, ""), env: [] });
    } else if (flag === "--env") env.push(value);
    else if (["--rounds", "--idle", "--settle"].includes(flag)) {
      const number = Number(value);
      if (!Number.isInteger(number) || number < (flag === "--settle" ? 0 : 1)) throw new Error(`${flag} takes a whole number, got ${value}`);
      options[flag.slice(2)] = number;
    } else if (flag === "--json") options.json = value;
    else throw new Error(`Unknown option ${flag}`);
  }
  if (!options.apps.length) throw new Error("Name at least one app with --app Name=/path/to/App.app");
  for (const entry of env) {
    const app = options.apps.find(candidate => entry.startsWith(`${candidate.name}:`));
    if (!app) throw new Error(`--env takes AppName:KEY=VALUE for an app named with --app, got ${entry}`);
    app.env.push(entry.slice(app.name.length + 1));
  }
  return options;
}

/** Why this machine is too busy to measure on, or undefined. */
export function busy({ load, gpu }) {
  if (load > QUIET.load) return `load average ${load.toFixed(2)} is over ${QUIET.load}`;
  if (gpu > QUIET.gpu) return `the GPU is ${gpu} % busy, over ${QUIET.gpu} %`;
  return undefined;
}

export function gpuPercent(ioreg) {
  return Math.max(0, ...[...ioreg.matchAll(/"Device Utilization %"=(\d+)/g)].map(match => Number(match[1])));
}

export function summary(values) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return undefined;
  const middle = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1), n: sorted.length };
}

/** The apps of one round, starting with another one each time so no app always goes first. */
export const turnOrder = (apps, round) => apps.map((_, index) => apps[(index + round) % apps.length]);

const METRICS = [["windowMs", "First window, ms", 0], ["cpuPercent", "Idle CPU, % of a core", 2],
  ["wakeupsPerSecond", "Idle wakeups/s", 0], ["memoryMB", "Memory, MB", 0], ["quitMs", "Quit, ms", 0]];

export function table(apps, rows) {
  const lines = [`| | ${apps.map(app => app.name).join(" | ")} |`, `|---|${apps.map(() => "---").join("|")}|`];
  for (const [key, label, digits] of METRICS) {
    const cells = apps.map(app => {
      const value = summary(rows.filter(row => row.app === app.name && !row.dropped).map(row => row[key]));
      return value ? `${value.median.toFixed(digits)} [${value.min.toFixed(digits)} to ${value.max.toFixed(digits)}] n=${value.n}` : "no clean round";
    });
    lines.push(`| ${label} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

const sleep = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));

function machine() {
  const load = Number(execFileSync("sysctl", ["-n", "vm.loadavg"], { encoding: "utf8" }).split(" ")[1]);
  return { load, gpu: gpuPercent(execFileSync("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"], { encoding: "utf8" })) };
}

/** The machine once it is quiet, or as it is after `seconds`. macOS goes on
 *  reporting the GPU use of an app for some seconds after it quit. */
export async function whenQuiet(seconds, read = machine, wait = sleep) {
  let now = read();
  for (let waited = 0; busy(now) && waited < seconds; waited += 2) {
    await wait(2);
    now = read();
  }
  return now;
}

async function measure(tool, app, options) {
  const probe = (...args) => JSON.parse(spawnSync(tool, args, { encoding: "utf8" }).stdout);
  const before = machine();
  const watcher = spawn(tool, ["window", app.path, "30"]);
  let output = "";
  watcher.stdout.on("data", chunk => { output += chunk; });
  await sleep(0.3);
  const opened = Date.now();
  execFileSync("open", ["-n", ...app.env.flatMap(entry => ["--env", entry]), app.path]);
  await new Promise(resolve => watcher.on("close", resolve));
  const window = JSON.parse(output);
  let row;
  try {
    await sleep(options.settle);
    const idle = probe("idle", app.path, String(options.idle));
    row = { app: app.name, windowMs: window.at - opened, ...idle, before };
  } finally {
    const quit = probe("quit", app.path, "20");
    if (row) row.quitMs = quit.ms;
    if (quit.running) throw new Error(`${app.name} did not quit within 20 s. Close it, then run this again.`);
  }
  await sleep(3);
  return { ...row, after: await whenQuiet(20) };
}

async function main() {
  if (process.platform !== "darwin") throw new Error("This compares macOS apps, so it only runs on a Mac.");
  const options = parseArgs(process.argv.slice(2));
  const build = mkdtempSync(path.join(tmpdir(), "bench-desktop-"));
  const rows = [];
  try {
    const tool = path.join(build, "bench-desktop");
    execFileSync("swiftc", ["-O", fileURLToPath(new URL("./bench-desktop.swift", import.meta.url)), "-o", tool], { stdio: "inherit" });
    for (const app of options.apps) {
      const { pids } = JSON.parse(execFileSync(tool, ["running", app.path], { encoding: "utf8" }));
      if (pids.length) throw new Error(`${app.name} is already open. Quit it first, so its own work is not counted.`);
    }
    const reason = busy(await whenQuiet(20));
    if (reason) throw new Error(`This Mac is too busy to measure on: ${reason}.`);
    for (let round = 0; round < options.rounds; round++) {
      for (const app of turnOrder(options.apps, round)) {
        const row = { round: round + 1, ...await measure(tool, app, options) };
        row.dropped = busy(row.before) ?? busy(row.after);
        rows.push(row);
        console.log(`${row.round}/${options.rounds} ${app.name}: window ${Math.round(row.windowMs)} ms, CPU ${row.cpuPercent.toFixed(2)} %, ${Math.round(row.memoryMB)} MB${row.dropped ? ` (dropped: ${row.dropped})` : ""}`);
      }
    }
  } finally {
    rmSync(build, { recursive: true, force: true });
    if (options.json && rows.length) writeFileSync(options.json, `${JSON.stringify({ options, rows }, null, 2)}\n`);
  }
  console.log(`\n${table(options.apps, rows)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exit(1); });
}
