import { describe, expect, it } from "vitest";
import type { ConversationItem } from "./item";
import { isOrgChangeItem, orgChangeApprovalId } from "./orgChange";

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

describe("organization changes in the transcript", () => {
  it("finds the waiting change in each harness's shape", () => {
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting)))).toBe(ID);
    expect(orgChangeApprovalId(codex({ content: [{ type: "text", text: JSON.stringify(waiting) }] }))).toBe(ID);
    expect(orgChangeApprovalId(codex({ structuredContent: waiting, content: [] }))).toBe(ID);
    expect(orgChangeApprovalId(opencode(JSON.stringify(waiting)))).toBe(ID);
  });

  it("never makes a card from another server, a read tool, a sharing id or an error", () => {
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting), "mcp__bridge__team_create"))).toBeUndefined();
    expect(orgChangeApprovalId(codex({ structuredContent: waiting }, "other"))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify(waiting), "mcp__bridge-org__sql_select"))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify({ ...waiting, approvalId: "achg_0123456789abcdef0123456789abcdef" })))).toBeUndefined();
    expect(orgChangeApprovalId(claude(JSON.stringify({ error: "A team called \"Payments\" already exists." })))).toBeUndefined();
    expect(isOrgChangeItem(item({ name: "mcp__bridge-org__team_create" }, { type: "message" }))).toBe(false);
  });
});
