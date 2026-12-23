import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { paletteFrom } from "../../themes/active";
import type { Ground } from "../settings/WindowPreview";

export const groundOf = (half: ThemeAppearance): Ground => (half === "light" ? "paper" : "graphite");

/** The small window's own variables, in a theme's drawn colors. */
export function previewColors(theme: ThemeFile, half: ThemeAppearance): Record<string, string> | undefined {
  const colors = paletteFrom(theme, half)?.variables;
  if (!colors) return undefined;
  const parts = { sidebar: colors.sidebar, canvas: colors.background, line: colors["muted-foreground"], head: colors.foreground, field: colors.primary };
  return Object.fromEntries(Object.entries(parts).map(([part, color]) => [`--preview-${groundOf(half)}-${part}`, color]));
}
