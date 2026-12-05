import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { dropMissingSubmodules } from "../latency-base-submodules.mjs";

const script = fileURLToPath(new URL("../latency-base-submodules.mjs", import.meta.url));

const BENCH = ["use super::*;", "", "mod composer;", "#[cfg(test)]", "mod contention;", "", "fn measure() {}", ""].join("\n");

test("drops only the submodules the base lacks, with their attributes", () => {
  const { source, dropped } = dropMissingSubmodules(BENCH, (name) => name === "composer");
  assert.deepEqual(dropped, ["contention"]);
  assert.equal(source, ["use super::*;", "", "mod composer;", "", "fn measure() {}", ""].join("\n"));
});

test("leaves the file alone when every submodule exists", () => {
  const { source, dropped } = dropMissingSubmodules(BENCH, () => true);
  assert.deepEqual(dropped, []);
  assert.equal(source, BENCH);
});

test("reads pub, pub(crate) and trailing comments, and ignores inline modules", () => {
  const input = ["pub mod a;", "pub(crate) mod b; // note", "mod c {", "}", "  mod d ;"].join("\n");
  const { source, dropped } = dropMissingSubmodules(input, () => false);
  assert.deepEqual(dropped, ["a", "b", "d"]);
  assert.equal(source, ["mod c {", "}"].join("\n"));
});

test("the command finds name.rs or name/mod.rs next to the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-latency-base-"));
  try {
    const file = join(dir, "send_latency.rs");
    mkdirSync(join(dir, "send_latency", "nested"), { recursive: true });
    writeFileSync(join(dir, "send_latency", "composer.rs"), "");
    writeFileSync(join(dir, "send_latency", "nested", "mod.rs"), "");
    writeFileSync(file, "mod composer;\nmod nested;\nmod contention;\nfn measure() {}\n");
    const run = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Base lacks contention/);
    assert.equal(readFileSync(file, "utf8"), "mod composer;\nmod nested;\nfn measure() {}\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("random benchmark files keep every other line and every module the base has", () => {
  // Every file ends in a line that is never dropped, so splitting the output is unambiguous.
  let seed = 0x5eed;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const names = ["composer", "contention", "pool", "fixture"];
  const pieces = [
    () => `mod ${names[next(4)]};`,
    () => `pub(crate) mod ${names[next(4)]}; // added`,
    () => "#[cfg(test)]",
    () => "fn measure() {}",
    () => "",
    () => `let ${names[next(4)]} = 1; // mod ${names[next(4)]};`,
    () => `mod ${names[next(4)]} {`,
    () => "}",
  ];
  const isModule = (line) => /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*;/.test(line);
  for (let round = 0; round < 2000; round += 1) {
    const present = new Set(names.filter(() => next(2) === 0));
    const lines = [...Array.from({ length: next(14) }, () => pieces[next(pieces.length)]()), "// end"];
    const { source, dropped } = dropMissingSubmodules(lines.join("\n"), (name) => present.has(name));
    const out = source.split("\n");
    const declared = (line) => /mod\s+(\w+)/.exec(line)[1];
    for (const line of out.filter(isModule)) assert.ok(present.has(declared(line)), `kept ${line} in ${lines}`);
    const keptOthers = out.filter((line) => !isModule(line) && !/^\s*#\[/.test(line));
    const allOthers = lines.filter((line) => !isModule(line) && !/^\s*#\[/.test(line));
    assert.deepEqual(keptOthers, allOthers);
    const keptModules = out.filter(isModule);
    assert.deepEqual(keptModules, lines.filter((line) => isModule(line) && present.has(declared(line))));
    assert.equal(dropped.length, lines.filter(isModule).length - keptModules.length);
  }
});
