import type { AdapterDescriptor, Harness } from "./types";

// Vendor noise at the tail of a catalog label. OpenCode Zen's free tier
// suffixes "(Unlimited)": it names the plan, not the model. Cursor reports a
// model whose variant brackets came through empty ("default[]"), which read as
// a rendering bug in the pill. Both are noise wherever Bridge shows the label
// as a name — the pill, the picker rows, and modelDisplayName alike. Repeated
// so a label carrying both, in either order, comes out clean.
const LABEL_NOISE_SUFFIX = /(?:\s*(?:\(unlimited\)|\[\s*\]))+\s*$/i;

/** Display-only cleanup of a catalog label. Ids and what a picker emits are
 *  never touched — only the text Bridge renders. */
export function cleanModelLabel(label: string): string {
  const cleaned = label.replace(LABEL_NOISE_SUFFIX, "").trim();
  // A label that is nothing but noise still has to name something.
  return cleaned || label.trim();
}

/** Exact-match lookup of a session's configured model, for display outside
 *  the picker itself (e.g. a tooltip or a plain-text mention). */
export function modelDisplayName(adapters: AdapterDescriptor[], harness: Harness, model?: string | null): string {
  const adapter = adapters.find(item => item.id === harness);
  const label = adapter?.models.find(option => option.id === model)?.label ?? model ?? "Automatic";
  return cleanModelLabel(label);
}
