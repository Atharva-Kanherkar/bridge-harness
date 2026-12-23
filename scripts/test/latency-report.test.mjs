import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../latency-report.mjs", import.meta.url));

function report(latencyRows, harnessNow) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-latency-report-"));
  try {
    const db = new DatabaseSync(join(dir, "bridge.db"));
    db.exec(`
      CREATE TABLE sessions(id TEXT, harness TEXT, kind TEXT);
      CREATE TABLE session_entries(session_id TEXT, sequence INTEGER, kind TEXT, created_at TEXT, payload TEXT);
      CREATE TABLE events(id INTEGER PRIMARY KEY, source TEXT, kind TEXT, entity_id TEXT, body TEXT, created_at TEXT);
    `);
    db.prepare("INSERT INTO sessions VALUES('chat', ?, 'direct')").run(harnessNow);
    const insert = db.prepare("INSERT INTO events(source, kind, entity_id, body, created_at) VALUES('latency', ?, 'chat', ?, ?)");
    for (const [kind, body, at] of latencyRows) insert.run(kind, JSON.stringify(body), at);
    db.close();
    const result = spawnSync(process.execPath, [script, "--data-dir", dir, "--since", "2026-12-01", "--json"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).rows;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const labels = (rows, metric) => rows.filter((row) => row.metric === metric && row.harness !== "all").map((row) => [row.harness, row.p50]);

test("a row from before a harness switch keeps the harness that ran it", () => {
  const rows = report([
    ["latency.launch", { harness: "claude", totalMs: 1, steps: [] }, "2026-12-02T10:00:00Z"],
    ["latency.submit", { totalMs: 100, steps: [] }, "2026-12-02T10:00:01Z"],
    ["latency.launch", { harness: "codex", totalMs: 1, steps: [] }, "2026-12-02T11:00:00Z"],
    ["latency.submit", { totalMs: 200, steps: [] }, "2026-12-02T11:00:01Z"],
  ], "codex");
  assert.deepEqual(labels(rows, "ledger.submit.total"), [["claude", 100], ["codex", 200]]);
});

test("turn rows are reported per harness", () => {
  const rows = report([
    ["latency.turn", { harness: "opencode", totalMs: 900, firstOutputMs: 400, firstOutputBridgeMs: 3 }, "2026-12-02T10:00:00Z"],
  ], "claude");
  assert.deepEqual(labels(rows, "ledger.turn.firstOutputMs"), [["opencode", 400]]);
  assert.deepEqual(labels(rows, "ledger.turn.firstOutputBridgeMs"), [["opencode", 3]]);
});
