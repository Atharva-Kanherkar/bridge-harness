import { describe, expect, it } from "vitest";
import type { ToolCallsInChat } from "../protocol/generated/protocol";
import { groupItems } from "./grouping";
import type { ConversationItem, ConversationItemType } from "./item";
import { drawnItems, hasWorkSince, lastAnswer, type DrawnOptions } from "./toolCallsInChat";

// Contract: testing/feat-tool-calls-in-chat.md, T1 to T5, T7 and T9.

let sequence = 0;
const item = (type: ConversationItemType, name: string, overrides: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return { key: name, identity: `id:${name}`, entryId: `entry:${name}`, type, eventId: sequence, sequence, turn: 1, text: "", data: {}, ...overrides };
};
const prompt = (name: string, turn = 1) => item("message", name, { role: "user", text: name, turn });
const says = (name: string, turn = 1, overrides: Partial<ConversationItem> = {}) => item("message", name, { role: "assistant", text: name, turn, ...overrides });
const ran = (name: string, exitCode = 0, turn = 1) => item("activity", name, {
  turn, status: exitCode ? "failed" : "completed", data: { type: "commandExecution", command: name, exitCode },
});

const settled: DrawnOptions = { liveTurn: null };
const names = (items: ConversationItem[], mode: ToolCallsInChat, options: DrawnOptions = settled) =>
  drawnItems(items, mode, options).map(row => row.key);

/** One settled turn: an opening thought, prose, a run with a failure in it, the answer. */
const turn = () => [
  prompt("ask"),
  item("reasoning", "opening thought", { text: "hm" }),
  says("I will look."),
  ran("ls"),
  item("reasoning", "thought inside", { text: "hm" }),
  item("plan", "plan inside"),
  ran("cargo test", 1),
  ran("cargo test again"),
  says("Done."),
];

