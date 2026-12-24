import { describe, expect, it } from "vitest";
import { groupTools, matchesTool, shortLabel, toolTabs } from "./chatToolList";
import type { ChatToolItem } from "./types";

const item = (id: string, group = "claude.ai", patch: Partial<ChatToolItem> = {}): ChatToolItem =>
  ({ kind: "server", id, label: id, group, state: "on", fixedReason: null, seen: true, tokens: null, ...patch });

describe("chatToolList", () => {
  it("drops the source from a name only when the group heading says it", () => {
    expect(shortLabel(item("claude.ai Google Docs"))).toBe("Google Docs");
    expect(shortLabel(item("plugin:vercel-plugin:vercel", "vercel-plugin"))).toBe("vercel");
    expect(shortLabel(item("superpowers:brainstorming", "superpowers"))).toBe("brainstorming");
    expect(shortLabel(item("claude.ai Box", "MCP servers"))).toBe("claude.ai Box");
    expect(shortLabel(item("claude.ai "))).toBe("claude.ai ");
  });

  it("matches each word of a query in any order and case", () => {
    const docs = item("claude.ai Google Docs");
    expect(matchesTool(docs, "docs GOOGLE")).toBe(true);
    expect(matchesTool(docs, "claude.ai")).toBe(true);
    expect(matchesTool(docs, "google sheets")).toBe(false);
  });

  it("keeps the group order of the host, puts locked groups last and sorts names inside a group", () => {
    const groups = groupTools([item("bridge", "Bridge", { state: "fixed" }), item("claude.ai monday.com"), item("github", "MCP servers"), item("claude.ai Box"), item("claude.ai Asana")]);
    expect(groups.map(([group, entries]) => [group, entries.map(shortLabel)])).toEqual([
      ["claude.ai", ["Asana", "Box", "monday.com"]],
      ["MCP servers", ["github"]],
      ["Bridge", ["bridge"]],
    ]);
  });

  it("counts each tab and leaves out the empty ones", () => {
    expect(toolTabs([item("a"), item("b", "claude.ai", { state: "off" }), item("s", "Skills", { kind: "skill" })]))
      .toEqual([{ tab: "Connectors", count: 2 }, { tab: "Skills", count: 1 }, { tab: "Off", count: 1 }]);
  });
});
