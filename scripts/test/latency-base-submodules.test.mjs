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
