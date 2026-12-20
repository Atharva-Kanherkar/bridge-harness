import type { Approval, Tokens, ToolUse } from "../org-telemetry";
import { bridgeId, count, flag, microusd, promptText, rawString, repository, text } from "./attributes";
import { draft, type Base, type Draft } from "./draft";
import { turnCost } from "./pricing";

/**
 * Claude Code's OpenTelemetry events (its monitoring docs): `api_request`,
 * `user_prompt`, `tool_result` and `tool_decision`, named with or without
 * the `claude_code.` prefix. Claude Code reports nothing that says whether a
 * turn was billed to a subscription or an API key, so `billing_mode` is the
 * key's `claude_billing`, which the admin chose for the people behind it.
 */

const PREFIX = "claude_code.";

function common(base: Base): Partial<Draft> {
  const { attributes } = base;
  return {
    harness: "claude",
    harness_version: text(attributes, "app.version", 64),
    session_id: bridgeId(attributes, "session.id"),
    turn_id: bridgeId(attributes, "prompt.id"),
    billing_mode: base.context.claudeBilling,
    repo:
      repository(rawString(attributes, "vcs.owner.name"), rawString(attributes, "vcs.repository.name")) ??
      base.context.keyRepo ??
      undefined,
  };
}

function apiRequest(base: Base): Draft {
  const { attributes } = base;
  const model = text(attributes, "model", 128);
  const tokens: Tokens = {};
  const pairs = [
    ["uncached_input", "input_tokens"],
    ["cache_read", "cache_read_tokens"],
    ["cache_write", "cache_creation_tokens"],
    ["output", "output_tokens"],
  ] as const;
  for (const [field, key] of pairs) {
    const value = count(attributes, key);
    if (value !== undefined) tokens[field] = value;
  }
  const reported = count(attributes, "cost_usd_micros") ?? microusd(attributes, "cost_usd");
  return draft("turn.usage", base, {
    ...common(base),
    model,
    tokens: Object.keys(tokens).length > 0 ? tokens : undefined,
    cost: turnCost(model, tokens, reported),
  });
}

function toolResult(base: Base): Draft {
  const { attributes } = base;
  const name = text(attributes, "tool_name", 128);
  const tool: ToolUse = {};
  if (name !== undefined) tool.name = name;
  tool.kind = name?.startsWith("mcp__") || rawString(attributes, "mcp_server_scope") ? "mcp" : "builtin";
  const success = flag(attributes, "success");
  if (success !== undefined) tool.success = success;
  const duration = count(attributes, "duration_ms");
  if (duration !== undefined) tool.duration_ms = duration;
  const error = text(attributes, "error_type", 64);
  if (error !== undefined) tool.error_class = error;
  return draft("tool.completed", base, { ...common(base), tool });
}

function toolDecision(base: Base): Draft {
  const { attributes } = base;
  const approval: Approval = {};
  const decision = rawString(attributes, "decision");
  if (decision === "reject") approval.decision = "deny";
  else if (decision === "accept") approval.decision = rawString(attributes, "source")?.toLowerCase() === "config" ? "auto" : "allow";
  const tool = text(attributes, "tool_name", 128);
  if (tool !== undefined) approval.tool = tool;
  return draft("approval.decided", base, { ...common(base), approval });
}

function userPrompt(base: Base): Draft {
  const { attributes } = base;
  const body = promptText(rawString(attributes, "prompt") ?? rawString(attributes, "prompt_text"), "<REDACTED>");
  return draft("prompt", base, { ...common(base), text: body });
}

export function mapClaude(base: Base): Draft | null {
  const name = base.name.startsWith(PREFIX) ? base.name.slice(PREFIX.length) : base.name;
  switch (name) {
    case "api_request":
      return apiRequest(base);
    case "user_prompt":
      return userPrompt(base);
    case "tool_result":
      return toolResult(base);
    case "tool_decision":
      return toolDecision(base);
    default:
      return null;
  }
}
