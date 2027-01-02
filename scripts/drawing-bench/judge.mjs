#!/usr/bin/env node
// A blind second opinion on the drawing bench: a model looks at two renders of
// the same request, in random order and without knowing which is which, and
// scores both. Run score.mjs on both directories first (it writes the PNGs).
//
//   node scripts/drawing-bench/judge.mjs <dir A> <dir B> [--model claude-opus-5-5]
//   node scripts/drawing-bench/judge.mjs <dir A> <dir B> --sketch
//
// --sketch compares what notes::evals::sketch::live_sketch kept on what makes a
// good sketch, every picture of a page together. It needs no score.mjs: blocks
// have their pictures, and an Excalidraw drawing is rendered here.
//
// Uses the `claude` CLI. Results go to <dir B>/judge.json and are printed.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { openRenderer } from "./score.mjs";

const args = process.argv.slice(2);
const modelAt = args.indexOf("--model");
const model = modelAt >= 0 ? args.splice(modelAt, 2)[1] : "claude-opus-5-5";
const sketchAt = args.indexOf("--sketch");
const sketch = sketchAt >= 0;
if (sketch) args.splice(sketchAt, 1);
const [dirA, dirB] = args.map(dir => path.resolve(dir));
if (!dirA || !dirB) {
  console.error("usage: judge.mjs <dir A> <dir B> [--model id] [--sketch]");
  process.exit(2);
}
const rowsOf = dir => sketch
  ? fs.readdirSync(dir).filter(name => /-\d+\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))).filter(row => row.sketch)
  : JSON.parse(fs.readFileSync(path.join(dir, "scores.json"), "utf8")).rows.filter(row => row.png);
const [rowsA, rowsB] = [rowsOf(dirA), rowsOf(dirB)];
/** The pictures of a row, as paths: light ones only, since both sides have them. */
const pictures = (dir, row) => (sketch ? row.pictures.filter(name => !name.endsWith("-dark.png")) : [row.png]).map(name => path.join(dir, name));
if (sketch) {
  const drawn = [[dirA, rowsA], [dirB, rowsB]].flatMap(([dir, rows]) => rows.filter(row => row.pictures.length === 0).flatMap(row => [...(row.markdown ?? "").matchAll(/```excalidraw\n([\s\S]*?)\n```/g)].map(([, scene], n) => ({ dir, row, scene, name: `${row.id}-${row.run}-drawing-${n + 1}.png` }))));
  if (drawn.length > 0) {
    const renderer = await openRenderer();
    try {
      for (const { dir, row, scene, name } of drawn) {
        await renderer.render(JSON.parse(scene), path.join(dir, name));
        row.pictures.push(name);
      }
    } finally {
      await renderer.close();
    }
  }
}
const ask = (dir, row) => JSON.parse(fs.readFileSync(path.join(dir, `${row.id}-${row.run}.json`), "utf8")).ask;

const KEYS = sketch ? ["onehand", "fiveseconds", "clean", "faithful", "overall"] : ["faithful", "readable", "layout", "overall"];
const SKETCH_RUBRIC = `Score each image from 1 to 10 on:
- onehand: looks drawn by one hand, with one style of line, type and color
- fiveseconds: the point is clear in five seconds
- clean: nothing overlaps, every word is whole and every arrow is easy to follow
- faithful: what the request asks for is there, joined the right way, nothing invented
- overall: how glad a person would be to find it in their notes
Reply with only this JSON: {"first": {"onehand": n, "fiveseconds": n, "clean": n, "faithful": n, "overall": n, "claim": whether the title says the point and not only the topic (true or false), "issues": "one short line"}, "second": {same}, "better": "first" | "second" | "tie"}`;
const RUBRIC = sketch ? SKETCH_RUBRIC : `Score each image from 1 to 10 on:
- faithful: every part and connection the request asks for is there, joined the right way, nothing invented
- readable: every label is whole and inside its shape, nothing sits on top of anything, arrows and their labels are clear, text is large enough to read at this size
- layout: the flow reads in one direction, shapes are aligned and evenly spaced, the drawing uses the space well
- overall: how glad a person would be to find it in their notes
Reply with only this JSON: {"first": {"faithful": n, "readable": n, "layout": n, "overall": n, "issues": "one short line"}, "second": {same}, "better": "first" | "second" | "tie"}`;

const run = promisify(execFile);
const results = [];
async function judge(b) {
  const a = rowsA.find(row => row.id === b.id && row.run === b.run) ?? rowsA.find(row => row.id === b.id);
  const shown = { A: a ? pictures(dirA, a) : [], B: pictures(dirB, b) };
  if (shown.A.length === 0 || shown.B.length === 0) return console.log(`${b.id.padEnd(18)} no pair: A has ${shown.A.length} pictures, B has ${shown.B.length}`);
  const flip = Math.random() < 0.5;
  const [first, second] = flip ? [shown.B, shown.A] : [shown.A, shown.B];
  const prompt = `Two people drew a diagram in their notes app for this request:\n\n"${ask(dirB, b)}"\n\nThe first drawing is the image at ${first.join(" and ")}, and the second is the image at ${second.join(" and ")}. Read every image; where a drawing has more than one, judge them together. Each is shown exactly as the notes page shows it, fitted to a 640 px wide column.\n\n${RUBRIC}`;
  let verdict = null;
  for (let attempt = 0; attempt < 2 && !verdict; attempt++) {
    try {
      const { stdout: out } = await run("claude", ["-p", prompt, "--model", model, "--allowedTools", "Read", "--output-format", "text"], { encoding: "utf8", timeout: 240000, cwd: path.dirname(dirA) });
      verdict = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    } catch (error) {
      console.error(`judge failed on ${b.id}: ${String(error.message).slice(0, 200)}`);
    }
  }
  if (!verdict) return;
  const scoreA = flip ? verdict.second : verdict.first;
  const scoreB = flip ? verdict.first : verdict.second;
  const better = verdict.better === "tie" ? "tie" : (verdict.better === "first") !== flip ? "A" : "B";
  results.push({ id: b.id, run: b.run, holdout: b.holdout, A: scoreA, B: scoreB, better });
  console.log(`${b.id.padEnd(18)} A ${scoreA.overall}  B ${scoreB.overall}  better ${better}   A: ${scoreA.issues}  |  B: ${scoreB.issues}`);
}
const waiting = [...rowsB];
await Promise.all(Array.from({ length: 4 }, async () => {
  while (waiting.length > 0) await judge(waiting.shift());
}));
const mean = (list, side, key) => list.length ? list.reduce((total, r) => total + r[side][key], 0) / list.length : 0;
const summary = Object.fromEntries(["all", "dev", "holdout"].map(group => {
  const list = results.filter(r => group === "all" || (group === "holdout") === Boolean(r.holdout));
  const stats = { n: list.length, Bwins: list.filter(r => r.better === "B").length, Awins: list.filter(r => r.better === "A").length, ties: list.filter(r => r.better === "tie").length };
  for (const key of KEYS) stats[key] = { A: +mean(list, "A", key).toFixed(2), B: +mean(list, "B", key).toFixed(2) };
  return [group, stats];
}));
fs.writeFileSync(path.join(dirB, "judge.json"), JSON.stringify({ model, a: dirA, b: dirB, summary, results }, null, 2));
for (const [group, s] of Object.entries(summary)) {
  console.log(`${group}: n ${s.n}, B better ${s.Bwins}, A better ${s.Awins}, ties ${s.ties}; ${KEYS.map(key => `${key} A ${s[key].A} vs B ${s[key].B}`).join("; ")}`);
}
