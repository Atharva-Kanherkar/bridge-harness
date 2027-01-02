import { describe, expect, it } from "vitest";
import { groupItems } from "./grouping";
import type { ConversationItem } from "./item";
import { htmlRenderInput, htmlRenderRefusal, htmlRenderState, htmlRenderTitle, isHtmlRenderData, isHtmlRenderItem, REFUSAL_PREFIX } from "./htmlRender";

const page = { html: "<!doctype html><svg></svg>", title: "Spend", height: 240 };

function item(data: Record<string, unknown>, status = "completed", type: ConversationItem["type"] = "activity"): ConversationItem {
  return { key: "k", type, eventId: 1, status, text: "", data, sequence: 1 } as ConversationItem;
}

describe("html_render calls", () => {
  it("are recognised by server and tool on every harness, never by another server's tool", () => {
    expect(isHtmlRenderData({ name: "mcp__bridge__html_render" })).toBe(true);
    expect(isHtmlRenderData({ type: "mcpToolCall", server: "bridge", tool: "html_render" })).toBe(true);
    expect(isHtmlRenderData({ tool: "bridge_html_render" })).toBe(true);
    expect(isHtmlRenderData({ bridgeMcp: { server: "bridge", tool: "html_render", arguments: page } })).toBe(true);
    expect(isHtmlRenderData({ update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge", ToolName: "html_render", Arguments: page } } })).toBe(true);
    expect(isHtmlRenderItem({ ...item({ update: { sessionUpdate: "tool_call", rawInput: page } }), title: "bridge: html_render" })).toBe(true);
    expect(isHtmlRenderData({ type: "mcpToolCall", server: "other", tool: "html_render" })).toBe(false);
    expect(isHtmlRenderData({ name: "mcp__other__html_render" })).toBe(false);
    expect(isHtmlRenderData({ rawInput: { ServerName: "other", ToolName: "html_render", Arguments: page } })).toBe(false);
    expect(isHtmlRenderData({ name: "mcp__bridge__html_preview" })).toBe(false);
    expect(isHtmlRenderData({ name: "mcp__bridge__visualize" })).toBe(false);
    expect(isHtmlRenderItem(item({ name: "mcp__bridge__html_render" }, "completed", "message"))).toBe(false);
  });

  it("carry their page on input, arguments, state.input, ACP rawInput, or canonical bridgeMcp", () => {
    for (const data of [
      { name: "mcp__bridge__html_render", input: page },
      { type: "mcpToolCall", server: "bridge", tool: "html_render", arguments: JSON.stringify(page) },
      { tool: "bridge_html_render", state: { status: "completed", input: page } },
      { bridgeMcp: { server: "bridge", tool: "html_render", arguments: page } },
      { kind: "execute", update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge", ToolName: "html_render", Arguments: page } } },
    ]) {
      expect(htmlRenderInput(item(data))).toEqual(page);
    }
    expect(htmlRenderInput({ ...item({ kind: "other", update: { sessionUpdate: "tool_call", rawInput: page } }), title: "bridge: html_render" })).toEqual(page);
    expect(htmlRenderInput(item({ name: "mcp__bridge__html_render", input: { html: "x" } }))).toEqual({ html: "x", title: "HTML page", height: undefined });
    expect(htmlRenderInput(item({ name: "mcp__bridge__html_render", input: { title: "Only a title" } }))).toBeUndefined();
    expect(htmlRenderTitle(item({ name: "mcp__bridge__html_render", input: { title: " Spend " } }))).toBe("Spend");
    expect(htmlRenderTitle(item({ bridgeMcp: { server: "bridge", tool: "html_render", arguments: { title: " Spend " } } }))).toBe("Spend");
  });

  it("are writing, shown or refused, and a refusal reported as completed still counts", () => {
    expect(htmlRenderState(item({ name: "mcp__bridge__html_render" }, "running"))).toBe("writing");
    expect(htmlRenderState(item({ name: "mcp__bridge__html_render", input: page }))).toBe("shown");
    expect(htmlRenderState(item({ name: "mcp__bridge__html_render" }, "failed"))).toBe("refused");
    expect(htmlRenderState(item({ tool: "bridge_html_render", state: { status: "error", error: "x" } }))).toBe("refused");
    const quiet = item({ type: "mcpToolCall", server: "bridge", tool: "html_render", result: { content: [{ type: "text", text: `${REFUSAL_PREFIX} Fix every item` }] } });
    expect(htmlRenderState(quiet)).toBe("refused");
    expect(htmlRenderRefusal(quiet)).toBe(`${REFUSAL_PREFIX} Fix every item`);
    const acpRefused = item({
      bridgeMcp: { server: "bridge", tool: "html_render", arguments: page },
      content: [{ type: "content", content: { type: "text", text: `${REFUSAL_PREFIX} Missing title` } }],
    });
    expect(htmlRenderState(acpRefused)).toBe("refused");
    expect(htmlRenderRefusal(acpRefused)).toBe(`${REFUSAL_PREFIX} Missing title`);
  });
});

describe("grouping", () => {
  it("an html_render call closes the run it interrupts and stands on its own; html_preview stays tool work", () => {
    let sequence = 100;
    const row = (data: Record<string, unknown>, status = "completed"): ConversationItem => {
      sequence += 1;
      return { key: `k${sequence}`, identity: `i${sequence}`, type: "activity", eventId: sequence, sequence, turn: 1, status, text: "", data } as ConversationItem;
    };
    const before = row({ type: "commandExecution", command: "ls" });
    const preview = row({ type: "tool_use", name: "mcp__bridge__html_preview", input: { html: page.html } });
    const render = row({ type: "tool_use", name: "mcp__bridge__html_render", input: page });
    const after = row({ type: "commandExecution", command: "pwd" });
    const rendered = groupItems([before, preview, render, after]);
    expect(rendered.map(entry => entry.kind)).toEqual(["group", "item", "group"]);
    expect(rendered[1].kind === "item" && rendered[1].item).toBe(render);
  });
});
