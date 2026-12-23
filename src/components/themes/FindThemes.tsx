// Where themes are found, in a dialog over Settings: free VS Code themes from
// Open VSX, and the lists of Bridge Cloud.
import { useEffect, useState } from "react";
import { ExternalLink, Search } from "lucide-react";
import { useDarkTheme } from "../../appearance";
import { bridgeApi } from "../../api";
import { openExternalUrl } from "../../externalLinks";
import type { OpenVsxExtension, OpenVsxSort } from "../../protocol/generated/protocol";
import { useThemesState } from "../../themes/active";
import { createThemeFinder, useFinder } from "../../themes/finder";
import { listsOf, PUBLIC_LIST, type ThemeList } from "../../themes/lists";
import { themes } from "../../themes/store";
import { collectionOf } from "../../themes/vscode";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { ListRow } from "@/components/ui/list-row";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Select } from "../settings/kit";
import { ListedThemes } from "./ListedThemes";

const SORTS: { value: OpenVsxSort; label: string }[] = [
  { value: "downloads", label: "Most downloaded" },
  { value: "rating", label: "Best rated" },
  { value: "newest", label: "Newest" },
  { value: "relevance", label: "Best match" },
];

const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const VS_CODE = "vscode";

export function FindThemes({ onClose }: { onClose: () => void }) {
  const [from, setFrom] = useState(VS_CODE);
  const [lists, setLists] = useState<ThemeList[]>(() => listsOf([]));
  useEffect(() => {
    let open = true;
    // Signed out, or offline: the public list is there all the same.
    bridgeApi.listCloudOwners().then(({ owners }) => { if (open) setLists(listsOf(owners)); }, () => {});
    return () => { open = false; };
  }, []);
  const list = lists.find(({ id }) => id === from);
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>Find themes</DialogTitle>
        <DialogDescription>{!list ? "Free themes made for VS Code, from open-vsx.org. Bridge takes only their colors." : list.id === PUBLIC_LIST ? "Themes people made in Bridge and published for everyone." : `Themes for the members of ${list.name}.`}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="mb-3"><Select label="Where to look" width="w-full" value={from} options={[{ value: VS_CODE, label: "VS Code themes" }, ...lists.map(({ id, name }) => ({ value: id, label: name }))]} onChange={setFrom} /></div>
        {list ? <ListedThemes key={list.id} list={list} /> : <VsCodeThemes />}
      </DialogPanel>
    </DialogPopup>
  </Dialog>;
}

function VsCodeThemes() {
  const [finder] = useState(() => createThemeFinder(bridgeApi, themes));
  const { query, sort, found, searching, adding, searchError, addError } = useFinder(finder);
  const { library } = useThemesState(themes);
  const half = useDarkTheme() ? "dark" : "light";
  useEffect(() => {
    finder.open();
    return finder.close;
  }, [finder]);

  const saved = new Set(library?.themes.map(theme => theme.collection?.id));
  const row = (extension: OpenVsxExtension) => {
    const { id, name, publisher, downloads, license, description, url } = extension;
    const has = saved.has(collectionOf(id));
    return <li key={id}><ListRow rule="always" title={name}
      description={<><span className="block">{publisher}, {count.format(downloads)} downloads, {license} license</span>{description && <span className="mt-0.5 line-clamp-2">{description}</span>}</>}
      end={<>
        <Button variant="ghost" size="icon-compact" aria-label={`${name} on Open VSX`} tooltip="Open its page" onClick={() => void openExternalUrl(url)}><ExternalLink /></Button>
        {adding === id
          ? <Button variant="outline" size="compact" aria-label={`Stop adding ${name}`} onClick={finder.cancel}>Cancel</Button>
          : <Button variant="outline" size="compact" aria-label={`${has ? "Update" : "Add"} ${name}`} disabled={adding !== null} onClick={() => void finder.add(extension, half)}>{has ? "Update" : "Add"}</Button>}
      </>} /></li>;
  };

  return <>
    <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); finder.searchNow(); }}>
      <span className="min-w-48 flex-1"><InputGroup>
        <InputGroupAddon><Search className="size-3.5" aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput autoFocus value={query} onChange={event => finder.setQuery(event.target.value)} placeholder="Dracula, Nord, Tokyo Night" aria-label="Search themes" autoCorrect="off" spellCheck={false} />
      </InputGroup></span>
      <Select label="Sort by" width="w-44" value={sort} options={SORTS} onChange={next => finder.setSort(next as OpenVsxSort)} />
    </form>
    <p role="status" className="sr-only">{adding ? "Adding the theme" : searching ? "Searching" : found ? `${found.length} found` : ""}</p>
    {addError && <p role="alert" className="mt-3 text-meta text-destructive">{addError}</p>}
    <div className="mt-3 h-96 overflow-y-auto" aria-busy={searching}>
      {searchError
        ? <div role="alert" className="py-6 text-ui text-foreground/65"><p>{searchError}</p><Button className="mt-3" variant="outline" size="compact" onClick={finder.searchNow}>Try again</Button></div>
        : !found || searching
          ? <SkeletonRows label="Searching for themes" rows={5} trailing framed={false} />
          : found.length
            ? <ul aria-label="Themes found">{found.map(row)}</ul>
            : <p className="py-6 text-ui text-foreground/65">Nothing found that Bridge can add. It adds color themes whose license allows copies.</p>}
    </div>
  </>;
}
