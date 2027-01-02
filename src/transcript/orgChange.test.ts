import { describe, expect, it } from "vitest";
import { groupItems } from "./grouping";
import type { ConversationItem } from "./item";
import { isOrgChangeItem, orgChangeApprovalId } from "./orgChange";
import { drawnItems } from "./toolCallsInChat";

let sequence = 0;
const item = (data: Record<string, unknown>, overrides: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return { key: `k${sequence}`, identity: `i${sequence}`, type: "activity", eventId: sequence, sequence, turn: 1, text: "", data, ...overrides };
};

const ID = "ochg_0123456789abcdef0123456789abcdef";
const waiting = { status: "needs_approval", approvalId: ID, title: "Create the team Payments", note: "The person decides in Bridge." };
const args = { name: "Payments" };

const claude = (output: string, name = "mcp__bridge-org__team_create") =>
  item({ type: "tool_use", id: "toolu_1", name, input: args, tool_use_id: "toolu_1", content: output, aggregatedOutput: output }, { status: "completed" });
const codex = (result: Record<string, unknown>, server = "bridge-org") =>
  item({ type: "mcpToolCall", id: "exec-1", server, tool: "team_create", arguments: args, status: "completed", result }, { status: "completed" });
const opencode = (output: string, tool = "bridge-org_team_create") =>
  item({ type: "tool", tool, callID: "call_1", state: { status: "completed", input: args, output } }, { status: "completed" });
const acp = (frame: Record<string, unknown>, title = "bridge-org: team_create", status: ConversationItem["status"] = "completed") =>
  item({ update: { sessionUpdate: "tool_call", toolCallId: "acp_1" }, ...frame }, { title, status });

describe("organization changes in the transcript", () => {
  it("finds the waiting change in each harness's shape", () => {
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting)))).toBe(ID);
    expect(orgChangeApprovalId(codex({ content: [{ type: "text", text: JSON.stringify(waiting) }] }))).toBe(ID);
    expect(orgChangeApprovalId(codex({ structuredContent: waiting, content: [] }))).toBe(ID);
    expect(orgChangeApprovalId(opencode(JSON.stringify(waiting)))).toBe(ID);
    expect(orgChangeApprovalId(acp({ rawOutput: { structuredContent: waiting } }))).toBe(ID);
    expect(orgChangeApprovalId(acp({ content: [{ type: "content", content: { type: "text", text: JSON.stringify(waiting) } }] }))).toBe(ID);
    expect(orgChangeApprovalId(item({
      kind: "execute",
      update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge-org", ToolName: "team_create", Arguments: args } },
      content: [{ type: "content", content: { type: "text", text: JSON.stringify(waiting) } }],
    }, { title: "MCP Tool team_create", status: "completed" }))).toBe(ID);
    expect(orgChangeApprovalId(item({
      bridgeMcp: { server: "bridge-org", tool: "team_create", arguments: args },
      rawOutput: waiting,
    }, { status: "completed" }))).toBe(ID);
  });

  it("never makes a card from another server, a read tool, a sharing id, tool input, or an error", () => {
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting), "mcp__bridge__team_create"))).toBeUndefined();
    expect(orgChangeApprovalId(codex({ structuredContent: waiting }, "other"))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting), "mcp__bridge-org__sql_select"))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify({ ...waiting, approvalId: "achg_0123456789abcdef0123456789abcdef" })))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify({ error: "A team called \"Payments\" already exists." })))).toBeUndefined();
    expect(orgChangeApprovalId(acp({ rawInput: waiting }))).toBeUndefined();
    expect(orgChangeApprovalId(acp({ rawOutput: { structuredContent: waiting } }, "other: team_create"))).toBeUndefined();
    expect(orgChangeApprovalId(item({ type: "tool_use", id: "toolu_err", name: "mcp__bridge-org__team_create", input: args, content: JSON.stringify(waiting), is_error: true }, { status: "completed" }))).toBeUndefined();
    expect(orgChangeApprovalId(item({ type: "tool_use", id: "toolu_fail", name: "mcp__bridge-org__team_create", input: args, content: JSON.stringify(waiting) }, { status: "failed" }))).toBeUndefined();
    expect(orgChangeApprovalId(codex({ structuredContent: waiting, isError: true }))).toBeUndefined();
    expect(orgChangeApprovalId(acp({ rawOutput: { structuredContent: waiting, isError: true } }))).toBeUndefined();
    expect(orgChangeApprovalId(acp({ update: { sessionUpdate: "tool_call_update", rawOutput: { structuredContent: waiting, isError: true } } }))).toBeUndefined();
    expect(orgChangeApprovalId(item({ type: "tool", tool: "bridge-org_team_create", callID: "call_err", state: { status: "error", input: args, output: JSON.stringify(waiting) } }, { status: "completed" }))).toBeUndefined();
    expect(isOrgChangeItem(item({ name: "mcp__bridge-org__team_create" }, { type: "message" }))).toBe(false);
  });

  it("stands alone and stays visible through drawnItems and groupItems in every mode", () => {
    const before = item({ type: "tool_use", id: "toolu_0", name: "Bash", input: { command: "ls" }, tool_use_id: "toolu_0", content: "ok" }, { status: "completed" });
    const card = claude(JSON.stringify(waiting));
    const after = item({ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "pwd" }, tool_use_id: "toolu_2", content: "/" }, { status: "completed" });
    const modes = ["showAll", "zen", "hideSuccessful", "hideAll"] as const;

    for (const mode of modes) {
      const drawn = drawnItems([before, card, after], mode, { liveTurn: null });
      const rendered = groupItems(drawn);
      const standalone = rendered.filter((entry) => entry.kind === "item" && entry.item === card);
      const grouped = rendered.filter((entry) => entry.kind === "group" && entry.items.includes(card));
      expect(standalone, mode).toHaveLength(1);
      expect(grouped, mode).toHaveLength(0);
    }
  });
});
