import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inProcessServers, isStdioServer, stdioProxy } from "../mcp-proxy.mjs";

const echoServer = fileURLToPath(new URL("./fixtures/echo-mcp-server.mjs", import.meta.url));

// The same shape as the SDK's in-process transport: `send` hands a message to
// Claude Code, `onmessage` is how Claude Code's messages arrive.
function fakeTransport() {
  const sent = [];
  const waiters = [];
  const transport = {
    sent,
    closedCount: 0,
    onmessage: undefined,
    onclose: undefined,
    async start() {},
    async send(message) {
      sent.push(message);
      for (const waiter of waiters.splice(0)) waiter();
    },
    async close() { transport.onclose?.(); },
    async next(predicate, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const found = sent.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`timed out; sent ${JSON.stringify(sent)}`);
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 50); });
      }
    },
  };
  return transport;
}

const exited = (pid) => {
  try { process.kill(pid, 0); return false; } catch { return true; }
};

async function waitFor(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("only stdio entries are served in-process, under the same keys, without touching the input", () => {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, stdin: { on() {}, write() {} }, stdout: { setEncoding() {}, on() {} }, stderr: { setEncoding() {}, on() {} }, exitCode: null, signalCode: null, kill() {} };
  };
  const servers = {
    bridge: { type: "stdio", command: "/bin/bridged", args: ["--bridge-mcp-visualize"], env: { BRIDGE_NOTES_TOKEN: "t" } },
    untyped: { command: "/bin/other" },
    remote: { type: "http", url: "https://example.invalid/mcp" },
    sse: { type: "sse", url: "https://example.invalid/sse" },
  };
  const copy = structuredClone(servers);
  const out = inProcessServers(servers, { cwd: "/work", spawn });
  assert.deepEqual(servers, copy);
  assert.deepEqual(Object.keys(out), ["bridge", "untyped", "remote", "sse"]);
  assert.equal(out.bridge.type, "sdk");
  assert.equal(out.bridge.name, "bridge");
  assert.equal(typeof out.bridge.instance.connect, "function");
  assert.equal(out.untyped.type, "sdk");
  assert.equal(out.remote, servers.remote);
  assert.equal(out.sse, servers.sse);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, "/bin/bridged");
  assert.deepEqual(calls[0].args, ["--bridge-mcp-visualize"]);
  assert.equal(calls[0].options.cwd, "/work");
  assert.equal(calls[0].options.env.BRIDGE_NOTES_TOKEN, "t");
  assert.equal(calls[0].options.env.PATH, process.env.PATH);
  assert.equal(isStdioServer({ type: "stdio" }), false);
  assert.equal(inProcessServers(undefined), undefined);
});

test("messages pass both ways unchanged: initialize, tools/list, tools/call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const proxy = stdioProxy({ type: "stdio", command: process.execPath, args: [echoServer, log] });
  const transport = fakeTransport();
  await proxy.connect(transport);
  transport.onmessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  const init = await transport.next((m) => m.id === 1);
  assert.equal(init.result.serverInfo.name, "echo");
  transport.onmessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  transport.onmessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const list = await transport.next((m) => m.id === 2);
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["echo"]);
  transport.onmessage({ jsonrpc: "2.0", id: "c-3", method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } });
  const call = await transport.next((m) => m.id === "c-3");
  assert.deepEqual(JSON.parse(call.result.content[0].text), { echoed: { text: "hi" } });
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)), [{ text: "hi" }]);
  const pid = proxy.pid;
  await transport.close();
  await waitFor(() => exited(pid));
});

