import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { needsRust } from "../rust-changes.mjs";

const script = fileURLToPath(new URL("../rust-changes.mjs", import.meta.url));

test("a docs-only change skips the Rust jobs", () => {
  assert.equal(needsRust(["AGENTS.md", "docs/latency.md", "docs/design/flow.png"]), false);
  assert.equal(needsRust(["testing/feat-work-facts-ui.md", ".github/ISSUE_TEMPLATE/bug.md"]), false);
});

test("any code or config change runs the Rust jobs", () => {
  assert.equal(needsRust(["docs/latency.md", "src/App.tsx"]), true);
  assert.equal(needsRust(["package.json"]), true);
  assert.equal(needsRust([".github/workflows/ci.yml"]), true);
  assert.equal(needsRust(["bun.lock"]), true);
});

test("Markdown and docs that Rust reads run the Rust jobs", () => {
  assert.equal(needsRust(["docs/prompts/codex-learning-scheduled-task.md"]), true);
  assert.equal(needsRust(["docs/protocol/schemas/session.json"]), true);
  assert.equal(needsRust(["docs/protocol/README.md"]), true);
  assert.equal(needsRust(["src-tauri/bridge-core/src/themes/scene-guide.md"]), true);
  assert.equal(needsRust(["docs/third-party/CodexBar-LICENSE.txt"]), true);
  assert.equal(needsRust(["integrations/omarchy/plugin/README.md"]), true);
  assert.equal(needsRust(["browser-skills/README.md"]), true);
  assert.equal(needsRust(["browser-extension/README.md"]), true);
  assert.equal(needsRust(["testing/fixtures/import/claude/auto-memory/MEMORY.md"]), true);
});

test("an empty or unknown diff runs the Rust jobs", () => {
  assert.equal(needsRust([]), true);
  assert.equal(needsRust(["", "  "]), true);
});

test("the command line reads paths from stdin", () => {
  const run = (input) =>
    spawnSync(process.execPath, [script], { input, encoding: "utf8" }).stdout.trim();
  assert.equal(run("README.md\ndocs/web-client.md\n"), "false");
  assert.equal(run("README.md\nsrc-tauri/Cargo.toml\n"), "true");
  assert.equal(run(""), "true");
});

test("CI lists both ends of a move", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.slice(workflow.indexOf("  rust-changes:"), workflow.indexOf("  rust:\n"));
  assert.match(job, /git diff --name-only --no-renames "\$base" HEAD/);
});
