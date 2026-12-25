import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { AppScreen } from "./AppScreen";
import { AppTabs } from "@/components/ui/app-tabs";
import { Button } from "@/components/ui/button";
import { SearchReveal } from "@/components/ui/search-reveal";
import { UndoBar } from "@/components/ui/undo-bar";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { AdapterDescriptor, MemoryRecord } from "../types";
import { useResetOnChange } from "../useResetOnChange";
import { useUndo } from "../useUndo";
import type { LearnChat } from "./LearnFromChat";
import { ActivityTab, type ActivitySection } from "./memory/ActivityTab";
import { AddMemory } from "./memory/AddMemory";
import { MemoriesTab, type MemorySection } from "./memory/MemoriesTab";
import { MemorySettings } from "./memory/MemorySettings";
import { MemoryViewContext, type MemoryView } from "./memory/MemoryRow";
import { ACCOUNT_SCOPE, rowKey } from "./memory/model";
import { ChatNavContext } from "./memory/story";
import { useMemoryData, useShelves, useStories } from "./memory/useMemoryData";
import { TasteRules, type TasteSection } from "./TasteRules";

type MemoryTab = "memories" | "taste" | "activity" | "settings";
/** Mirrors `MAX_MEMORY_REVIEW_BATCH`: the most ids one review call may decide. */
const REVIEW_BATCH = 200;
const NO_CHATS = () => false;

type Props = {
  open: boolean;
  /** A draft from "Remember this" on a reply, to cut down; never auto-saved. */
  initialBody?: string | null;
  adapters?: AdapterDescriptor[];
  /** Chats that can be read on request, newest first. */
  chats?: readonly LearnChat[];
  /** Whether a chat is still there to open. */
  canOpenChat?: (sessionId: string) => boolean;
  onOpenChat?: (sessionId: string) => void;
  onClose: () => void;
  onError: (message: string) => void;
};

/** Memory, the one surface for it. A closed screen keeps no state. */
export function MemoryDialog({ open, ...props }: Props) {
  return open ? <MemoryScreen {...props} /> : null;
}

/**
 * What Bridge knows about the person and their projects, how they like things
 * done, how both are used, and the settings for it. Each memory opens onto its
 * story: what the person said, and the chats that have known it since.
 */