describe("drawnItems", () => {
  it("draws the same list under Show all", () => {
    const items = turn();
    expect(drawnItems(items, "showAll", settled)).toBe(items);
  });

  it("keeps only the failed call of a run under Hide successful", () => {
    expect(names(turn(), "hideSuccessful")).toEqual(["ask", "opening thought", "I will look.", "cargo test", "Done."]);
    expect(names([prompt("ask"), ran("ls"), says("Done.")], "hideSuccessful")).toEqual(["ask", "Done."]);
  });

  it("calls a command that exits nonzero, and a check that reports failures, failed", () => {
    const exits = item("activity", "exits 2", { status: "completed", data: { type: "commandExecution", command: "make", exitCode: 2 } });
    const running = item("activity", "still running", { status: "inProgress", data: { type: "commandExecution", command: "sleep 60" } });
    expect(names([prompt("ask"), exits, running], "hideSuccessful")).toEqual(["ask", "exits 2"]);
  });

  it("takes a run whole under Hide all, with the thoughts and plans inside it, and keeps the words between runs", () => {
    expect(names(turn(), "hideAll")).toEqual(["ask", "opening thought", "I will look.", "Done."]);
  });

  it("leaves no empty run behind", () => {
    for (const mode of ["hideAll", "zen"] as const) {
      expect(groupItems(drawnItems(turn(), mode, settled)).filter(entry => entry.kind === "group")).toEqual([]);
    }
  });

  it("draws the messages and each turn's last answer under Zen", () => {
    const items = [...turn(), prompt("more", 2), says("Looking again.", 2), ran("ls src", 0, 2), says("All good.", 2), item("model-change", "switch", { turn: 2 })];
    expect(names(items, "zen")).toEqual(["ask", "Done.", "more", "All good."]);
  });

  it("never takes a subagent's words, or an empty message, for the answer", () => {
    const child = { subagent: { sessionId: "child-1", agent: "explore" } };
    expect(names([prompt("ask"), says("Done."), says("child words", 1, { data: child }), says("blank", 1, { text: " " })], "zen")).toEqual(["ask", "Done."]);
  });

  it("holds the running turn's words back under Zen until they are final", () => {
    const items = [...turn(), prompt("more", 2), says("Looking again.", 2), ran("ls src", 0, 2)];
    expect(names(items, "zen", { liveTurn: 2, settledAnswer: "id:Done." })).toEqual(["ask", "Done.", "more"]);
    expect(names(items, "zen")).toEqual(["ask", "Done.", "more", "Looking again."]);
  });

  it("keeps the last answer between Send and the message's own row, and when the agent wakes by itself", () => {
    const items = turn();
    expect(names(items, "zen", { liveTurn: 1, settledAnswer: lastAnswer(items) })).toEqual(["ask", "Done."]);
    const woken = [...items, says("A worker reported back."), ran("git merge")];
    expect(names(woken, "zen", { liveTurn: 1, settledAnswer: "id:Done." })).toEqual(["ask", "Done."]);
    expect(names(woken, "zen")).toEqual(["ask", "A worker reported back."]);
  });

  const MCP = (tool: string) => ({ type: "mcpToolCall", server: "bridge", tool, arguments: {} });
  const shown: Array<[string, ConversationItem]> = [
    ["an approval", item("approval", "x", { status: "pending" })],
    ["a permission", item("permission", "x", { status: "pending" })],
    ["a question", item("question", "x", { status: "pending" })],
    ["an error", item("error", "x", { status: "failed" })],
    ["an auto plan", item("auto-plan", "x")],
    ["a stale base", item("activity", "x", { data: { staleBase: true } })],
    ["a failed compaction", item("compaction", "x", { status: "failed" })],
    ["a failed worker", item("delegation", "x", { data: { childSessionId: "w", delivered: true, status: "failed" } })],
    ["a worker with a failure cause", item("delegation", "x", { data: { childSessionId: "w", delivered: true, status: "completed", failureCause: "rate_limit" } })],
    ["a worker that stopped on a question", item("delegation", "x", { data: { childSessionId: "w", delivered: true, status: "blocked" } })],
    ["a worker waiting for approval", item("delegation", "x", { data: { childSessionId: "w", childBlocked: true } })],
    ["a worker that did not start", item("delegation", "x", { data: { willRetry: false } })],
    ["a visual reply", item("activity", "x", { status: "completed", data: MCP("html_render") })],
    ["a drafted message", item("activity", "x", { status: "completed", data: MCP("outgoing_draft") })],
    ["an app draft", item("activity", "x", { status: "completed", data: MCP("apps_draft") })],
    ["a command the person ran", item("activity", "x", { status: "completed", data: { type: "commandExecution", command: "git status", origin: "person" } })],
  ];
  it.each(shown)("draws %s in every mode", (_name, row) => {
    for (const mode of ["showAll", "hideSuccessful", "hideAll", "zen"] as const) {
      expect(names([prompt("ask"), ran("ls"), row, ran("pwd"), says("Done.")], mode), mode).toContain("x");
    }
  });

  it("draws quiet bookkeeping and finished workers everywhere but Zen", () => {
    const rows = [
      item("compaction", "compacted", { status: "completed" }),
      item("delegation", "worker", { data: { childSessionId: "w", delivered: true, status: "completed" } }),
      item("delegation", "approved", { data: { childSessionId: "w", childBlocked: false } }),
    ];
    expect(names(rows, "hideAll")).toEqual(["compacted", "worker", "approved"]);
    expect(names(rows, "zen")).toEqual([]);
  });

  it("draws the row a search or a reply card jumps to, whatever the mode", () => {
    for (const mode of ["hideSuccessful", "hideAll", "zen"] as const) {
      expect(names(turn(), mode, { ...settled, keepEntryId: "entry:ls" })).toContain("ls");
    }
    expect(names(turn(), "zen", { ...settled, keepEntryId: "entry:I will look." })).toEqual(["ask", "I will look.", "Done."]);
  });
});

describe("hasWorkSince", () => {
  it("starts at the first row after the message, or after the last answer when nobody asked", () => {
    const before = turn();
    const answer = lastAnswer(before);
    expect(hasWorkSince([], undefined)).toBe(false);
    expect(hasWorkSince(before, answer)).toBe(false);
    expect(hasWorkSince([...before, prompt("more", 2)], answer)).toBe(false);
    expect(hasWorkSince([...before, prompt("more", 2), ran("ls src", 0, 2)], answer)).toBe(true);
    expect(hasWorkSince([...before, ran("git merge")], answer)).toBe(true);
  });
});
