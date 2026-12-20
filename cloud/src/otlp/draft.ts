import type { ClaudeBilling } from "../ingest-keys";
import type { EventKind, TelemetryEvent } from "../org-telemetry";
import type { AttributeReader } from "./attributes";

export type Draft = Omit<TelemetryEvent, "event_id">;

export interface MapContext {
  keyRepo: string | null;
  claudeBilling: ClaudeBilling;
  now: number;
}

export interface Base {
  at: string;
  attributes: AttributeReader;
  name: string;
  context: MapContext;
}

export function draft(kind: EventKind, base: Base, fields: Partial<Draft>): Draft {
  const out: Draft = { kind, at: base.at, origin: "otlp" };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) Object.assign(out, { [key]: value });
  }
  return out;
}
