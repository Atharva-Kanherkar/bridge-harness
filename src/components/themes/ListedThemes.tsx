// One list of themes: look, try one on, keep a copy, and for an admin of the
// list, decide.
import { useCallback, useEffect, useRef, useState } from "react";
import { CircleMinus, Flag, Search } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ListedTheme, ThemeAppearance, ThemeFile, ThemeListPage, ThemeListSort, WaitingTheme } from "../../protocol/generated/protocol";
import { stayInMode } from "../../theme";
import { useThemesState } from "../../themes/active";
import { addShared } from "../../themes/addShared";
import { halvesOf } from "../../themes/draft";
import { peopleText, PUBLIC_LIST, type ThemeList } from "../../themes/lists";
import { pictureFrom } from "../../themes/pictures";
import { addedBefore } from "../../themes/shared";
import { themes } from "../../themes/store";
import { trials, useTrial } from "../../themes/trying";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { MoreMenu } from "@/components/ui/more-menu";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Select } from "../settings/kit";
import { ReasonDialog, type Question } from "./ReasonDialog";
import { ThemeLook } from "./ThemeLook";
import { ThemeCredit, ThemeCss } from "./ThemeSample";
import { ThemeTile, TILES } from "./ThemeTile";

const TYPING_MS = 350;
const SORTS: { value: ThemeListSort; label: string }[] = [{ value: "new", label: "Newest" }, { value: "added", label: "Most added" }];

interface Wanted {
  query: string;
  sort: ThemeListSort;
}
const START: Wanted = { query: "", sort: "new" };

/** A list keeps the pictures of its themes, which this Mac has only once a theme is added. */
const picturesOf = (listId: string | null, listed: readonly { theme: ThemeFile }[]) => {
  if (listId) for (const { theme } of listed) pictureFrom(theme, picture => bridgeApi.readListedPicture({ listId, picture }));
};

/** Names the trial of one version of a theme. The version an admin looks at and the listed one are apart. */
const cardOf = ({ listingId, hash }: { listingId: string; hash: string }, waiting = false) => `${waiting ? "waiting" : "listed"} ${listingId} ${hash}`;
/** What was just decided about is not worn any longer. */
const putBack = (card: string) => { if (trials.state()?.card === card) trials.stop(); };

