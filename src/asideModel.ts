import type { AdapterDescriptor, Harness } from "./types";

export function resolveAsideModel(
  adapter: AdapterDescriptor,
  source?: { harness: Harness; model: string | null } | null,
): string | null {
  const exposes = (id: string | null | undefined): id is string =>
    !!id && adapter.models.some(model => model.id === id);
  if (source && source.harness === adapter.id && exposes(source.model)) return source.model;
  const standard = adapter.models.find(model => model.tier === "standard" && model.defaultForTier)
    ?? adapter.models.find(model => model.tier === "standard");
  if (standard) return standard.id;
  if (exposes(adapter.defaultModel)) return adapter.defaultModel;
  return adapter.models[0]?.id ?? null;
}
