// Puts one of the person's themes on a list, and shows which are on one.
import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ThemeFile, ThemeListing } from "../../protocol/generated/protocol";
import { listingFor, listsOf, PUBLIC_LIST, stateText, type ThemeList } from "../../themes/lists";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { ListRow } from "@/components/ui/list-row";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Select } from "../settings/kit";
import { ThemeCredit, ThemeSample } from "./ThemeSample";

export function PublishTheme({ theme, onClose }: { theme: ThemeFile; onClose: () => void }) {
  const [lists, setLists] = useState<ThemeList[]>(() => listsOf([]));
  const [listings, setListings] = useState<ThemeListing[] | null>(null);
  const [listId, setListId] = useState(PUBLIC_LIST);
  const [mine, setMine] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  // Lists that have this very version, sent from here. Nothing is left to publish on them.
  const [sentTo, setSentTo] = useState<string[]>([]);

  const load = useCallback(() => bridgeApi.accountStatus().then(async ({ state }) => {
    if (state !== "signed_in") return setProblem("Publishing needs a Bridge account. Sign in under Settings, Account, then try again.");
    const [{ owners }, { listings: own }] = await Promise.all([bridgeApi.listCloudOwners(), bridgeApi.listMyListedThemes()]);
    setLists(listsOf(owners));
    setListings(own);
  }).catch((error: unknown) => setProblem(friendlyError(error, "Couldn't reach Bridge Cloud."))), []);
  useEffect(() => { void load(); }, [load]);

  const list = lists.find(each => each.id === listId) ?? lists[0];
  const known = listingFor(listings ?? [], list.id, theme.name);
  const { source } = theme;
  const noLicense = !!source && !source.license;
  const act = async (label: string, work: () => Promise<string>, fallback: string) => {
    setBusy(label);
    setProblem("");
    setNote("");
    try {
      setNote(await work());
      setListings((await bridgeApi.listMyListedThemes()).listings);
    } catch (error) {
      setProblem(friendlyError(error, fallback));
    }
    setBusy(null);
  };
  const publish = () => act("publish", async () => {
    const { state, waiting } = await bridgeApi.publishTheme({ themeId: theme.id, listId: list.id || null, mine, listingId: known?.listingId ?? null });
    setSentTo(before => [...before, list.id]);
    return waiting || state === "waiting" ? `An admin of ${list.name} has to approve it first.` : `${theme.name} is on the list now.`;
  }, "Couldn't publish this theme.");
  const withdraw = ({ listingId, listId: from, name }: ThemeListing) => act(listingId, async () => {
    await bridgeApi.actOnListedTheme({ listingId, action: "withdraw" });
    setSentTo(before => before.filter(id => id !== (from ?? PUBLIC_LIST)));
    return `${name} is off the list. People who added it keep their copy.`;
  }, "Couldn't take it off the list.");
  const shown = listings?.filter(each => each.state !== "withdrawn") ?? [];

  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>Publish {theme.name}</DialogTitle>
        <DialogDescription>{list.id === PUBLIC_LIST ? "Anyone can find it and add a copy, without an account. Your name is not shown." : list.admin ? `Members of ${list.name} can find it and add a copy.` : `Members of ${list.name} can find it after an admin approves it.`}</DialogDescription>
      </DialogHeader>
      <DialogPanel><div className="flex flex-col gap-4">
        <ThemeSample theme={theme} />
        <ThemeCredit theme={theme} />
        {noLicense && <p className="text-meta text-foreground/65">Bridge does not know under which license this theme was made, so it cannot go on a list. You can still share it with a link.</p>}
        {!listings && !problem
          ? <SkeletonRows label="Opening your lists" rows={1} framed={false} />
          : listings && <>
            <Select label="List" width="w-full" value={list.id} options={lists.map(({ id, name }) => ({ value: id, label: name }))} onChange={next => { setListId(next); setNote(""); setProblem(""); }} />
            {!source && <label className="flex items-center gap-2 text-ui text-foreground"><Checkbox checked={mine} onCheckedChange={setMine} />I made this theme, and others may use it</label>}
          </>}
        {problem && <div role="alert" className="flex flex-wrap items-center gap-3 text-meta text-destructive"><p>{problem}</p>{!listings && <Button variant="outline" size="compact" onClick={() => { setProblem(""); void load(); }}>Try again</Button>}</div>}
        <p role="status" className={note ? "text-meta text-foreground/65" : "sr-only"}>{note}</p>
        {shown.length > 0 && <section aria-label="Your themes on lists">
          <h3 className="text-meta text-foreground/65">Your themes on lists</h3>
          <ul className="max-h-48 overflow-y-auto">{shown.map(each => <li key={each.listingId}><ListRow title={each.name} description={`${lists.find(({ id }) => id === (each.listId ?? PUBLIC_LIST))?.name ?? "A list you left"}. ${stateText(each)}`}
            end={each.state !== "removed" && <Button variant="outline" size="compact" aria-label={`Take ${each.name} off the list`} loading={busy === each.listingId} disabled={busy !== null} onClick={() => void withdraw(each)}>Take off</Button>} /></li>)}</ul>
        </section>}
      </div></DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Close</Button>
        <Button loading={busy === "publish"} disabled={busy !== null || !listings || sentTo.includes(list.id) || noLicense || (!source && !mine)} onClick={() => void publish()}>{known && !sentTo.includes(list.id) ? "Publish the new version" : "Publish"}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
