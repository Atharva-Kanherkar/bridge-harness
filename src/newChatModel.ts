import { resolveProfileOption } from "./modelProfiles";
import type { LastDraftModel } from "./lastDraftModel";
import type { AdapterDescriptor, Harness, ModelSetupState } from "./types";

export type DraftChoice = { harness: Harness; model: string | null };

export type DraftSession = {
  kind?: string | null;
  harness: string;
  model?: string | null;
};

type ResolveArgs = {
  adapters: readonly AdapterDescriptor[];
  setup?: ModelSetupState | null;
  session?: DraftSession | null;
  harnessOverride?: AdapterDescriptor | null;
  stored?: LastDraftModel | null;
};

function fromStoredChoice(stored: LastDraftModel | null | undefined, adapters: readonly AdapterDescriptor[]): DraftChoice | null {
  if (!stored) return null;
  const adapter = adapters.find(item => item.id === stored.harness && item.available);
  if (!adapter) return null;
  if (stored.model == null) return { harness: adapter.id as Harness, model: null };
  if (adapter.models.length > 0) {
    const offered = adapter.models.some(model =>
      model.id === stored.model && model.available !== false && model.compatible !== false);
    if (!offered) return null;
  }
  return { harness: adapter.id as Harness, model: stored.model };
}

export function resolveDraftHarnessModel({ adapters, setup, session, harnessOverride, stored }: ResolveArgs): DraftChoice {
  if (harnessOverride) {
    return {
      harness: harnessOverride.id as Harness,
      model: harnessOverride.defaultModel ?? harnessOverride.models[0]?.id ?? null,
    };
  }
  const currentAdapter = session?.kind === "direct"
    ? adapters.find(adapter => adapter.id === session.harness && adapter.available)
    : undefined;
  if (currentAdapter) {
    return {
      harness: currentAdapter.id as Harness,
      model: session?.model ?? currentAdapter.defaultModel ?? currentAdapter.models[0]?.id ?? null,
    };
  }
  const storedChoice = fromStoredChoice(stored, adapters);
  if (storedChoice) return storedChoice;
  const profile = setup ? resolveProfileOption("standard_orchestrator", setup, [...adapters]) : undefined;
  const preferred = profile?.adapter ?? adapters.find(adapter => adapter.available) ?? adapters[0];
  return {
    harness: (preferred?.id as Harness) ?? "codex",
    model: profile?.model.id ?? preferred?.defaultModel ?? preferred?.models[0]?.id ?? null,
  };
}
