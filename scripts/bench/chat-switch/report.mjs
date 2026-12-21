#!/usr/bin/env node
// Fold the runner's JSON results into one Markdown comparison.
//
//   node scripts/bench/chat-switch/report.mjs <dir with base-N.json and head-N.json>
//
// Samples from every pass of a side are pooled before percentiles are taken.
// Targets are the epic's: a warm return under 50 ms at p95, an uncached open
// under 150 ms at p95, both measured to the first frame showing the chat's
// newest message.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: report.mjs <results dir>");

const TARGETS = { warm: 50, evicted: 150, first: 150 };
const SCENARIOS = ["first", "evicted", "warm", "evicted+writer", "warm+writer"];

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const runs = { base: [], head: [] };
for (const file of readdirSync(dir).filter(name => /^(base|head)-\d+\.json$/.test(name)).sort()) {
  runs[file.split("-")[0]].push(JSON.parse(readFileSync(join(dir, file), "utf8")));
}

function pooled(side, scenario) {
  const samples = runs[side].flatMap(run => run.samples?.[scenario] ?? []);
  const ok = samples.filter(sample => typeof sample.shown === "number");
  const shown = ok.map(sample => sample.shown);
  return {
    count: samples.length,
    timeouts: samples.length - ok.length,
    p50: percentile(shown, 50),
    p95: percentile(shown, 95),
    max: percentile(shown, 100),
    longFrames: ok.length ? ok.reduce((sum, sample) => sum + sample.longFrames, 0) / ok.length : null,
    wsKb: percentile(samples.map(sample => sample.wsBytes / 1024), 50),
  };
}

const ms = value => value === null || value === undefined ? "n/a" : `${Math.round(value)} ms`;
const kb = value => value === null || value === undefined ? "n/a" : `${Math.round(value)} KB`;
const lines = [];
lines.push("## Chat switch bench", "");
try { lines.push("```", readFileSync(join(dir, "revisions.txt"), "utf8").trim(), "```", ""); } catch { /* no revisions file */ }
const machine = runs.head[0]?.machine ?? runs.base[0]?.machine;
if (machine) lines.push(`Runner: ${machine.cpus} CPUs (${machine.cpuModel}), ${machine.memoryGb} GB, Node ${machine.node}. Passes: base ${runs.base.length}, head ${runs.head.length}.`, "");
const sizes = runs.head[0]?.fixture ?? runs.base[0]?.fixture;
if (sizes) lines.push(`Fixture: ${Object.entries(sizes).filter(([name]) => !name.startsWith("medium-") || name === "medium-01").map(([name, size]) => `${name} ${size.entries} entries / ${(size.payloadBytes / 1e6).toFixed(1)} MB`).join(", ")} (medium-01..10 alike).`, "");
lines.push("Click to the first frame showing the chat's newest message. Pooled over every pass.", "");
lines.push("| Scenario | Side | n | p50 | p95 | max | timeouts | long frames / switch | WS bytes p50 | p95 target |");
lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---|");
for (const scenario of SCENARIOS) {
  const target = TARGETS[scenario.replace("+writer", "")];
  for (const side of ["base", "head"]) {
    const row = pooled(side, scenario);
    if (!row.count) continue;
    const meets = target && row.p95 !== null ? (row.p95 < target ? `< ${target} ms: met` : `< ${target} ms: missed`) : "";
    lines.push(`| ${scenario} | ${side} | ${row.count} | ${ms(row.p50)} | ${ms(row.p95)} | ${ms(row.max)} | ${row.timeouts} | ${row.longFrames === null ? "n/a" : row.longFrames.toFixed(2)} | ${kb(row.wsKb)} | ${meets} |`);
  }
}
lines.push("");
lines.push("| Heap after scenarios | Side | JS heap used | DOM nodes |", "|---|---|---:|---:|");
for (const key of ["heap", "heap+writer"]) {
  for (const side of ["base", "head"]) {
    for (const [index, run] of runs[side].entries()) {
      const heap = run.scenarios?.[key];
      if (heap) lines.push(`| ${key} (pass ${index + 1}) | ${side} | ${heap.jsHeapUsedMb} MB | ${heap.nodes} |`);
    }
  }
}
lines.push("", "| View state after a switch away and back | Side | newest group still open |", "|---|---|---|");
for (const side of ["base", "head"]) {
  for (const [index, run] of runs[side].entries()) {
    if (run.viewState) lines.push(`| pass ${index + 1} | ${side} | ${run.viewState.expandedAfterReturn ?? "n/a"} |`);
  }
}
lines.push("", "Reader parked far back in `long` while it grows and older turns are trimmed above them: how far their row moved on screen, every frame for 9 s.", "", "| Trim above a parked reader | Side | trimmed | rows parked / before / after | max shift | final shift |", "|---|---|---|---|---:|---:|");
for (const side of ["base", "head"]) {
  for (const [index, run] of runs[side].entries()) {
    const trim = run.trim;
    if (!trim) continue;
    if (trim.error) lines.push(`| pass ${index + 1} | ${side} | n/a: ${trim.error} | | | |`);
    else lines.push(`| pass ${index + 1} | ${side} | ${trim.trimmed}${trim.trimmedAtMs !== null ? ` at ${trim.trimmedAtMs} ms` : ""} | ${trim.rowsParked} / ${trim.rowsBefore} / ${trim.rowsAfter} | ${trim.maxShiftPx} px | ${trim.finalShiftPx ?? "row gone"}${trim.finalShiftPx !== null ? " px" : ""} |`);
  }
}
const failures = [...runs.base, ...runs.head].flatMap(run => (run.failures ?? []).map(failure => `${run.label}: ${String(failure).split("\n")[0]}`));
if (failures.length) lines.push("", "Failures:", ...failures.map(failure => `- ${failure}`));
console.log(lines.join("\n"));