test("split chunks arrive whole, noise is skipped, and child-initiated messages are forwarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const script = join(dir, "chatty.mjs");
  writeFileSync(script, `
    const a = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    const b = JSON.stringify({ jsonrpc: "2.0", id: "s-1", method: "roots/list" });
    process.stdout.write("not json\\n" + a.slice(0, 10));
    setTimeout(() => process.stdout.write(a.slice(10) + "\\n" + b + "\\n"), 30);
    process.stdin.on("data", (d) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "echo", params: { got: JSON.parse(String(d)) } }) + "\\n"));
  `);
  const proxy = stdioProxy({ command: process.execPath, args: [script] });
  const transport = fakeTransport();
  await proxy.connect(transport);
  await transport.next((m) => m.method === "notifications/tools/list_changed");
  const ask = await transport.next((m) => m.id === "s-1");
  assert.equal(ask.method, "roots/list");
  transport.onmessage({ jsonrpc: "2.0", id: "s-1", result: { roots: [] } });
  const echoed = await transport.next((m) => m.method === "echo");
  assert.deepEqual(echoed.params.got, { jsonrpc: "2.0", id: "s-1", result: { roots: [] } });
  assert.equal(transport.sent.some((m) => m === "not json"), false);
  await proxy.close();
});

test("a child that exits answers every waiting request with an error and closes the transport once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const script = join(dir, "dies.mjs");
  writeFileSync(script, `process.stdin.once("data", () => { process.stderr.write("helper failed: no notes url\\n"); process.exit(3); });`);
  const proxy = stdioProxy({ command: process.execPath, args: [script] });
  const transport = fakeTransport();
  let closes = 0;
  await proxy.connect(transport);
  transport.onclose = () => { closes += 1; };
  transport.onmessage({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
  transport.onmessage({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} });
  const first = await transport.next((m) => m.id === 7);
  const second = await transport.next((m) => m.id === 8);
  assert.equal(first.error.code, -32000);
  assert.match(first.error.message, /exited: helper failed: no notes url/);
  assert.equal(second.error.code, -32000);
  await waitFor(() => closes === 1);
  transport.onmessage({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
  const late = await transport.next((m) => m.id === 9);
  assert.equal(late.error.code, -32000);
  assert.equal(closes, 1);
});

test("a command that cannot start does not throw and answers requests with an error", async () => {
  const proxy = stdioProxy({ type: "stdio", command: "/nonexistent/bridge-helper" });
  const transport = fakeTransport();
  await proxy.connect(transport);
  transport.onmessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const answer = await transport.next((m) => m.id === 1);
  assert.equal(answer.error.code, -32000);
  assert.match(answer.error.message, /could not start the MCP server/);
});

test("closing the instance kills the child, and closing twice is harmless", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const script = join(dir, "idle.mjs");
  writeFileSync(script, `setInterval(() => {}, 1000);`);
  const proxy = stdioProxy({ command: process.execPath, args: [script] });
  await proxy.connect(fakeTransport());
  const pid = proxy.pid;
  assert.equal(exited(pid), false);
  await proxy.close();
  await proxy.close();
  await waitFor(() => exited(pid));
});

test("callTool reaches the child directly and its answer never reaches Claude Code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const proxy = stdioProxy({ type: "stdio", command: process.execPath, args: [echoServer, log] });
  const transport = fakeTransport();
  await proxy.connect(transport);
  transport.onmessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  await transport.next((m) => m.id === 1);
  const result = await proxy.callTool("echo", { text: "preview" });
  assert.deepEqual(JSON.parse(result.content[0].text), { echoed: { text: "preview" } });
  assert.equal(transport.sent.length, 1, "only Claude Code's own initialize answer was sent to it");
  await proxy.close();
});

test("callTool rejects when the child is gone or does not answer", async () => {
  const gone = stdioProxy({ command: "/nonexistent/bridge-helper" });
  await gone.connect(fakeTransport());
  await assert.rejects(gone.callTool("echo", {}), /could not start the MCP server/);

  const dir = mkdtempSync(join(tmpdir(), "mcp-proxy-"));
  const silent = join(dir, "silent.mjs");
  writeFileSync(silent, `setInterval(() => {}, 1000);`);
  const quiet = stdioProxy({ command: process.execPath, args: [silent] });
  await quiet.connect(fakeTransport());
  await assert.rejects(quiet.callTool("echo", {}, { timeoutMs: 100 }), /did not answer in time/);
  await quiet.close();

  const dies = join(dir, "dies.mjs");
  writeFileSync(dies, `process.stdin.once("data", () => process.exit(1));`);
  const dying = stdioProxy({ command: process.execPath, args: [dies] });
  await dying.connect(fakeTransport());
  await assert.rejects(dying.callTool("echo", {}), /exited/);
});
