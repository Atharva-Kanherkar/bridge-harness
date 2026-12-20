import type { AdapterDescriptor } from "../../types";
import { harnessLabel } from "../../utils";

export type ReviewHarness = { id: string; label: string; available: boolean };

const BUILT_IN_ORDER = ["claude", "codex", "opencode"];

export const canReviewNow = (adapter: AdapterDescriptor) =>
  adapter.capabilities.includes("reviews") && adapter.available && adapter.authState !== "signed_out";

const labelOf = (id: string, adapter: AdapterDescriptor | undefined) =>
  BUILT_IN_ORDER.includes(id) || !adapter ? harnessLabel(id) : adapter.label;

export function reviewHarnesses(adapters: readonly AdapterDescriptor[], keep: readonly string[] = []): ReviewHarness[] {
  const byId = new Map(adapters.map(adapter => [adapter.id, adapter]));
  const live = adapters.filter(canReviewNow).map(adapter => adapter.id);
  const stale = keep.filter(id => id && !live.includes(id));
  const rank = (id: string) => {
    const index = BUILT_IN_ORDER.indexOf(id);
    return index === -1 ? BUILT_IN_ORDER.length : index;
  };
  return [...new Set([...live, ...stale])]
    .map(id => ({ id, label: labelOf(id, byId.get(id)), available: live.includes(id) }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.label.localeCompare(b.label));
}

export const reviewerLabel = (id: string, adapters: readonly AdapterDescriptor[] = []) =>
  labelOf(id, adapters.find(adapter => adapter.id === id));
