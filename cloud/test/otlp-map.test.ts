// OTLP log records → event contract v1 (Team Dashboard 18), and list price.
//
// Codex: `fixtures/otlp/codex-exec-0.172.0.json` is a real `codex exec` run
// (codex-cli 0.172.0) exported to a local sink, with the email, account id,
// host, MCP server names and tool input and output replaced. Claude Code's
// records are built from its monitoring docs; every attribute name read here
// is in the Claude Code 2.1.352 binary.

import { describe, expect, it } from "vitest";
import { decodeLogs, type Attributes, type LogRecord, type OtlpValue } from "../src/otlp/decode";
import { mapRecord, type Mapped, type Outcome } from "../src/otlp/map";
import { eventIdFor } from "../src/otlp/route";
import { listCost, lookupRate, turnCost } from "../src/otlp/pricing";
import codexExec from "./fixtures/otlp/codex-exec-0.172.0.json";
import { logsJson, type Json } from "./otlp-encode";

const NOW = Date.parse("2026-12-18T20:00:00Z");
const AT = "2026-12-18T19:00:00Z";
const context = { keyRepo: null, claudeBilling: "unknown", now: NOW } as const;

const records = (request: Json): LogRecord[] => decodeLogs(new TextEncoder().encode(JSON.stringify(request)), "json");
const mapped = (outcomes: Outcome[]): Mapped[] => outcomes.flatMap((outcome) => ("mapped" in outcome ? [outcome.mapped] : []));

function claude(name: string, attributes: Json, resource: Json = {}): Outcome {
  const [record] = records(
    logsJson(
      { "service.name": "claude-code", "service.version": "2.1.352", ...resource },
      [
        {
          name,
          at: AT,
          attributes: { "session.id": "5f0c8e9a-1111-4222-8333-944455556666", "app.version": "2.1.352", "user.email": "Dev@Example.com", "prompt.id": "p-1", ...attributes },
        },
      ],
    ),
  );
  return mapRecord(record as LogRecord, context);
}

function codex(name: string, attributes: Json): Outcome {
  const [record] = records(logsJson({ "service.name": "codex_exec" }, [{ name, at: AT, attributes: { "conversation.id": "c-1", ...attributes } }]));
  return mapRecord(record as LogRecord, context);
}

const eventOf = (outcome: Outcome) => {
  if (!("mapped" in outcome)) throw new Error(`skipped: ${outcome.skipped}`);
  return outcome.mapped.event;
};

describe("the recorded Codex run", () => {
  const outcomes = records(codexExec as Json).map((record) => mapRecord(record, context));
  const events = mapped(outcomes).map((item) => item.event);

  it("keeps its turns, prompt, tool calls and approval, and counts everything else as unknown", () => {
    expect(events.map((event) => event.kind)).toEqual([
      "turn.usage",
      "prompt",
      "turn.usage",
      "approval.decided",
      "tool.completed",
      "tool.completed",
      "turn.usage",
    ]);
    expect(outcomes.filter((outcome) => "skipped" in outcome).every((outcome) => "skipped" in outcome && outcome.skipped === "unknown_event")).toBe(true);
    expect(outcomes.length - events.length).toBe(21);
  });

  it("splits cached input out of the input count and prices at list", () => {
    const turn = events.find((event) => event.kind === "turn.usage" && event.tokens?.output === 41);
    const tokens = { uncached_input: 21657 - 8320, cache_read: 8320, cache_write: 0, output: 41, reasoning: 0 };
    expect(turn).toEqual({
      kind: "turn.usage",
      at: "2026-12-18T18:10:16.842Z",
      origin: "otlp",
      harness: "codex",
      harness_version: "0.172.0",
      session_id: "01a28a58-dffc-7cb0-9781-c37a4804d3b9",
      billing_mode: "subscription",
      model: "gpt-6-luna",
      tokens,
      // 13,337 × $0.10 + 8,320 × $0.01 + 41 × $0.50 per million = 1,437.4 micro-USD.
      cost: { estimated_microusd: 1437, price_source: "model_priced" },
    });
  });

  it("reads Config as the approval's source, keeps the tool's name, and never its input or output", () => {
    expect(events.find((event) => event.kind === "approval.decided")?.approval).toEqual({ decision: "auto", tool: "exec_command" });
    const tool = events.find((event) => event.kind === "tool.completed");
    expect(tool?.tool).toEqual({ name: "exec_command", kind: "builtin", success: true, duration_ms: 53 });
    // The scrubbed input and output both say fixture-ok; only the prompt may.
    expect(JSON.stringify(events.filter((event) => event.kind !== "prompt"))).not.toContain("fixture-ok");
  });

  it("keeps the prompt's text and the email it is about", () => {
    const prompt = mapped(outcomes).find((item) => item.event.kind === "prompt");
    expect(prompt?.event.text).toBe("Run the shell command: echo fixture-ok . Then reply with exactly: done");
    expect(prompt?.email).toBe("dev@example.com");
  });
});

