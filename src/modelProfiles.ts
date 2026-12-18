import type { AdapterDescriptor, CapabilityTier, ModelProfileDraft, ModelSetupState, ProfilePurpose, ReasoningEffort } from "./types";

export const profilePurposes: ProfilePurpose[] = [
  "standard_orchestrator", "premium_orchestrator", "planner", "implementer", "verifier",
  "reviewer", "research", "documentation", "evaluator",
];

const orchestratorPurposes: ProfilePurpose[] = ["standard_orchestrator", "premium_orchestrator"];

export function isOrchestratorPurpose(purpose: ProfilePurpose): boolean {
  return orchestratorPurposes.includes(purpose);
}

export const KNOWN_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

export function advertisedEfforts(model: { supportedEffortLevels?: string[] } | undefined): ReasoningEffort[] {
  return [...new Set((model?.supportedEffortLevels ?? []).filter((level): level is ReasoningEffort => (KNOWN_EFFORTS as string[]).includes(level)))];
}

export function normalizedEffort(current: ReasoningEffort, model: { supportedEffortLevels?: string[] } | undefined): ReasoningEffort {
  const efforts = advertisedEfforts(model);
  return efforts.includes(current) ? current : (efforts[0] ?? current);
}

export const profileLabels: Record<ProfilePurpose, string> = {
  standard_orchestrator: "Standard orchestrator",
  premium_orchestrator: "Premium orchestrator",
  planner: "Planner",
  implementer: "Implementer",
  verifier: "Verifier",
  reviewer: "Reviewer",
  research: "Research",
  documentation: "Documentation",
  evaluator: "Model evaluator",
};

const purposeTier: Record<ProfilePurpose, CapabilityTier> = {
  standard_orchestrator: "standard",
  premium_orchestrator: "strong",
  planner: "strong",
  implementer: "standard",
  verifier: "standard",
  reviewer: "strong",
  research: "standard",
  documentation: "fast",
  evaluator: "strong",
};

const purposeEffort: Record<ProfilePurpose, ReasoningEffort> = {
  standard_orchestrator: "medium",
  premium_orchestrator: "high",
  planner: "high",
  implementer: "medium",
  verifier: "medium",
  reviewer: "high",
  research: "medium",
  documentation: "low",
  evaluator: "high",
};

const purposeFallback: Record<ProfilePurpose, ProfilePurpose | null> = {
  standard_orchestrator: null,
  premium_orchestrator: "standard_orchestrator",
  planner: "standard_orchestrator",
  implementer: "standard_orchestrator",
  verifier: null,
  reviewer: "verifier",
  research: "standard_orchestrator",
  documentation: "standard_orchestrator",
  evaluator: "verifier",
};

export function availableModelOptions(adapters: AdapterDescriptor[]) {
  return adapters
    .filter(adapter => adapter.available)
    .flatMap(adapter => adapter.models
      .filter(model => model.available !== false && model.compatible !== false)
      .map(model => ({ adapter, model, value: `${adapter.id}:${model.id}` })));
}

export function recommendedProfileDrafts(adapters: AdapterDescriptor[], { allowAvailableFallback = false }: { allowAvailableFallback?: boolean } = {}): ModelProfileDraft[] {
  const options = availableModelOptions(adapters);
  if (allowAvailableFallback && options.length === 0) throw new Error("Your selected agents have not reported any usable models yet. Finish their model setup or check again.");
  return profilePurposes.map(purpose => {
    const tier = purposeTier[purpose];
    const selected = options.find(option => option.model.tier === tier && option.model.defaultForTier)
      ?? options.find(option => option.model.tier === tier)
      ?? (allowAvailableFallback ? options.find(option => option.model.id === option.adapter.defaultModel)
        ?? options.find(option => option.model.tier === "standard") ?? options[0] : undefined);
    if (!selected) throw new Error(`No available ${tier} model for ${profileLabels[purpose]}`);
    const orchestrator = isOrchestratorPurpose(purpose);
    const specificModel = orchestrator || selected.model.tier !== tier;
    return {
      purpose,
      provider: selected.adapter.id,
      model: selected.model.id,
      effort: allowAvailableFallback ? normalizedEffort(purposeEffort[purpose], selected.model) : purposeEffort[purpose],
      fallbackPurpose: purposeFallback[purpose],
      selectionMode: specificModel ? "pinned" : "track_standard",
      pinned: specificModel,
      learningEnabled: !specificModel,
      budgetPreference: null,
      latencyPreference: null,
    };
  });
}

export function resolveProfileOption(
  purpose: ProfilePurpose,
  setup: ModelSetupState,
  adapters: AdapterDescriptor[],
) {
  const options = availableModelOptions(adapters);
  const profiles = new Map(setup.profiles.map(profile => [profile.purpose, profile]));
  const seen = new Set<ProfilePurpose>();
  let current: ProfilePurpose | null = purpose;
  while (current && !seen.has(current)) {
    seen.add(current);
    const profile = profiles.get(current);
    if (!profile) break;
    const selectionMode = profile.selectionMode ?? (profile.pinned ? "pinned" : "track_standard");
    if (selectionMode === "track_standard") {
      const tier = purposeTier[current];
      const promoted = options.find(option => option.adapter.id === profile.provider && option.model.tier === tier && option.model.defaultForTier)
        ?? options.find(option => option.model.tier === tier && option.model.defaultForTier);
      if (promoted) return promoted;
      current = profile.fallbackPurpose ?? null;
      continue;
    }
    const selected = options.find(option => option.adapter.id === profile.provider && option.model.id === profile.model);
    if (selected) return selected;
    current = profile.fallbackPurpose ?? null;
  }
  const tier = purposeTier[purpose];
  return options.find(option => option.model.tier === tier && option.model.defaultForTier)
    ?? options.find(option => option.model.tier === tier);
}

export function profileDraftsFromSetup(setup: ModelSetupState): ModelProfileDraft[] {
  return setup.profiles.map(({ purpose, provider, model, effort, fallbackPurpose, selectionMode, pinned, learningEnabled, budgetPreference, latencyPreference }) => ({
    purpose, provider, model, effort, fallbackPurpose,
    selectionMode: selectionMode ?? (pinned ? "pinned" : "track_standard"),
    pinned, learningEnabled, budgetPreference, latencyPreference,
  }));
}

export function modelProfilesChanged(profiles: ModelProfileDraft[], setup?: ModelSetupState): boolean {
  return !setup || JSON.stringify(profiles) !== JSON.stringify(profileDraftsFromSetup(setup));
}
