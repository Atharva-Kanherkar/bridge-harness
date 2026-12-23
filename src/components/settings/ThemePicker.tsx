// One color theme for light, one for dark. The choice is drawn at once and
// written by src/themes/active.ts; what the core answers is what stays.

import { lazy, Suspense, useRef, useState } from "react";
import { CircleCheck, Copy, ExternalLink, FileDown, FolderOpen, Globe, Pencil, Plus, Search, Share2, Trash2 } from "lucide-react";
import { bridgeApi } from "../../api";
import { useDarkTheme } from "../../appearance";
import { errorMessage, friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import { saveExportFile } from "../../pageExport";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { allThemes, BUILT_IN_THEMES, useThemesState, type ThemeChoice } from "../../themes/active";
import { THEME_LIMITS, ThemeFault } from "../../themes/check";
import { halvesOf } from "../../themes/draft";
import { themeEditor } from "../../themes/editor";
import { themeText } from "../../themes/file";
import { packsOf, type Pack } from "../../themes/packs";
import { questionFor } from "../../themes/shareQuestion";
import { themes } from "../../themes/store";
import { halfOf } from "../../themes/tokens";
import type { Artifact } from "../../types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { MoreMenu } from "@/components/ui/more-menu";
import { RowButton } from "@/components/ui/row";
import { Select, SettingsGroup, SettingsRow } from "./kit";
import { previewColors } from "../themes/previewColors";
import { radioKeys, WindowPreview, type Ground } from "./WindowPreview";

const FindThemes = lazy(() => import("../themes/FindThemes").then(module => ({ default: module.FindThemes })));

const PublishTheme = lazy(() => import("../themes/PublishTheme").then(module => ({ default: module.PublishTheme })));

const ShareDialog = lazy(() => import("../notes/ShareDialog").then(module => ({ default: module.ShareDialog })));

const HALVES: { half: ThemeAppearance; label: string; own: string; ground: Ground }[] = [
  { half: "light", label: "In light mode", own: "Paper", ground: "paper" },
  { half: "dark", label: "In dark mode", own: "Graphite", ground: "graphite" },
];

export function ThemePicker() {
  const { library, choice } = useThemesState(themes);
  const [failure, setFailure] = useState<string | null>(null);
  const pick = (half: ThemeAppearance, id: string | null) => {
    setFailure(null);
    themes.pick(half, id).catch(error => setFailure(friendlyError(error, "Couldn't save the theme.")));
  };
  return <><SettingsGroup anchor="theme" className="mt-6" label="Theme" note="One for light mode, one for dark">
    {HALVES.map(({ half, label, own, ground }) => {
      // One card for a pack: the theme of it that is worn, or else its first.
      const cards = packsOf(allThemes(library).filter(theme => halfOf(theme, half))).map(pack => {
        const shown = pack.themes.find(theme => theme.id === choice[half]) ?? pack.themes[0];
        return { id: shown.id, name: pack.name, colors: previewColors(shown, half), themes: pack.themes };
      });
      const options = [{ id: null, name: own, colors: undefined, themes: [] }, ...cards];
      // A chosen theme that is gone shows Bridge's own look, so that is what is checked.
      const at = Math.max(0, options.findIndex(option => option.id === (choice[half] ?? null)));
      const variants = options[at].themes;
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
        {variants.length > 1 && <div className="mt-3 flex flex-wrap items-center gap-3">
          <span className="text-meta text-foreground/65">{options[at].name} comes in {variants.length} versions</span>
          <Select label={`Version of ${options[at].name}, ${label.toLowerCase()}`} value={options[at].id!} options={variants.map(({ id, name }) => ({ value: id, label: name }))} onChange={id => pick(half, id)} />
        </div>}
      </div>;
    })}
    {failure && <p role="alert" className="py-3 text-meta text-destructive">{failure}</p>}
  </SettingsGroup>
  <YourThemes saved={library?.themes ?? []} worn={choice} /></>;
}

const MODES: Record<string, string> = { light: "Light mode", dark: "Dark mode", "light dark": "Light and dark mode" };

/** The themes a person made, opened or added, and the ways to get another one. */
function YourThemes({ saved, worn }: { saved: readonly ThemeFile[]; worn: ThemeChoice }) {
  const half: ThemeAppearance = useDarkTheme() ? "dark" : "light";
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Pack | null>(null);
  const [finding, setFinding] = useState(false);
  const [publishing, setPublishing] = useState<ThemeFile | null>(null);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [sharing, setSharing] = useState<{ artifact: Artifact; question?: string } | null>(null);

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
  // The page goes up first, for the same people as before: nobody, the first time. The dialog is where that changes.
  const share = async (theme: ThemeFile) => {
    setProblem(null);
    setPreparing(theme.name);
    try {
      setSharing({ artifact: await bridgeApi.shareTheme(theme.id), question: questionFor(theme.source) });
    } catch (error) {
      setProblem(friendlyError(error, "Couldn't share the theme."));
    }
    setPreparing(null);
  };
  const remove = ({ key, isPack }: Pack) => {
    setDeleting(null);
    setProblem(null);
    (isPack ? themes.savePack(key, []) : themes.remove(key)).catch(error => setProblem(friendlyError(error, "Couldn't delete the theme.")));
  };

  return <SettingsGroup anchor="your-themes" className="mt-6" label="Your themes">
    {packsOf(saved).map(pack => {
      const { key, name, isPack, themes: [first, ...others] } = pack;
      const theme = pack.themes.find(each => Object.values(worn).includes(each.id)) ?? first;
      const { publisher, license, url } = theme.source ?? {};
      const facts = isPack && publisher ? `${others.length ? `${others.length + 1} themes` : "Theme"} by ${publisher}${license ? `, ${license} license` : ""}` : MODES[halvesOf(theme).join(" ")];
      return <SettingsRow key={`${isPack} ${key}`} label={name} description={facts}
        control={<MoreMenu label={`More for ${name}`} actions={[
          // The next update would undo a change to somebody else's theme, so that is made on a copy.
          ...(isPack ? [] : [{ label: "Edit", icon: Pencil, onSelect: () => themeEditor.change(theme, half) }]),
          { label: isPack ? `Edit a copy of ${theme.name}` : "Duplicate", icon: Copy, onSelect: () => themeEditor.duplicate(theme, half, [...BUILT_IN_THEMES, ...saved].map(each => each.name)) },
          { label: isPack ? `Share ${theme.name}` : "Share", icon: Share2, disabled: preparing !== null, onSelect: () => void share(theme) },
          { label: isPack ? `Publish ${theme.name} to a list` : "Publish to a list", icon: Globe, onSelect: () => setPublishing(theme) },
          { label: isPack ? `Export ${theme.name} as a file` : "Export as a file", icon: FileDown, onSelect: () => save(theme) },
          ...(url ? [{ label: "Open its page", icon: ExternalLink, onSelect: () => void openExternalUrl(url) }] : []),
          { label: "Delete", icon: Trash2, destructive: true, onSelect: () => setDeleting(pack) },
        ]} />} />;
    })}
    <div className="py-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => setFinding(true)}><Search aria-hidden="true" />Find themes</Button>
        <Button variant="outline" onClick={create}><Plus aria-hidden="true" />New theme</Button>
        <Button variant="ghost" aria-describedby={problem ? "theme-file-problem" : undefined} onClick={() => file.current?.click()}><FolderOpen aria-hidden="true" />Open a theme file</Button>
        <input ref={file} type="file" accept=".json,application/json" className="hidden" aria-label="Choose a theme file" onChange={event => {
          const chosen = event.target.files?.[0];
          // The same file again is a change too.
          event.target.value = "";
          if (chosen) void open(chosen);
        }} />
      </div>
      {preparing && <p role="status" className="mt-2 text-meta text-foreground/65">Getting the page for {preparing} ready</p>}
      {problem && <p id="theme-file-problem" role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
    </div>
    {finding && <Suspense fallback={null}><FindThemes onClose={() => setFinding(false)} /></Suspense>}
    {publishing && <Suspense fallback={null}><PublishTheme theme={publishing} onClose={() => setPublishing(null)} /></Suspense>}
    {sharing && <Suspense fallback={null}><ShareDialog artifact={sharing.artifact} publicQuestion={sharing.question} onClose={() => setSharing(null)} onChanged={artifact => setSharing(now => now && { ...now, artifact })} /></Suspense>}
    <Dialog open={!!deleting} onOpenChange={next => { if (!next) setDeleting(null); }}>
      <DialogPopup role="alertdialog" className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Delete {deleting?.name}?</DialogTitle>
          <DialogDescription>{deleting?.themes.some(({ id }) => Object.values(worn).includes(id)) ? "You are using this theme. Bridge goes back to its own colors." : deleting?.isPack ? "You can add it again from Find themes." : "Export it first if you may want it back."}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="destructive" onClick={() => { if (deleting) remove(deleting); }}>Delete</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </SettingsGroup>;
}