describe("Codex", () => {
  it("drops a redacted prompt's text but keeps the prompt", () => {
    expect(eventOf(codex("codex.user_prompt", { prompt: "[REDACTED]" })).text).toBeUndefined();
  });

  it("maps every decision and auth mode", () => {
    const decisions = [["approved"], ["approved_for_session"], ["approved", "config"], ["denied"], ["abort"], ["timed_out"], ["maybe"]].map(
      ([value, source = "user"]) => eventOf(codex("codex.tool_decision", { decision: value, source })).approval?.decision,
    );
    expect(decisions).toEqual([
      "allow",
      "allow",
      "auto",
      "deny",
      "deny",
      "deny",
      undefined,
    ]);
    const modes = ["ApiKey", "api", "Chatgpt", "swic", "other"].map((value) => eventOf(codex("codex.user_prompt", { auth_mode: value })).billing_mode);
    expect(modes).toEqual(["api_key", "api_key", "subscription", "subscription", "unknown"]);
  });

  it("calls a tool from an MCP server mcp", () => {
    expect(eventOf(codex("codex.tool_result", { tool_name: "search", mcp_server: "github" })).tool?.kind).toBe("mcp");
  });

  it("caps reasoning at output and drops counts past the contract's maximum", () => {
    const turn = eventOf(
      codex("codex.sse_event", { "event.kind": "response.completed", input_token_count: 10n, output_token_count: 4n, reasoning_token_count: 9n, cached_token_count: 9_007_199_254_740_993n }),
    );
    expect(turn.tokens).toEqual({ uncached_input: 10, output: 4, reasoning: 4 });
  });

  it("ignores every SSE event but a completed response, and turn_cost", () => {
    expect(codex("codex.sse_event", { "event.kind": "response.created" })).toEqual({ skipped: "unknown_event" });
    expect(codex("codex.turn_cost", { cost_usd: 1 })).toEqual({ skipped: "unknown_event" });
  });
});

