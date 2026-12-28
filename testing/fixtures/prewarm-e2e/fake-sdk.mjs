// A stand-in for @anthropic-ai/claude-agent-sdk, for the prewarm end-to-end
// tests in src-tauri/bridged/tests/chat_prewarm.rs. Same `query()` shape as
// the SDK.
//
// - At `query()` creation it emits the SessionStart hook frames a real boot
//   emits, before any user message: a warm process prints them with no turn.
// - Each user message is one turn: `requesting`, a reply and a result with
//   usage. Each turn appends `{pid, model, prompt}` as one JSON line to
//   `<data dir>/prewarm-e2e/turns.jsonl` (a direct chat's cwd is
//   `<data dir>/chats/<id>`).
// - A message that ends in "/compact" compacts first, as a long turn does: the
//   `SessionStart` hooks run with source "compact", and the turn's line also
//   holds what they put back, as `restored`.
// - With `PREWARM_E2E_HOLD` set, the process outlives its stdin, as a boot
//   stuck in a slow SessionStart hook would: the orphan recovery test needs a
//   warm process that survives its supervisor.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

function textOf(message) {
  const content = message?.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("\n");
}

export function query({ prompt, options = {} }) {
  const sessionId = options.resume ?? options.sessionId ?? randomUUID();
  const cwd = options.cwd ?? process.cwd();
  // A chat runs in `<data dir>/chats/<id>`; nothing else is logged.
  const records = basename(dirname(cwd)) === "chats" ? resolve(cwd, "../../prewarm-e2e") : null;
  if (records) mkdirSync(records, { recursive: true });
  const usage = { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const hook = { hook_id: "h1", hook_name: "SessionStart:startup", hook_event: "SessionStart" };

  async function compact() {
    const input = { hook_event_name: "SessionStart", source: "compact", session_id: sessionId };
    const answers = await Promise.all((options.hooks?.SessionStart ?? []).flatMap((entry) => entry.hooks).map((run) => run(input)));
    return answers.map((answer) => answer?.hookSpecificOutput?.additionalContext).filter(Boolean).join("\n");
  }

  async function* turn(text) {
    const compacts = text.endsWith("/compact");
    const restored = compacts ? { restored: await compact() } : {};
    if (records) appendFileSync(join(records, "turns.jsonl"), `${JSON.stringify({ pid: process.pid, model: options.model ?? "", prompt: text, ...restored })}\n`);
    if (compacts) yield { type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto", pre_tokens: 1000, post_tokens: 100 } };
    yield { type: "system", subtype: "status", status: "requesting", session_id: sessionId };
    yield {
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: options.model ?? "fake", content: [{ type: "text", text: "ok" }], usage },
    };
    yield { type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "ok", num_turns: 1, duration_ms: 5, total_cost_usd: 0.001, usage };
  }

  const stream = (async function* () {
    // The boot: SessionStart hooks run before any message is sent.
    yield { type: "system", subtype: "hook_started", session_id: sessionId, ...hook };
    yield { type: "system", subtype: "hook_response", session_id: sessionId, output: "", exit_code: 0, outcome: "success", ...hook };
    // The boot frames are written (the sidecar pulls the next one only after
    // its write lands), so a held process now outlives its stdin and writes
    // nothing a dead parent could fail. Say so: the test kills only then.
    if (process.env.PREWARM_E2E_HOLD && records) writeFileSync(join(records, `${process.pid}.holding`), "");
    let first = true;
    for await (const message of prompt) {
      if (first) {
        first = false;
        yield { type: "system", subtype: "init", session_id: sessionId, cwd, model: options.model ?? "fake", tools: [], mcp_servers: [], permissionMode: "default", apiKeySource: "none" };
      }
      yield* turn(textOf(message));
    }
    if (process.env.PREWARM_E2E_HOLD) {
      setInterval(() => {}, 1_000);
      await new Promise(() => {});
    }
  })();
  return Object.assign(stream, {
    interrupt: async () => {},
    close: () => {},
    supportedModels: async () => [],
    mcpServerStatus: async () => [],
    toggleMcpServer: async () => {},
  });
}
