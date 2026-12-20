import type { ClaudeBilling } from "../ingest-keys";
import type { EventKind, TelemetryEvent } from "../org-telemetry";
import type { AttributeReader } from "./attributes";

/** A contract event before the route gives it an id. */
export type Draft = Omit<TelemetryEvent, "event_id">;

export interface MapContext {
  /** The key's repository, for an event that names none. */
  keyRepo: string | null;
  /** The key's answer to how its people pay for Claude Code, which Claude Code does not report. */
  claudeBilling: ClaudeBilling;
  now: number;
}

/** What every mapped event starts from. */
export interface Base {
  at: string;
  attributes: AttributeReader;
  name: string;
  context: MapContext;
}

/** A draft with only the fields that were reported. */
export function draft(kind: EventKind, base: Base, fields: Partial<Draft>): Draft {
  const out: Draft = { kind, at: base.at, origin: "otlp" };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) Object.assign(out, { [key]: value });
  }
  return out;
}
