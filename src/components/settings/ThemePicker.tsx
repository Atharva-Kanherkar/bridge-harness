// One color theme for light, one for dark. The choice is drawn at once and
// written by src/themes/active.ts; what the core answers is what stays.

import { useState } from "react";
import { CircleCheck } from "lucide-react";
import { friendlyError } from "../../errors";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { allThemes, paletteFrom, useThemesState } from "../../themes/active";
import { themes } from "../../themes/store";
import { halfOf } from "../../themes/tokens";
import { RowButton } from "@/components/ui/row";
import { SettingsGroup } from "./kit";
import { radioKeys, WindowPreview, type Ground } from "./WindowPreview";

const HALVES: { half: ThemeAppearance; label: string; own: string; ground: Ground }[] = [
  { half: "light", label: "In light mode", own: "Paper", ground: "paper" },
  { half: "dark", label: "In dark mode", own: "Graphite", ground: "graphite" },
];

/** The preview's own variables, in a theme's drawn colors. */
function previewColors(theme: ThemeFile, half: ThemeAppearance, ground: Ground): Record<string, string> | undefined {
  const colors = paletteFrom(theme, half)?.variables;
  if (!colors) return undefined;
  const parts = { sidebar: colors.sidebar, canvas: colors.background, line: colors["muted-foreground"], head: colors.foreground, field: colors.primary };
  return Object.fromEntries(Object.entries(parts).map(([part, color]) => [`--preview-${ground}-${part}`, color]));
}

export function ThemePicker() {
  const { library, choice } = useThemesState(themes);
  const [failure, setFailure] = useState<string | null>(null);
  const pick = (half: ThemeAppearance, id: string | null) => {
    setFailure(null);
    themes.pick(half, id).catch(error => setFailure(friendlyError(error, "Couldn't save the theme.")));
  };
  return <SettingsGroup anchor="theme" className="mt-6" label="Theme" note="One for light mode, one for dark">
    {HALVES.map(({ half, label, own, ground }) => {
      const options = [{ id: null, name: own, colors: undefined }, ...allThemes(library).filter(theme => halfOf(theme, half)).map(theme => ({ id: theme.id, name: theme.name, colors: previewColors(theme, half, ground) }))];
      // A chosen theme that is gone shows Bridge's own look, so that is what is checked.
      const at = Math.max(0, options.findIndex(option => option.id === (choice[half] ?? null)));
      return <div key={half} className="py-4">
        <h4 id={`theme-${half}`} className="text-ui text-foreground">{label}</h4>
        <div role="radiogroup" aria-labelledby={`theme-${half}`} className="mt-3 grid grid-cols-2 gap-3 @min-[580px]/settings:grid-cols-5">
          {options.map((option, index) => <RowButton key={option.id ?? ""} size="bare" tone="tile" shape="app" role="radio" aria-checked={index === at} tabIndex={index === at ? 0 : -1}
            onKeyDown={event => radioKeys(event, index, options.length, next => pick(half, options[next].id))}
            onClick={() => pick(half, option.id)}>
            <span className="flex w-full min-w-0 flex-col items-center gap-3 px-2 py-3">
              <WindowPreview sidebar={ground} canvas={ground} small colors={option.colors} />
              <span className="flex max-w-full items-center gap-1.5 text-meta text-foreground">{index === at && <CircleCheck size={13} strokeWidth={1.6} aria-hidden="true" className="shrink-0" />}<span className="truncate">{option.name}</span></span>
            </span>
          </RowButton>)}
        </div>
      </div>;
    })}
    {failure && <p role="alert" className="py-3 text-meta text-destructive">{failure}</p>}
  </SettingsGroup>;
}
