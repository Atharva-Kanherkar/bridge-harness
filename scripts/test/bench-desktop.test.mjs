import assert from "node:assert/strict";
import { test } from "node:test";
import { busy, gpuPercent, parseArgs, summary, table, turnOrder, whenQuiet } from "../bench-desktop.mjs";

test("apps and their environments are read from the command line", () => {
  const options = parseArgs(["--app", "Bridge=/Applications/Bridge.app/", "--app", "T3 Code=/Applications/T3 Code.app",
    "--env", "Bridge:BRIDGE_DATA_DIR=/tmp/bench", "--env", "T3 Code:A=b=c", "--rounds", "3", "--settle", "0"]);
  assert.deepEqual(options.apps, [
    { name: "Bridge", path: "/Applications/Bridge.app", env: ["BRIDGE_DATA_DIR=/tmp/bench"] },
    { name: "T3 Code", path: "/Applications/T3 Code.app", env: ["A=b=c"] },
  ]);
  assert.deepEqual([options.rounds, options.idle, options.settle], [3, 60, 0]);
});

test("a wrong command line says what is wrong", () => {
  const app = ["--app", "Bridge=/Applications/Bridge.app"];
  assert.throws(() => parseArgs([]), /at least one app/);
  assert.throws(() => parseArgs(["--app", "/Applications/Bridge.app"]), /Name=\/path/);
  assert.throws(() => parseArgs([...app, "--env", "Other:A=b"]), /an app named with --app/);
  assert.throws(() => parseArgs([...app, "--rounds", "0"]), /whole number/);
  assert.throws(() => parseArgs([...app, "--idle"]), /needs a value/);
  assert.throws(() => parseArgs([...app, "--fast", "1"]), /Unknown option/);
});

test("a busy machine is named, a quiet one is not", () => {
  assert.equal(busy({ load: 1.2, gpu: 3 }), undefined);
  assert.match(busy({ load: 4, gpu: 3 }), /load average 4\.00/);
  assert.match(busy({ load: 1, gpu: 80 }), /GPU is 80 %/);
  assert.equal(gpuPercent('{"Tiler Utilization %"=9,"Device Utilization %"=41}\n{"Device Utilization %"=7}'), 41);
  assert.equal(gpuPercent(""), 0);
});

test("the GPU use of an app that just quit is waited out, another program's is not", async () => {
  const wait = async () => {};
  const fading = [19, 19, 1];
  assert.deepEqual(await whenQuiet(20, () => ({ load: 1, gpu: fading.shift() }), wait), { load: 1, gpu: 1 });
  let reads = 0;
  assert.deepEqual(await whenQuiet(20, () => ({ load: 1, gpu: (reads++, 80) }), wait), { load: 1, gpu: 80 });
  assert.equal(reads, 11);
});

test("every round starts with another app", () => {
  assert.deepEqual([0, 1, 2].map(round => turnOrder(["a", "b"], round)), [["a", "b"], ["b", "a"], ["a", "b"]]);
});

test("the table leaves out dropped rounds and says when none is left", () => {
  assert.deepEqual(summary([4, 1, Number.NaN, 3]), { median: 3, min: 1, max: 4, n: 3 });
  assert.equal(summary([]), undefined);
  const row = (app, cpuPercent, dropped) => ({ app, windowMs: 100, cpuPercent, wakeupsPerSecond: 5, memoryMB: 50, quitMs: 9, dropped });
  const text = table([{ name: "A" }, { name: "B" }], [row("A", 1), row("A", 3), row("A", 90, "busy"), row("B", 1, "busy")]);
  assert.match(text, /Idle CPU, % of a core \| 2\.00 \[1\.00 to 3\.00\] n=2 \| no clean round/);
});
