import { describe, expect, it } from "vitest";
import {
  bridgeMcpCall,
  bridgeTool,
  bridgeToolAnswers,
  bridgeToolArguments,
  bridgeToolData,
  bridgeToolFailed,
  bridgeToolTextOutputs,
} from "./bridgeTool";
import type { ConversationItem } from "./item";

const item = (data: Record<string, unknown>, overrides: Partial<ConversationItem> = {}): ConversationItem => ({
  key: "k",
  type: "activity",
  eventId: 1,
  sequence: 1,
  turn: 1,
  status: "completed",
  text: "",
  data,
  ...overrides,
});

describe("bridgeTool canonical MCP reader", () => {
  const page = { html: "<p>hi</p>", title: "Chart", height: 220 };

  it("prefers canonical data.bridgeMcp stamped by bridge-core", () => {
    const data = {
      kind: "execute",
      bridgeMcp: { server: "bridge", tool: "html_render", arguments: page },
    };
    expect(bridgeMcpCall(data, "MCP Tool html_render")).toEqual({
      server: "bridge",
      tool: "html_render",
      arguments: page,
    });
    expect(bridgeTool(item(data, { title: "MCP Tool html_render" }), ["html_render"])).toBe("html_render");
    expect(bridgeToolArguments(item(data, { title: "MCP Tool html_render" }), "bridge")).toEqual(page);
    expect(bridgeTool(item(data), ["html_render"], "bridge-org")).toBeUndefined();
  });

  it("extracts server, tool, and arguments across every harness convention", () => {
    const cases: Array<[Record<string, unknown>, string | undefined, "bridge" | "bridge-org", string, Record<string, unknown>]> = [
      [{ name: "mcp__bridge__html_render", input: page }, undefined, "bridge", "html_render", page],
      [{ name: "mcp__bridge-org__team_create", input: { name: "Eng" } }, undefined, "bridge-org", "team_create", { name: "Eng" }],
      [{ type: "mcpToolCall", server: "bridge", tool: "html_render", arguments: JSON.stringify(page) }, undefined, "bridge", "html_render", page],
      [{ type: "mcpToolCall", server: "bridge-org", tool: "team_create", arguments: { name: "Eng" } }, undefined, "bridge-org", "team_create", { name: "Eng" }],
      [{ tool: "bridge_html_render", state: { input: page } }, undefined, "bridge", "html_render", page],
      [{ tool: "bridge-org_team_create", state: { input: { name: "Eng" } } }, undefined, "bridge-org", "team_create", { name: "Eng" }],
      [{ kind: "execute", update: { sessionUpdate: "tool_call", rawInput: { ServerName: "bridge", ToolName: "html_render", Arguments: page } } }, "MCP Tool html_render", "bridge", "html_render", page],
      [{ sessionUpdate: "tool_call_update", rawInput: { ServerName: "bridge-org", ToolName: "team_create", Arguments: { name: "Eng" } } }, "MCP Tool team_create", "bridge-org", "team_create", { name: "Eng" }],
      [{ kind: "other", update: { sessionUpdate: "tool_call", rawInput: page } }, "bridge: html_render", "bridge", "html_render", page],
      [{ kind: "other", update: { sessionUpdate: "tool_call", rawInput: { name: "Eng" } } }, "bridge-org: team_create", "bridge-org", "team_create", { name: "Eng" }],
      [{ rawInput: { server_name: "bridge", tool_name: "outgoing_draft", args: { body: "hi" } } }, undefined, "bridge", "outgoing_draft", { body: "hi" }],
    ];
    for (const [data, title, server, tool, args] of cases) {
      expect(bridgeMcpCall(data, title)).toEqual({ server, tool, arguments: args });
      expect(bridgeToolData(data, [tool], server, title)).toBe(tool);
    }
  });

  it("keeps a call whose own arguments name a server", () => {
    const draft = { name: "Inbox", server: "slack", html: "<p>hi</p>" };
    const data = { kind: "other", update: { sessionUpdate: "tool_call", rawInput: draft } };
    expect(bridgeMcpCall(data, "bridge: apps_draft")).toEqual({ server: "bridge", tool: "apps_draft", arguments: draft });
  });

  it("names a Bridge call only for a Bridge server, whatever an agent sends", () => {
    let seed = 20270102;
    const next = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    const keys = ["name", "tool", "server", "ServerName", "ToolName", "tool_name", "input", "arguments", "rawInput", "update", "state", "title", "sessionUpdate", "CommandLine", "type"];
    const words = ["bridge", "bridge-org", "other", "html_render", "mcp__bridge__html_render", "mcp__other__html_render", "bridge_html_render", "bridge: apps_draft", "other: apps_draft", "bridge:", "bridgehtml", "", "{\"server\":\"bridge\",\"tool\":\"html_render\"}", "{broken"];
    const value = (depth: number): unknown => {
      const kind = next(depth > 0 ? 10 : 6);
      if (kind < 5) return words[next(words.length)];
      if (kind === 5) return [null, 7, true, []][next(4)];
      return Object.fromEntries(Array.from({ length: next(5) }, () => [keys[next(keys.length)], value(depth - 1)]));
    };
    let named = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const data = Object.fromEntries(Array.from({ length: 1 + next(5) }, () => [keys[next(keys.length)], value(3)]));
      const title = next(2) ? words[next(words.length)] : undefined;
      const call = bridgeMcpCall(data, title);
      if (!call) continue;
      named += 1;
      expect(["bridge", "bridge-org"]).toContain(call.server);
      expect(call.tool).toMatch(/^[a-z][a-z0-9_]*$/);
      expect("CommandLine" in data).toBe(false);
      if (typeof data.server === "string" && typeof data.tool === "string") expect(["bridge", "bridge-org"]).toContain(data.server);
      expect(bridgeMcpCall({ bridgeMcp: call })).toEqual(call);
    }
    expect(named).toBeGreaterThan(500);
  });

  it("rejects other servers, shell commands, and cross-server spoofing", () => {
    const rejected: Array<[Record<string, unknown>, string | undefined]> = [
      [{ name: "mcp__other__html_render", input: page }, undefined],
      [{ type: "mcpToolCall", server: "other", tool: "bridge_html_render", arguments: page }, undefined],
      [{ rawInput: { ServerName: "other", ToolName: "html_render", Arguments: page } }, "MCP Tool html_render"],
      [{ update: { sessionUpdate: "tool_call", rawInput: { ServerName: "other", ToolName: "html_render" } } }, "bridge: html_render"],
      [{ update: { sessionUpdate: "tool_call", rawInput: { CommandLine: "echo hi" } } }, "bridge: html_render"],
      [{ update: {}, rawInput: { CommandLine: "echo hi", ServerName: "bridge", ToolName: "apps_draft" } }, "Run apps_draft"],
      [{ command: "echo hi", tool: "bridge_html_render" }, undefined],
      [{ update: {} }, "railway: apps_draft"],
    ];
    for (const [data, title] of rejected) {
      expect(bridgeMcpCall(data, title)).toBeUndefined();
    }
  });

  it("detects failures across harnesses and suppresses answers on failed calls", () => {
    const ok = { id: "o-1", state: "draft" };
    expect(bridgeToolFailed(item({ bridgeMcp: { server: "bridge", tool: "outgoing_draft" }, content: [{ type: "content", content: { type: "text", text: JSON.stringify(ok) } }] }))).toBe(false);
    expect(bridgeToolAnswers(item({ bridgeMcp: { server: "bridge", tool: "outgoing_draft" }, content: [{ type: "content", content: { type: "text", text: JSON.stringify(ok) } }] }))).toEqual([ok]);

    for (const failed of [
      item({ aggregatedOutput: JSON.stringify(ok) }, { status: "failed" }),
      item({ aggregatedOutput: JSON.stringify(ok), is_error: true }),
      item({ result: { structuredContent: ok, isError: true } }),
      item({ state: { status: "error", output: JSON.stringify(ok) } }),
      item({ error: { message: "boom" }, aggregatedOutput: JSON.stringify(ok) }),
      item({ rawOutput: { structuredContent: ok, isError: true } }),
      item({ update: { rawOutput: { structuredContent: ok, isError: true } } }),
    ]) {
      expect(bridgeToolFailed(failed)).toBe(true);
      expect(bridgeToolAnswers(failed)).toEqual([]);
    }
  });

  it("reads text outputs from ACP nested content blocks and rawOutput", () => {
    expect(
      bridgeToolTextOutputs(item({
        content: [{ type: "content", content: { type: "text", text: "The page was not shown. Fix contrast." } }],
      })),
    ).toEqual(["The page was not shown. Fix contrast."]);
    expect(
      bridgeToolTextOutputs(item({
        update: { rawOutput: { content: [{ type: "text", text: "Refused by policy" }] } },
      })),
    ).toEqual(["Refused by policy"]);
  });
});
