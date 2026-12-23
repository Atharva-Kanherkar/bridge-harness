// The themes a person made, opened or added.
import { lazy, Suspense, useRef, useState } from "react";
import { Copy, ExternalLink, FileDown, FolderOpen, Pencil, Plus, Share2, Trash2 } from "lucide-react";
import { errorMessage, friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import { saveExportFile } from "../../pageExport";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { stayInMode } from "../../theme";
import { allThemes, useThemesState } from "../../themes/active";
import { THEME_LIMITS, ThemeFault } from "../../themes/check";
import { themeEditor } from "../../themes/editor";
import { goingOut, themeText } from "../../themes/file";
import { keepPicture, PICTURE_TYPES, PictureRefused, theirPicture } from "../../themes/ownPicture";
import { themes } from "../../themes/store";
import { openAnyThemeFile } from "../../themes/vscode";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { MoreMenu } from "@/components/ui/more-menu";
import { cn } from "@/lib/utils";
import { ThemeTile, TILES } from "./ThemeTile";

const ShareTheme = lazy(() => import("./ShareTheme").then(module => ({ default: module.ShareTheme })));

/** Puts a theme that is here on for `half`. Answers what is in the way. */
export async function wear(half: ThemeAppearance, id: string | null): Promise<string | null> {
  const undo = stayInMode(half);
  try {
    await themes.pick(half, id);
    return null;
  } catch (error) {
    undo();
    return friendlyError(error, "Couldn't save the theme.");
  }
}

/** What a delete takes away: one theme, or a whole extension. */
interface Deleting { name: string; ids: string[]; collection?: string }

export function YourThemes({ half }: { half: ThemeAppearance }) {
  const { library, choice } = useThemesState(themes);
  const saved = library?.themes ?? [];
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [sharing, setSharing] = useState<ThemeFile | null>(null);
  const worn = Object.values(choice);

  const create = () => {
    setProblem("");
    themeEditor.create(allThemes(library).find(({ id }) => id === choice[half]) ?? null, half);
  };
  /** T3 Code keeps the picture of a theme as a file beside it, so the two are chosen together. */
  const open = async (files: readonly File[]) => {
    setProblem("");
    const chosen = files.find(({ name, type }) => type === "application/json" || /\.json$/i.test(name));
    const picture = files.find(({ type }) => type.startsWith("image/"));
    try {
      if (!chosen) throw new ThemeFault("file", picture ? "choose the theme's .json file as well. For a picture alone, use Use a picture" : "a theme file ends in .json");
      // Before it is read: a file can be far larger than a theme ever is.
      if (chosen.size > THEME_LIMITS.maxFileBytes) throw new ThemeFault("file", "a theme file is 256 KB or smaller");
      const text = await chosen.text();
      // A file that is no theme keeps no picture.
      openAnyThemeFile(text);
      themeEditor.openFile(text, half, picture && theirPicture((await keepPicture(picture)).id));
    } catch (error) {
      // A fault names the field. The short form of an error would leave that out.
      setProblem(error instanceof ThemeFault || error instanceof PictureRefused ? errorMessage(error) : friendlyError(error, "Couldn't open that file."));
    }
  };
  const save = (theme: ThemeFile) => {
    setProblem("");
    setNote("");
    const keepsCss = !!library?.cssKeptHere?.includes(theme.id);
    saveExportFile(theme.id, "json", themeText(goingOut(theme, keepsCss))).then(({ saved: written }) => {
      if (written && keepsCss) setNote(`The file of ${theme.name} is without its CSS, which stays on this Mac. Share is where you let it go out.`);
    }).catch(error => setProblem(friendlyError(error, "Couldn't save the file.")));
  };
  const remove = ({ ids, collection }: Deleting) => {
    setDeleting(null);
    setProblem("");
    (collection ? themes.savePack(collection, []) : themes.remove(ids[0])).catch(error => setProblem(friendlyError(error, "Couldn't delete the theme.")));
  };

  const tile = (theme: ThemeFile) => {
    const { id, name, collection, source } = theme;
    const pack = collection ? saved.filter(each => each.collection?.id === collection.id) : [theme];
    return <ThemeTile key={id} card={`saved ${id}`} theme={theme} name={name} by={source?.publisher} half={half} worn={choice[half] === id} onKeep={shown => wear(shown, id)} onProblem={setProblem}
      menu={<MoreMenu size="icon-compact" label={`More for ${name}`} actions={[
        { label: "Share", icon: Share2, onSelect: () => setSharing(theme) },
        // The next update would undo a change to somebody else's theme, so that is made on a copy.
        !collection && { label: "Edit", icon: Pencil, onSelect: () => themeEditor.change(theme, half) },
        { label: collection ? "Edit a copy" : "Duplicate", icon: Copy, onSelect: () => themeEditor.duplicate(theme, half, allThemes(library).map(each => each.name)) },
        { label: "Export as a file", icon: FileDown, onSelect: () => save(theme) },
        Boolean(source?.url) && { label: "Open its page", icon: ExternalLink, onSelect: () => void openExternalUrl(source!.url!) },
        { label: pack.length > 1 ? `Delete all ${pack.length} of ${collection!.label}` : "Delete", icon: Trash2, destructive: true, onSelect: () => setDeleting({ name: collection?.label ?? name, ids: pack.map(each => each.id), collection: collection?.id }) },
      ]} />} />;
  };

  return <section data-settings-row="your-themes" aria-label="Your themes">
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" onClick={create}><Plus aria-hidden="true" />New theme</Button>
      <Button variant="ghost" aria-describedby={problem ? "theme-file-problem" : undefined} onClick={() => file.current?.click()}><FolderOpen aria-hidden="true" />Open a theme file</Button>
      <input ref={file} type="file" multiple accept={`.json,application/json,${PICTURE_TYPES}`} className="hidden" aria-label="Choose a theme file" onChange={event => {
        const chosen = [...event.target.files ?? []];
        // The same file again is a change too.
        event.target.value = "";
        if (chosen.length) void open(chosen);
      }} />
    </div>
    {problem && <p id="theme-file-problem" role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
    <p role="status" className="mt-2 text-meta text-foreground/65 empty:hidden">{note}</p>
    {saved.length
      ? <ul aria-label="Your themes" className={cn("mt-4", TILES)}>{saved.map(tile)}</ul>
      : library && <p className="py-6 text-ui text-foreground/65">Nothing here yet. Describe a look above, start from a picture, or keep one you try on.</p>}
    {sharing && <Suspense fallback={null}><ShareTheme theme={sharing} onClose={() => setSharing(null)} /></Suspense>}
    <Dialog open={!!deleting} onOpenChange={next => { if (!next) setDeleting(null); }}>
      <DialogPopup role="alertdialog" className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Delete {deleting?.name}?</DialogTitle>
          <DialogDescription>{deleting?.ids.some(id => worn.includes(id)) ? "You are using this theme. Bridge goes back to its own colors." : deleting?.collection ? "You can add it again from the VS Code tab." : "Export it first if you may want it back."}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="destructive" onClick={() => { if (deleting) remove(deleting); }}>Delete</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </section>;
}