function MemoryScreen({ initialBody, adapters = [], chats, canOpenChat = NO_CHATS, onOpenChat, onClose, onError }: Omit<Props, "open">) {
  const [tab, setTab] = useState<MemoryTab>("memories");
  const [section, setSection] = useState<MemorySection>("learned");
  const [taste, setTaste] = useState<TasteSection>("all");
  const [activity, setActivity] = useState<ActivitySection>("use");
  const [query, setQuery] = useState("");
  // The words Add memory starts with; undefined while it is closed.
  const [draft, setDraft] = useState<string | undefined>(initialBody || undefined);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Learned taste rules waiting for the person, for the tab's count.
  const [tasteWaiting, setTasteWaiting] = useState(0);
  useResetOnChange([initialBody], () => { if (initialBody) setDraft(initialBody); });

  const undo = useUndo(onError);
  const { hidden, folded, later, now } = undo;
  const memory = useMemoryData(onError, folded);
  const { data, version } = memory;
  const stories = useStories(version);
  const projects = useMemo(() => data.projects ?? [], [data.projects]);
  const wanted = projects.filter(project => project.waiting > 0 || project.scopeKey === section || (tab === "memories" && query.trim() !== "" && project.active > 0)).map(project => project.scopeKey);
  const shelves = useShelves(wanted, version, onError, folded);

  useEffect(() => {
    let live = true;
    void Promise.all([bridgeApi.listTasteRules("proposed"), bridgeApi.listPermissionSuggestions()])
      .then(([rules, hints]) => { if (live) setTasteWaiting(rules.rules.length + hints.suggestions.length); }).catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A dialog, menu or list over the screen closes first.
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[role="dialog"],[role="menu"],[role="listbox"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // A new section starts at its top; a memory opened from another tab is
  // brought into view once its row is there.
  const scroll = useRef<HTMLDivElement>(null);
  const reveal = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (reveal.current) return;
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab, section, taste, activity]);
  useEffect(() => {
    const id = reveal.current;
    if (!id || tab !== "memories") return;
    reveal.current = null;
    [...scroll.current?.querySelectorAll<HTMLElement>("[data-memory]") ?? []].find(row => row.dataset.memory === id)?.scrollIntoView?.({ block: "center" });
  }, [tab, openId]);

  const act = useCallback(async (work: () => Promise<unknown>, fallback: string): Promise<boolean> => {
    setBusy(true);
    try { await work(); return true; }
    catch (error) { onError(friendlyError(error, fallback)); return false; }
    finally { setBusy(false); }
  }, [onError]);

  const bodies = useMemo(() => new Map((data.active?.records ?? []).map(record => [record.id, record.body])), [data.active]);
  const view = useMemo<MemoryView>(() => ({
    stories, undo, openId, setOpenId, projects,
    bodyOf: id => bodies.get(id),
    edit: (record, body, kind) => act(async () => {
      const saved = await bridgeApi.supersedeMemoryRecord(record.id, body, kind);
      // An edit writes a new record; the row stays open on it.
      setOpenId(current => current === record.id ? saved.id : current);
    }, "Couldn't save that change."),
    move: (record, scopeKey) => void now({ ids: [rowKey(record)], failure: "Couldn't move that memory.", run: () => bridgeApi.moveMemoryRecord(record.id, scopeKey) }),
    forget: record => later({
      ids: [rowKey(record)], message: "Forgotten. No new chat gets it.", failure: "Couldn't forget that memory.",
      run: () => bridgeApi.deleteMemoryRecord(record.id),
    }),
  }), [stories, undo, openId, projects, bodies, act, now, later]);

  /** One answer for one or many, in batches core accepts, per shelf. */
  const answer = (records: readonly MemoryRecord[], keep: boolean) => {
    const failure = keep ? "Couldn't save those memories." : "Couldn't turn those down.";
    const run = async () => {
      if (records.length === 1) return keep ? bridgeApi.approveMemoryRecord(records[0].id) : bridgeApi.rejectMemoryRecord(records[0].id);
      const refused: string[] = [];
      for (const scopeKey of new Set(records.map(record => record.scopeKey))) {
        const ids = records.filter(record => record.scopeKey === scopeKey).map(record => record.id);
        for (let start = 0; start < ids.length; start += REVIEW_BATCH) {
          const batch = ids.slice(start, start + REVIEW_BATCH);
          const result = await bridgeApi.reviewMemoryRecords(keep ? batch : [], keep ? [] : batch, ...(scopeKey === ACCOUNT_SCOPE ? [] : [scopeKey]));
          refused.push(...result.refused.map(refusal => refusal.reason));
        }
      }
      // Whatever was refused comes back into view.
      if (refused.length > 0) throw new Error(`${refused.length} of ${records.length} could not be ${keep ? "saved" : "turned down"}. ${friendlyError(refused[0], "")}`.trim());
    };
    const ids = records.map(rowKey);
    if (keep) void now({ ids, failure, run });
    else later({ ids, message: records.length === 1 ? "Bridge won't keep it" : `Bridge won't keep these ${records.length}`, failure, run });
  };

  const add = (body: string, kind: string, scopeKey: string) => act(async () => {
    const saved = await bridgeApi.saveMemoryRecord(body, kind, undefined);
    const kept = scopeKey === ACCOUNT_SCOPE ? saved : await bridgeApi.moveMemoryRecord(saved.id, scopeKey);
    setQuery("");
    setTab("memories");
    setSection(scopeKey === ACCOUNT_SCOPE ? "learned" : scopeKey as MemorySection);
    setOpenId(kept.id);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, "Couldn't save the memory.");

  const waiting = [...(data.proposed?.records ?? []), ...projects.flatMap(project => shelves[project.scopeKey]?.proposed.records ?? [])].filter(record => !hidden.has(rowKey(record))).length;
  const tabs = [
    { value: "memories" as const, label: "Memories", count: waiting || undefined },
    { value: "taste" as const, label: "Taste", count: tasteWaiting || undefined },
    { value: "activity" as const, label: "Activity" },
    { value: "settings" as const, label: "Settings" },
  ];
  const openTab = (next: MemoryTab) => { setQuery(""); setTab(next); };
  const search = (next: string) => {
    setQuery(next);
    if (tab === "activity" && next) setActivity("work");
  };
  const nav = useMemo(() => ({ canOpen: canOpenChat, open: (sessionId: string) => onOpenChat?.(sessionId) }), [canOpenChat, onOpenChat]);

  return <AppScreen app="memory" lead="tabs" scrollRef={scroll} actions={<>
    {tab !== "settings" && <SearchReveal label={tab === "activity" ? "Search work sessions" : tab === "taste" ? "Search taste rules" : "Search memory"} placeholder={tab === "activity" ? "Search sessions" : tab === "taste" ? "Search rules" : "Search memories"} value={query} onChange={search} />}
    <Button onClick={() => setDraft("")}><Plus aria-hidden="true" />Add memory</Button>
  </>}>
    <h1 className="sr-only">Memory</h1>
    <AppTabs label="Memory views" tabs={tabs} value={tab} onChange={openTab} className="mb-7" />
    <ChatNavContext.Provider value={nav}><MemoryViewContext.Provider value={view}>
      {tab === "memories" && <MemoriesTab memory={memory} shelves={shelves} undo={undo} section={section} onSection={next => { setOpenId(null); setSection(next); }} query={query} onQuery={setQuery} openId={openId} busy={busy}
        onAdd={() => setDraft("")} onAnswer={answer} onError={onError}
        onRestore={record => void now({ ids: [rowKey(record)], failure: "Couldn't restore that memory.", run: () => bridgeApi.restoreMemoryRecord(record.id) })}
        onUseMemory={() => void act(async () => { memory.patch({ injection: (await bridgeApi.setMemoryInjection(true)).enabled }); memory.load(); }, "Couldn't change whether new chats use memory.")} />}
      {tab === "taste" && <TasteRules chats={chats} section={taste} onSection={setTaste} query={query} onQuery={setQuery} onError={onError} onCount={setTasteWaiting} />}
      {tab === "activity" && <ActivityTab memory={memory} undo={undo} section={activity} onSection={next => { setQuery(""); setActivity(next); }} query={query} onError={onError}
        onOpenMemory={record => { reveal.current = record.id; setSection("learned"); setOpenId(record.id); openTab("memories"); }} />}
      {tab === "settings" && <MemorySettings memory={memory} adapters={adapters} onError={onError} />}
    </MemoryViewContext.Provider></ChatNavContext.Provider>
    {draft !== undefined && <AddMemory key={draft} draft={draft} projects={projects} onSave={add} onClose={() => setDraft(undefined)} />}
    <UndoBar notice={undo.notice} onUndo={undo.undo} />
  </AppScreen>;
}
