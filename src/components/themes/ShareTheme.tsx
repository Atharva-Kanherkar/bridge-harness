// One place to share a theme: by a link, with a team, or with everyone in
// Bridge. What is not possible says so, and why, before anything is pressed.
import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { Copy } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { refreshLinkCard } from "../../linkCard";
import type { ThemeFile, ThemeLibrary, ThemeListing } from "../../protocol/generated/protocol";
import { useThemesState } from "../../themes/active";
import { goingOut } from "../../themes/file";
import { listingFor, listsOf, PUBLIC_LIST, stateText, type ThemeList } from "../../themes/lists";
import { isOwnPicture } from "../../themes/pictures";
import { questionFor } from "../../themes/shareQuestion";
import { themes } from "../../themes/store";
import type { Artifact } from "../../types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { ListRow } from "@/components/ui/list-row";
import { RowButton } from "@/components/ui/row";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Select, SettingsNavContext } from "../settings/kit";
import { radioKeys } from "../settings/WindowPreview";
import { ThemeLook } from "./ThemeLook";
import { ThemeCredit, ThemeCss } from "./ThemeSample";

const ShareDialog = lazy(() => import("../notes/ShareDialog").then(module => ({ default: module.ShareDialog })));

type Way = "link" | "team" | "everyone";
const WAYS: { way: Way; label: string }[] = [
  { way: "link", label: "Anyone with the link" },
  { way: "team", label: "Your team" },
  { way: "everyone", label: "Everyone in Bridge" },
];

const ASK_ADMIN = "Your organization has this off. Ask an admin to turn it on.";
const NO_LICENSE = "Bridge does not know under which license this theme was made. You can still share a link.";

interface Loaded {
  /** The theme's own page. Nobody new can open it until its link is on. */
  artifact: Artifact;
  /** Whether the page shows the theme as it would go out now. */
  current: boolean;
  teams: ThemeList[];
  listings: ThemeListing[];
}

/** The longest a new link waits for its preview image. */
const PREVIEW_MS = 8_000;

/** Why a way is not open to this theme, or null when it is. */
export function whyNot(way: Way, theme: ThemeFile, { artifact: { sharingPolicy, takedown }, teams }: Pick<Loaded, "artifact" | "teams">): string | null {
  const link = !sharingPolicy || (sharingPolicy.artifacts === "on" && sharingPolicy.audiences.includes("public_link"));
  if (way === "link") return takedown ? "An admin took this theme's page down." : link ? null : ASK_ADMIN;
  if (way === "team" && sharingPolicy?.artifacts === "off") return ASK_ADMIN;
  if (way === "team" && !teams.length) return "You are not in a team yet.";
  if (way === "everyone" && !link) return ASK_ADMIN;
  if (way === "everyone" && (isOwnPicture(theme.picture) || theme.css)) return "A picture or CSS of your own can go out by link or to your team, not to everyone for now.";
  return theme.source && !theme.source.license ? NO_LICENSE : null;
}

/** Whether its CSS was saved when Bridge kept CSS on this Mac. */
const keepsCss = (library: ThemeLibrary | null, { id }: ThemeFile) => !!library?.cssKeptHere?.includes(id);

