import type { Approval, Tokens, ToolUse } from "../org-telemetry";
import { bridgeId, count, flag, promptText, rawString, text } from "./attributes";
import { draft, type Base, type Draft } from "./draft";
import { turnCost } from "./pricing";

/**
 * Codex's OpenTelemetry events (`codex-rs/otel`): `codex.sse_event` for a
 * completed response, `codex.user_prompt`, `codex.tool_result` and
 * `codex.tool_decision`. Its per-turn `codex.turn_cost` is not read: it has
 * no token split and would count the turn twice, so cost comes from list
 * price. Tool arguments and output are never kept.
 */

function billingMode(value: string | undefined): Draft["billing_mode"] {
  const mode = value?.toLowerCase().replace(/[^a-z]/g, "");
  if (mode === "apikey" || mode === "api") return "api_key";
  if (mode === "chatgpt" || mode === "swic" || mode === "chatgptauthtokens") return "subscription";
  return "unknown";
}

function common(base: Base): Partial<Draft> {
  const { attributes } = base;
  return {
    harness: "codex",
    harness_version: text(attributes, "app.version", 64),
    session_id: bridgeId(attributes, "conversation.id"),
    billing_mode: billingMode(rawString(attributes, "auth_mode")),
    repo: base.context.keyRepo ?? undefined,
  };
}

function responseCompleted(base: Base): Draft {
  const { attributes } = base;
  const model = text(attributes, "model", 128);
  const input = count(attributes, "input_token_count");
  const cached = count(attributes, "cached_token_count");
  const cacheWrite = count(attributes, "cache_write_token_count");
  const output = count(attributes, "output_token_count");
  const reasoning = count(attributes, "reasoning_token_count");
  const tokens: Tokens = {};
  // Codex's input count includes the cached part; the contract counts them apart.
  if (input !== undefined) tokens.uncached_input = Math.max(0, input - (cached ?? 0) - (cacheWrite ?? 0));
  if (cached !== undefined) tokens.cache_read = cached;
  if (cacheWrite !== undefined) tokens.cache_write = cacheWrite;
  if (output !== undefined) tokens.output = output;
  if (reasoning !== undefined) tokens.reasoning = output === undefined ? reasoning : Math.min(reasoning, output);
  return draft("turn.usage", base, {
    ...common(base),
    model,
    tokens: Object.keys(tokens).length > 0 ? tokens : undefined,
    cost: turnCost(model, tokens, undefined),
  });
}

function toolResult(base: Base): Draft {
  const { attributes } = base;
  const tool: ToolUse = {};
  const name = text(attributes, "tool_name", 128);
  if (name !== undefined) tool.name = name;
  tool.kind = rawString(attributes, "mcp_server") ? "mcp" : "builtin";
  const success = flag(attributes, "success");
  if (success !== undefined) tool.success = success;
  const duration = count(attributes, "duration_ms");
  if (duration !== undefined) tool.duration_ms = duration;
  return draft("tool.completed", base, { ...common(base), tool });
}

function toolDecision(base: Base): Draft {
  const { attributes } = base;
  const approval: Approval = {};
  const decision = rawString(attributes, "decision")?.toLowerCase();
  if (decision?.startsWith("approved")) approval.decision = rawString(attributes, "source")?.toLowerCase() === "config" ? "auto" : "allow";
  else if (decision?.startsWith("denied") || decision === "abort" || decision === "timed_out") approval.decision = "deny";
  const tool = text(attributes, "tool_name", 128);
  if (tool !== undefined) approval.tool = tool;
  return draft("approval.decided", base, { ...common(base), approval });
}

function userPrompt(base: Base): Draft {
  return draft("prompt", base, { ...common(base), text: promptText(rawString(base.attributes, "prompt"), "[REDACTED]") });
}

export function mapCodex(base: Base): Draft | null {
  switch (base.name) {
    case "codex.sse_event":
      return rawString(base.attributes, "event.kind") === "response.completed" ? responseCompleted(base) : null;
    case "codex.user_prompt":
      return userPrompt(base);
    case "codex.tool_result":
      return toolResult(base);
    case "codex.tool_decision":
      return toolDecision(base);
    default:
      return null;
  }
}
