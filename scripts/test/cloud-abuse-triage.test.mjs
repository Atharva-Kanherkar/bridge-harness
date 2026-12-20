import assert from "node:assert/strict";
import { test } from "node:test";
import { formatReport, parseArgs, printable } from "../cloud-abuse-triage.mjs";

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
