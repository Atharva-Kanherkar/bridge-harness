// One list of themes: look, add one, and for an admin of the list, decide.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleMinus, Flag, Search } from "lucide-react";
import { bridgeApi } from "../../api";
import { useDarkTheme } from "../../appearance";
import { friendlyError } from "../../errors";
import type { ListedTheme, ThemeAppearance, ThemeListPage, ThemeListSort, WaitingTheme } from "../../protocol/generated/protocol";
import { addShared } from "../../themes/addShared";
import { halvesOf } from "../../themes/draft";
import { peopleText, PUBLIC_LIST, type ThemeList } from "../../themes/lists";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { ListRow } from "@/components/ui/list-row";
import { MoreMenu } from "@/components/ui/more-menu";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Select } from "../settings/kit";
import { WindowPreview } from "../settings/WindowPreview";
import { groundOf, previewColors } from "./previewColors";
import { ReasonDialog, type Question } from "./ReasonDialog";
import { ThemeCredit, ThemeSample } from "./ThemeSample";

const TYPING_MS = 350;
const SORTS: { value: ThemeListSort; label: string }[] = [{ value: "new", label: "Newest" }, { value: "added", label: "Most added" }];
const MODES = [{ value: "any", label: "Light and dark" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }];

interface Wanted {
  query: string;
  sort: ThemeListSort;
  mode: string;
}
const START: Wanted = { query: "", sort: "new", mode: "any" };

const browse = (listId: string | null, { query, sort, mode }: Wanted, after: string | null) =>
  bridgeApi.browseThemeList({ listId, sort, mode: mode === "any" ? null : mode as ThemeAppearance, query: query.trim(), after });

