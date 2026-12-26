// Starred models for the model picker. Local to this window's storage: a
// favorite is a shortcut on this machine, not a setting the backend has to
// know about.
//
// A favorite names a model the way the picker emits it: the harness, the
// catalog id, and the account group it was starred in (null for the user's
// own login). The picker resolves each against the live catalog and skips one
// that no longer exists, so a retired model never shows as a dead row.

import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { isModelFavorite, MODEL_FAVORITES_STORAGE_KEY, parseModelFavorites, serializeModelFavorites, toggleModelFavorite, type ModelFavorite } from "./modelFavoriteList";

export { isModelFavorite, MODEL_FAVORITES_STORAGE_KEY, toggleModelFavorite };
export type { ModelFavorite };

/** Fired on `window` after a write, so every open picker repaints at once. */
export const MODEL_FAVORITES_EVENT = "bridge-model-favorites";

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readModelFavorites(storage: Pick<Storage, "getItem"> | null = defaultStorage()): ModelFavorite[] {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(MODEL_FAVORITES_STORAGE_KEY) ?? null;
  } catch {
    return [];
  }
  return parseModelFavorites(raw);
}

/** True when the list was stored. */
export function writeModelFavorites(favorites: readonly ModelFavorite[], storage: Pick<Storage, "setItem"> | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(MODEL_FAVORITES_STORAGE_KEY, serializeModelFavorites(favorites));
    return true;
  } catch {
    // A read-only storage should never stop the picker from working; the star
    // just does not survive a reload.
    return false;
  }
}

/** The starred models and a toggle that persists and broadcasts the change. */
export function useModelFavorites(): [ModelFavorite[], (candidate: ModelFavorite) => void] {
  const [favorites, setFavorites] = useState<ModelFavorite[]>(() => readModelFavorites());
  // The list a toggle starts from: the committed one, or the one the last
  // toggle produced if React has not rendered it yet.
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
    // Only a stored change is announced: the other pickers re-read storage, and
    // a failed write would have them, and this one, read the old list back.
    if (writeModelFavorites(next)) window.dispatchEvent(new Event(MODEL_FAVORITES_EVENT));
  }, []);
  return [favorites, toggle];
}
