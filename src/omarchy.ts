import { useSyncExternalStore } from "react";
import { isHexColor, OMARCHY_TOKEN_NAMES, omarchyTokens, type OmarchyMode } from "./lib/omarchyTheme";

export type OmarchyThemePayload = {
  available: boolean;
  themeName: string | null;
  mode: OmarchyMode;
  colors: Record<string, string>;
  font: string | null;
};

export const OMARCHY_THEME_EVENT = "bridge-omarchy-theme";
export const OMARCHY_THEME_REQUEST_EVENT = "bridge-omarchy-theme-request";

export const SKIN_FONT_PROPERTY = "--skin-font";

const CHANGE_EVENT = "bridge:omarchy-theme";

let current: OmarchyThemePayload | null = null;

export function parseOmarchyPayload(raw: unknown): OmarchyThemePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.available !== true || !value.colors || typeof value.colors !== "object") return null;
  const colors: Record<string, string> = {};
  for (const [key, color] of Object.entries(value.colors as Record<string, unknown>)) {
    if (isHexColor(color)) colors[key] = color;
  }
  return {
    available: true,
    themeName: typeof value.themeName === "string" ? value.themeName : null,
    mode: value.mode === "light" ? "light" : "dark",
    colors,
    font: typeof value.font === "string" && value.font.trim() ? value.font.trim() : null,
  };
}

export function currentOmarchyTheme(): OmarchyThemePayload | null {
  return current;
}

export function receiveOmarchyTheme(raw: unknown): void {
  const payload = parseOmarchyPayload(raw);
  if (!payload) return;
  current = payload;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function resetOmarchyTheme(): void {
  current = null;
}

export function onOmarchyTheme(handler: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}

export function skinFontStack(family: string | null): string {
  const quoted = family ? `"${family.replace(/["\\]/g, "")}", ` : "";
  return `${quoted}ui-monospace, monospace`;
}

export function paintOmarchyTheme(payload: OmarchyThemePayload, root: HTMLElement = document.documentElement): boolean {
  const tokens = omarchyTokens(payload);
  if (!Object.keys(tokens).length) return false;
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  root.style.setProperty(SKIN_FONT_PROPERTY, skinFontStack(payload.font));
  return true;
}

export function clearOmarchyTheme(root: HTMLElement = document.documentElement): void {
  for (const name of OMARCHY_TOKEN_NAMES) root.style.removeProperty(name);
  root.style.removeProperty(SKIN_FONT_PROPERTY);
}

export function startOmarchyThemeSync(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void import("@tauri-apps/api/event").then(async ({ emit, listen }) => {
    await listen(OMARCHY_THEME_EVENT, event => receiveOmarchyTheme(event.payload));
    await emit(OMARCHY_THEME_REQUEST_EVENT);
  }).catch(() => {
  });
}

export function useOmarchyTheme(): OmarchyThemePayload | null {
  return useSyncExternalStore(onOmarchyTheme, currentOmarchyTheme, currentOmarchyTheme);
}
