// What the document looks like right now, for everything that draws color
// outside CSS: the terminal's canvas, Mermaid's SVG, and the sandboxed frames
// that cannot inherit Bridge's tokens. Two themes can both be dark, so `dark`
// alone is not enough. This is the one thing they listen to.
import { useSyncExternalStore } from "react";

/** The attribute that names the painted theme. Set by src/themes/active.ts and index.html. */
export const PALETTE_ATTRIBUTE = "data-palette";

/** There while a theme's color is dragged: the colors on the page are ahead of the palette's name. Set by src/themes/active.ts. */
export const UNNAMED_ATTRIBUTE = "data-unnamed";

const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

/** A key that changes whenever the colors on `<html>` do. Starts with `dark` or `light`. */
export function currentAppearance(): string {
  if (typeof document === "undefined") return "light";
  const { classList, dataset } = document.documentElement;
  // Omarchy's skin wins over a theme, whose rules never apply under it.
  const palette = dataset.skin === "omarchy" ? "" : dataset.palette;
  return [classList.contains("dark") ? "dark" : "light", dataset.skin ?? "", palette ?? ""].join(" ");
}

/** The same key, to keep a drawing under: null while the colors on the page have no name of their own yet. */
export function namedAppearance(): string | null {
  return document.documentElement.hasAttribute(UNNAMED_ATTRIBUTE) ? null : currentAppearance();
}

/** Calls back after the colors changed, once the new ones can be read. */
export function onAppearance(listener: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  if (!observer) {
    observer = new MutationObserver(() => [...listeners].forEach(each => each()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-skin", PALETTE_ATTRIBUTE] });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    observer?.disconnect();
    observer = undefined;
  };
}

/** The key above, drawing again when it changes. */
export function useAppearance(): string {
  return useSyncExternalStore(onAppearance, currentAppearance, () => "light");
}

/**
 * The `dark` class on `<html>` is the single source of truth for the mode.
 * Mermaid bakes theme colors into its SVG, while the sandboxed iframe cannot
 * inherit our tokens. Both follow the document's active theme explicitly.
 */
export function useDarkTheme(): boolean {
  return useSyncExternalStore(onAppearance, () => currentAppearance().startsWith("dark"), () => false);
}
