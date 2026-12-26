// How full a context window is, in parts a ring, a bar or a phone can draw.
// No fetching here: contextWindows.ts polls, this only reads a reading.

import { contextPressure, type ContextPressure } from "./usage";
import type { ContextCompactionOwner, ContextWindow, ContextWindowReading, ContextWindowSegment } from "./protocol/generated/protocol";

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

export function formatTokens(value: number): string {
  return Math.round(value).toLocaleString("en-US");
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

export const PRESSURE_LABEL: Record<ContextTone, string> = {
  unknown: "Unknown",
  healthy: "Healthy",
  elevated: "Elevated",
  high: "High pressure",
  critical: "Critical",
};

export const LENS_TEXT = {
  title: "Context lens",
  description: "How full each window in this chat is, read from its own harness.",
  unavailableTitle: "Context is unavailable",
  unavailable: "This Bridge daemon does not report context windows yet. Restart Bridge after updating.",
  empty: "No window is live in this chat yet.",
  noReadingBadge: "Unavailable",
  noReading: "No reading yet",
  fills: "What fills it",
  fillsAside: "share of window",
  consumers: "Biggest consumers",
  bridgeAdds: "What Bridge adds",
  earlier: "Earlier in this chat",
  notAttributed: "Not attributed",
  windows: "Context windows",
} as const;

export function lensSummary(live: number, windows: number): string {
  return `${live} live · ${windows} window${windows === 1 ? "" : "s"}`;
}

export function roleTitle(window: Pick<ContextWindow, "role" | "label">): string {
  return window.role === "chat" ? "Chat" : window.role === "orchestrator" ? "Orchestrator" : window.label;
}

export function percentOf(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  const value = (part / whole) * 100;
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10}%`;
}

export function fillsUnknown(harness: string): string {
  return `${harness} reports how full the window is but not what is in it.`;
}

/** Who compacts the window, for the lens's last line. */
export function compactionOwnerText(owner: ContextCompactionOwner, harness: string): string {
  return owner === "harness"
    ? `${harness} compacts this window itself. A Bridge checkpoint is saved separately and does not shrink it.`
    : "This harness does not compact its own window; Bridge checkpoints it when pressure is high.";
}

/** "About N turns until it compacts", or null with no forecast. */
export function forecastText(reading: Pick<ContextWindowReading, "forecast" | "autoCompactTokens">): { turns: string; rest: string } | null {
  const forecast = reading.forecast;
  if (!forecast) return null;
  return {
    turns: `${forecast.turnsRemaining} turn${forecast.turnsRemaining === 1 ? "" : "s"}`,
    rest: ` until ${reading.autoCompactTokens != null ? "it compacts" : "the window is full"}, at ~${compactTokens(forecast.growthPerTurn)} per turn.`,
  };
}

// Harnesses with their own compaction command. Anything else falls back to a
// Bridge checkpoint, which summarises history for a later cold start without
// freeing provider tokens (`docs/compaction-and-resume.md`).
const NATIVE_COMPACT = new Set(["claude", "codex", "opencode"]);

/** What compacting a window does, in the words of each step of the button. */
export function compactCopy(harnessId: string, harness: string, owner: ContextCompactionOwner | null): { native: boolean; how: string; sent: string; failed: string; label: string } {
  const native = owner ? owner === "harness" : NATIVE_COMPACT.has(harnessId);
  return {
    native,
    how: native
      ? `Runs ${harness}'s own /compact on this window.`
      : `${harness} has no compact command, so Bridge saves a checkpoint instead. It does not shrink this window.`,
    sent: native ? `${harness} is compacting. The reading updates after it finishes.` : "Checkpoint requested.",
    failed: native ? `Couldn't compact this ${harness} window.` : "Couldn't save a checkpoint.",
    label: native ? "Compact" : "Checkpoint",
  };
}
