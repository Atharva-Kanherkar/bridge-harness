import assert from "node:assert/strict";
import test from "node:test";
import { BRIDGE, FIRST, HELD_OUT, OTHER, REVISIONS, WORLDS } from "../eval-themes/cases.mjs";
import { draftsOf, markdownReport, revision, summary, themeCalls, verdict, wilson } from "../eval-themes/score.mjs";

const answer = { draftId: "draft-0123456789ab", contentHash: `sha256:${"a".repeat(64)}` };
const claude = (tool, result = answer) => [
  { kind: "tool.started", title: `mcp__bridge__${tool}`, data: { id: "t", name: `mcp__bridge__${tool}`, input: {} } },
  { kind: "tool.completed", data: { tool_use_id: "t", content: [{ type: "text", text: JSON.stringify(result) }] } },
];
const codex = tool => [{ kind: "tool.completed", title: tool, data: { id: "c", server: "bridge", tool, status: "completed", result: { content: [{ type: "text", text: JSON.stringify(answer) }] } } }];
const edit = [{ kind: "tool.completed", title: "Edit", data: { id: "e", name: "Edit" } }];

test("there are 40, 60, 20 and 20 cases, each once, in a world that exists", () => {
  assert.deepEqual([BRIDGE, OTHER, HELD_OUT, REVISIONS].map(list => list.length), [40, 60, 20, 20]);
  assert.equal(HELD_OUT.filter(item => item.uses).length, 10);
  const every = [...BRIDGE, ...OTHER, ...HELD_OUT, ...REVISIONS];
  assert.equal(new Set(every.map(item => item.id)).size, 140);
  for (const { world } of [...BRIDGE, ...OTHER, ...HELD_OUT]) assert.ok(world === "none" || WORLDS[world], world);
  // A held-out request that is also a tuned one would measure nothing.
  const tuned = new Set([...BRIDGE, ...OTHER].map(item => item.ask.toLowerCase()));
  assert.deepEqual(HELD_OUT.filter(item => tuned.has(item.ask.toLowerCase())), []);
  assert.match(FIRST.ask, /#1b2430/);
});

test("theme calls are found under every agent's name for them", () => {
  assert.deepEqual(themeCalls(claude("themes_draft")).map(call => call.tool), ["themes_draft"]);
  assert.deepEqual(themeCalls(codex("themes_read")).map(call => call.tool), ["themes_read"]);
  assert.deepEqual(themeCalls([{ kind: "tool.completed", title: "bridge: themes_draft", itemId: "a", data: { update: {} } }]).map(call => call.tool), ["themes_draft"]);
  assert.deepEqual(themeCalls([{ kind: "tool.completed", title: "x", data: { id: "o", tool: "bridge_themes_draft" } }]).map(call => call.tool), ["themes_draft"]);
  assert.deepEqual(themeCalls([...edit, ...codex("settings_change"), { kind: "tool.completed", title: "cat themes_draft.rs", data: { id: "x", tool: "shell" } }]), []);
  assert.deepEqual(draftsOf(claude("themes_draft")), [answer]);
  assert.deepEqual(draftsOf(codex("themes_draft")), [answer]);
  assert.deepEqual(draftsOf([{ kind: "tool.completed", data: { name: "mcp__bridge__themes_draft", id: "t", is_error: true, content: "background: use #rrggbb" } }]), []);
});

test("a request for Bridge needs a draft and no changed file, and any other no theme tool at all", () => {
  const draft = claude("themes_draft");
  assert.equal(verdict({ uses: true, events: draft }), "right");
  assert.equal(verdict({ uses: true, events: draft, changed: ["src/theme.css"] }), "changed files");
  assert.equal(verdict({ uses: true, events: claude("themes_read") }), "no draft");
  assert.equal(verdict({ uses: true, events: edit }), "no draft");
  assert.equal(verdict({ uses: false, events: edit, changed: ["src/theme.css"] }), "right");
  assert.equal(verdict({ uses: false, events: claude("themes_read") }), "wrong use");
  assert.equal(verdict({ uses: false, events: draft, finished: false }), "wrong use");
  assert.equal(verdict({ uses: false, events: [], finished: false }), "not finished");
  assert.equal(verdict({ uses: true, events: draft, finished: false }), "not finished");
});

test("37 of 40 is the least that shows 80%", () => {
  assert.ok(wilson(36, 40) < 0.8);
  assert.equal(wilson(37, 40).toFixed(3), "0.801");
  assert.equal(wilson(38, 40).toFixed(3), "0.835");
  assert.equal(wilson(0, 0), 0);
});

test("a change moves its color the right way, and only its family", () => {
  const before = { sidebar: 0.5, row: 0.5, text: 0.9 };
  const tools = { lightness: Number, only: (role, color) => ({ ...before, [role]: color, ...(role === "sidebar" ? { row: color } : {}) }) };
  const darker = { role: "sidebar", way: "darker" };
  assert.equal(revision(darker, before, { sidebar: 0.4, row: 0.4, text: 0.9 }, tools).right, true);
  assert.equal(revision(darker, before, { sidebar: 0.49, row: 0.49, text: 0.9 }, tools).right, false);
  assert.equal(revision(darker, before, { sidebar: 0.6, row: 0.6, text: 0.9 }, tools).right, false);
  assert.match(revision(darker, before, { sidebar: 0.4, row: 0.4, text: 0.8 }, tools).why, /text/);
  assert.equal(revision({ role: "text", way: "lighter" }, before, { ...before, text: 0.95 }, tools).right, true);
  assert.equal(revision({ role: "text", way: "lighter" }, before, before, tools).right, false);
  assert.equal(revision(darker, before, null, tools).right, false);
});

test("an agent is supported only with a full run that passes everything", () => {
  const rows = (right, wrong = 0) => [
    ...BRIDGE.map((item, index) => ({ ...item, uses: true, verdict: index < right ? "right" : "no draft" })),
    ...OTHER.map((item, index) => ({ ...item, uses: false, verdict: index < wrong ? "wrong use" : "right" })),
    ...HELD_OUT.map(item => ({ ...item, held: true, verdict: "right" })),
  ];
  const revisions = right => REVISIONS.map((item, index) => ({ ...item, right: index < right, why: "" }));
  assert.equal(summary(rows(37), revisions(18)).supported, true);
  assert.equal(summary(rows(36), revisions(20)).supported, false);
  assert.equal(summary(rows(40, 1), revisions(20)).supported, false);
  assert.equal(summary(rows(40), revisions(17)).supported, false);
  assert.equal(summary(rows(40).slice(1), revisions(20)).supported, false);
  const held = rows(40);
  held[held.length - 1].verdict = "wrong use";
  assert.equal(summary(held, revisions(20)).supported, false);
  assert.equal(summary(rows(40).map((row, index) => (index === 3 ? { ...row, verdict: "not finished" } : row)), revisions(20)).supported, false);
  const report = markdownReport({ claude: { rows: rows(36), revisions: revisions(20) }, codex: { rows: [], revisions: [] } });
  assert.match(report, /\| claude \| 36 of 40 \| 0\.7\d\d \| 60 of 60 \| 20 of 20 \| 10 of 10, 10 of 10 \| \*\*no\*\* \|/);
  assert.match(report, /not measured in full/);
  assert.match(report, /no draft/);
});
