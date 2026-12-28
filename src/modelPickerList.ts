// What the model picker lists: the chat runtimes, one group per harness and
// per extra account, and the starred models, all filtered by one search.
// Shared with the phone through phoneShared.ts.

import { cleanModelLabel } from "./composerModes";
import type { ModelFavorite } from "./modelFavoriteList";
import type { AccountChoice } from "./providerAccounts";
import type { AdapterDescriptor, ModelOption } from "./types";

type PickerAdapter = Pick<AdapterDescriptor, "id" | "label" | "models" | "capabilities">;

/** The backend descriptor is the authority. A provider is a chat runtime when
 *  it advertises messages or a model catalog; adding a new adapter must not
 *  require another frontend provider-name allowlist. */
export function chatAdapters<T extends PickerAdapter>(adapters: readonly T[]): T[] {
  return adapters.filter(adapter => adapter.capabilities.includes("messages") || adapter.models.length > 0);
}

export function modelQueryMatcher(query: string): (label: string) => boolean {
  const q = query.trim().toLowerCase();
  return label => !q || cleanModelLabel(label).toLowerCase().includes(q);
}

export type ModelGroup<T extends PickerAdapter> = { adapter: T; groupAccount: string | null; label: string; models: ModelOption[] };

/** One list, every harness in it. The user's own login first, then one group
 *  per extra account on the same harness, sharing its catalog. A group whose
 *  name matches keeps every model; otherwise only the models that match. */
export function modelGroups<T extends PickerAdapter>(adapters: readonly T[], accounts: readonly AccountChoice[], query: string): ModelGroup<T>[] {
  const matches = modelQueryMatcher(query);
  return adapters
    .flatMap(adapter => [
      { adapter, account: null as string | null, label: adapter.label },
      ...accounts.filter(choice => choice.harness === adapter.id).map(choice => ({ adapter, account: choice.id as string | null, label: `${adapter.label} · ${choice.label}` })),
    ])
    .map(({ adapter, account, label }) => {
      const catalog: ModelOption[] = adapter.models.length ? adapter.models : [{ id: "", label: "Default", tier: "fast", defaultForTier: true }];
      const groupMatches = matches(label);
      return { adapter, groupAccount: account, label, models: catalog.filter(option => groupMatches || matches(option.label)) };
    })
    .filter(group => group.models.length > 0);
}

export type FavoriteRow<T extends PickerAdapter> = { adapter: T; groupAccount: string | null; option: ModelOption; accountName: string | null };

/** Starred models, resolved against the live catalog. A favorite whose model
 *  or account is gone is skipped rather than drawn as a dead row. */
export function favoriteModelRows<T extends PickerAdapter>(favorites: readonly ModelFavorite[], adapters: readonly T[], accounts: readonly AccountChoice[], query: string): FavoriteRow<T>[] {
  const matches = modelQueryMatcher(query);
  return favorites.flatMap(favorite => {
    const adapter = adapters.find(item => item.id === favorite.harness);
    const option = adapter?.models.find(item => item.id === favorite.model);
    if (!adapter || !option) return [];
    const choice = favorite.account ? accounts.find(item => item.harness === adapter.id && item.id === favorite.account) : null;
    if (favorite.account && !choice) return [];
    const label = choice ? `${adapter.label} · ${choice.label}` : adapter.label;
    if (!matches(label) && !matches(option.label)) return [];
    return [{ adapter, groupAccount: favorite.account, option, accountName: choice?.label ?? null }];
  });
}
