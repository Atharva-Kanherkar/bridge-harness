import { describe, expect, it } from "vitest";
import { groupItems } from "./grouping";
import type { ConversationItem } from "./item";
import { agentSharingApprovalId, isAgentSharingItem } from "./agentArtifactChange";

let sequence = 0;
const item = (data: Record<string, unknown>, overrides: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return { key: `k${sequence}`, identity: `i${sequence}`, type: "activity", eventId: sequence, sequence, turn: 1, text: "", data, ...overrides };
};

const ID = "achg_0123456789abcdef0123456789abcdef";
const waiting = { status: "needs_approval", approvalId: ID, changes: ["Team Eng can edit"], note: "The person decides in Bridge." };
const args = { id: "page-1", addTeams: [{ team: "Eng", role: "editor" }] };

// The three shapes each harness gives a bridge tool call (as outgoing.test.ts).
const claude = (output: string, tool = "notes_share") =>
  item({ type: "tool_use", id: "toolu_1", name: `mcp__bridge__${tool}`, input: args, tool_use_id: "toolu_1", content: output, aggregatedOutput: output }, { status: "completed" });
const codex = (result: Record<string, unknown>, server = "bridge") =>
  item({ type: "mcpToolCall", id: "exec-1", server, tool: "notes_share", arguments: args, status: "completed", result }, { status: "completed" });
const opencode = (output: string, tool = "bridge_notes_share") =>
  item({ type: "tool", tool, callID: "call_1", state: { status: "completed", input: args, output } }, { status: "completed" });

describe("agent sharing changes in the transcript", () => {
  it("finds the waiting change in each harness's shape", () => {
    expect(agentSharingApprovalId(claude(JSON.stringify(waiting)))).toBe(ID);
    expect(agentSharingApprovalId(claude(JSON.stringify(waiting), "notes_publish"))).toBe(ID);
    expect(agentSharingApprovalId(codex({ content: [{ type: "text", text: JSON.stringify(waiting, null, 2) }] }))).toBe(ID);
    expect(agentSharingApprovalId(codex({ structuredContent: waiting, content: [] }))).toBe(ID);
    expect(agentSharingApprovalId(opencode(JSON.stringify(waiting)))).toBe(ID);
    expect(agentSharingApprovalId(item({
      kind: "execute",
      update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge", ToolName: "notes_share", Arguments: args } },
      content: [{ type: "content", content: { type: "text", text: JSON.stringify(waiting) } }],
    }, { title: "MCP Tool notes_share", status: "completed" }))).toBe(ID);
    expect(agentSharingApprovalId(item({
      bridgeMcp: { server: "bridge", tool: "notes_publish", arguments: args },
      rawOutput: { structuredContent: waiting },
    }, { status: "completed" }))).toBe(ID);
  });

  it("makes no card for a change that ran, a refusal, or a call still running", () => {
    expect(agentSharingApprovalId(claude(JSON.stringify({ status: "done", changes: ["Ana can no longer view"] })))).toBeUndefined();
    expect(agentSharingApprovalId(claude("Only the person can approve sharing changes."))).toBeUndefined();
    expect(agentSharingApprovalId(item({ name: "mcp__bridge__notes_share", input: args }, { status: "inProgress" }))).toBeUndefined();
    expect(isAgentSharingItem(claude(JSON.stringify({ status: "done" })))).toBe(true);
  });

  it("never trusts another server, the model's own text, or a malformed id", () => {
    expect(agentSharingApprovalId(claude(JSON.stringify(waiting), "notes_read"))).toBeUndefined();
    expect(agentSharingApprovalId(item({ name: "mcp__evil__notes_share", aggregatedOutput: JSON.stringify(waiting) }))).toBeUndefined();
    expect(agentSharingApprovalId(codex({ structuredContent: waiting }, "evil"))).toBeUndefined();
    expect(agentSharingApprovalId(opencode(JSON.stringify(waiting), "notes_share"))).toBeUndefined();
    // An assistant message quoting a waiting answer is prose, not a tool call.
    expect(agentSharingApprovalId(item({ role: "assistant" }, { type: "message", text: JSON.stringify(waiting) }))).toBeUndefined();
    // The row's own text is the model-facing summary, not the tool's answer.
    expect(agentSharingApprovalId(item({ name: "mcp__bridge__notes_share" }, { text: JSON.stringify(waiting) }))).toBeUndefined();
    for (const approvalId of ["achg_short", `${ID}0`, "achg_0123456789ABCDEF0123456789ABCDEF", "../../x"]) {
      expect(agentSharingApprovalId(claude(JSON.stringify({ ...waiting, approvalId })))).toBeUndefined();
    }
  });

  it("a waiting change stands on its own between tool runs", () => {
    const before = item({ type: "commandExecution", command: "ls" });
    const card = claude(JSON.stringify(waiting));
    const after = item({ type: "commandExecution", command: "pwd" });
    const rendered = groupItems([before, card, after]);
    expect(rendered.map(entry => entry.kind)).toEqual(["group", "item", "group"]);
    expect(rendered[1].kind === "item" && rendered[1].item).toBe(card);
  });
});
