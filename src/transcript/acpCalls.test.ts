import { describe, expect, it } from "vitest";
import { normalizeAgentEvent } from "./codec";
import { acpAntigravityStream } from "./golden";
import { reduceTranscript } from "./reducer";
import { readToolCall } from "./toolCall";
import { failedCall } from "./toolCallsInChat";

const read = (title: string, data: Record<string, unknown> = {}) => readToolCall({ title, text: "", status: "completed", surface: data.kind === "edit" ? "diff" : "activity", data });
const says = (title: string, data?: Record<string, unknown>) => {
  const { done, target } = read(title, data);
  return target ? `${done} ${target}` : done;
};

describe("recorded Antigravity calls", () => {
  const items = reduceTranscript(acpAntigravityStream().map(normalizeAgentEvent));

  it("names each call by what it did", () => {
    expect(items.map(item => `${item.tool!.done} ${item.tool!.target}`)).toEqual([
      "Read a.txt", "Edited a.txt", "Created b.txt", expect.any(String), expect.any(String), "Edited a.txt",
    ]);
    expect(items[3].tool!.command).toBe("echo hi; exit 3");
    expect(items[4].tool!.command).toBe("sleep 40");
  });

  it("marks a completed command that exited nonzero as failed, and shows only its output", () => {
    expect(items.map(failedCall)).toEqual([false, false, false, true, true, true]);
    expect(items[3].tool).toMatchObject({ exitCode: 3, output: "hi\r\n" });
    expect(items[4].tool!.output).toBe("Command was terminated by signal or canceled.");
  });

  it("shows the lines an edit changed and why a refused one did not happen", () => {
    expect(items[1].tool!.patch).toContain(" one\n-two\n+TWO\n three");
    expect(items[2].tool!.patch).toContain("--- /dev/null");
    expect(items[5].tool!.output).toContain("user denied permission");
  });
});

describe("ACP titles that name a tool", () => {
  const locations = [{ path: "/repo/src/a.ts" }];

  it.each([
    ["Running view_file", { kind: "read", locations }, "Read a.ts"],
    ["Run edit_file?", { kind: "edit", locations }, "Edited a.ts"],
    ["Running edit_file", { kind: "other", rawInput: { TargetFile: "/repo/src/a.ts" } }, "Edited a.ts"],
    ["Run create_file?", { kind: "edit", locations }, "Created a.ts"],
    ["Running search_web", { kind: "search", rawInput: { query: "acp spec" } }, "Searched the web for acp spec"],
    ["Run update_steps", { kind: "other" }, "Updated steps"],
    ["Run manage_task", { kind: "other" }, "Managed a background task"],
    ["Run schedule", { kind: "other" }, "Set a timer"],
    ["Run unknown_tool?", { kind: "other" }, "Used unknown tool"],
    ["File ../../docs/a.txt", { kind: "read" }, "Read a.txt"],
    ["File ../../docs/a.txt", { kind: "edit" }, "Edited a.txt"],
  ])("reads %s as its action", (title, data, expected) => {
    expect(says(title, data)).toBe(expected);
  });

  it.each([["MCP Tool notes_search", "notes_search"], ["bridge_notes_draw", "notes_draw"]])("labels %s as every harness labels that Bridge tool", (title, tool) => {
    const { done, target, glyph, server } = read(title, { kind: "other" });
    const claude = read("", { name: `mcp__bridge__${tool}` });
    expect({ done, target, glyph, server }).toEqual({ done: claude.done, target: claude.target, glyph: claude.glyph, server: claude.server });
  });

  it("does not credit Bridge with another server's tool", () => {
    expect(read("MCP Tool create_issue", { kind: "other" }).server).toBeUndefined();
  });

  it("keeps the text of a real command", () => {
    expect(read("cargo test", { kind: "execute" }).command).toBe("cargo test");
    expect(read("Run tests", { kind: "execute", rawInput: { CommandLine: "bun test" } }).intent).toBe("Run tests");
    expect(read("Run my_script", { kind: "execute" }).command).toBe("Run my_script");
  });

  it.each(["Running", "Run command", "Run run_command?"])("does not offer %s as what a command was for", (title) => {
    const tool = read(title, { kind: "execute", rawInput: { command: "bun run migrate" } });
    expect(tool.intent).toBeUndefined();
    expect(tool.command).toBe("bun run migrate");
  });

  it("does not take a command titled read for a file read", () => {
    expect(read("Read the logs", { kind: "execute", rawInput: { command: "tail app.log" } })).toMatchObject({ command: "tail app.log", intent: "Read the logs" });
  });

  it("says a search once", () => {
    expect(says("Search for TokenStore", { kind: "search" })).toBe("Search for TokenStore");
    expect(says("Search for TokenStore", { kind: "search", rawInput: { pattern: "TokenStore" } })).toBe("Searched “TokenStore”");
  });
});

describe("ACP content", () => {
  it("prefers what an update sent over what the call started with", () => {
    const content = (text: string) => [{ type: "content", content: { type: "text", text } }];
    expect(read("Fetch", { kind: "fetch", update: { content: content("Starting") }, content: content("Done") }).output).toBe("Done");
    expect(read("Fetch", { kind: "fetch", update: { content: content("Starting") } }).output).toBe("Starting");
  });

  it("names media instead of dropping it", () => {
    const content = [
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      { type: "resource_link", name: "notes.md", uri: "file:///repo/notes.md" },
      { type: "resource", resource: { uri: "file:///repo/a", text: "inside" } },
      { type: "resource", resource: { uri: "data:x", blob: "AAAA" } },
    ].map(block => ({ type: "content", content: block }));
    expect(read("Look", { kind: "other", content }).output).toBe("[Image]\n[Audio]\n[notes.md](file:///repo/notes.md)\ninside\n[Resource]");
  });
});
