#!/usr/bin/env node
// A streaming Agent Client Protocol agent for the chat-switch benchmark.
//
// It stands in for "another agent is busy": every prompt streams synthetic
// reply text and tool calls through the real daemon, so the app sees the same
// notifications, durable entries and forest digests a real turn produces. No
// model, no network, no account.
//
// The prompt picks the load: `stream <seconds> <chunks per second>`. Anything
// else answers with one short line. `session/cancel` ends the stream early.
//
// Installed by `seed.mjs` as a registry agent receipt under the bench data
// directory, so the daemon registers it at boot like any installed agent.

import { createInterface } from "node:readline";

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const update = (sessionId, body) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });

const WORDS = "the agent reads the file then runs the tests and the build before it writes a short summary of what changed and why".split(" ");
let wordAt = 0;
function words(count) {
  const out = [];
  for (let index = 0; index < count; index += 1) out.push(WORDS[(wordAt += 1) % WORDS.length]);
  return `${out.join(" ")} `;
}

const sessions = new Map();
let nextSession = 1;

async function stream(id, sessionId, seconds, perSecond) {
  const state = { cancelled: false };
  sessions.set(sessionId, state);
  const deadline = Date.now() + seconds * 1000;
  const gap = Math.max(5, Math.round(1000 / perSecond));
  let chunk = 0;
  let tool = 0;
  while (!state.cancelled && Date.now() < deadline) {
    chunk += 1;
    // Every fortieth chunk is a tool call that starts and finishes, the shape
    // a coding turn interleaves with its prose.
    if (chunk % 40 === 0) {
      tool += 1;
      const toolCallId = `bench-tool-${sessionId}-${tool}`;
      update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: `Run check ${tool}`, kind: "execute", status: "in_progress", rawInput: { command: `make check-${tool}` } });
      await new Promise(resolve => setTimeout(resolve, gap));
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text: words(60) } }] });
    } else {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words(6) } });
    }
    await new Promise(resolve => setTimeout(resolve, gap));
  }
  sessions.delete(sessionId);
  respond(id, { stopReason: state.cancelled ? "cancelled" : "end_turn" });
}

function promptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks.map(block => (block && block.type === "text" ? block.text : "")).join(" ");
}

const lines = createInterface({ input: process.stdin });
lines.on("line", line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === "initialize") {
    respond(id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "bench-stream", version: "1.0.0" }, authMethods: [] });
  } else if (method === "authenticate") {
    respond(id, {});
  } else if (method === "session/new" || method === "session/load") {
    const sessionId = params?.sessionId ?? `bench-${process.pid}-${nextSession++}`;
    respond(id, method === "session/new" ? { sessionId } : {});
  } else if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    const match = /stream\s+(\d+(?:\.\d+)?)\s+(\d+)/.exec(promptText(params));
    if (match) void stream(id, sessionId, Number(match[1]), Number(match[2]));
    else {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      respond(id, { stopReason: "end_turn" });
    }
  } else if (method === "session/cancel") {
    const state = sessions.get(params?.sessionId);
    if (state) state.cancelled = true;
  } else if (id !== undefined && method) {
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: `${method} is not supported` } });
  }
});