/** One list, from its first page on. Give it a key per list. */
export function ListedThemes({ list }: { list: ThemeList }) {
  const listId = list.id || null;
  const [wanted, setWanted] = useState(START);
  const [found, setFound] = useState<ListedTheme[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [admin, setAdmin] = useState(false);
  /** The list, the next page, or a theme by its id. */
  const [busy, setBusy] = useState<string | null>("list");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const [question, setQuestion] = useState<Question | null>(null);
  /** Only the answer to the latest question is shown. */
  const turn = useRef(0);
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const half: ThemeAppearance = useDarkTheme() ? "dark" : "light";

  const receive = useCallback((answer: Promise<ThemeListPage>, more: boolean) => {
    const mine = ++turn.current;
    return answer.then(page => {
      if (mine !== turn.current) return;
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
  }, []);
  useEffect(() => {
    void receive(browse(listId, START, null), false);
    return () => { turn.current += 1; clearTimeout(typing.current); };
  }, [listId, receive]);

  const load = (what: Wanted, after: string | null = null) => {
    clearTimeout(typing.current);
    setBusy(after ? "more" : "list");
    setProblem("");
    void receive(browse(listId, what, after), !!after);
  };
  const want = (change: Partial<Wanted>) => {
    const what = { ...wanted, ...change };
    setWanted(what);
    clearTimeout(typing.current);
    if (change.query === undefined) load(what);
    else typing.current = setTimeout(() => load(what), TYPING_MS);
  };

  const add = async ({ listingId, hash, theme }: ListedTheme) => {
    setBusy(listingId);
    setProblem("");
    try {
      await addShared(await bridgeApi.takeListedTheme({ listId, listingId, hash }), null);
      setAdded(before => new Set(before).add(listingId));
      setNote(`${theme.name} is yours now, and on.`);
    } catch (error) {
      setProblem(friendlyError(error, "Couldn't add this theme."));
    }
    setBusy(null);
  };

  const more = ({ listingId, theme }: ListedTheme) => admin
    ? { label: "Remove from the list", icon: CircleMinus, destructive: true, onSelect: () => setQuestion({ title: `Remove ${theme.name}?`, note: "It leaves the list for everyone. People who added it keep their copy. Its author sees your reason.", button: "Remove", send: async reason => {
      await bridgeApi.actOnListedTheme({ listingId, action: "remove", reason });
      setFound(before => before && before.filter(each => each.listingId !== listingId));
      setNote(`${theme.name} is off the list.`);
    } }) }
    : { label: "Report", icon: Flag, onSelect: () => setQuestion({ title: `Report ${theme.name}`, note: "We look at every report. The author is not told who sent it.", button: "Send report", report: true, send: async (reason, report) => {
      await bridgeApi.actOnListedTheme({ listingId, action: "report", reason, report });
      setNote("Thank you. We will look at it.");
    } }) };
  // A team's list is looked after by its admins. Reports are for the public one.
  const hasMore = admin || list.id === PUBLIC_LIST;

  const row = (item: ListedTheme) => {
    const { listingId, theme } = item;
    const shown = halvesOf(theme).includes(half) ? half : theme.appearance;
    const ground = groundOf(shown);
    const { publisher, license } = theme.source ?? {};
    const modes = halvesOf(theme).length > 1 ? "Light and dark" : theme.appearance === "dark" ? "Dark" : "Light";
    const facts = [modes, publisher && `by ${publisher}`, license && `${license} license`, peopleText(item.added)].filter(Boolean);
    return <li key={listingId}><ListRow rule="always" lead={<WindowPreview small sidebar={ground} canvas={ground} colors={previewColors(theme, shown)} />} title={theme.name} description={facts.join(", ")}
      end={<>
        {added.has(listingId)
          ? <Button variant="outline" size="compact" disabled><Check aria-hidden="true" />Added</Button>
          : <Button variant="outline" size="compact" aria-label={`Add ${theme.name}`} loading={busy === listingId} disabled={busy !== null} onClick={() => void add(item)}>Add</Button>}
        {hasMore && <MoreMenu label={`More for ${theme.name}`} actions={[more(item)]} />}
      </>} /></li>;
  };

  return <>
    {admin && listId && <WaitingList listId={listId} onDecided={text => { setNote(text); load(wanted); }} ask={setQuestion} />}
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-40 flex-1"><InputGroup>
        <InputGroupAddon><Search className="size-3.5" aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput value={wanted.query} maxLength={100} onChange={event => want({ query: event.target.value })} placeholder="Search by name" aria-label="Search this list" autoCorrect="off" spellCheck={false} />
      </InputGroup></span>
      <Select label="Mode" width="w-36" value={wanted.mode} options={MODES} onChange={mode => want({ mode })} />
      <Select label="Sort by" width="w-32" value={wanted.sort} options={SORTS} onChange={sort => want({ sort: sort as ThemeListSort })} />
    </div>
    <p role="status" className={note ? "mt-3 text-meta text-foreground/65" : "sr-only"}>{note || (busy === "list" ? "Opening the list" : found ? `${found.length} themes` : "")}</p>
    {problem && <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-meta text-destructive"><p>{problem}</p>{!found && <Button variant="outline" size="compact" onClick={() => load(wanted)}>Try again</Button>}</div>}
    <div className="mt-3 h-80 overflow-y-auto" aria-busy={busy === "list"}>
      {busy === "list" && !found
        ? <SkeletonRows label="Opening the list" rows={4} trailing framed={false} />
        : found?.length
          ? <><ul aria-label={`Themes on ${list.name}`}>{found.map(row)}</ul>{next && <Button className="my-3" variant="ghost" size="compact" loading={busy === "more"} disabled={busy !== null} onClick={() => load(wanted, next)}>Show more</Button>}</>
          : found && <p className="py-6 text-ui text-foreground/65">{wanted.query || wanted.mode !== "any" ? "No theme here fits that." : "No theme here yet. Publish one of yours from Your themes."}</p>}
    </div>
    {question && <ReasonDialog {...question} onClose={() => setQuestion(null)} />}
  </>;
}

/** What members submitted, each shown in full: an admin approves what they see here, and no other version. */
function WaitingList({ listId, onDecided, ask }: { listId: string; onDecided: (note: string) => void; ask: (question: Question) => void }) {
  const [waiting, setWaiting] = useState<WaitingTheme[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const load = useCallback(() => bridgeApi.listWaitingThemes(listId).then(
    ({ themes }) => setWaiting(themes),
    error => setProblem(friendlyError(error, "Couldn't open what waits for you.")),
  ), [listId]);
  useEffect(() => { void load(); }, [load]);

  const approve = async ({ listingId, hash, theme }: WaitingTheme) => {
    setBusy(listingId);
    setProblem("");
    try {
      await bridgeApi.actOnListedTheme({ listingId, action: "approve", hash });
      onDecided(`${theme.name} is on the list.`);
    } catch (error) {
      setProblem(friendlyError(error, "Couldn't approve this theme."));
    }
    setBusy(null);
    await load();
  };
  const refuse = ({ listingId, hash, theme }: WaitingTheme) => ask({ title: `Refuse ${theme.name}?`, note: "Its author sees your reason and can send a new version.", button: "Refuse", send: async reason => {
    await bridgeApi.actOnListedTheme({ listingId, action: "reject", hash, reason });
    onDecided(`${theme.name} was refused.`);
    await load();
  } });

  if (!waiting.length && !problem) return null;
  return <section aria-label="Waiting for you" className="mb-5">
    <h3 className="text-ui font-medium text-foreground">Waiting for you</h3>
    {problem && <p role="alert" className="mt-2 text-meta text-destructive">{problem}</p>}
    <ul className="mt-2 flex max-h-96 flex-col gap-3 overflow-y-auto">{waiting.map(each => <li key={each.listingId} className="flex flex-col gap-3 rounded-card border border-border p-3">
      <p className="text-ui text-foreground">{each.theme.name} <span className="text-meta text-foreground/65">{[each.authorName && `from ${each.authorName}`, each.isUpdate && "a new version"].filter(Boolean).join(", ")}</span></p>
      <ThemeSample theme={each.theme} />
      <ThemeCredit theme={each.theme} />
      <div className="flex gap-2">
        <Button size="compact" aria-label={`Approve ${each.theme.name}`} loading={busy === each.listingId} disabled={busy !== null} onClick={() => void approve(each)}>Approve</Button>
        <Button size="compact" variant="outline" aria-label={`Refuse ${each.theme.name}`} disabled={busy !== null} onClick={() => refuse(each)}>Refuse</Button>
      </div>
    </li>)}</ul>
  </section>;
}
