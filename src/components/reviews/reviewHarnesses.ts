import type { AdapterDescriptor } from "../../types";
import { harnessLabel } from "../../utils";

/** A harness a review can run on, as the review pickers list it. */
export type ReviewHarness = { id: string; label: string; available: boolean };

/** Listed first, in this order, when they can review. */
const BUILT_IN_ORDER = ["claude", "codex", "opencode"];

/** Whether a harness can review right now: it can run a hidden reviewer
 *  (the `reviews` capability), it is available, and it is not signed out. */
export const canReviewNow = (adapter: AdapterDescriptor) =>
  adapter.capabilities.includes("reviews") && adapter.available && adapter.authState !== "signed_out";

/** Claude, Codex and OpenCode keep the short names reviews always used; any
 *  other harness goes by its adapter's own label (`Grok Build`,
 *  `Google Antigravity`). */
const labelOf = (id: string, adapter: AdapterDescriptor | undefined) =>
  BUILT_IN_ORDER.includes(id) || !adapter ? harnessLabel(id) : adapter.label;

/** The harnesses reviews offer: every one that can review now, Claude, Codex
 *  and OpenCode first and the rest by label. Each id in `keep` (a stored
 *  default, fallback or model choice) stays listed even when it cannot review
 *  now, marked unavailable, so a saved pick never silently vanishes. */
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

/** A reviewer's name for a job or pass: the listed label when the harness is
 *  known here, else the shared harness label. */
export const reviewerLabel = (id: string, adapters: readonly AdapterDescriptor[] = []) =>
  labelOf(id, adapters.find(adapter => adapter.id === id));
