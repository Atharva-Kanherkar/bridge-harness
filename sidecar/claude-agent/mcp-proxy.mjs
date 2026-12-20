// Bridge's own stdio MCP servers, served to Claude Code in-process.
//
// Claude Code treats a stdio server in the SDK's `mcpServers` as a reason to
// hold `system/init` until every MCP server and claude.ai connector has
// settled: about 3 s on an account with connectors, on every new chat. An
// in-process (`type: "sdk"`) server does not hold it. So each stdio server
// Bridge passes a chat becomes an SDK server whose transport is piped to the
// very same process Claude Code would have spawned. Tools keep their names
// (`mcp__<key>__<tool>`), instructions and results; only the spawner moves.
//
// The child starts when the entry is made, so its boot overlaps Claude Code's.

import { spawn as spawnChild } from "node:child_process";

const STDERR_TAIL = 2_000;

export function isStdioServer(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.type === "stdio") return typeof entry.command === "string";
  return entry.type === undefined && typeof entry.command === "string";
}

/** A new map with every stdio entry served in-process; other entries pass as-is. */
export function inProcessServers(servers, { cwd, spawn = spawnChild } = {}) {
  if (!servers || typeof servers !== "object") return servers;
  const out = {};
  for (const [name, entry] of Object.entries(servers)) {
    out[name] = isStdioServer(entry)
      ? { type: "sdk", name, instance: stdioProxy(entry, { cwd, spawn }) }
      : entry;
  }
  return out;
}

export function stdioProxy(entry, { cwd, spawn = spawnChild } = {}) {
  let child = null;
  let spawnError = null;
  let stderr = "";
  let buffer = "";
  let transport = null;
  let exited = false;
  let closed = false;
  const backlog = [];
  const pending = new Set();
  // Calls Bridge makes itself (see `callTool`), answered here and never shown
  // to Claude Code. Their ids cannot collide with Claude Code's numeric ones.
  const own = new Map();
  let ownSeq = 0;

  const deliver = (message) => {
    if (message && typeof message === "object" && "id" in message && !("method" in message)) {
      const waiter = own.get(message.id);
      if (waiter) {
        own.delete(message.id);
        waiter(message);
        return;
      }
      pending.delete(message.id);
    }
    if (transport) void transport.send(message).catch(() => {});
    else backlog.push(message);
  };

  const failPending = (why) => {
    for (const id of pending) {
      deliver({ jsonrpc: "2.0", id, error: { code: -32000, message: why } });
    }
    pending.clear();
    for (const [id, waiter] of own) {
      own.delete(id);
      waiter({ jsonrpc: "2.0", id, error: { code: -32000, message: why } });
    }
  };

  const finish = (why) => {
    if (exited) return;
    exited = true;
    failPending(why);
    if (transport && !closed) {
      closed = true;
      transport.onclose?.();
    }
  };

  try {
    child = spawn(entry.command, Array.isArray(entry.args) ? entry.args : [], {
      cwd: cwd ?? entry.cwd,
      env: { ...process.env, ...(entry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    spawnError = error;
  }

  const reason = () => {
    const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400);
    const base = spawnError ? `could not start the MCP server: ${spawnError.message ?? spawnError}` : "the MCP server exited";
    return detail ? `${base}: ${detail}` : base;
  };

  if (spawnError) {
    exited = true;
  } else {
    child.on("error", (error) => {
      spawnError = error;
      finish(reason());
    });
    child.on("exit", () => finish(reason()));
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        deliver(message);
      }
    });
  }

  const kill = () => {
    if (child && !exited && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* already gone */ }
    }
  };
  process.once("exit", kill);

  return {
    async connect(next) {
      transport = next;
      next.onmessage = (message) => {
        const isRequest = message && typeof message === "object" && "method" in message && "id" in message;
        if (exited) {
          if (isRequest) deliver({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: reason() } });
          return;
        }
        if (isRequest) pending.add(message.id);
        child.stdin.write(JSON.stringify(message) + "\n");
      };
      const previousClose = next.close?.bind(next);
      next.close = async () => {
        kill();
        if (previousClose) await previousClose();
      };
      await next.start?.();
      for (const message of backlog.splice(0)) void next.send(message).catch(() => {});
      if (exited && !closed) {
        closed = true;
        next.onclose?.();
      }
    },
    async close() {
      kill();
      process.removeListener("exit", kill);
    },
    // Claude Code's `mcp_call` refuses in-process servers, so a call Bridge
    // makes without a model turn (an app preview read) goes to the child
    // directly. Resolves with the raw MCP `tools/call` result.
    callTool(name, args, { timeoutMs = 30_000 } = {}) {
      return new Promise((resolve, reject) => {
        if (exited) {
          reject(new Error(reason()));
          return;
        }
        ownSeq += 1;
        const id = `bridge-sidecar-${ownSeq}`;
        const timer = setTimeout(() => {
          own.delete(id);
          reject(new Error("the MCP server did not answer in time"));
        }, timeoutMs);
        own.set(id, (message) => {
          clearTimeout(timer);
          if (message.error) reject(new Error(message.error.message ?? "the MCP call failed"));
          else resolve(message.result);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args ?? {} } }) + "\n");
      });
    },
    get pid() {
      return child?.pid ?? null;
    },
  };
}
