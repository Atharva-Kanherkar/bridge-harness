import { harnessLabel, modelLabel } from "../utils";
import type { ConversationItem } from "./item";

/** A model switch in words: the line, what it changes for the reader, and what opens under it. */
export interface ModelSwitchText {
  title: string;
  /** Said only when the new model does not have the whole conversation, or the provider made the switch. */
  consequence?: string;
  details: Array<{ label: string; value: string }>;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const count = (value: unknown): number | undefined => typeof value === "number" && value >= 0 ? value : undefined;
const messages = (value: number): string => `${value} message${value === 1 ? "" : "s"}`;

function windowSize(tokens: number): string {
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1_000)}k`;
}

function side(harness: string | undefined, model: string | undefined): string {
  return [harness && harnessLabel(harness), model && modelLabel(model)].filter(Boolean).join(" · ");
}

/** Why a provider moved the turn to another model, in a few words. */
function rerouteReason(data: Record<string, unknown>, from: string): string | undefined {
  if (data.reason === "highRiskCyberActivity") return "OpenAI flagged possible high-risk cyber activity";
  if (data.reason === "refusal") {
    const category = text(data.category) ? ` (${text(data.category)} safeguards)` : "";
    const subject = data.scope === "local" ? "a subagent's reply" : "the turn";
    return `${from || "The model"} declined ${subject}${category}`;
  }
  return undefined;
}

function switchTitle(data: Record<string, unknown>): string | undefined {
  const harness = text(data.harness);
  const model = text(data.model);
  const sameHarness = harness === text(data.previousHarness);
  if (!model) return harness && !sameHarness ? `Switched to ${harnessLabel(harness)}` : harness && "Switched to the default model";
  const name = text(data.modelLabel) ?? modelLabel(model);
  if (sameHarness && model === text(data.previousModel)) return "Switched account";
  // The same model in another app: its name alone would say nothing changed.
  if (harness && !sameHarness && modelLabel(model) === modelLabel(text(data.previousModel))) {
    return `Switched to ${name} on ${harnessLabel(harness)}`;
  }
  return `Switched to ${name}`;
}

/** What the new model was handed: whether it is everything, and how to say so. */
function carriedOver(data: Record<string, unknown>): { complete: boolean; summary: boolean; value?: string } {
  if (data.freshProviderSession !== true) {
    if (data.returnedToThread !== true) return { complete: true, summary: false, value: "Everything, in the same session" };
    const added = count(data.addedEntries) ?? 0;
    return { complete: true, summary: false, value: `Its earlier session${added ? `, with ${messages(added)} since` : ""}` };
  }
  const carried = (data.carriedContext ?? {}) as Record<string, unknown>;
  const recent = count(carried.recentEntries);
  const stored = count(carried.storedEntries);
  const complete = typeof carried.complete === "boolean" ? carried.complete : recent === undefined || stored === undefined || recent >= stored;
  const value = recent === undefined || stored === undefined ? undefined
    : recent < stored ? `The latest ${recent} of ${messages(stored)}`
    : complete ? `All ${messages(stored)}` : `All ${messages(stored)}, long ones shortened`;
  return { complete, summary: carried.summary === true, value };
}

export function modelSwitchText(item: Pick<ConversationItem, "data" | "title" | "text" | "note">): ModelSwitchText {
  const { data, note } = item;
  const details: ModelSwitchText["details"] = [];
  const add = (label: string, value: string | undefined) => { if (value) details.push({ label, value }); };

  const reroutedFrom = text(data.fromModel);
  const reroutedTo = text(data.toModel);
  if (reroutedFrom && reroutedTo) {
    const from = modelLabel(reroutedFrom);
    add("Previous model", from);
    return {
      title: `Switched to ${modelLabel(reroutedTo)}`,
      consequence: rerouteReason(data, from) ?? text(item.text),
      details,
    };
  }

  const title = switchTitle(data);
  if (!title) return { title: text(item.title) ?? "Model changed", details };
  const carried = carriedOver(data);
  const summarised = note?.outcome === "saved" || carried.summary;
  add("Previous model", side(text(data.previousHarness), text(data.previousModel)) || undefined);
  add("Carried over", carried.value);
  const before = count(data.previousWindowTokens);
  const after = count(data.windowTokens);
  if (before && after && before !== after) add("Context window", `${windowSize(before)} → ${windowSize(after)}`);
  if (note?.outcome === "saved") add("Summary", note.text);
  else if (note && !carried.complete) add("Summary", note.text ? `Not written: ${note.text}` : "Not written");
  return {
    title,
    consequence: carried.complete ? undefined
      : summarised ? "Older messages were summarised" : "Only recent messages carried over",
    details,
  };
}
