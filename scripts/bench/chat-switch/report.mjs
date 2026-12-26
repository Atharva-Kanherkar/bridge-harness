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
const num = value => value === null || value === undefined ? "n/a" : String(value);
lines.push("", "Scrolling down through `long` after scrolling back until it holds about 100, then about 1,000 rows. At rest: rows in the page and DOM nodes. Sweep: 90 px a frame for up to 120 frames, starting four screens from the top; frame times, frames over 25 ms, frames with a blank spacer under the middle of the viewport, and the most rows in the page.", "");
lines.push("| Rows held | Side | rows in page at rest | DOM nodes (CDP) | JS heap | frame p50 / p95 / max | long frames | blank frames | most rows in page |");
lines.push("|---|---|---:|---:|---:|---|---:|---:|---:|");
for (const target of [...new Set([...runs.base, ...runs.head].flatMap(run => (run.scroll ?? []).map(point => point.target)).filter(Boolean))]) {
  for (const side of ["base", "head"]) {
    for (const [index, run] of runs[side].entries()) {
      const point = (run.scroll ?? []).find(item => item.target === target);
      if (!point) continue;
      lines.push(`| ~${target}: ${num(point.held)} (pass ${index + 1}) | ${side} | ${num(point.mountedAtRest)} | ${num(point.nodes)} | ${num(point.jsHeapUsedMb)} MB | ${num(point.frameP50)} / ${num(point.frameP95)} / ${num(point.frameMax)} ms | ${num(point.longFrames)} of ${num(point.frames)} | ${num(point.blankFrames)} | ${num(point.mountedMax)} |`);
    }
  }
}
for (const side of ["base", "head"]) {
  for (const [index, run] of runs[side].entries()) {
    for (const point of run.scroll ?? []) if (point.error) lines.push(`| (pass ${index + 1}) | ${side} | n/a: ${point.error} | | | | | | |`);
  }
}
lines.push("", "Reader parked far back in `long` while it grows and older turns are trimmed above them: how far their row moved on screen, every frame for 9 s, and how those frames ran.", "", "| Trim above a parked reader | Side | trimmed | rows parked / before / after | max shift | final shift | frame p50 / p95 / max | long frames | most rows in page |", "|---|---|---|---|---:|---:|---|---:|---:|");
for (const side of ["base", "head"]) {
  for (const [index, run] of runs[side].entries()) {
    const trim = run.trim;
    if (!trim) continue;
    if (trim.error) lines.push(`| pass ${index + 1} | ${side} | n/a: ${trim.error} | | | | | | |`);
    else lines.push(`| pass ${index + 1} | ${side} | ${trim.trimmed}${trim.trimmedAtMs !== null ? ` at ${trim.trimmedAtMs} ms` : ""} | ${trim.rowsParked} / ${trim.rowsBefore} / ${trim.rowsAfter} | ${trim.maxShiftPx} px | ${trim.finalShiftPx ?? "row gone"}${trim.finalShiftPx !== null ? " px" : ""} | ${num(trim.frameP50)} / ${num(trim.frameP95)} / ${num(trim.frameMax)} ms | ${num(trim.longFrames)} | ${num(trim.mountedMax)} |`);
  }
}
const hasIdle = [...runs.base, ...runs.head].some(run => run.idle);
if (hasIdle) {
  lines.push("", "Idle traffic with `long` open: 60 s quiet, then 60 s while `busy` (same workspace) receives writes and state changes.", "");
  lines.push("| Idle phase | Side | requests | WS KB (tx / rx) | get_session_history | get_session_forest | forest_digest | get_config_state | state / delta | workspace_stats |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  const req = (phase, method) => phase?.requests?.[method] ?? 0;
  for (const key of ["quiet", "busy"]) {
    for (const side of ["base", "head"]) {
      for (const [index, run] of runs[side].entries()) {
        const phase = run.idle?.[key];
        if (!phase) continue;
        const stateReqs = req(phase, "state/get_state") + req(phase, "state/get_app_state") + req(phase, "state/get_app_state_delta");
        lines.push(`| ${key} (pass ${index + 1}) | ${side} | ${phase.totalRequests} | ${Math.round(phase.wsBytes / 1024)} KB (${Math.round(phase.txBytes / 1024)} / ${Math.round(phase.rxBytes / 1024)}) | ${req(phase, "sessions/get_session_history")} | ${req(phase, "sessions/get_session_forest")} | ${req(phase, "sessions/get_session_forest_digest")} | ${req(phase, "config/get_config_state")} | ${stateReqs} | ${req(phase, "workspaces/refresh_workspace_stats")} |`);
      }
    }
  }
  const allMethods = [...new Set([...runs.base, ...runs.head].flatMap(run => [
    ...Object.keys(run.idle?.quiet?.requests ?? {}),
    ...Object.keys(run.idle?.busy?.requests ?? {}),
  ]))].sort();
  if (allMethods.length) {
    lines.push("", "<details><summary>Idle requests by method (all passes summed)</summary>", "", "| Method | base quiet | head quiet | base busy | head busy |", "|---|---:|---:|---:|---:|");
    const sum = (side, key, method) => runs[side].reduce((total, run) => total + (run.idle?.[key]?.requests?.[method] ?? 0), 0);
    for (const method of allMethods) {
      lines.push(`| \`${method}\` | ${sum("base", "quiet", method)} | ${sum("head", "quiet", method)} | ${sum("base", "busy", method)} | ${sum("head", "busy", method)} |`);
    }
    lines.push("", "</details>");
  }
  for (const side of ["base", "head"]) {
    for (const [index, run] of runs[side].entries()) {
      if (run.idle?.error) lines.push(`- idle ${side} pass ${index + 1}: ${run.idle.error}`);
    }
  }
}
if ([...runs.base, ...runs.head].some(run => run.mentions)) {
  lines.push("", "Clicking a chat in the same checkout and typing `@`: click to usable file suggestions, and the scans of the checkout behind them.", "");
  lines.push("| Mentions | Side | n | p50 | p95 | max | timeouts | scans / switch | file list KB / switch |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const side of ["base", "head"]) {
    for (const [index, run] of runs[side].entries()) {
      const point = run.mentions;
      if (point?.error) { lines.push(`- mentions ${side} pass ${index + 1}: ${point.error}`); continue; }
      if (!point) continue;
      const shown = point.samples.filter(value => typeof value === "number");
      lines.push(`| pass ${index + 1} | ${side} | ${point.samples.length} | ${ms(percentile(shown, 50))} | ${ms(percentile(shown, 95))} | ${ms(percentile(shown, 100))} | ${point.samples.length - shown.length} | ${(point.scans / point.samples.length).toFixed(2)} | ${kb(point.bytes / 1024 / point.samples.length)} |`);
    }
  }
}
if ([...runs.base, ...runs.head].some(run => run.hover)) {
  const loads = ["quiet", "+writer"];
  lines.push("", "Pointing at a cold chat before the click, with a real pointer. `none` is the same chats clicked without pointing. Reused: the click used a page asked for before it, with no newest-page read of its own. Ready: that page had already landed at the click; the rest were taken over while still out. Pooled over every pass.", "");
  lines.push("| Scenario | Side | n | p50 | p95 | max | timeouts | reused | ready | history reads / open | history KB / open |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  const mean = (samples, value) => samples.reduce((sum, sample) => sum + value(sample), 0) / samples.length;
  for (const load of loads) {
    for (const kind of ["none", "hover", "hover-early"]) {
      for (const side of ["base", "head"]) {
        const samples = runs[side].flatMap(run => run.hover?.[load]?.samples?.[kind] ?? []);
        if (!samples.length) continue;
        const shown = samples.map(sample => sample.shown).filter(value => typeof value === "number");
        lines.push(`| ${kind}${load === "quiet" ? "" : load} | ${side} | ${samples.length} | ${ms(percentile(shown, 50))} | ${ms(percentile(shown, 95))} | ${ms(percentile(shown, 100))} | ${samples.length - shown.length} | ${Math.round(mean(samples, sample => sample.reused ? 100 : 0))}% | ${Math.round(mean(samples, sample => sample.ready ? 100 : 0))}% | ${mean(samples, sample => sample.historyReads).toFixed(2)} | ${kb(mean(samples, sample => sample.historyBytes / 1024))} |`);
      }
    }
  }
  lines.push("", "Crossing every row without a click: every byte is wasted.", "");
  lines.push("| Sweep | Side | rows | history reads | most out at once | wasted | long frames | worst frame |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|");
  for (const load of loads) {
    for (const sweep of ["pointer, 30 ms a row", "pointer, 150 ms a row", "keyboard, 30 ms a row"]) {
      for (const side of ["base", "head"]) {
        for (const [index, run] of runs[side].entries()) {
          const point = run.hover?.[load]?.sweeps?.[sweep];
          if (point) lines.push(`| ${sweep}${load === "quiet" ? "" : `, ${load}`} (pass ${index + 1}) | ${side} | ${point.rows} | ${point.reads} | ${point.mostAtOnce} | ${kb(point.bytes / 1024)} | ${point.longFrames} | ${ms(point.worstFrame)} |`);
        }
      }
    }
  }
  for (const side of ["base", "head"]) {
    for (const [index, run] of runs[side].entries()) if (run.hover?.error) lines.push(`- hover ${side} pass ${index + 1}: ${run.hover.error}`);
  }
}
const failures = [...runs.base, ...runs.head].flatMap(run => (run.failures ?? []).map(failure => `${run.label}: ${String(failure).split("\n")[0]}`));
if (failures.length) lines.push("", "Failures:", ...failures.map(failure => `- ${failure}`));
console.log(lines.join("\n"));
