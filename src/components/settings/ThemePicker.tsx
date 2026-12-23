// One color theme for light, one for dark. The choice is drawn at once and
// written by src/themes/active.ts; what the core answers is what stays.

import { useRef, useState } from "react";
import { CircleCheck, Copy, FileDown, FolderOpen, Pencil, Plus, Trash2 } from "lucide-react";
import { useDarkTheme } from "../../appearance";
import { errorMessage, friendlyError } from "../../errors";
import { saveExportFile } from "../../pageExport";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { allThemes, BUILT_IN_THEMES, paletteFrom, useThemesState, type ThemeChoice } from "../../themes/active";
import { THEME_LIMITS, ThemeFault } from "../../themes/check";
import { halvesOf } from "../../themes/draft";
import { themeEditor } from "../../themes/editor";
import { themeText } from "../../themes/file";
import { themes } from "../../themes/store";
import { halfOf } from "../../themes/tokens";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { MoreMenu } from "@/components/ui/more-menu";
import { RowButton } from "@/components/ui/row";
import { SettingsGroup, SettingsRow } from "./kit";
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
  return <><SettingsGroup anchor="theme" className="mt-6" label="Theme" note="One for light mode, one for dark">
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
  </SettingsGroup>
  <YourThemes saved={library?.themes ?? []} worn={choice} /></>;
}

const MODES: Record<string, string> = { light: "Light mode", dark: "Dark mode", "light dark": "Light and dark mode" };

/** The themes a person made or opened, and the two ways to get another one. */
function YourThemes({ saved, worn }: { saved: readonly ThemeFile[]; worn: ThemeChoice }) {
  const half: ThemeAppearance = useDarkTheme() ? "dark" : "light";
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ThemeFile | null>(null);

  const create = () => {
    setProblem(null);
    themeEditor.create([...BUILT_IN_THEMES, ...saved].find(({ id }) => id === worn[half]) ?? null, half);
  };
  const open = async (chosen: File) => {
    setProblem(null);
    try {
      // Before it is read: a file can be far larger than a theme ever is.
      if (chosen.size > THEME_LIMITS.maxFileBytes) throw new ThemeFault("file", "a theme file is 256 KB or smaller");
      themeEditor.openFile(await chosen.text(), half);
    } catch (error) {
      // A fault names the field. The short form of an error would leave that out.
      setProblem(error instanceof ThemeFault ? errorMessage(error) : friendlyError(error, "Couldn't open that file."));
    }
  };
  const save = (theme: ThemeFile) => {
    setProblem(null);
    saveExportFile(theme.id, "json", themeText(theme)).catch(error => setProblem(friendlyError(error, "Couldn't save the file.")));
  };
  const remove = (theme: ThemeFile) => {
    setDeleting(null);
    setProblem(null);
    themes.remove(theme.id).catch(error => setProblem(friendlyError(error, "Couldn't delete the theme.")));
  };

  return <SettingsGroup anchor="your-themes" className="mt-6" label="Your themes">
    {saved.map(theme => <SettingsRow key={theme.id} label={theme.name} description={MODES[halvesOf(theme).join(" ")]}
      control={<MoreMenu label={`More for ${theme.name}`} actions={[
        { label: "Edit", icon: Pencil, onSelect: () => themeEditor.change(theme, half) },
        { label: "Duplicate", icon: Copy, onSelect: () => themeEditor.duplicate(theme, half, [...BUILT_IN_THEMES, ...saved].map(({ name }) => name)) },
        { label: "Export as a file", icon: FileDown, onSelect: () => save(theme) },
        { label: "Delete", icon: Trash2, destructive: true, onSelect: () => setDeleting(theme) },
      ]} />} />)}
    <div className="py-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={create}><Plus aria-hidden="true" />New theme</Button>
        <Button variant="ghost" aria-describedby={problem ? "theme-file-problem" : undefined} onClick={() => file.current?.click()}><FolderOpen aria-hidden="true" />Open a theme file</Button>
        <input ref={file} type="file" accept=".json,application/json" className="hidden" aria-label="Choose a theme file" onChange={event => {
          const chosen = event.target.files?.[0];
          // The same file again is a change too.
          event.target.value = "";
          if (chosen) void open(chosen);
        }} />
      </div>
      {problem && <p id="theme-file-problem" role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
    </div>
    <Dialog open={!!deleting} onOpenChange={next => { if (!next) setDeleting(null); }}>
      <DialogPopup role="alertdialog" className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Delete {deleting?.name}?</DialogTitle>
          <DialogDescription>{deleting && Object.values(worn).includes(deleting.id) ? "You are using this theme. Bridge goes back to its own colors." : "Export it first if you may want it back."}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="destructive" onClick={() => { if (deleting) remove(deleting); }}>Delete</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </SettingsGroup>;
}
