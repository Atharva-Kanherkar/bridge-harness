// Starred models, as a list: parse a stored value, look one up, toggle one.
// The desktop keeps the list in localStorage (modelFavorites.ts), the phone
// in its own storage; both read and write it through these.

export const MODEL_FAVORITES_STORAGE_KEY = "bridge.modelFavorites";

/** Enough for anyone's short list; a corrupt or runaway value stays bounded. */
const MAX_FAVORITES = 50;

export type ModelFavorite = { harness: string; model: string; account: string | null };

function sameFavorite(a: ModelFavorite, b: ModelFavorite): boolean {
  return a.harness === b.harness && a.model === b.model && (a.account ?? null) === (b.account ?? null);
}

function parseFavorite(value: unknown): ModelFavorite | null {
  if (!value || typeof value !== "object") return null;
  const { harness, model, account } = value as Record<string, unknown>;
  if (typeof harness !== "string" || !harness || typeof model !== "string" || !model) return null;
  if (account != null && typeof account !== "string") return null;
  return { harness, model, account: account || null };
}

/** A stored value, read back: duplicates and malformed entries dropped. */
export function parseModelFavorites(raw: string | null | undefined): ModelFavorite[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const favorites: ModelFavorite[] = [];
  for (const entry of parsed) {
    const favorite = parseFavorite(entry);
    if (favorite && !favorites.some(existing => sameFavorite(existing, favorite))) favorites.push(favorite);
    if (favorites.length >= MAX_FAVORITES) break;
  }
  return favorites;
}

export function serializeModelFavorites(favorites: readonly ModelFavorite[]): string {
  return JSON.stringify(favorites.slice(0, MAX_FAVORITES));
}

export function isModelFavorite(favorites: readonly ModelFavorite[], candidate: ModelFavorite): boolean {
  return favorites.some(favorite => sameFavorite(favorite, candidate));
}

/** Adds the model at the end, or removes it if it was already starred. */
export function toggleModelFavorite(favorites: readonly ModelFavorite[], candidate: ModelFavorite): ModelFavorite[] {
  const normalized = { harness: candidate.harness, model: candidate.model, account: candidate.account ?? null };
  return isModelFavorite(favorites, normalized)
    ? favorites.filter(favorite => !sameFavorite(favorite, normalized))
    : [...favorites, normalized].slice(0, MAX_FAVORITES);
}
