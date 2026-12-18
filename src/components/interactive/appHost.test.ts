import { describe, expect, it, vi } from "vitest";
import { FRAME_POLICY } from "../../../shared/interactive/frame";
import { appDocument, canonicalJson, CONNECTORS_BRIDGE_ONLY, isJsonRpc, PortTransport, snapshotCaller } from "./appHost";

describe("app block host", () => {
  it("tells MCP Apps JSON-RPC from the block's own requests", () => {
    expect(isJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toBe(true);
    expect(isJsonRpc({ bridge: 1, id: 1, method: "storage.get" })).toBe(false);
    expect(isJsonRpc(null)).toBe(false);
    expect(isJsonRpc({ jsonrpc: "1.0" })).toBe(false);
  });

  it("passes messages both ways over the port and stops once closed", async () => {
    const post = vi.fn();
    const transport = new PortTransport(post);
    const seen = vi.fn();
    transport.onmessage = seen;
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.send({ jsonrpc: "2.0", id: 1, result: {} });
    transport.deliver({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(post).toHaveBeenCalledWith({ jsonrpc: "2.0", id: 1, result: {} });
    expect(seen).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await transport.close();
    await transport.send({ jsonrpc: "2.0", id: 2, result: {} });
    transport.deliver({ jsonrpc: "2.0", method: "late" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("writes canonical JSON with keys sorted at every level", () => {
    expect(canonicalJson({ b: [2, { d: 1, c: null }], a: "x" })).toBe('{"a":"x","b":[2,{"c":null,"d":1}]}');
  });

  it("leaves undefined properties out as JSON does, so a kept read still matches the view's call", async () => {
    expect(canonicalJson({ a: 1, b: undefined, c: [undefined, { d: undefined }] })).toBe('{"a":1,"c":[null,{}]}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson(JSON.parse(JSON.stringify({ a: 1, b: undefined }))));
    const result = { content: [{ type: "text", text: "kept" }] };
    // The author's Bridge kept the call as JSON: `cursor` was never there.
    const call = snapshotCaller([{ tool: "list_issues", arguments: { team: "core" }, result }]);
    await expect(call("list_issues", { team: "core", cursor: undefined })).resolves.toEqual(result);
  });

  it("answers a view from the author's kept reads, and nothing else", async () => {
    const result = { content: [{ type: "text", text: "3 issues" }] };
    const call = snapshotCaller([{ tool: "list_issues", arguments: { team: "core", open: true }, result }]);
    await expect(call("list_issues", { open: true, team: "core" })).resolves.toEqual(result);
    await expect(call("list_issues", { team: "web" })).rejects.toThrow(CONNECTORS_BRIDGE_ONLY);
    await expect(call("update_issue", { team: "core", open: true })).rejects.toThrow(CONNECTORS_BRIDGE_ONLY);
    await expect(snapshotCaller([])("anything", {})).rejects.toThrow(CONNECTORS_BRIDGE_ONLY);
    // A kept value that is not an MCP result is never handed to the view.
    await expect(snapshotCaller([{ tool: "x", arguments: {}, result: "text" }])("x", {})).rejects.toThrow(CONNECTORS_BRIDGE_ONLY);
  });

  it("puts the frame policy before the view and drops the view's own doctype", () => {
    const document = appDocument("<!doctype html><p>board</p>", { theme: "dark", variables: { "--color-text-primary": "#fff" } });
    expect(document.startsWith("<!doctype html>")).toBe(true);
    expect(document.indexOf(FRAME_POLICY)).toBeGreaterThan(0);
    expect(document.indexOf(FRAME_POLICY)).toBeLessThan(document.indexOf("<p>board</p>"));
    expect(document.match(/<!doctype/gi)).toHaveLength(1);
    expect(document).toContain("host-context-changed");
    expect(document).toContain("window,\"bridge\"");
  });
});
