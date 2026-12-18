import { useCallback, useEffect, useState } from "react";
import { omarchyTokens } from "./lib/omarchyTheme";
import { clearOmarchyTheme, currentOmarchyTheme, onOmarchyTheme, paintOmarchyTheme, type OmarchyThemePayload } from "./omarchy";
import type { ThemePreference, ThemeSkin } from "./protocol/generated/protocol";

export type { ThemePreference } from "./protocol/generated/protocol";
export type ResolvedTheme = "light" | "dark";

export type { ThemeSkin } from "./protocol/generated/protocol";

export const THEME_STORAGE_KEY = "bridge.theme";
export const SKIN_STORAGE_KEY = "bridge.skin";

export const DEFAULT_SKIN: ThemeSkin = "graphite";

function activeOmarchy(skin: ThemeSkin): OmarchyThemePayload | null {
  if (skin !== "omarchy") return null;
  const payload = currentOmarchyTheme();
  return payload && Object.keys(omarchyTokens(payload)).length ? payload : null;
}

function themeColorFor(resolved: ResolvedTheme, skin: ThemeSkin): string {
  const omarchy = activeOmarchy(skin);
  if (omarchy) return omarchy.colors.background;
  if (resolved === "light") return "#fbfbfa";
  return skin === "vibrancy" ? "#111111" : "#0b0b0c";
}

function currentSkin(): ThemeSkin {
  if (typeof document === "undefined") return DEFAULT_SKIN;
  const raw = document.documentElement.dataset.skin;
  return isThemeSkin(raw) ? raw : DEFAULT_SKIN;
}

function syncThemeColor(resolved: ResolvedTheme, skin: ThemeSkin): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", themeColorFor(resolved, skin));
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(storage: Pick<Storage, "getItem"> = localStorage): ThemePreference {
  let raw: string | null = null;
  try {
    raw = storage.getItem(THEME_STORAGE_KEY);
  } catch {
    return "system";
  }
  return isThemePreference(raw) ? raw : "system";
}

export function writeThemePreference(
  preference: ThemePreference,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
  }
}

export function isThemeSkin(value: unknown): value is ThemeSkin {
  return value === "graphite" || value === "vibrancy" || value === "omarchy";
}

export function readThemeSkin(storage: Pick<Storage, "getItem"> = localStorage): ThemeSkin {
  const fallback: ThemeSkin = currentOmarchyTheme() ? "omarchy" : DEFAULT_SKIN;
  let raw: string | null = null;
  try {
    raw = storage.getItem(SKIN_STORAGE_KEY);
  } catch {
    return fallback;
  }
  return isThemeSkin(raw) ? raw : fallback;
}

export function writeThemeSkin(
  skin: ThemeSkin,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(SKIN_STORAGE_KEY, skin);
  } catch {
  }
}

export function applySkin(skin: ThemeSkin): ThemeSkin {
  if (typeof document === "undefined") return skin;
  document.documentElement.dataset.skin = skin;
  const omarchy = activeOmarchy(skin);
  if (omarchy) paintOmarchyTheme(omarchy);
  else clearOmarchyTheme();
  if (omarchy) applyTheme(readThemePreference());
  else syncThemeColor(document.documentElement.dataset.theme === "dark" ? "dark" : "light", skin);
  return skin;
}

export function systemPrefersDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

export function resolveTheme(preference: ThemePreference, prefersDark = systemPrefersDark()): ResolvedTheme {
  if (preference === "system") return prefersDark ? "dark" : "light";
  return preference;
}

export function applyTheme(preference: ThemePreference, prefersDark = systemPrefersDark()): ResolvedTheme {
  const resolved = activeOmarchy(currentSkin())?.mode ?? resolveTheme(preference, prefersDark);
  if (typeof document === "undefined") return resolved;

  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.dataset.theme = resolved;
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    document.documentElement.dataset.tauri = "";
  }

  syncThemeColor(resolved, currentSkin());

  return resolved;
}

export function watchSystemTheme(onChange: (prefersDark: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = (event: MediaQueryListEvent) => onChange(event.matches);
  query.addEventListener("change", handler);
  return () => query.removeEventListener("change", handler);
}

export const THEME_EVENT = "bridge:theme";

export const THEME_STORAGE_KEYS = [THEME_STORAGE_KEY, SKIN_STORAGE_KEY];

export function followThemeAcrossWindows(): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key != null && !THEME_STORAGE_KEYS.includes(event.key)) return;
    applyTheme(readThemePreference());
    applySkin(readThemeSkin());
    window.dispatchEvent(new Event(THEME_EVENT));
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export function useThemePreference(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
  skin: ThemeSkin;
  setSkin: (next: ThemeSkin) => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readThemePreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(preference));
  const [skin, setSkinState] = useState<ThemeSkin>(() => readThemeSkin());

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the resolved theme is read back from applying it to the document
    setResolved(applyTheme(preference));
    return watchSystemTheme(prefersDark => setResolved(applyTheme(preference, prefersDark)));
  }, [preference]);

  useEffect(() => {
    applySkin(skin);
  }, [skin]);

  useEffect(() => {
    const onExternalChange = () => {
      setPreferenceState(readThemePreference());
      setSkinState(readThemeSkin());
    };
    window.addEventListener(THEME_EVENT, onExternalChange);
    return () => window.removeEventListener(THEME_EVENT, onExternalChange);
  }, []);

  useEffect(() => {
    const sync = () => {
      const next = readThemeSkin();
      setSkinState(next);
      applySkin(next);
      setResolved(applyTheme(readThemePreference()));
    };
    const unsubscribe = onOmarchyTheme(sync);
    if (currentOmarchyTheme()) sync();
    return unsubscribe;
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    writeThemePreference(next);
    setPreferenceState(next);
    setResolved(applyTheme(next));
    window.dispatchEvent(new Event(THEME_EVENT));
  }, []);

  const setSkin = useCallback((next: ThemeSkin) => {
    writeThemeSkin(next);
    setSkinState(next);
    applySkin(next);
    setResolved(applyTheme(readThemePreference()));
    window.dispatchEvent(new Event(THEME_EVENT));
  }, []);

  return { preference, resolved, setPreference, skin, setSkin };
}
