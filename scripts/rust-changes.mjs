#!/usr/bin/env node
// Decides whether CI must build and test the Rust workspace for a change.
// Only paths that no Rust code compiles in or reads may skip it, so the
// list is short and anything unknown runs the Rust jobs.
//
// Usage: git diff --name-only --no-renames BASE HEAD | node scripts/rust-changes.mjs
// Prints "true" or "false".

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Rust compiles these in with include_str!, reads them in tests, or bundles
// them into the packaged app.
const READ_BY_RUST = [
  "browser-extension/",
  "browser-skills/",
  "docs/prompts/",
  "docs/protocol/",
  "docs/third-party/",
  "integrations/",
  "src-tauri/",
  "testing/fixtures/",
];

export function needsRust(paths) {
  const changed = paths.map((path) => path.trim()).filter(Boolean);
  if (changed.length === 0) return true;
  return changed.some((path) => !rustIgnores(path));
}

function rustIgnores(path) {
  if (READ_BY_RUST.some((prefix) => path.startsWith(prefix))) return false;
  return path.startsWith("docs/") || path.endsWith(".md");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readFileSync(0, "utf8").split("\n");
  process.stdout.write(`${needsRust(paths)}\n`);
}
