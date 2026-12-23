// Where the theme editor shows. Its own component, so that a color being
// dragged draws the editor again and not the app around it.
import { lazy, Suspense } from "react";
import { useAppearance } from "../../appearance";
import { useThemeEditor } from "../../themes/editor";

const ThemeEditor = lazy(() => import("./ThemeEditor").then(module => ({ default: module.ThemeEditor })));

export function ThemeEditorHost() {
  const open = useThemeEditor() !== null;
  // Omarchy's skin paints its own colors, so there would be nothing to see.
  const omarchy = useAppearance().includes(" omarchy ");
  return open && !omarchy ? <Suspense fallback={null}><ThemeEditor /></Suspense> : null;
}
