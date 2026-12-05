// Drops `mod name;` declarations whose file the base checkout does not have.
//
//   node scripts/latency-base-submodules.mjs <path/to/send_latency.rs>
//
// The send latency workflow copies the pull request's benchmark file into the
// merge base so both sides measure the same workload. A pull request can also
// add a test submodule next to the benchmark (`send_latency/<name>.rs`) that
// uses code the base does not have. Only `measure` is compared, so the base
// keeps the submodules it already has and drops the declarations of the rest,
// with any attribute lines directly above them.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const MOD = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*(?:\/\/.*)?$/;
const ATTRIBUTE = /^\s*#\[.*\]\s*$/;

export function dropMissingSubmodules(source, exists) {
  const lines = source.split("\n");
  const kept = [];
  const dropped = [];
  for (const line of lines) {
    const name = MOD.exec(line)?.[1];
    if (name && !exists(name)) {
      while (kept.length > 0 && ATTRIBUTE.test(kept[kept.length - 1])) kept.pop();
      dropped.push(name);
      continue;
    }
    kept.push(line);
  }
  return { source: kept.join("\n"), dropped };
}

function main(path) {
  if (!path) {
    console.error("usage: node scripts/latency-base-submodules.mjs <file.rs>");
    process.exit(2);
  }
  const folder = join(dirname(path), basename(path, ".rs"));
  const exists = (name) => existsSync(join(folder, `${name}.rs`)) || existsSync(join(folder, name, "mod.rs"));
  const { source, dropped } = dropMissingSubmodules(readFileSync(path, "utf8"), exists);
  if (dropped.length > 0) {
    writeFileSync(path, source);
    console.log(`Base lacks ${dropped.join(", ")}; dropped from ${path}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv[2]);