describe("Claude Code", () => {
  it("maps api_request tokens and takes the cost Claude Code reported", () => {
    const event = eventOf(
      claude("api_request", { model: "claude-haiku-4-5", input_tokens: "120", cache_read_tokens: 4000n, cache_creation_tokens: 300n, output_tokens: 80n, cost_usd_micros: 1234n }),
    );
    expect(event).toEqual({
      kind: "turn.usage",
      at: "2026-12-18T19:00:00.000Z",
      origin: "otlp",
      harness: "claude",
      harness_version: "2.1.352",
      session_id: "5f0c8e9a-1111-4222-8333-944455556666",
      turn_id: "p-1",
      billing_mode: "unknown",
      model: "claude-haiku-4-5",
      tokens: { uncached_input: 120, cache_read: 4000, cache_write: 300, output: 80 },
      // Beside the reported cost, the list price, as the Mac sends it: 120×1 + 4,000×0.1 + 300×1.25 + 80×5.
      cost: { reported_microusd: 1234, estimated_microusd: 1295, price_source: "provider_reported" },
    });
    expect(eventOf(claude("claude_code.api_request", { model: "claude-haiku-4-5", cost_usd: 0.0025 })).cost).toEqual({
      reported_microusd: 2500,
      price_source: "provider_reported",
    });
  });

  it("prices at list without a reported cost, and leaves an unknown model or no tokens unpriced", () => {
    const tokens = { uncached_input: 1_000_000, output: 1_000_000 };
    expect(eventOf(claude("api_request", { model: "claude-haiku-4-5", input_tokens: 1_000_000n, output_tokens: 1_000_000n })).cost).toEqual({
      estimated_microusd: 6_000_000,
      price_source: "model_priced",
    });
    expect(turnCost("claude-haiku-4-5", tokens, undefined)?.estimated_microusd).toBe(6_000_000);
    const unknown = eventOf(claude("api_request", { model: "claude-made-up-9", input_tokens: 5n }));
    expect(unknown.cost).toBeUndefined();
    const empty = eventOf(claude("api_request", { model: "claude-made-up-9" }));
    expect([empty.kind, empty.tokens, empty.cost]).toEqual(["turn.usage", undefined, undefined]);
    // A known model with every count missing or refused is unknown too, never $0.
    const refused = eventOf(claude("api_request", { model: "claude-haiku-4-5", input_tokens: -5n, output_tokens: "NaN" }));
    expect([refused.tokens, refused.cost]).toEqual([undefined, undefined]);
    expect(turnCost("claude-haiku-4-5", {}, undefined)).toBeUndefined();
  });

  it("drops a redacted prompt's text, and reads prompt_text when prompt is absent", () => {
    expect(eventOf(claude("user_prompt", { prompt: "<REDACTED>" })).text).toBeUndefined();
    expect(eventOf(claude("user_prompt", { prompt_text: "fix the build" })).text).toBe("fix the build");
  });

  it("cuts a prompt past 16 KB on a character boundary", () => {
    const text = eventOf(claude("user_prompt", { prompt: "é".repeat(9000) })).text ?? "";
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(text).toBe("é".repeat(8192));
  });

  it("maps tool results and decisions", () => {
    expect(eventOf(claude("tool_result", { tool_name: "Bash", success: "false", duration_ms: "12", error_type: "timeout" })).tool).toEqual({
      name: "Bash",
      kind: "builtin",
      success: false,
      duration_ms: 12,
      error_class: "timeout",
    });
    expect(eventOf(claude("tool_result", { tool_name: "mcp__github__search" })).tool?.kind).toBe("mcp");
    expect(eventOf(claude("tool_result", { tool_name: "search", mcp_server_scope: "project" })).tool?.kind).toBe("mcp");
    const decision = (value: string, source: string) => eventOf(claude("tool_decision", { decision: value, source, tool_name: "Edit" })).approval;
    expect(decision("reject", "user_reject")).toEqual({ decision: "deny", tool: "Edit" });
    expect(decision("accept", "config")).toEqual({ decision: "auto", tool: "Edit" });
    expect(decision("accept", "user_temporary")).toEqual({ decision: "allow", tool: "Edit" });
  });

  it("takes Claude Code's billing from the key, and leaves Codex's and the Action's alone", () => {
    const under = billingUnder;
    const turn = { model: "claude-haiku-4-5", input_tokens: 5n };
    expect(["subscription", "api_key", "unknown"].map((mode) => under(mode as "subscription", "api_request", turn))).toEqual(["subscription", "api_key", "unknown"]);
    expect(under("subscription", "claude_code.user_prompt", { prompt: "hi" })).toBe("subscription");
    expect(under("api_key", "codex.user_prompt", { auth_mode: "Chatgpt" })).toBe("subscription");
    expect(under("subscription", "bridge.agent_run", { harness: "claude", model: "claude-opus-5-5", input_tokens: 5n, "github.repository": "acme/web" })).toBe("unknown");
  });

  it("reads the repository from vcs attributes, else the key's, and leaves out bad ids", () => {
    expect(eventOf(claude("user_prompt", { "vcs.owner.name": "Acme", "vcs.repository.name": "Web" })).repo).toBe("acme/web");
    const [record] = records(logsJson({}, [{ name: "user_prompt", at: AT, attributes: { "session.id": "has space" } }]));
    const event = eventOf(mapRecord(record as LogRecord, { ...context, keyRepo: "acme/ci" }));
    expect([event.repo, event.session_id, event.kind]).toEqual(["acme/ci", undefined, "prompt"]);
  });

  it("skips other names, a record with no time, and one out of range", () => {
    expect(claude("api_error", {})).toEqual({ skipped: "unknown_event" });
    const [untimed] = records({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [{ key: "event.name", value: { stringValue: "api_request" } }] }] }] }] });
    expect(mapRecord(untimed as LogRecord, context)).toEqual({ skipped: "no_time" });
    const [ahead] = records(logsJson({}, [{ name: "api_request", at: "2026-12-21T00:00:00Z", attributes: {} }]));
    expect(mapRecord(ahead as LogRecord, context)).toEqual({ skipped: "out_of_range" });
  });
});

/** The billing mode one record maps to under a key with `claudeBilling`. */
function billingUnder(claudeBilling: "subscription" | "api_key" | "unknown", name: string, attributes: Json) {
  const [record] = records(logsJson({}, [{ name, at: AT, attributes: { "session.id": "s-1", ...attributes } }]));
  return eventOf(mapRecord(record as LogRecord, { ...context, claudeBilling })).billing_mode;
}

