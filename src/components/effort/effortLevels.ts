import type { AdapterDescriptor } from "../../types";

export type EffortLevel = { value: string; label: string };

const LABELS: Record<string, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  ultracode: "Ultracode",
};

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

export function effortMeaning(value: string): string {
  return MEANINGS[value] ?? "";
}

export function effortLevelsFrom(values: readonly string[] | undefined): EffortLevel[] {
  return [...new Set(values ?? [])].map(value => ({ value, label: effortLabel(value) }));
}

export function effortIndex(levels: EffortLevel[], value: string | null | undefined): number {
  return levels.findIndex(level => level.value === value);
}

export type EffortControlProps = {
  levels: EffortLevel[];
  value: string | null | undefined;
  onChange?: (value: string) => void;
  disabled?: boolean;
};

export function supportedEffortLevelsOf(adapters: readonly Pick<AdapterDescriptor, "id" | "models" | "defaultModel">[], harness: string, model: string | null): string[] {
  const adapter = adapters.find(item => item.id === harness);
  const option = adapter?.models.find(item => item.id === (model ?? adapter.defaultModel));
  return option?.supportedEffortLevels ?? [];
}

export function carryEffort(levels: readonly string[], effort: string | null | undefined): string | undefined {
  return effort != null && levels.includes(effort) ? effort : undefined;
}