/** One list, from its first page on, in one mode. Give it a key per list and mode. */
export function ListedThemes({ list, half }: { list: ThemeList; half: ThemeAppearance }) {
  const listId = list.id || null;
  const { library, choice } = useThemesState(themes);
  const [wanted, setWanted] = useState(START);
  const [found, setFound] = useState<ListedTheme[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [admin, setAdmin] = useState(false);
  const [busy, setBusy] = useState<"list" | "more" | null>("list");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [question, setQuestion] = useState<Question | null>(null);
  /** Only the answer to the latest question is shown. */
  const turn = useRef(0);
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined);

  const browse = useCallback(({ query, sort }: Wanted, after: string | null) =>
    bridgeApi.browseThemeList({ listId, sort, mode: half, query: query.trim(), after }), [listId, half]);
  const receive = useCallback((answer: Promise<ThemeListPage>, more: boolean) => {
    const mine = ++turn.current;
    return answer.then(page => {
      if (mine !== turn.current) return;
      picturesOf(listId, page.themes);
      setFound(before => (more && before ? [...before, ...page.themes] : page.themes));
      setNext(page.next ?? null);
      setAdmin(page.canDecide);
      setBusy(null);
    }, error => {
      if (mine !== turn.current) return;
      if (!more) setFound(null);
      setProblem(friendlyError(error, "Couldn't open this list."));
      setBusy(null);
    });
  }, [listId]);
  useEffect(() => {
    void receive(browse(START, null), false);
    return () => { turn.current += 1; clearTimeout(typing.current); };
  }, [browse, receive]);

  const load = (what: Wanted, after: string | null = null) => {
    clearTimeout(typing.current);
    setBusy(after ? "more" : "list");
    setProblem("");
    void receive(browse(what, after), !!after);
  };
  const want = (change: Partial<Wanted>) => {
    const what = { ...wanted, ...change };
    setWanted(what);
    clearTimeout(typing.current);
    if (change.query === undefined) load(what);
    else typing.current = setTimeout(() => load(what), TYPING_MS);
  };

  const keep = ({ listingId, hash, theme }: ListedTheme) => async (shown: ThemeAppearance): Promise<string | null> => {
    const undo = stayInMode(shown);
    try {
      await addShared(await bridgeApi.takeListedTheme({ listId, listingId, hash }), null);
      setNote(`${theme.name} is yours now, and on.`);
      return null;
    } catch (error) {
      undo();
      return friendlyError(error, "Couldn't add this theme.");
    }
  };

  const more = ({ listingId, hash, theme }: ListedTheme) => admin
    ? { label: "Remove from the list", icon: CircleMinus, destructive: true, onSelect: () => setQuestion({ title: `Remove ${theme.name}?`, note: "It leaves the list for everyone. People who added it keep their copy. Its author sees your reason.", button: "Remove", send: async reason => {
      await bridgeApi.actOnListedTheme({ listingId, action: "remove", reason });
      putBack(cardOf({ listingId, hash }));
      setFound(before => before && before.filter(each => each.listingId !== listingId));
      setNote(`${theme.name} is off the list.`);
    } }) }
    : { label: "Report", icon: Flag, onSelect: () => setQuestion({ title: `Report ${theme.name}`, note: "We look at every report. The author is not told who sent it.", button: "Send report", report: true, send: async (reason, report) => {
      await bridgeApi.actOnListedTheme({ listingId, action: "report", reason, report });
      setNote("Thank you. We will look at it.");
    } }) };
  // A team's list is looked after by its admins. Reports are for the public one.
  const hasMore = admin || list.id === PUBLIC_LIST;

  const tile = (item: ListedTheme) => {
    const { listingId, theme, author, added } = item;
    // The person who put it there, or else who the file says made it.
    const by = author ?? theme.source?.publisher;
    const mine = addedBefore(theme, library?.themes ?? []);
    return <ThemeTile key={listingId} card={cardOf(item)} theme={theme} name={theme.name} by={by ?? undefined} half={half} worn={!!mine && halvesOf(theme).some(each => each === half && choice[each] === mine.id)} onKeep={keep(item)} onProblem={setProblem}
      note={added ? peopleText(added) : undefined} menu={hasMore ? <MoreMenu size="icon-compact" label={`More for ${theme.name}`} actions={[more(item)]} /> : undefined} />;
  };

  return <>
    {admin && listId && <WaitingList listId={listId} half={half} onDecided={text => { setNote(text); load(wanted); }} ask={setQuestion} />}
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-40 flex-1"><InputGroup>
        <InputGroupAddon><Search className="size-3.5" aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput value={wanted.query} maxLength={100} onChange={event => want({ query: event.target.value })} placeholder="Search by name" aria-label="Search this list" autoCorrect="off" spellCheck={false} />
      </InputGroup></span>
      <Select label="Sort by" width="w-36" value={wanted.sort} options={SORTS} onChange={sort => want({ sort: sort as ThemeListSort })} />
    </div>
    <p role="status" className={note ? "mt-3 text-meta text-foreground/65" : "sr-only"}>{note || (busy === "list" ? "Opening the list" : found ? `${found.length} themes` : "")}</p>
    {problem && <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-meta text-destructive"><p>{problem}</p>{!found && <Button variant="outline" size="compact" onClick={() => load(wanted)}>Try again</Button>}</div>}
    <div className="mt-4" aria-busy={busy === "list"}>
      {busy === "list" && !found
        ? <SkeletonRegion label="Opening the list" className="grid grid-cols-2 gap-x-4 gap-y-4 @min-[580px]/settings:grid-cols-3">{[0, 1, 2].map(each => <Skeleton key={each} className="aspect-[8/5] rounded-card" />)}</SkeletonRegion>
        : found?.length
          ? <><ul aria-label={`Themes on ${list.name}`} className={TILES}>{found.map(tile)}</ul>{next && <Button className="mt-4" variant="ghost" size="compact" loading={busy === "more"} disabled={busy !== null} onClick={() => load(wanted, next)}>Show more</Button>}</>
          : found && <p className="py-4 text-ui text-foreground/65">{wanted.query ? "No theme here fits that." : `No ${half} theme here yet. Share one of yours to start the list.`}</p>}
    </div>
    {question && <ReasonDialog {...question} onClose={() => setQuestion(null)} />}
  </>;
}

/** What members submitted, each shown in full: an admin approves what they see here, and no other version. */
function WaitingList({ listId, half, onDecided, ask }: { listId: string; half: ThemeAppearance; onDecided: (note: string) => void; ask: (question: Question) => void }) {
  const trial = useTrial();
  const [waiting, setWaiting] = useState<WaitingTheme[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const load = useCallback(() => bridgeApi.listWaitingThemes(listId).then(
    ({ themes }) => { picturesOf(listId, themes); setWaiting(themes); },
    error => setProblem(friendlyError(error, "Couldn't open what waits for you.")),
  ), [listId]);
  useEffect(() => { void load(); }, [load]);

  const approve = async ({ listingId, hash, theme }: WaitingTheme) => {
    setBusy(listingId);
    setProblem("");
    try {
      await bridgeApi.actOnListedTheme({ listingId, action: "approve", hash });
      putBack(cardOf({ listingId, hash }, true));
      onDecided(`${theme.name} is on the list.`);
    } catch (error) {
      setProblem(friendlyError(error, "Couldn't approve this theme."));
    }
    setBusy(null);
    await load();
  };
  // Only worn, so an admin sees what the picture and the CSS do before anybody else gets them.
  const tryOn = (each: WaitingTheme) => {
    const { theme } = each;
    const card = cardOf(each, true);
    setProblem("");
    if (trial?.card === card) trials.stop();
    else if (!trials.start({ card, theme, half: halvesOf(theme).includes(half) ? half : theme.appearance })) setProblem("Bridge can't show it right now. Close the theme editor, or try again in a moment.");
  };
  const refuse = ({ listingId, hash, theme }: WaitingTheme) => ask({ title: `Refuse ${theme.name}?`, note: "Its author sees your reason and can send a new version.", button: "Refuse", send: async reason => {
    await bridgeApi.actOnListedTheme({ listingId, action: "reject", hash, reason });
    putBack(cardOf({ listingId, hash }, true));
    onDecided(`${theme.name} was refused.`);
    await load();
  } });

  if (!waiting.length && !problem) return null;
  return <section aria-label="Waiting for you" className="mb-5">
    <h3 className="text-ui font-medium text-foreground">Waiting for you</h3>
    {problem && <p role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
    <ul className="mt-2 flex max-h-96 flex-col gap-3 overflow-y-auto">{waiting.map(each => <li key={each.listingId} className="flex flex-col gap-3 rounded-card border border-border p-3">
      <p className="text-ui text-foreground">{each.theme.name} <span className="text-meta text-foreground/65">{[each.authorName && `from ${each.authorName}`, each.isUpdate && "a new version"].filter(Boolean).join(", ")}</span></p>
      <ThemeLook theme={each.theme} />
      <ThemeCredit theme={each.theme} />
      <ThemeCss theme={each.theme} />
      <div className="flex gap-2">
        <Button size="compact" aria-label={`Approve ${each.theme.name}`} loading={busy === each.listingId} disabled={busy !== null} onClick={() => void approve(each)}>Approve</Button>
        <Button size="compact" variant="outline" aria-label={`Refuse ${each.theme.name}`} disabled={busy !== null} onClick={() => refuse(each)}>Refuse</Button>
        <Button size="compact" variant="ghost" className="ml-auto" aria-label={`${trial?.card === cardOf(each, true) ? "Put back" : "Try on"} ${each.theme.name}`} onClick={() => tryOn(each)}>{trial?.card === cardOf(each, true) ? "Put back" : "Try on"}</Button>
      </div>
    </li>)}</ul>
  </section>;
}