describe("the usage Action's run", () => {
  it("is one turn with the run's totals, session and repository", () => {
    const [record] = records(
      logsJson({ "service.name": "bridge-agent-usage" }, [
        {
          name: "bridge.agent_run",
          at: AT,
          attributes: {
            harness: "claude",
            model: "claude-opus-5-5",
            input_tokens: 10n,
            output_tokens: 20n,
            cache_read_tokens: 30n,
            cache_creation_tokens: 40n,
            cost_usd: 0.42,
            "github.repository": "Acme/Web",
            "github.run_id": "123",
            "github.run_attempt": "2",
          },
        },
      ]),
    );
    expect(eventOf(mapRecord(record as LogRecord, context))).toEqual({
      kind: "turn.usage",
      at: "2026-12-18T19:00:00.000Z",
      origin: "otlp",
      harness: "claude",
      model: "claude-opus-5-5",
      session_id: "gha:123:2",
      billing_mode: "unknown",
      repo: "acme/web",
      tokens: { uncached_input: 10, cache_read: 30, cache_write: 40, output: 20 },
      // 10×4 + 30×0.2 + 40×5 + 20×20 at Opus 5.5's list rates.
      cost: { reported_microusd: 420_000, estimated_microusd: 646, price_source: "provider_reported" },
    });
  });
});

describe("list price", () => {
  it("matches the Mac's formula: each token count times its rate, rounded half up once", () => {
    const rate = { input: 4_000_000, output: 20_000_000, cacheRead: 200_000, cacheWrite: 5_000_000 };
    expect(lookupRate("claude-opus-5-5")).toEqual(rate);
    // (3×4,000,000 + 7×200,000 + 1×5,000,000 + 2×20,000,000) / 1e6 = 58.4 → 58
    expect(listCost(rate, { uncached_input: 3, cache_read: 7, cache_write: 1, output: 2 })).toBe(58);
    // 0.5 rounds up.
    expect(listCost({ input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0 }, { uncached_input: 1 })).toBe(1);
  });

  it("falls back to the input rate for cache rates a model lacks", () => {
    expect(lookupRate("gpt-5-codex")).toEqual({ input: 1_250_000, output: 10_000_000, cacheRead: 125_000, cacheWrite: 1_250_000 });
  });

  it("strips a variant suffix, resolves an agreeing provider prefix, and never prices a family name", () => {
    expect(lookupRate("Claude-Opus-5-5[1m]")).toEqual(lookupRate("claude-opus-5-5"));
    expect(lookupRate("anthropic/claude-opus-5-5")).toEqual(lookupRate("claude-opus-5-5"));
    expect(lookupRate("opus")).toBeNull();
    expect(lookupRate("<synthetic>")).toBeNull();
  });
});

/** A resource that counts how often something walks all of it. */
class CountedResource extends Map<string, OtlpValue> {
  walks = 0;
  override [Symbol.iterator]() {
    this.walks += 1;
    return super[Symbol.iterator]();
  }
  override entries() {
    this.walks += 1;
    return super.entries();
  }
}

/** `n` Claude Code turns under one shared resource. */
const recordsUnder = (resource: Attributes, n: number): LogRecord[] =>
  Array.from({ length: n }, (_, index) => ({
    resource,
    timeUnixNano: BigInt(Date.parse(AT)) * 1_000_000n + BigInt(index),
    eventName: null,
    body: undefined,
    attributes: new Map<string, OtlpValue>([["event.name", "api_request"], ["model", "claude-haiku-4-5"], ["input_tokens", BigInt(index)]]),
  }));

describe("one resource shared by many records", () => {

  it("is read by lookup and written into ids once, not once a record", async () => {
    const resource = new CountedResource(Array.from({ length: 5_000 }, (_, index) => [`resource.attribute.${index}`, `value ${index}`] as const));
    resource.set("user.email", "dev@example.com");
    const all = recordsUnder(resource, 2_000);
    const outcomes = all.map((record) => mapRecord(record, context));
    expect(outcomes.every((outcome) => "mapped" in outcome && outcome.mapped.email === "dev@example.com")).toBe(true);
    expect(resource.walks).toBe(0);
    const ids = await Promise.all(all.map((record) => eventIdFor("ik_test", record)));
    expect(resource.walks).toBe(1);
    expect(new Set(ids).size).toBe(2_000);
  });

  it("gives a record the same id whichever copy of an equal resource it arrives under", async () => {
    const pairs = [["service.name", "claude-code"], ["host.arch", "arm64"]] as const;
    const [one] = recordsUnder(new Map(pairs), 1);
    const [two] = recordsUnder(new Map(pairs.toReversed()), 1);
    expect(await eventIdFor("ik_test", one as LogRecord)).toBe(await eventIdFor("ik_test", two as LogRecord));
    expect(await eventIdFor("ik_test", one as LogRecord)).not.toBe(await eventIdFor("ik_other", one as LogRecord));
  });

  it("lets a record's own attribute win over the resource's", () => {
    const [record] = recordsUnder(new Map<string, OtlpValue>([["model", "claude-opus-5-5"], ["user.email", "dev@example.com"]]), 1);
    const outcome = mapRecord(record as LogRecord, context);
    expect("mapped" in outcome && outcome.mapped.event.model).toBe("claude-haiku-4-5");
  });
});
