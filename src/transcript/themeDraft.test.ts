import { describe, expect, it } from "vitest";
import { groupItems } from "./grouping";
import type { ConversationItem } from "./item";
import { isThemeDraftItem, themeDraftReference } from "./themeDraft";

const answer = { draftId: "draft-0123456789ab", contentHash: `sha256:${"b".repeat(64)}` };
const text = JSON.stringify({ ...answer, name: "Cafe", note: "Shown as a card." });
const row = (data: Record<string, unknown>, more: Partial<ConversationItem> = {}): ConversationItem => ({ key: JSON.stringify(data), type: "activity", eventId: 1, sequence: 1, turn: 1, text: "", status: "completed", data, ...more });

describe("a theme draft in the transcript", () => {
  it("is found under the name each agent gives the call", () => {
    const calls = [
      row({ name: "mcp__bridge__themes_draft", aggregatedOutput: text }),
      row({ type: "mcpToolCall", server: "bridge", tool: "themes_draft", result: { content: [{ type: "text", text }] } }),
      row({ tool: "bridge_themes_draft", state: { output: text } }),
      row({ update: { status: "completed", rawOutput: { content: [{ type: "text", text }] } } }, { title: "bridge: themes_draft" }),
      row({ bridgeMcp: { server: "bridge", tool: "themes_draft" }, content: [{ type: "content", content: { type: "text", text } }] }),
      row({ update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge", ToolName: "themes_draft", Arguments: {} } }, content: [{ type: "content", content: { type: "text", text } }] }, { title: "MCP Tool themes_draft" }),
    ];
    for (const call of calls) expect(themeDraftReference(call)).toEqual(answer);
  });
  it("is nothing else", () => {
    for (const data of [{ name: "mcp__bridge__themes_read" }, { name: "mcp__other__themes_draft" }, { type: "mcpToolCall", server: "other", tool: "themes_draft" }, { name: "themes_draft" }]) {
      expect(isThemeDraftItem(row({ ...data, aggregatedOutput: text }))).toBe(false);
      expect(themeDraftReference(row({ ...data, aggregatedOutput: text }))).toBeUndefined();
    }
  });
  it("has a card only for what the core accepted", () => {
    const call = (data: Record<string, unknown>, more?: Partial<ConversationItem>) => themeDraftReference(row({ name: "mcp__bridge__themes_draft", ...data }, more));
    expect(call({ input: answer })).toBeUndefined();
    expect(call({ aggregatedOutput: JSON.stringify({ error: "background: use # and 6 or 8 lowercase hex digits" }) })).toBeUndefined();
    expect(call({ aggregatedOutput: JSON.stringify({ ...answer, contentHash: "sha256:1" }) })).toBeUndefined();
    expect(call({ aggregatedOutput: JSON.stringify({ ...answer, draftId: "x".repeat(101) }) })).toBeUndefined();
    expect(call({ aggregatedOutput: text, is_error: true })).toBeUndefined();
    expect(call({ aggregatedOutput: text }, { status: "failed" })).toBeUndefined();
  });
  it("stands on its own between the other calls", () => {
    const run = (command: string) => row({ type: "commandExecution", command });
    const draft = row({ name: "mcp__bridge__themes_draft", aggregatedOutput: text });
    expect(groupItems([run("ls"), draft, run("pwd")]).map(entry => entry.kind)).toEqual(["group", "item", "group"]);
  });
});
