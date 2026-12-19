import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs } from "../cloud-abuse-triage.mjs";

test("parses the three commands and refuses anything else", () => {
  assert.deepEqual(parseArgs(["list"]), { command: "list", status: "open" });
  assert.deepEqual(parseArgs(["list", "--status", "actioned"]), { command: "list", status: "actioned" });
  assert.deepEqual(parseArgs(["dismiss", "arep_x"]), { command: "dismiss", id: "arep_x" });
  assert.deepEqual(parseArgs(["takedown", "arep_x", "--reason", "phish"]), { command: "takedown", id: "arep_x", reason: "phish" });
  assert.equal(parseArgs(["takedown", "arep_x"]), null);
  assert.equal(parseArgs(["dismiss"]), null);
  assert.equal(parseArgs(["delete", "arep_x"]), null);
});
