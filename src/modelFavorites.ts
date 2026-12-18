import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";

export const MODEL_FAVORITES_STORAGE_KEY = "bridge.modelFavorites";

export const MODEL_FAVORITES_EVENT = "bridge-model-favorites";

const MAX_FAVORITES = 50;

export type ModelFavorite = { harness: string; model: string; account: string | null };

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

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

export function readModelFavorites(storage: Pick<Storage, "getItem"> | null = defaultStorage()): ModelFavorite[] {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(MODEL_FAVORITES_STORAGE_KEY) ?? null;
  } catch {
    return [];
  }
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

export function writeModelFavorites(favorites: readonly ModelFavorite[], storage: Pick<Storage, "setItem"> | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(MODEL_FAVORITES_STORAGE_KEY, JSON.stringify(favorites.slice(0, MAX_FAVORITES)));
    return true;
  } catch {
    return false;
  }
}

export function isModelFavorite(favorites: readonly ModelFavorite[], candidate: ModelFavorite): boolean {
  return favorites.some(favorite => sameFavorite(favorite, candidate));
}

export function toggleModelFavorite(favorites: readonly ModelFavorite[], candidate: ModelFavorite): ModelFavorite[] {
  const normalized = { harness: candidate.harness, model: candidate.model, account: candidate.account ?? null };
  return isModelFavorite(favorites, normalized)
    ? favorites.filter(favorite => !sameFavorite(favorite, normalized))
    : [...favorites, normalized].slice(0, MAX_FAVORITES);
}

export function useModelFavorites(): [ModelFavorite[], (candidate: ModelFavorite) => void] {
  const [favorites, setFavorites] = useState<ModelFavorite[]>(() => readModelFavorites());
  const current = useRef(favorites);
  useLayoutEffect(() => { current.current = favorites; }, [favorites]);
  useEffect(() => {
    const reread = () => setFavorites(readModelFavorites());
    const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === MODEL_FAVORITES_STORAGE_KEY) reread(); };
    window.addEventListener(MODEL_FAVORITES_EVENT, reread);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(MODEL_FAVORITES_EVENT, reread);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const toggle = useCallback((candidate: ModelFavorite) => {
    const next = toggleModelFavorite(current.current, candidate);
    current.current = next;
    setFavorites(next);
    if (writeModelFavorites(next)) window.dispatchEvent(new Event(MODEL_FAVORITES_EVENT));
  }, []);
  return [favorites, toggle];
}
