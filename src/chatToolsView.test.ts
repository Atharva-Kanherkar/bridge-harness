import { describe, expect, it } from "vitest";
import { chatToolsView, describeToolTarget, toolFigureText } from "./chatToolsView";
import type { ChatToolItem, ChatTools } from "./types";

const item = (id: string, state: ChatToolItem["state"], extra: Partial<ChatToolItem> = {}): ChatToolItem => ({
  id,
  label: id,
  group: "MCP servers",
  kind: "server",
  seen: true,
  state,
  ...extra,
});

const tools = (items: ChatToolItem[], extra: Partial<ChatTools> = {}): ChatTools => ({
  harness: "claude",
  items,
  sources: [{ kind: "runtime", label: "Live session", available: true }],
  selection: { harness: "claude", applies: true, revision: 1 },
  ...extra,
});

describe("chat tools view", () => {
  it("reads loading before the Mac answers", () => {
    const view = chatToolsView(undefined, undefined);
    expect(view.loading).toBe(true);
    expect(view.chipLabel).toBe("Tools: loading");
    expect(view.status).toBe("Loading");
    expect(view.change).toBeNull();
  });

  it("says when the tools could not load", () => {
    expect(chatToolsView(undefined, "boom").status).toBe("Couldn't load");
  });

  it("counts the tools that are off", () => {
    const view = chatToolsView(tools([item("github", "off"), item("linear", "on"), item("files", "off")]), undefined);
    expect(view.offCount).toBe(2);
    expect(view.chipLabel).toBe("Tools: 2 left out");
    expect(view.change).toBe("2 tools off");
    expect(view.status).toBe("2 off");
  });

  it("reads all on with nothing off", () => {
    const view = chatToolsView(tools([item("github", "on")]), undefined);
    expect(view.chipLabel).toBe("Tools: all on");
    expect(view.change).toBeNull();
    expect(view.status).toBe("All on");
  });

  it("hides a harness that lists nothing and reads no source", () => {
    expect(chatToolsView(tools([], { sources: [] }), undefined).hidden).toBe(true);
  });

  it("says a saved choice is not applied", () => {
    const view = chatToolsView(
      tools([item("github", "off")], {
        choice: { harness: "claude", serversOff: ["github"] },
        selection: { harness: "claude", applies: false, revision: 1, notAppliedReason: "Restart to apply" },
      }),
      undefined,
    );
    expect(view.notApplied).toBe("Restart to apply");
    expect(view.chipLabel).toBe("Tools: not applied");
  });

  it("names the agent and the account a choice was made for", () => {
    expect(describeToolTarget("codex", null)).toBe("Codex (own login)");
    expect(describeToolTarget("claude", "work")).toBe("Claude Code (account work)");
  });

  it("words a tool's token figure", () => {
    expect(toolFigureText(item("github", "on", { tokens: { value: 12345, source: "claude init" } }))).toBe("12,345 tokens · claude init");
    expect(toolFigureText(item("github", "on"))).toBeNull();
  });
});
