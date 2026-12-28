// Vocabulary for the thinking-effort control, keyed by the wire effort value.
// A wire value Bridge has not seen falls back to itself so a new provider
// level is never hidden, only unstyled.

import type { AdapterDescriptor } from "../../types";

export type EffortLevel = { value: string; label: string };

/** Short names, one per segment. */
const LABELS: Record<string, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  ultracode: "Ultracode",
};

/** Whole names, where one level is named on its own rather than in a row. */
const NAMES: Record<string, string> = {
  ...LABELS,
  medium: "Medium",
  xhigh: "Extra",
};

/** One line of meaning per level, shown beside the control. */
const MEANINGS: Record<string, string> = {
  low: "Fastest. Minimal reasoning.",
  medium: "Balanced default.",
  high: "More deliberate, slower.",
  xhigh: "Long reasoning chains.",
  max: "Longest Claude allows.",
  ultra: "Codex ceiling. Slowest.",
  ultracode: "Claude Code orchestrates workflows of agents.",
};

export function effortLabel(value: string): string {
  return LABELS[value] ?? value.charAt(0).toUpperCase() + value.slice(1);
}

export function effortName(value: string): string {
  return NAMES[value] ?? effortLabel(value);
}

export function effortMeaning(value: string): string {
  return MEANINGS[value] ?? "";
}

/** De-duplicated levels in the order the catalog reported them. */
export function effortLevelsFrom(values: readonly string[] | undefined): EffortLevel[] {
  return [...new Set(values ?? [])].map(value => ({ value, label: effortLabel(value) }));
}

/** Index of the current value, or -1 when it is not on the ladder. */
export function effortIndex(levels: EffortLevel[], value: string | null | undefined): number {
  return levels.findIndex(level => level.value === value);
}

export type EffortControlProps = {
  levels: EffortLevel[];
  value: string | null | undefined;
  /** Absent means read-only: the control shows the value and stays inert. */
  onChange?: (value: string) => void;
  disabled?: boolean;
};

/** The ladder a catalog reports for a model; `null` means the adapter's default model. */
export function supportedEffortLevelsOf(adapters: readonly Pick<AdapterDescriptor, "id" | "models" | "defaultModel">[], harness: string, model: string | null): string[] {
  const adapter = adapters.find(item => item.id === harness);
  const option = adapter?.models.find(item => item.id === (model ?? adapter.defaultModel));
  return option?.supportedEffortLevels ?? [];
}

/**
 * The effort to keep across a model switch: the chosen level when the new
 * model's ladder includes it, else nothing — the same rule the backend's
 * `selected_chat_effort` applies, so the draft and the session agree.
 */
export function carryEffort(levels: readonly string[], effort: string | null | undefined): string | undefined {
  return effort != null && levels.includes(effort) ? effort : undefined;
}

/** Claude Code's workflow mode: a different way of working rather than more
 *  thinking, so the slider keeps it behind a hold. */
const GATED_LEVEL = "ultracode";

/** Whether the ladder ends in a level the slider keeps behind a hold. */
export function hasGatedLevel(levels: readonly EffortLevel[]): boolean {
  return levels.length > 1 && levels[levels.length - 1].value === GATED_LEVEL;
}

/** Whether a level is as far as thinking goes, or past it. */
export function isTopEffort(levels: readonly EffortLevel[], value: string | null | undefined): boolean {
  const plain = hasGatedLevel(levels) ? levels.length - 1 : levels.length;
  return plain > 1 && levels.findIndex(level => level.value === value) >= plain - 1;
}
