// How full a context window is, in parts a ring, a bar or a phone can draw.
// No fetching here: contextWindows.ts polls, this only reads a reading.

import { contextPressure, type ContextPressure } from "./usage";
import type { ContextWindowReading, ContextWindowSegment } from "./protocol/generated/protocol";

export type ContextTone = ContextPressure["level"];

/** The ring's tone, from the same thresholds the pressure card explains. */
export function contextTone(percent: number | null | undefined): ContextTone {
  return contextPressure(percent ?? undefined).level;
}

export interface WindowComposition {
  /** Segments that occupy the window, largest first. */
  used: ContextWindowSegment[];
  /** Occupied tokens the harness did not attribute to any segment. */
  unattributed: number;
  /** Headroom: the window minus what is occupied. */
  free: number;
}

/** Split a reading into drawable parts without inventing any: segments only
 *  where the harness named them, the rest of the occupied space hatched. */
export function windowComposition(reading: ContextWindowReading): WindowComposition {
  const used = reading.segments.filter(segment => segment.kind === "used" && segment.tokens > 0);
  const attributed = used.reduce((sum, segment) => sum + segment.tokens, 0);
  const occupied = Math.max(0, Math.min(reading.usedTokens, reading.windowTokens));
  return {
    used,
    unattributed: Math.max(0, occupied - attributed),
    free: Math.max(0, reading.windowTokens - occupied),
  };
}

export function compactTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
  }
  return String(Math.round(value));
}

/** The ring's words: its accessible name, its tooltip and its short reading. */
export function contextRingText(percent: number | null | undefined, model?: string | null): { label: string; tooltip: string; text: string } {
  if (percent == null) return { label: "Context window: no reading yet", tooltip: "No context reading yet", text: "–" };
  const shown = Math.round(percent);
  return { label: `Context window: ${shown}% used`, tooltip: `${shown}% of ${model ?? "this model"}'s context window`, text: `${shown}%` };
}
