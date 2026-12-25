// A stand-in for @anthropic-ai/claude-agent-sdk, for the Bridge Bench
// end-to-end tests in src-tauri/bridge-client/tests/bench.rs. What it says is
// decided in model.mjs.
import { randomUUID } from "node:crypto";
import { answer } from "./model.mjs";

const TURN_COST_USD = 0.01;

function textOf(message) {
  const content = message?.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("\n");
}

export function query({ prompt, options = {} }) {
  const sessionId = options.sessionId ?? randomUUID();
  const cwd = options.cwd ?? process.cwd();
  const model = options.model ?? "claude-sonnet-5-5";
  const system = options.systemPrompt;
  const instructions = (typeof system === "string" ? system : system?.append) ?? "";
  const usage = { input_tokens: 1000, output_tokens: 100 };
  let cost = 0;

  async function* turn(text) {
    const reply = answer({ instructions, prompt: text, cwd });
    yield {
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [{ type: "text", text: reply ?? "Still working." }], usage },
    };
    if (reply === null) await new Promise(() => {});
    cost += TURN_COST_USD;
    yield { type: "result", subtype: "success", is_error: false, session_id: sessionId, result: reply, num_turns: 1, duration_ms: 5, total_cost_usd: cost, usage };
  }

  const stream = (async function* () {
    yield { type: "system", subtype: "init", session_id: sessionId, cwd, model, tools: [], mcp_servers: [], permissionMode: "default", apiKeySource: "none" };
    for await (const message of prompt) yield* turn(textOf(message));
  })();
  return Object.assign(stream, {
    interrupt: async () => {},
    close: () => {},
    supportedModels: async () => [
      { value: "default", resolvedModel: "claude-sonnet-5-5", displayName: "Default", description: "Sonnet 5.5 · fake" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "Sonnet 5.5 · fake" },
    ],
    setModel: async () => {},
    setPermissionMode: async () => {},
  });
}
