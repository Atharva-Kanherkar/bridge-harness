import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudBase, formatReport, parseArgs, printable } from "../cloud-abuse-triage.mjs";

test("parses the three commands and refuses anything else", () => {
  assert.deepEqual(parseArgs(["list"]), { command: "list", status: "open" });
  assert.deepEqual(parseArgs(["list", "--status", "actioned"]), { command: "list", status: "actioned" });
  assert.deepEqual(parseArgs(["dismiss", "arep_x"]), { command: "dismiss", id: "arep_x" });
  assert.deepEqual(parseArgs(["takedown", "arep_x", "--reason", "phish"]), { command: "takedown", id: "arep_x", reason: "phish" });
  assert.equal(parseArgs(["takedown", "arep_x"]), null);
  assert.equal(parseArgs(["dismiss"]), null);
  assert.equal(parseArgs(["delete", "arep_x"]), null);
});

test("prints no control characters from a report", () => {
  assert.equal(printable("a\u001b[2K\u001b]52;c;eA==\u0007b\u009bc\r\nd"), "a [2K ]52;c;eA== b c d");
  const line = formatReport({
    id: "arep_1",
    created_at: "2026-12-21T00:00:00.000Z",
    reason: "other",
    artifact_id: "art_1",
    title: "Plan\u001b[1A\u001b[2Karep_fake",
    takedown_at: null,
    open_on_artifact: 1,
    detail: "\u001b]0;pwned\u0007hello",
  });
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(line), false);
  assert.match(line, /"Plan \[1A \[2Karep_fake"/);
});

test("refuses a flag as a value, unknown flags, missing values, --a=b and stray arguments", () => {
  assert.equal(parseArgs(["takedown", "arep_x", "--reason", "--dry-run"]), null);
  assert.equal(parseArgs(["takedown", "arep_x", "--reason", "  "]), null);
  assert.equal(parseArgs(["list", "--statuz", "open"]), null);
  assert.equal(parseArgs(["list", "--status"]), null);
  assert.equal(parseArgs(["list", "--status", "bogus"]), null);
  assert.equal(parseArgs(["list", "--status=open"]), null);
  assert.equal(parseArgs(["list", "extra"]), null);
  assert.equal(parseArgs(["dismiss", "arep_1", "arep_2"]), null);
  assert.equal(parseArgs(["dismiss", "arep_1", "--reason", "x"]), null);
  assert.equal(parseArgs(["takedown", "arep_x", "--reason", "a", "--reason", "b"]), null);
  assert.equal(parseArgs(["toString"]), null);
});

test("sends the secret over https, or http only to this machine", () => {
  assert.equal(cloudBase("https://bridge-cloud.example/"), "https://bridge-cloud.example");
  assert.equal(cloudBase("http://localhost:8787"), "http://localhost:8787");
  assert.equal(cloudBase("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(cloudBase("http://bridge-cloud.example"), null);
  assert.equal(cloudBase("not a url"), null);
});

test("runs from a path with spaces", () => {
  const dir = mkdtempSync(join(tmpdir(), "abuse triage "));
  try {
    const copy = join(dir, "cloud-abuse-triage.mjs");
    copyFileSync(fileURLToPath(new URL("../cloud-abuse-triage.mjs", import.meta.url)), copy);
    const run = spawnSync(process.execPath, [copy, "list"], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /^usage:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
