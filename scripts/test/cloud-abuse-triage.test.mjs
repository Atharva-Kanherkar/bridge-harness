import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudBase, formatReport, formatThemeReport, listPath, moreLine, parseArgs, printable, reviewerSecret } from "../cloud-abuse-triage.mjs";

test("parses the three commands and refuses anything else", () => {
  assert.deepEqual(parseArgs(["list"]), { command: "list", status: "open", artifact: null, before: null });
  assert.deepEqual(parseArgs(["list", "--status", "actioned"]), { command: "list", status: "actioned", artifact: null, before: null });
  assert.deepEqual(parseArgs(["dismiss", "arep_xxxxxxxxxxxxxxxxxxxxxxxx"]), { command: "dismiss", id: "arep_xxxxxxxxxxxxxxxxxxxxxxxx" });
  assert.deepEqual(parseArgs(["takedown", "arep_xxxxxxxxxxxxxxxxxxxxxxxx", "--reason", "phish"]), { command: "takedown", id: "arep_xxxxxxxxxxxxxxxxxxxxxxxx", reason: "phish" });
  assert.equal(parseArgs(["takedown", "arep_xxxxxxxxxxxxxxxxxxxxxxxx"]), null);
  assert.equal(parseArgs(["dismiss"]), null);
  assert.equal(parseArgs(["delete", "arep_xxxxxxxxxxxxxxxxxxxxxxxx"]), null);
});

test("parses the commands for themes, and only with a listing's id", () => {
  const id = `thl_${"a".repeat(32)}`;
  assert.deepEqual(parseArgs(["themes"]), { command: "themes" });
  assert.deepEqual(parseArgs(["theme-remove", id, "--reason", "copied"]), { command: "theme-remove", id, reason: "copied" });
  assert.deepEqual(parseArgs(["theme-restore", id]), { command: "theme-restore", id });
  assert.deepEqual(parseArgs(["theme-dismiss", id]), { command: "theme-dismiss", id });
  for (const wrong of [["themes", id], ["theme-remove", id], ["theme-restore", "arep_xxxxxxxxxxxxxxxxxxxxxxxx"], ["dismiss", id], ["theme-dismiss", "--all"], ["theme-restore", id, "--reason", "x"]]) assert.equal(parseArgs(wrong), null);
  assert.equal(formatThemeReport({ listing_id: id, created_at: "2026-12-23", reason: "stolen", name: "Har\u001b[2Kbor", detail: "Mine\n\u202eback" }), `${id}  2026-12-23  stolen      "Har [2Kbor"\n    Mine back`);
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
  assert.equal(parseArgs(["takedown", "arep_xxxxxxxxxxxxxxxxxxxxxxxx", "--reason", "--dry-run"]), null);
  assert.equal(parseArgs(["takedown", "arep_xxxxxxxxxxxxxxxxxxxxxxxx", "--reason", "  "]), null);
  assert.equal(parseArgs(["list", "--statuz", "open"]), null);
  assert.equal(parseArgs(["list", "--status"]), null);
  assert.equal(parseArgs(["list", "--status", "bogus"]), null);
  assert.equal(parseArgs(["list", "--status=open"]), null);
  assert.equal(parseArgs(["list", "extra"]), null);
  assert.equal(parseArgs(["dismiss", "arep_111111111111111111111111", "arep_222222222222222222222222"]), null);
  assert.equal(parseArgs(["dismiss", "arep_111111111111111111111111", "--reason", "x"]), null);
  assert.equal(parseArgs(["takedown", "arep_xxxxxxxxxxxxxxxxxxxxxxxx", "--reason", "a", "--reason", "b"]), null);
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

test("lists one artifact and pages with --before, and says how to reach the rest", () => {
  const art = `art_${"A".repeat(24)}`;
  const cursor = "2026-01-01T00:00:00.000Z|arep_" + "0".repeat(24);
  const args = parseArgs(["list", "--artifact", art, "--before", cursor]);
  assert.deepEqual(args, { command: "list", status: "open", artifact: art, before: cursor });
  assert.equal(listPath(args), `/v1/ops/artifact-reports?status=open&artifact=${art}&before=${encodeURIComponent(cursor)}`);
  assert.equal(parseArgs(["list", "--artifact", "nope"]), null);
  assert.equal(moreLine(cursor), `More reports: rerun with --before '${cursor}'`);
});

test("takes only a report id as the positional, and drops Bidi controls", () => {
  assert.equal(parseArgs(["dismiss", "-h"]), null);
  assert.equal(parseArgs(["takedown", "-h", "--reason", "x"]), null);
  assert.equal(parseArgs(["dismiss", "arep_short"]), null);
  assert.equal(printable("Plan\u202e)nwod nekat(\u202c\u2066x\u2069\u200f"), "Plan)nwod nekat(x");
});

test("imports without throwing when the script path is not on disk", () => {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("../cloud-abuse-triage.mjs", import.meta.url).href)}); console.log("ok")`, "/no/such/path"], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "ok");
});

test("trims the secret, so a trailing newline never reaches the header", () => {
  assert.equal(reviewerSecret({ ABUSE_REVIEWER_SECRET: "a-secret\n" }), "a-secret");
  assert.equal(reviewerSecret({}), "");
  assert.doesNotThrow(() => new Headers({ authorization: `Bearer ${reviewerSecret({ ABUSE_REVIEWER_SECRET: "a-secret\n" })}` }));
});
