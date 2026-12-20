import { INGEST_LIMITS } from "../telemetry-ingest";
import { count, eventName, merged, microusd, repositoryOf, rawString, text, type AttributeReader } from "./attributes";
import type { LogRecord } from "./decode";
import { draft, type Base, type Draft, type MapContext } from "./draft";
import { mapClaude } from "./map-claude";
import { mapCodex } from "./map-codex";
import { turnCost } from "./pricing";

/**
 * OTLP log records → event contract v1 (`origin = "otlp"`). Claude Code's and
 * Codex's own events, and the usage Action's `bridge.agent_run`, map to a
 * contract kind; every other name is counted and dropped. The event id is
 * given by the route, from the key and the record.
 */

export interface Mapped {
  event: Draft;
  /** `user.email`, lowercased: who the event is about when the key has no identity. */
  email: string | undefined;
}

export type SkipReason = "unknown_event" | "no_time" | "out_of_range";
export type Outcome = { mapped: Mapped } | { skipped: SkipReason };

export const ACTION_EVENT = "bridge.agent_run";

export function emailOf(attributes: AttributeReader): string | undefined {
  return text(attributes, "user.email", 254)?.toLowerCase();
}

/** The Action's run summary: one turn with the run's totals. */
function mapAction(base: Base): Draft {
  const { attributes } = base;
  const harness = rawString(attributes, "harness") === "codex" ? "codex" : "claude";
  const model = text(attributes, "model", 128);
  const tokens: NonNullable<Draft["tokens"]> = {};
  const set = (field: keyof typeof tokens, key: string) => {
    const value = count(attributes, key);
    if (value !== undefined) tokens[field] = value;
  };
  set("uncached_input", "input_tokens");
  set("cache_read", "cache_read_tokens");
  set("cache_write", "cache_creation_tokens");
  set("output", "output_tokens");
  const runId = text(attributes, "github.run_id", 40);
  const attempt = text(attributes, "github.run_attempt", 10) ?? "1";
  const session = runId !== undefined && /^\d+$/.test(runId) && /^\d+$/.test(attempt) ? `gha:${runId}:${attempt}` : undefined;
  return draft("turn.usage", base, {
    harness,
    model,
    session_id: session,
    harness_version: text(attributes, "app.version", 64),
    billing_mode: "unknown",
    repo: repositoryOf(rawString(attributes, "github.repository")) ?? base.context.keyRepo ?? undefined,
    tokens: Object.keys(tokens).length > 0 ? tokens : undefined,
    cost: turnCost(model, tokens, microusd(attributes, "cost_usd")),
  });
}

/** The time a record happened at, as the contract keeps it. */
function momentOf(record: LogRecord, now: number): string | SkipReason {
  if (record.timeUnixNano === null) return "no_time";
  const ms = Number(record.timeUnixNano / 1_000_000n);
  if (ms > now + INGEST_LIMITS.maxAheadMs || ms < now - INGEST_LIMITS.maxAgeMs) return "out_of_range";
  return new Date(ms).toISOString();
}

export function mapRecord(record: LogRecord, context: MapContext): Outcome {
  const attributes = merged(record);
  const name = eventName(record, attributes);
  if (name === null) return { skipped: "unknown_event" };
  const at = momentOf(record, context.now);
  if (at === "no_time" || at === "out_of_range") return { skipped: at };
  const base: Base = { at, attributes, name, context };
  const mapped = name === ACTION_EVENT ? mapAction(base) : name.startsWith("codex.") ? mapCodex(base) : mapClaude(base);
  if (mapped === null) return { skipped: "unknown_event" };
  return { mapped: { event: mapped, email: emailOf(attributes) } };
}