export function ShareTheme({ theme, onClose }: { theme: ThemeFile; onClose: () => void }) {
  const kept = keepsCss(useThemesState(themes).library, theme);
  const [withCss, setWithCss] = useState(false);
  const includeCss = kept && withCss;
  const out = goingOut(theme, kept && !withCss);
  const openPage = useContext(SettingsNavContext);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [way, setWay] = useState<Way>("link");
  const [teamId, setTeamId] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [named, setNamed] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  // Lists that have this very version, sent from here. Nothing is left to publish on them.
  const [sentTo, setSentTo] = useState<string[]>([]);
  const [more, setMore] = useState(false);

  const [attempt, setAttempt] = useState(0);
  const load = () => { setProblem(""); setAttempt(count => count + 1); };
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if ((await bridgeApi.accountStatus()).state !== "signed_in") {
          if (active) setSignedOut(true);
          return;
        }
        const [{ artifact, current }, { owners }, { listings }] = await Promise.all([bridgeApi.shareTheme({ themeId: theme.id }), bridgeApi.listCloudOwners(), bridgeApi.listMyListedThemes()]);
        if (!active) return;
        const found = { artifact, current, teams: listsOf(owners).filter(({ id }) => id !== PUBLIC_LIST), listings };
        setLoaded(found);
        // A link from before previews showed the theme gets one now.
        void refreshLinkCard(artifact);
        // Starts on the first way that is open.
        setWay(WAYS.find(each => !whyNot(each.way, goingOut(theme, keepsCss(themes.state().library, theme)), found))?.way ?? "link");
      } catch (error) {
        if (active) setProblem(friendlyError(error, "Couldn't get this theme ready to share."));
      }
    })();
    return () => { active = false; };
  }, [theme, attempt]);

  const act = async (label: string, work: () => Promise<string>, fallback: string) => {
    setBusy(label);
    setProblem("");
    setNote("");
    try {
      setNote(await work());
    } catch (error) {
      setProblem(friendlyError(error, fallback));
    }
    setBusy(null);
  };
  const choose = (next: Way) => { setWay(next); setNote(""); setProblem(""); };

  const team = loaded?.teams.find(({ id }) => id === teamId) ?? loaded?.teams[0];
  const list = way === "team" ? team : listsOf([])[0];
  const closed = loaded && whyNot(way, out, loaded);
  const publicUrl = loaded?.artifact.publicLinkRole && !loaded.artifact.publicLinkSuspended ? loaded.artifact.links.publicUrl : null;
  // One question before a theme goes further: whether it is the person's to share. A named author with a license answers it.
  const unsure = way === "link" ? !!questionFor(theme.source) && !publicUrl : !theme.source;
  const known = loaded && list ? listingFor(loaded.listings, list.id, theme.name) : undefined;
  const sent = way !== "link" && !!list && sentTo.includes(list.id);

  /** People may have the page already, so it changes only when the person says so. */
  const outdated = !!loaded && (!loaded.current || includeCss);
  const update = async () => {
    const { artifact, current } = await bridgeApi.shareTheme({ themeId: theme.id, update: true, includeCss });
    setLoaded(now => now && { ...now, artifact, current });
    void refreshLinkCard(artifact);
    if (includeCss) await themes.refresh();
  };
  const link = (on: boolean) => act("share", async () => {
    if (on && outdated) await update();
    const artifact = await bridgeApi.shareArtifact({ artifactId: loaded!.artifact.id, publicLink: on ? "viewer" : "off" });
    setLoaded(now => now && { ...now, artifact });
    if (!on) return "The link is off. It opens nothing any more.";
    // Chat apps keep the first preview they see, so it is there before the link can be copied.
    await Promise.race([refreshLinkCard(artifact), new Promise(resolve => setTimeout(resolve, PREVIEW_MS))]);
    return "The link is on.";
  }, on ? "Couldn't make the link." : "Couldn't turn the link off.");
  const copy = () => act("copy", async () => { await navigator.clipboard.writeText(publicUrl!); return "Link copied."; }, "Couldn't copy the link.");
  const refreshLists = async () => { const { listings } = await bridgeApi.listMyListedThemes(); setLoaded(now => now && { ...now, listings }); };
  const publish = () => act("share", async () => {
    const { state, waiting } = await bridgeApi.publishTheme({ themeId: theme.id, listId: list!.id || null, mine, named, listingId: known?.listingId ?? null, includeCss });
    if (includeCss) {
      // The CSS is part of the theme now, and the page is still without it.
      setLoaded(now => now && { ...now, current: false });
      await themes.refresh();
    }
    setSentTo(before => [...before, list!.id]);
    await refreshLists();
    return waiting || state === "waiting" ? `An admin of ${list!.name} has to approve it first.` : way === "team" ? `${list!.name} can find it now, under Themes, Your team.` : "Everyone can find it now, under Themes, Explore.";
  }, "Couldn't publish this theme.");
  const withdraw = ({ listingId, listId, name }: ThemeListing) => act(listingId, async () => {
    await bridgeApi.actOnListedTheme({ listingId, action: "withdraw" });
    setSentTo(before => before.filter(id => id !== (listId ?? PUBLIC_LIST)));
    await refreshLists();
    return `${name} is off the list. People who added it keep their copy.`;
  }, "Couldn't take it off the list.");

  const about: Record<Way, string> = {
    link: "Only people you send it to. They need no account to look.",
    team: !team ? "" : team.admin ? `Members of ${team.name} find it in their Themes.` : `Members of ${team.name} find it once an admin approves it.`,
    everyone: "On the public list in Themes, for anyone to add.",
  };
  const shown = loaded?.listings.filter(({ name, state }) => name === theme.name && state !== "withdrawn") ?? [];
  const nameOf = (id: string | null | undefined) => (id ? loaded?.teams.find(each => each.id === id)?.name ?? "A list you left" : "Everyone in Bridge");

  if (more && loaded) return <Suspense fallback={null}><ShareDialog artifact={loaded.artifact} publicQuestion={questionFor(theme.source)} onClose={() => setMore(false)} onChanged={artifact => setLoaded(now => now && { ...now, artifact })} /></Suspense>;
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>Share {theme.name}</DialogTitle>
        <DialogDescription>People get a copy of their own. What you change later does not reach it.</DialogDescription>
      </DialogHeader>
      <DialogPanel><div className="flex flex-col gap-4">
        <ThemeLook theme={theme} />
        <ThemeCredit theme={theme} />
        <ThemeCss theme={out} />
        {signedOut
          ? <div className="flex flex-wrap items-center gap-3 text-ui text-foreground"><p className="m-0 min-w-0 flex-1">Sharing needs a Bridge account.</p>{openPage && <Button variant="outline" onClick={() => { onClose(); openPage("account"); }}>Sign in</Button>}</div>
          : !loaded
            ? !problem && <SkeletonRows label="Getting this theme ready to share" rows={3} framed={false} />
            : <div role="radiogroup" aria-label="Who can get it" className="flex flex-col gap-2">
              {WAYS.map(({ way: each, label }, index) => {
                const reason = whyNot(each, out, loaded);
                const text = <span className="min-w-0"><span className="block">{label}</span><span id={`share-way-${each}`} className="block text-meta text-foreground/65">{reason ?? about[each]}</span></span>;
                // Not a dimmed button: why it is closed has to be easy to read.
                if (reason) return <div key={each} role="radio" aria-checked={false} aria-disabled="true" aria-label={label} aria-describedby={`share-way-${each}`} className="flex min-h-14 items-center rounded-app border border-dashed border-border px-4 py-3.5 text-ui text-foreground/65">{text}</div>;
                return <RowButton key={each} size="card" tone="choice" shape="app" role="radio" aria-checked={way === each} aria-label={label} aria-describedby={`share-way-${each}`} tabIndex={way === each ? 0 : -1}
                  onKeyDown={event => radioKeys(event, index, WAYS.length, next => { if (!whyNot(WAYS[next].way, out, loaded)) choose(WAYS[next].way); })} onClick={() => choose(each)}>{text}</RowButton>;
              })}
            </div>}
        {loaded && !closed && way === "link" && (!loaded.current || (outdated && publicUrl)) && <div className="flex flex-wrap items-center gap-3 text-meta text-foreground/65">
          <p className="m-0 min-w-0 flex-1">Its page still shows the theme as you shared it before.</p>
          <Button variant="outline" size="compact" loading={busy === "update"} disabled={busy !== null} onClick={() => void act("update", async () => { await update(); return "The page shows the theme as it is now."; }, "Couldn't update the page.")}>Update the page</Button>
        </div>}
        {loaded && kept && <label className="flex items-start gap-2 text-ui text-foreground"><Checkbox checked={withCss} disabled={busy !== null} onCheckedChange={next => { setWithCss(next); setSentTo([]); setNote(""); }} aria-describedby="share-css" />
          <span className="min-w-0"><span className="block">Send its CSS along</span><span id="share-css" className="block text-meta text-foreground/65">So far the CSS of this theme stays on this Mac. Once you send it along, it is part of the theme.</span></span></label>}
        {loaded && !closed && <>
          {way === "team" && loaded.teams.length > 1 && <Select label="Team" width="w-full" value={team!.id} options={loaded.teams.map(({ id, name }) => ({ value: id, label: name }))} onChange={id => { setTeamId(id); setNote(""); setProblem(""); }} />}
          {unsure && !sent && <label className="flex items-center gap-2 text-ui text-foreground"><Checkbox checked={mine} onCheckedChange={setMine} />I made this theme, or may share it</label>}
          {way !== "link" && !sent && <label className="flex items-center gap-2 text-ui text-foreground"><Checkbox checked={named} onCheckedChange={setNamed} />Show my name with it</label>}
          {way === "link" && publicUrl && <div className="flex items-center gap-2 rounded-app bg-foreground/6 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-meta text-foreground/65">{publicUrl}</span>
            <Button variant="ghost" size="compact" disabled={busy !== null} onClick={() => void link(false)}>Turn off</Button>
          </div>}
        </>}
        {problem && <div role="alert" className="flex flex-wrap items-center gap-3 text-meta text-destructive"><p>{problem}</p>{!loaded && <Button variant="outline" size="compact" onClick={load}>Try again</Button>}</div>}
        <p role="status" className={note ? "text-meta text-foreground/65" : "sr-only"}>{note}</p>
        {shown.length > 0 && <ul aria-label="Lists it is on">{shown.map(each => <li key={each.listingId}><ListRow title={nameOf(each.listId)} description={stateText(each)}
          end={each.state !== "removed" && <Button variant="outline" size="compact" aria-label={`Take ${each.name} off the list of ${nameOf(each.listId)}`} loading={busy === each.listingId} disabled={busy !== null} onClick={() => void withdraw(each)}>Take off</Button>} /></li>)}</ul>}
      </div></DialogPanel>
      <DialogFooter>
        {loaded && <Button variant="ghost" className="mr-auto" disabled={busy !== null} onClick={() => setMore(true)}>Choose people</Button>}
        <Button variant="outline" onClick={onClose}>Close</Button>
        {way === "link" && publicUrl
          ? <Button loading={busy === "copy"} disabled={busy !== null} onClick={() => void copy()}><Copy aria-hidden="true" />Copy link</Button>
          : <Button loading={busy === "share"} disabled={busy !== null || !loaded || !!closed || sent || (unsure && !mine)} onClick={() => void (way === "link" ? link(true) : publish())}>{way === "link" ? "Make the link" : known && !sent ? "Publish the new version" : "Publish"}</Button>}
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
