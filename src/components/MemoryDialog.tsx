import { useEffect, useRef, useState, useLayoutEffect, type ReactNode } from "react";
import { Archive, Check, ChevronRight, CircleAlert, ListFilter, PencilLine, Plus, Trash2 } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { cn } from "@/lib/utils";
import { AppScreen } from "./AppScreen";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Count, SectionHeading } from "@/components/ui/app-page";
import { AppTabs } from "@/components/ui/app-tabs";
import { ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DataGrid, DataGridCell, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { FilterMenu } from "@/components/ui/filter-menu";
import { PaneState } from "@/components/ui/pane";
import { RowButton } from "@/components/ui/row";
import { ScreenHeading } from "@/components/ui/screen";
import { SearchReveal } from "@/components/ui/search-reveal";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { bridgeApi, MEMORY_PAGE_SIZE } from "../api";
import { friendlyError } from "../errors";
import { useLatest } from "../useLatest";
import { searchRecords } from "../memoryStats";
import { harnessLabel } from "../utils";
import { relative } from "./UsageInsights";
import { MemoryCleanup } from "./MemoryCleanup";
import { MemoryInsights } from "./MemoryInsights";
import { DreamRun } from "./MemoryDreams";
import { TasteRules } from "./TasteRules";
import { MemorySessions } from "./MemorySessions";
import type {
  AdapterDescriptor,
  MemoryCapabilities,
  MemoryCleanupSuggestion,
  MemoryActivityEntry,
  MemoryExtractionSettings,
  MemoryModelSettings,
  MemoryModelSource,
  MemoryRecallStats,
  MemoryRetentionSettings,
  MemoryRecord,
} from "../types";
import { useResetOnChange } from "../useResetOnChange";

const KINDS = ["preference", "fact", "decision", "constraint"] as const;
type Kind = typeof KINDS[number];
const KIND_LABEL: Record<Kind, string> = { preference: "Preference", fact: "Fact", decision: "Decision", constraint: "Constraint" };
const KIND_PLURAL: Record<Kind, string> = { preference: "Preferences", fact: "Facts", decision: "Decisions", constraint: "Constraints" };

/** Where the memory model came from: the tail of the sentence naming the model in use. */
const MEMORY_MODEL_SOURCE: Record<MemoryModelSource, string> = {
  user: "your pick",
  chat_default: "your new-chat model",
  standard: "Bridge's standard choice",
};

/** A model's label from the adapter list, else its id, else the harness default. */
function memoryModelLabel(adapters: AdapterDescriptor[], harness: string, model?: string | null): string {
  const adapter = adapters.find(item => item.id === harness);
  const harnessName = adapter?.label ?? harnessLabel(harness);
  if (!model) return `${harnessName}'s default model`;
  return adapter?.models.find(item => item.id === model)?.label ?? model;
}

/** What each extraction mode does once a chat goes quiet, said once beside its choice. */
const MODES = [
  { id: "remember", label: "Manual only", description: "No extraction runs; existing active memory stays active, and new memory is saved only when you ask." },
  { id: "propose", label: "Review first", description: "Each validated extraction that fits the memory budget waits below for your decision." },
  { id: "auto_apply", label: "Automatic", description: "Bridge saves memories for you. Each night it reviews what waits here and saves what cites your own message, isn't temporary, and doesn't clash with a memory you have or one you forgot. You can undo each one. The rest stay here for you." },
] as const;
/** Mirrors the contract cap in bridge-protocol's memory messages. */
export const MAX_MEMORY_BODY_CHARS = 4000;
/** Mirrors `MAX_MEMORY_REVIEW_BATCH`: the most ids one review call may decide. */
const MEMORY_REVIEW_BATCH = 200;

/**
 * How long a body is *to the ledger*: trimmed, counted in code points. A
 * JavaScript `.length` counts UTF-16 units, so an emoji would score two and a
 * trailing newline would score at all — and the surface would refuse bodies
 * the server accepts. Mirrors `require_body` in memory_ledger.
 */
export function bodyLength(text: string): number {
  return [...text.trim()].length;
}

type MemoryTab = "pins" | "queue" | "taste" | "sessions" | "activity" | "insights";
type MemoryStatus = "active" | "proposed" | "expired";
/** What one memory list holds: the pages read so far, where the next starts, and the true total. */
type MemoryList = { records: MemoryRecord[]; total: number; cursor?: string };

/** Where a record sits in core's order: newest change first, then id. */
type ListPosition = Pick<MemoryRecord, "updatedAt" | "id">;

/** Whether `record` sorts at or after `position`, in core's descending order. */
function atOrPast(record: ListPosition, position: ListPosition): boolean {
  return record.updatedAt < position.updatedAt || (record.updatedAt === position.updatedAt && record.id <= position.id);
}

/**
 * Read a list's pages until at least `want` records are loaded and, when
 * `through` is given, the read has reached that record's position, or the
 * list ends. A reload after a change passes the record that was last on
 * screen: records that arrived at the top would otherwise push loaded ones
 * onto an unread page, out of view and out of the selection.
 */
async function readMemoryPages(status: MemoryStatus, want: number, through?: ListPosition): Promise<MemoryList> {
  const records: MemoryRecord[] = [];
  let cursor: string | undefined;
  let total = 0;
  const reached = () => {
    const last = records[records.length - 1];
    return !through || (last !== undefined && atOrPast(last, through));
  };
  do {
    const page = await bridgeApi.listMemoryRecords("account:local", status === "active" ? undefined : status, cursor ? { cursor } : {});
    records.push(...page.records);
    total = page.total ?? records.length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor && (records.length < want || !reached()));
  return { records, total, cursor };
}

/**
 * Account memory on this machine (`account:local`) — the one and only memory
 * surface. Deliberately not this chat's history and not the helper picker —
 * the header says so, because the one-dialog-three-products confusion is the
 * bug this surface exists to fix. The Activity tab carries the read-only
 * recall analytics (injections, how much of the ledger is used, packet budget, recent runs) that used to
 * live on a separate full-screen surface; one product, one UI.
 */
export function MemoryDialog({
  open,
  initialBody,
  adapters = [],
  onClose,
  onError,
}: {
  open: boolean;
  /** A draft from "Remember this" on a reply, to cut down; never auto-saved. */
  initialBody?: string | null;
  adapters?: AdapterDescriptor[];
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [tab, setTab] = useState<MemoryTab>("pins");
  // The composer is open: from Add memory, an edit, or a reply to cut down.
  const [adding, setAdding] = useState(false);
  // The memory whose whole record is showing under its row.
  const [openRecord, setOpenRecord] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  // Learned taste rules waiting for the person, for the tab's count.
  const [tasteWaiting, setTasteWaiting] = useState(0);
  useEffect(() => {
    let active = true;
    void bridgeApi.listTasteRules("proposed").then(found => { if (active) setTasteWaiting(found.rules.length); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const [activeList, setActiveList] = useState<MemoryList>();
  const [proposedList, setProposedList] = useState<MemoryList>();
  // Retired and expired memories a person can restore.
  const [retiredList, setRetiredList] = useState<MemoryList>();
  const [retention, setRetention] = useState<MemoryRetentionSettings>();
  // Saved memories that may not be worth keeping.
  const [suggestions, setSuggestions] = useState<MemoryCleanupSuggestion[]>([]);
  // Proposals ticked for one bulk decision. Pruned whenever the queue reloads.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [loadingMore, setLoadingMore] = useState<MemoryStatus | null>(null);
  const [settings, setSettings] = useState<MemoryExtractionSettings>();
  const [memoryModel, setMemoryModel] = useState<MemoryModelSettings>();
  const [budget, setBudget] = useState<{ held: number; max: number }>();
  const [capabilities, setCapabilities] = useState<MemoryCapabilities>();
  const [injection, setInjection] = useState<boolean>();
  const [stats, setStats] = useState<MemoryRecallStats>();
  const [log, setLog] = useState<MemoryActivityEntry[]>();
  // Nightly cleanup: `propose` (on) or `off`, and whether a Dream now is in flight.
  const [dreamMode, setDreamMode] = useState<string>();
  const [dreamPending, setDreamPending] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [body, setBody] = useState(open && initialBody ? initialBody : "");
  const [kind, setKind] = useState<string>("preference");
  // Edit is supersession: the row's body moves here, and saving writes a
  // superseding record — never save-then-forget, never an in-place update.
  const [editingId, setEditingId] = useState<string | null>(null);
  // A harness picked with no model yet. The pickers otherwise always show the
  // stored pin, so a pin changed or cleared elsewhere shows up on the next read.
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Which read is the newest. The initial load and every memory-changed hint
  // read, so a slow earlier call must not land over a fresher one. Same shape
  // as RouterSettingsDialog's learningReadGeneration.
  const readGeneration = useRef(0);
  // Bumped by every memory-model write that succeeds. A read that began before
  // one must not put back the model that write replaced.
  const modelRevision = useRef(0);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  // How many records each list shows, and the last one on screen, read by the
  // change-driven reload.
  const loadedCount = useRef<Record<MemoryStatus, number>>({ active: 0, proposed: 0, expired: 0 });
  const lastLoaded = useRef<Partial<Record<MemoryStatus, ListPosition>>>({});
  // A page that failed to load is not retried by the automatic read below.
  const failedCursor = useRef<string | undefined>(undefined);
  const records = activeList?.records;
  /** The body of the memory a waiting update would replace, when it is loaded. */
  const replacedBody = (id: string) => activeList?.records.find(record => record.id === id)?.body;
  const proposed = proposedList?.records;

  useEffect(() => {
    loadedCount.current = { active: activeList?.records.length ?? 0, proposed: proposedList?.records.length ?? 0, expired: retiredList?.records.length ?? 0 };
    lastLoaded.current = { active: activeList?.records.at(-1), proposed: proposedList?.records.at(-1), expired: retiredList?.records.at(-1) };
  }, [activeList, proposedList, retiredList]);

  /** Append the next page of one list. A reload that lands meanwhile wins. */
  const showMore = async (status: MemoryStatus) => {
    const list = status === "active" ? activeList : status === "proposed" ? proposedList : retiredList;
    const cursor = list?.cursor;
    if (!cursor) return;
    const generation = readGeneration.current;
    setLoadingMore(status);
    try {
      const page = await bridgeApi.listMemoryRecords("account:local", status === "active" ? undefined : status, { cursor });
      if (generation !== readGeneration.current) return;
      (status === "active" ? setActiveList : status === "proposed" ? setProposedList : setRetiredList)(current => current?.cursor !== cursor ? current : {
        records: [...current.records, ...page.records],
        total: page.total ?? current.total,
        cursor: page.nextCursor ?? undefined,
      });
    } catch (error) {
      failedCursor.current = cursor;
      if (generation === readGeneration.current) onError(friendlyError(error, "Couldn't load more memories."));
    } finally {
      setLoadingMore(current => current === status ? null : current);
    }
  };

  const showMoreLatest = useLatest(showMore);
  const searching = query.trim() !== "" || filter !== null;
  const activeCursor = activeList?.cursor;
  useEffect(() => {
    // Search and the kind filter run over loaded records, so a narrowed view
    // reads the rest of the list first rather than miss what is unloaded.
    if (open && searching && activeCursor && activeCursor !== failedCursor.current && loadingMore === null) void showMoreLatest.current("active");
  }, [open, searching, activeCursor, loadingMore, showMoreLatest]);

  // A closed dialog keeps no state. The fields reset before the closed frame
  // paints; the read counters move in the same commit, so an in-flight read
  // never lands on it.
  useResetOnChange([open], () => {
    if (open) return;
    setTab("pins");
    setAdding(false);
    setOpenRecord(null);
    setShowRetired(false);
    setActiveList(undefined);
    setProposedList(undefined);
    setRetiredList(undefined);
    setRetention(undefined);
    setSuggestions([]);
    setSelected(new Set());
    setLoadingMore(null);
    setSettings(undefined);
    setBudget(undefined);
    setCapabilities(undefined);
    setInjection(undefined);
    setStats(undefined);
    setLog(undefined);
    setDreamMode(undefined);
    setFilter(null);
    setQuery("");
    setBody("");
    setKind("preference");
    setEditingId(null);
    setModelDraft(null);
    setMemoryModel(undefined);
  });
  useLayoutEffect(() => {
    if (open) return;
    readGeneration.current += 1;
    loadedCount.current = { active: 0, proposed: 0, expired: 0 };
    lastLoaded.current = {};
  }, [open]);

  useResetOnChange([open, initialBody], () => {
    if (open && initialBody) setBody(initialBody);
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    let off: (() => void) | undefined;
    const load = () => {
      const generation = ++readGeneration.current;
      const revision = modelRevision.current;
      // Only a hint to tidy up: a failed read shows no notice, not an error.
      bridgeApi.memoryCleanupSuggestions()
        .then(read => { if (active && generation === readGeneration.current) setSuggestions(read.suggestions); })
        .catch(() => {});
      Promise.all([
        readMemoryPages("active", loadedCount.current.active, lastLoaded.current.active),
        readMemoryPages("proposed", loadedCount.current.proposed, lastLoaded.current.proposed),
        bridgeApi.getExtractionSettings(),
        bridgeApi.getMemoryInjection(),
        bridgeApi.memoryRecallStats("account:local"),
        bridgeApi.memoryActivityLog("account:local"),
        bridgeApi.getConsolidationSettings(),
        bridgeApi.getMemoryModel(),
        readMemoryPages("expired", loadedCount.current.expired, lastLoaded.current.expired),
        bridgeApi.getRetentionSettings(),
      ]).then(([activeRead, proposedRead, extraction, injectionSettings, recallStats, activity, consolidation, model, retiredRead, retentionSettings]) => {
        if (!active || generation !== readGeneration.current) return;
        setRetiredList(retiredRead);
        setRetention(retentionSettings);
        setActiveList(activeRead);
        setBudget({ held: consolidation.heldRecords, max: consolidation.maxRecords });
        setDreamMode(consolidation.mode);
        setProposedList(proposedRead);
        setSelected(current => {
          const waiting = new Set(proposedRead.records.map(record => record.id));
          return new Set([...current].filter(id => waiting.has(id)));
        });
        setSettings(extraction);
        setInjection(injectionSettings.enabled);
        setStats(recallStats);
        setLog(activity);
        if (revision === modelRevision.current) setMemoryModel(model);
      }).catch(error => {
        // The generation gate covers the failure path too: a slow read that
        // errors after a newer one rendered must not toast over it.
        if (active && generation === readGeneration.current) onError(friendlyError(error, "Couldn't load your memories."));
      });
    };
    load();
    bridgeApi.getMemoryCapabilities().then(value => { if (active) setCapabilities(value); })
      .catch(error => { if (active) onError(friendlyError(error, "Couldn't check what memory can do here.")); });
    void bridgeApi.onMemoryChanged(() => load()).then(fn => {
      if (!active) { fn(); return; }
      off = fn;
    }).catch(error => { if (active) onError(friendlyError(error, "Couldn't watch for memory changes.")); });
    return () => { active = false; off?.(); };
  }, [onError, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const trimmed = body.trim();
  const bodyChars = bodyLength(body);
  const overLimit = bodyChars > MAX_MEMORY_BODY_CHARS;
  const visible = searchRecords(records ?? [], query).filter(record => !filter || record.kind === filter);
  const queueCount = proposedList?.total ?? 0;
  const full = budget !== undefined && budget.held >= budget.max;
  const fromReply = Boolean(initialBody) && editingId === null && body.length > 0;
  const statById = new Map((stats?.perRecord ?? []).map(stat => [stat.id, stat]));
  const injections = stats?.injectionsPerDay ?? [];
  const peakInjections = injections.length ? Math.max(...injections) : 0;
  const usedPct = stats && stats.activeRecords > 0 ? Math.round((stats.recalledRecords / stats.activeRecords) * 100) : null;
  const budgetPct = stats && stats.budgetCharsMax > 0 ? Math.round((stats.budgetCharsUsed / stats.budgetCharsMax) * 100) : 0;

  const act = async (work: () => Promise<unknown>, fallback = "Couldn't update your memory.") => {
    setBusy(true);
    try { await work(); }
    catch (error) { onError(friendlyError(error, fallback)); }
    finally { setBusy(false); }
  };
  /** One decision for every ticked proposal, in batches core accepts. */
  const review = (approving: boolean) => act(async () => {
    const ids = [...selected];
    const refused: string[] = [];
    for (let start = 0; start < ids.length; start += MEMORY_REVIEW_BATCH) {
      const batch = ids.slice(start, start + MEMORY_REVIEW_BATCH);
      const result = await bridgeApi.reviewMemoryRecords(approving ? batch : [], approving ? [] : batch);
      refused.push(...result.refused.map(refusal => refusal.reason));
    }
    setSelected(new Set());
    if (refused.length) onError(`${refused.length} of ${ids.length} could not be ${approving ? "approved" : "rejected"}. ${friendlyError(refused[0], "")}`.trim());
  }, approving ? "Couldn't approve those proposals." : "Couldn't reject those proposals.");
  const saveRetention = (proposalTtlDays: number, retireUnusedAfterDays: number | null) => act(async () => {
    setRetention(await bridgeApi.setRetentionSettings(proposalTtlDays, retireUnusedAfterDays));
  }, "Couldn't save the clean-up settings.");
  const toggleSelected = (id: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const save = () => act(async () => {
    if (editingId) {
      await bridgeApi.supersedeMemoryRecord(editingId, body, kind);
      setEditingId(null);
    } else {
      await bridgeApi.saveMemoryRecord(body, kind, undefined);
    }
    setBody("");
    setAdding(false);
  }, "Couldn't save the memory.");
  const beginEdit = (record: MemoryRecord) => {
    setEditingId(record.id);
    setBody(record.body);
    setKind(record.kind);
  };
  // The composer mounts where it is needed and takes focus as it arrives.
  const takeEditor = (node: HTMLTextAreaElement | null) => {
    if (node && editorRef.current !== node) node.focus();
    editorRef.current = node;
  };
  const cancelEdit = () => {
    setAdding(false);
    setEditingId(null);
    setBody("");
    setKind("preference");
  };
  const setMode = (mode: string) => act(async () => {
    setSettings(await bridgeApi.updateExtractionSettings(mode));
  }, "Couldn't change how memories are captured.");
  /** Store a pin, or clear it with neither half, and show the stored answer. */
  const saveMemoryModel = (harness?: string, model?: string) => act(async () => {
    try {
      const next = harness && model ? await bridgeApi.setMemoryModel(harness, model) : await bridgeApi.setMemoryModel();
      modelRevision.current += 1;
      setMemoryModel(next);
    } finally {
      // Saved or refused, the pickers go back to what is stored.
      setModelDraft(null);
    }
  }, "Couldn't change the memory model.");
  // A pin names both halves, so picking a harness only drafts it until a model
  // is chosen; "Use my new-chat model" clears the pin at once.
  const pickMemoryHarness = (harness: string) => {
    if (harness) {
      setModelDraft(harness);
    } else if (memoryModel?.pinned) {
      void saveMemoryModel();
    } else {
      setModelDraft(null);
    }
  };
  const pickMemoryModel = (model: string) => {
    if (pickedHarness && model) void saveMemoryModel(pickedHarness, model);
  };

  const pickedHarness = modelDraft ?? memoryModel?.pinned?.harness ?? "";
  const pickedModel = modelDraft === null ? memoryModel?.pinned?.model ?? "" : "";
  const models = adapters.find(adapter => adapter.id === pickedHarness)?.models ?? [];
  const composing = adding || editingId !== null || body.length > 0;
  const memoryCount = activeList?.total ?? 0;
  const allShownSelected = (proposed?.length ?? 0) > 0 && (proposed ?? []).every(record => selected.has(record.id));
  const totalInjections = injections.reduce((sum, value) => sum + value, 0);

  const composer = <section aria-label="Memory editor" className="mb-8 border-b border-foreground/8 pb-6">
    <SectionHeading title={editingId ? "Edit memory" : "Add a memory"} className="mb-2" />
    <Textarea
      ref={takeEditor}
      rows={3}
      placeholder="Add something Bridge should remember about you or how you work"
      value={body}
      disabled={busy}
      onChange={event => setBody(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && trimmed && !overLimit && !busy) {
          event.preventDefault();
          void save();
        } else if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          // Leave the composer, not the screen.
          event.stopPropagation();
          cancelEdit();
        }
      }}
      aria-label="New memory"
    />
    {fromReply && <p className="mt-2 text-meta text-muted-foreground">This is the whole reply. Cut it down to the one rule or fact worth keeping, then pick a kind.</p>}
    {overLimit && <p className="mt-2 text-meta text-destructive">Memories are capped at {MAX_MEMORY_BODY_CHARS} characters. Trim the text; nothing is clipped for you.</p>}
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <div className="w-36 shrink-0">
        <Choice label="Kind" value={kind} disabled={busy} onChange={setKind} options={KINDS.map(item => ({ value: item, label: KIND_LABEL[item] }))} />
      </div>
      <span className={cn("ml-auto shrink-0 text-meta tabular-nums", overLimit ? "text-destructive" : "text-muted-foreground")}>{bodyChars} / {MAX_MEMORY_BODY_CHARS}</span>
      <Button variant="ghost" disabled={busy} onClick={cancelEdit}>Cancel</Button>
      <Button disabled={busy || !trimmed || overLimit} onClick={() => void save()}>{editingId ? "Update" : "Save"}</Button>
    </div>
  </section>;

  const tabs = [
    { value: "pins" as const, label: "Memories", count: memoryCount || undefined },
    { value: "queue" as const, label: "Review", count: queueCount || undefined },
    { value: "taste" as const, label: "Taste", count: tasteWaiting || undefined },
    { value: "sessions" as const, label: "Sessions" },
    { value: "activity" as const, label: "Activity" },
    { value: "insights" as const, label: "Insights" },
  ];

  return <AppScreen app="memory" lead="tabs" actions={<>
    <label className="flex min-h-control cursor-pointer items-center gap-2.5 text-ui font-normal text-foreground/70">
      Use in new chats
      <Switch
        checked={injection ?? true}
        disabled={busy || injection === undefined}
        aria-label="Use active memory in new chats"
        onCheckedChange={next => {
          void act(async () => {
            const applied = await bridgeApi.setMemoryInjection(next);
            setInjection(applied.enabled);
          }, "Couldn't change whether new chats use memory.");
        }}
      />
    </label>
    <ToolbarSeparator />
    <Button onClick={() => { setTab("pins"); setAdding(true); editorRef.current?.focus(); }}><Plus aria-hidden="true" />Add memory</Button>
  </>}>
      <h1 className="sr-only">Memory</h1>
      <AppTabs label="Memory views" tabs={tabs} value={tab} onChange={setTab} className="mb-7" />
      {full && budget && <Alert role="status" variant="warning" className="mb-7">
        <CircleAlert aria-hidden="true" />
        <AlertTitle>Memory is full.</AlertTitle>
        <AlertDescription>
          <span>It holds <span className="tabular-nums">{budget.held}</span> of <span className="tabular-nums">{budget.max}</span> memories, so nothing new is saved or approved. Proposals still wait for you. Forget memories you no longer need, or let unused ones retire.</span>
        </AlertDescription>
        {(retiredList?.total ?? 0) > 0 && tab !== "pins" && <AlertAction><Button variant="ghost" onClick={() => { setTab("pins"); setShowRetired(true); }}>Retired {retiredList?.total}</Button></AlertAction>}
      </Alert>}
      {tab === "pins" && <div>
        {composing && composer}
        <MemoryCleanup found={suggestions} onError={onError} />
        <ScreenHeading title="Saved memories" className="mb-4" action={<>
          <SearchReveal label="Search memory" placeholder="Search memories" value={query} onChange={setQuery} />
          <FilterMenu<string> label="Filter by type" icon={ListFilter} value={filter ?? "all"} onChange={next => setFilter(next === "all" ? null : next)}
            options={[{ value: "all", label: "All types" }, ...KINDS.map(item => ({ value: item, label: KIND_PLURAL[item] }))]} />
        </>} />
        {records === undefined
          ? <div data-testid="memory-loading"><SkeletonRows label="Loading memories" rows={5} meta={false} trailing /></div>
          : visible.length === 0
          ? searching
            ? <PaneState icon={ListFilter} title={query.trim() ? "No memories match your search" : `No ${KIND_PLURAL[filter as Kind].toLowerCase()} yet`}
              action={<Button variant="outline" onClick={() => { setQuery(""); setFilter(null); }}>Show all memories</Button>}>{memoryCount} saved {memoryCount === 1 ? "memory" : "memories"} in all.</PaneState>
            : <PaneState icon={APP_GLYPHS.memory} title="Nothing remembered yet" action={!composing && <Button variant="outline" onClick={() => setAdding(true)}><Plus aria-hidden="true" />Add a memory</Button>}>Add a preference, fact or decision here, or use /pin in any chat.</PaneState>
          : <DataGrid label="Saved memories" columns="grid-cols-[minmax(6rem,1.3fr)_minmax(0,5fr)_minmax(5rem,1.2fr)_24px]">
            <DataGridHead><DataGridLabel>Type</DataGridLabel><DataGridLabel>Memory</DataGridLabel><DataGridLabel>Recalled</DataGridLabel><DataGridLabel srOnly>Details</DataGridLabel></DataGridHead>
            {visible.map(record => {
              const stat = statById.get(record.id);
              const open = openRecord === record.id;
              return <DataGridRow key={record.id} data-memory={record.id} active={editingId === record.id} className="min-h-16">
                <DataGridCell>{KIND_LABEL[record.kind as Kind] ?? record.kind}</DataGridCell>
                <DataGridCell><DataGridOpen expanded={open} onOpen={() => setOpenRecord(open ? null : record.id)}><span className={cn("font-normal", open ? "sr-only" : "block truncate")}>{record.body}</span></DataGridOpen>
                  {open && <span aria-hidden="true">{firstLine(record.body)}</span>}</DataGridCell>
                <DataGridCell>{(stat?.recalls ?? 0) > 0 ? `${stat!.recalls}×` : "Never"}</DataGridCell>
                <div role="cell" className="flex justify-end"><ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className={cn("shrink-0 text-foreground/50 transition-transform group-hover/row:text-foreground", open && "rotate-90")} /></div>
                {open && <MemoryDetail record={record} recalled={(stat?.recalls ?? 0) > 0 ? `${stat!.recalls}× in 14 days, last ${dayAge(stat!.lastRecalledDay)}` : "Not in the last 14 days"}
                  replaced={record.supersedes ? "Replaced an earlier memory" : undefined}
                  actions={<>
                    <Button variant="outline" aria-label="Edit" disabled={busy} onClick={() => beginEdit(record)}><PencilLine aria-hidden="true" />Edit</Button>
                    <Button variant="destructive-ghost" aria-label="Forget" disabled={busy} onClick={() => void act(() => bridgeApi.deleteMemoryRecord(record.id), "Couldn't forget that memory.")}><Trash2 aria-hidden="true" />Forget</Button>
                  </>} />}
              </DataGridRow>;
            })}
          </DataGrid>}
        {records !== undefined && !searching && activeList?.cursor && <ShowMore
          remaining={memoryCount - records.length}
          loading={loadingMore === "active"}
          disabled={loadingMore !== null}
          onClick={() => void showMore("active")}
        />}

        {retiredList !== undefined && retiredList.total > 0 && <section aria-label="Retired memories" className="mt-5">
          <Button variant="ghost" className="-ml-3" aria-expanded={showRetired} onClick={() => setShowRetired(value => !value)}>
            <Archive aria-hidden="true" />Retired<Count>{retiredList.total}</Count>
            <ChevronRight aria-hidden="true" className={cn("transition-transform", showRetired && "rotate-90")} />
          </Button>
          {showRetired && <>
            <p className="mt-2 mb-2 text-meta text-muted-foreground">Memories that expired or went unused. They no longer reach chats until you restore them.</p>
            <ul className="divide-y divide-foreground/8 border-y border-foreground/8">
              {retiredList.records.map(record => <li key={record.id} className="flex flex-wrap items-center gap-4 py-3.5">
                <div className="min-w-0 flex-1 basis-64">
                  <p className="whitespace-pre-wrap break-words text-ui leading-relaxed text-foreground/80">{record.body}</p>
                  <p className="mt-1 text-meta text-muted-foreground">
                    {KIND_LABEL[record.kind as Kind] ?? record.kind}
                    {record.validTo && <> · retired {relative(record.validTo)}</>}
                  </p>
                </div>
                <Button variant="outline" disabled={busy} onClick={() => void act(() => bridgeApi.restoreMemoryRecord(record.id), "Couldn't restore that memory.")}>Restore</Button>
              </li>)}
            </ul>
            {retiredList.cursor && <ShowMore
              remaining={retiredList.total - retiredList.records.length}
              loading={loadingMore === "expired"}
              disabled={loadingMore !== null}
              onClick={() => void showMore("expired")}
            />}
          </>}
        </section>}

        {capabilities && capabilities.providerNative.length > 0 && (
          <section className="mt-10">
            <SectionHeading title="Provider-owned memory" />
            <ul className="space-y-1.5">
              {capabilities.providerNative.map(item => (
                <li key={`${item.harness}:${item.command}`} className="flex flex-wrap items-baseline gap-x-2 text-ui text-muted-foreground">
                  <span className="font-mono text-muted-foreground">/{item.command}</span>
                  <span>{harnessLabel(item.harness)} · {item.description}. Stays on that provider.</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>}
      {tab === "queue" && <div className="space-y-10">
        <section>
          <h2 className="mb-3 text-body font-semibold text-foreground">When a chat goes quiet</h2>
          <div role="group" aria-label="Extraction mode" className="divide-y divide-foreground/8 border-y border-foreground/8">
            {MODES.map(mode => {
              const selected = settings?.mode === mode.id;
              return <RowButton
                key={mode.id}
                size="bare"
                shape="flush"
                aria-pressed={selected}
                disabled={busy}
                onClick={() => void setMode(mode.id)}
              >
                <span className="flex w-full items-start gap-3 py-3.5">
                  <span aria-hidden="true" className={cn("mt-0.75 grid size-3.5 shrink-0 place-items-center rounded-full border transition-colors", selected ? "border-foreground" : "border-foreground/25")}>
                    {selected && <span className="size-1.5 rounded-full bg-foreground" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-ui text-foreground">{mode.label}</span>
                    <span className="mt-1 block text-meta leading-relaxed text-muted-foreground">{mode.description}</span>
                  </span>
                </span>
              </RowButton>;
            })}
          </div>
          <p className="mt-2 text-meta text-faint">Invalid, unsafe, duplicate, or over-budget output is refused.</p>
        </section>
        <section>
          <div className="border-y border-foreground/8 py-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="min-w-0 flex-1 basis-48">
                <span className="block text-ui text-foreground">Memory model</span>
                <span className="mt-1 block text-meta leading-relaxed text-muted-foreground">Runs extraction after chats, nightly cleanup and automatic approval.</span>
              </span>
              <div className="w-44 shrink-0">
                <Choice
                  label="Memory harness"
                  value={pickedHarness}
                  disabled={busy}
                  onChange={pickMemoryHarness}
                  options={[{ value: "", label: "Use my new-chat model" }, ...adapters.map(adapter => ({ value: adapter.id, label: adapter.label }))]}
                />
              </div>
              <div className="w-44 shrink-0">
                <Choice
                  label="Memory model"
                  value={pickedModel}
                  disabled={busy || !pickedHarness}
                  onChange={pickMemoryModel}
                  options={[{ value: "", label: "Model…" }, ...models.map(model => ({ value: model.id, label: model.label ?? model.id }))]}
                />
              </div>
            </div>
            {memoryModel && <div className="mt-2 space-y-1 text-meta leading-relaxed">
              {memoryModel.resolved
                ? <p className="text-muted-foreground" data-testid="memory-model-source">
                  Using {memoryModelLabel(adapters, memoryModel.resolved.harness, memoryModel.resolved.model)}, {MEMORY_MODEL_SOURCE[memoryModel.resolved.source]}.
                </p>
                : <p className="text-warning">No memory job can run: none of these can run a tool-free turn. Pick a Claude model.</p>}
              {memoryModel.skipped.map(skip => <p key={`${skip.source}:${skip.harness}`} className="text-faint">
                Skipped {memoryModelLabel(adapters, skip.harness, skip.model)}, {MEMORY_MODEL_SOURCE[skip.source]}: {skip.reason}.
              </p>)}
            </div>}
          </div>
          {settings?.lastRun && (
            <p className="mt-2 text-meta tabular-nums text-faint">
              Last run {settings.lastRun.status} · {settings.lastRun.proposalCount} extracted{(settings.lastRun.knownCount ?? 0) > 0 && <> · {settings.lastRun.knownCount} already known</>} · {settings.lastRun.observedTokens} tokens · ${(settings.lastRun.spendMicrousd / 1_000_000).toFixed(4)}
            </p>
          )}
        </section>
        <section aria-label="Clean up">
          <div className="border-y border-foreground/8 py-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="min-w-0 flex-1 basis-48">
                <span className="block text-ui text-foreground">Clean up</span>
                <span className="mt-1 block text-meta leading-relaxed text-muted-foreground">Runs on its own, with no model. Pins you saved never retire, and anything retired can be restored.</span>
              </span>
              <div className="w-44 shrink-0">
                <Choice
                  label="Proposals expire after"
                  value={String(retention?.proposalTtlDays ?? 7)}
                  disabled={busy || !retention}
                  onChange={next => void saveRetention(Number(next), retention?.retireUnusedAfterDays ?? null)}
                  options={PROPOSAL_TTL_OPTIONS}
                />
              </div>
              <div className="w-44 shrink-0">
                <Choice
                  label="Retire unused memories after"
                  value={String(retention?.retireUnusedAfterDays ?? "never")}
                  disabled={busy || !retention}
                  onChange={next => void saveRetention(retention?.proposalTtlDays ?? 7, next === "never" ? null : Number(next))}
                  options={RETIRE_OPTIONS}
                />
              </div>
            </div>
          </div>
        </section>
        <section>
          <h2 className="mb-3 text-body font-semibold text-foreground">Waiting for review</h2>
          {proposed !== undefined && proposed.length === 0
            ? <p className="py-6 text-ui text-muted-foreground">
              Nothing to review. Candidates that need your approval land here.
            </p>
            : <>
              {proposed !== undefined && <p className="mb-2 text-meta text-faint">
                Proposals you don't review within {retention?.proposalTtlDays ?? 7} days expire.
                {retention && <> The queue holds <span className="tabular-nums">{retention.heldProposals}</span> of <span className="tabular-nums">{retention.maxProposals}</span>; when it is full, extraction waits.</>}
              </p>}
              {proposed !== undefined && <div className="mb-2 flex min-h-control flex-wrap items-center gap-2" role="toolbar" aria-label="Review selected proposals">
                <label className="flex cursor-pointer items-center gap-2 text-meta text-muted-foreground">
                  <Checkbox
                    checked={allShownSelected}
                    disabled={busy || proposed.length === 0}
                    onCheckedChange={() => setSelected(allShownSelected ? new Set() : new Set(proposed.map(record => record.id)))}
                    aria-label="Select all shown proposals"
                  />
                  {selected.size > 0
                    ? <span className="tabular-nums">{selected.size} selected</span>
                    : <span>Select all shown <span className="tabular-nums text-faint">{proposed.length} of {queueCount}</span></span>}
                </label>
                {selected.size > 0 && <div className="ml-auto flex items-center gap-1">
                  <Button variant="ghost" disabled={busy} onClick={() => void review(false)}>Reject selected</Button>
                  <Button disabled={busy} onClick={() => void review(true)}><Check size={12} aria-hidden="true" />Approve selected</Button>
                </div>}
              </div>}
              <ul className="divide-y divide-foreground/8 border-y border-foreground/8">
                {(proposed ?? []).map(record => (
                  <li key={record.id} className={cn("flex flex-wrap items-start gap-3 py-3.5 transition-colors", selected.has(record.id) && "bg-foreground/5")}>
                    <Checkbox
                      className="mt-1"
                      checked={selected.has(record.id)}
                      disabled={busy}
                      onCheckedChange={() => toggleSelected(record.id)}
                      aria-label={`Select proposal: ${record.body.slice(0, 80)}`}
                    />
                    <div className="min-w-0 flex-1 basis-64">
                      <p className="whitespace-pre-wrap break-words text-ui leading-relaxed text-foreground">{record.body}</p>
                      {record.supersedes && <p className="mt-1 break-words text-meta text-muted-foreground">
                        {replacedBody(record.supersedes) ? <>Replaces: {replacedBody(record.supersedes)}</> : "Replaces an earlier version"}
                      </p>}
                      <p className="mt-1 text-meta text-faint">
                        {KIND_LABEL[record.kind as Kind] ?? record.kind}
                        {record.provenance === "agent_proposal" && <> · proposed by an agent</>}
                        {record.confidenceBps != null && <> · {Math.round(record.confidenceBps / 100)}% confident</>}
                        {record.rationale && <> · {record.rationale}</>}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.rejectMemoryRecord(record.id), "Couldn't reject that proposal.")}>Reject</Button>
                      <Button disabled={busy} onClick={() => void act(() => bridgeApi.approveMemoryRecord(record.id), "Couldn't approve that proposal.")}><Check aria-hidden="true" />Approve</Button>
                    </div>
                  </li>
                ))}
              </ul>
              {proposedList?.cursor && <ShowMore
                remaining={queueCount - (proposed?.length ?? 0)}
                loading={loadingMore === "proposed"}
                disabled={loadingMore !== null}
                onClick={() => void showMore("proposed")}
              />}
            </>}
        </section>
      </div>}
      {tab === "activity" && <div className="space-y-10">
        <div className="grid gap-x-12 gap-y-8 @min-[540px]/main:grid-cols-2">
          <section>
            <h2 className="text-body font-semibold text-foreground">Recalls · 14 days</h2>
            <p className="mt-1 font-display text-title font-semibold tabular-nums tracking-tight text-foreground">{totalInjections}</p>
            <Sparkbars values={injections} className="mt-3" />
            <p className="mt-2 text-meta tabular-nums text-faint">peak {peakInjections} injections / day</p>
          </section>
          <section>
            <h2 className="text-body font-semibold text-foreground">Packet budget</h2>
            <p className="mt-1 font-display text-title font-semibold tabular-nums tracking-tight text-foreground">{budgetPct}%</p>
            <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-foreground/10" role="meter" aria-label="Packet budget" aria-valuenow={budgetPct} aria-valuemin={0} aria-valuemax={100}>
              <div className={cn("h-full rounded-full", budgetPct > 90 ? "bg-destructive" : "bg-foreground/70")} style={{ width: `${Math.min(100, budgetPct)}%` }} />
            </div>
            <p className="mt-2 text-meta tabular-nums text-faint">
              {stats?.budgetCharsUsed ?? 0} / {stats?.budgetCharsMax ?? 0} chars · refuses at capacity, never evicts
            </p>
          </section>
        </div>
        <section aria-label="Memory use">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-body font-semibold text-foreground">Memory use · 14 days</h2>
            <p className="text-meta tabular-nums text-faint">{stats?.packetsWithMemories ?? 0} of {stats?.packets ?? 0} packets carried a memory</p>
          </div>
          <p className="mt-1 font-display text-title font-semibold tabular-nums tracking-tight text-foreground">{usedPct === null ? "n/a" : `${usedPct}%`}</p>
          <p className="text-meta tabular-nums text-faint">
            {usedPct === null ? "No active memories yet." : `${stats?.recalledRecords ?? 0} of ${stats?.activeRecords ?? 0} active memories reached a prompt.`}
          </p>
          {(stats?.byKind.length ?? 0) > 0 && <ul className="mt-3 space-y-2" aria-label="Use by kind">
            {stats!.byKind.map(entry => (
              <li key={entry.kind}>
                <div className="mb-1 flex items-baseline justify-between gap-3 text-meta">
                  <span className="text-foreground">{KIND_PLURAL[entry.kind as Kind] ?? entry.kind}</span>
                  <span className="tabular-nums text-faint">{entry.recalled} of {entry.active} used · {entry.recalls} recalls</span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/10">
                  <div className="h-full rounded-full bg-foreground/70" style={{ width: `${entry.active === 0 ? 0 : Math.round((entry.recalled / entry.active) * 100)}%` }} />
                </div>
              </li>
            ))}
          </ul>}
          {(stats?.exclusions.length ?? 0) > 0 && <div className="mt-5 border-t border-foreground/8 pt-4">
            <p className="text-meta text-muted-foreground">Held back at the packet gate</p>
            <ul className="mt-1.5 space-y-1">
              {stats!.exclusions.map(item => (
                <li key={item.code} className="flex items-baseline justify-between gap-3 text-meta">
                  <span className="text-foreground">{EXCLUSION_LABEL[item.code] ?? item.code}</span>
                  <span className="tabular-nums text-faint">{item.count} {item.count === 1 ? "packet" : "packets"}</span>
                </li>
              ))}
            </ul>
          </div>}
          <p className="mt-3 text-meta text-faint">Counts what reached a prompt. It does not measure whether a memory helped.</p>
        </section>
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-body font-semibold text-foreground">Recent runs</h2>
            <div className="flex items-center gap-2">
              <div className="w-44">
                <Choice
                  label="Nightly cleanup"
                  value={dreamMode ?? "propose"}
                  options={DREAM_MODE_OPTIONS}
                  disabled={dreamMode === undefined || busy}
                  onChange={next => void act(async () => {
                    setDreamMode((await bridgeApi.updateConsolidationSettings(next)).mode);
                  }, "Couldn't change nightly cleanup.")}
                />
              </div>
              <Button variant="ghost" loading={dreamPending} disabled={dreamPending || memoryModel?.resolved == null} onClick={() => {
                setDreamPending(true);
                bridgeApi.startDream()
                  .catch(error => onError(friendlyError(error, "Couldn't start a dream.")))
                  .finally(() => setDreamPending(false));
              }}>Dream now</Button>
            </div>
          </div>
          <p className="mt-1 text-meta text-faint">Once a night the memory model merges duplicates, retires stale memories and, in Automatic mode, reviews proposals. Every change can be undone.</p>
          {log !== undefined && log.length === 0
            ? <p className="py-6 text-center text-meta text-faint">No extraction or consolidation runs yet.</p>
            : <ul className="mt-2 divide-y divide-border">
              {(log ?? []).map((entry, index) => entry.source === "consolidation" && entry.runId && entry.dream
                ? <DreamRun key={entry.runId} entry={entry} onError={onError} />
                : <li key={index} className="flex items-baseline gap-3 py-2 text-meta">
                  <span className="w-24 shrink-0 font-mono text-caption text-faint font-medium">{entry.source}</span>
                  <Tip label={runDetail(entry)}><span className="min-w-0 flex-1 truncate text-foreground">{runDetail(entry)}</span></Tip>
                  <span className="shrink-0 tabular-nums text-faint">{relative(entry.at)}</span>
                </li>
              )}
            </ul>}
        </section>
      </div>}
      {tab === "insights" && <MemoryInsights onError={onError} />}
      {tab === "sessions" && <MemorySessions onError={onError} />}
      {tab === "taste" && <TasteRules onError={onError} onCount={setTasteWaiting} />}
  </AppScreen>;
}

const EXCLUSION_LABEL: Record<string, string> = {
  unsafe_body: "Text the packet refuses to carry",
  over_budget: "Over the packet budget",
  conflict_group: "Conflicting with another memory",
  candidate_window_truncated: "Beyond the candidate window",
};

/** The first line of a memory, for a row whose full text is open under it. */
const firstLine = (body: string) => { const line = body.trim().split("\n")[0]; return line.length > 80 ? `${line.slice(0, 80)}…` : line; };

const PROVENANCE: Record<string, string> = { model_proposal: "Extracted from a chat", agent_proposal: "Proposed by an agent" };

/** A memory's whole record, under its row: the text as saved, where it came
 *  from, how sure the extraction was, and what can be done with it. */
function MemoryDetail({ record, recalled, replaced, actions }: { record: MemoryRecord; recalled: string; replaced?: string; actions: ReactNode }) {
  const facts: [string, string][] = [
    ["Source", PROVENANCE[record.provenance] ?? "Added by you"],
    ["Saved", new Date(record.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })],
    ...(record.confidenceBps != null ? [["Confidence", `${Math.round(record.confidenceBps / 100)}% confident`] as [string, string]] : []),
    ["Recalled", recalled],
    ...(replaced ? [["History", replaced] as [string, string]] : []),
  ];
  return <div data-memory-detail={record.id} className="relative z-10 col-span-full mt-1 pb-3">
    <p className="select-text whitespace-pre-wrap break-words rounded-control bg-foreground/4 px-4 py-3 text-ui leading-relaxed text-foreground">{record.body}</p>
    <div className="mt-3 flex flex-wrap items-center gap-x-8 gap-y-3">
      <dl className="flex min-w-0 flex-1 flex-wrap gap-x-8 gap-y-2 text-meta">
        {facts.map(([label, value]) => <div key={label}><dt className="text-foreground/60">{label}</dt><dd className="mt-0.5 text-foreground/80 tabular-nums">{value}</dd></div>)}
      </dl>
      <div className="flex shrink-0 items-center gap-1.5">{actions}</div>
    </div>
  </div>;
}

/** The next page of a memory list, sized to what is left. */
function ShowMore({ remaining, loading, disabled, onClick }: { remaining: number; loading: boolean; disabled: boolean; onClick: () => void }) {
  // While the page loads the label stays and shimmers: one loading state.
  return <Button
    variant="ghost"
    className="mt-2"
    loading={loading}
    disabled={disabled}
    onClick={onClick}
  >Show <span className="tabular-nums">{Math.min(MEMORY_PAGE_SIZE, Math.max(remaining, 1))}</span> more</Button>;
}

const DREAM_MODE_OPTIONS = [
  { value: "propose", label: "Nightly cleanup on" },
  { value: "off", label: "Nightly cleanup off" },
];

const PROPOSAL_TTL_OPTIONS = [3, 7, 14, 30].map(days => ({ value: String(days), label: `Expire after ${days} days` }));
const RETIRE_OPTIONS = [
  ...[30, 90, 180].map(days => ({ value: String(days), label: `Retire after ${days} days` })),
  { value: "never", label: "Never retire" },
];

/** One line for a settled run: what it did, or why it did not. */
function runDetail(entry: MemoryActivityEntry): string {
  if (entry.source === "retention") {
    const plural = entry.applied === 1 ? "" : "s";
    return entry.detail === "unused_retired"
      ? `Retired ${entry.applied} unused memor${entry.applied === 1 ? "y" : "ies"}`
      : `${entry.applied} unreviewed proposal${plural} expired`;
  }
  if (entry.source === "extraction" && entry.detail === "nothing_new") return "Nothing new to read";
  if (entry.status !== "completed") return entry.detail ? `${entry.status}: ${friendlyError(entry.detail, "The memory job hit an error.")}` : entry.status;
  if (entry.source === "extraction") {
    const written = `${entry.applied} ${entry.applied === 1 ? "proposal" : "proposals"} written`;
    return (entry.known ?? 0) > 0 ? `${written}, ${entry.known} already known` : written;
  }
  return `${entry.applied} applied, ${entry.refused} refused${entry.detail ? ` · ${entry.detail}` : ""}`;
}

/** Day buckets run 0 = 13 days ago … 13 = today. */
function dayAge(day: number): string {
  return day >= 13 ? "today" : `${13 - day}d ago`;
}

/** A compact choice from a short list. The caller's wrapper sets the width. */
function Choice({ label, value, options, onChange, disabled }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const selected = options.find(option => option.value === value);
  return <Select value={value} disabled={disabled} onValueChange={next => { if (next !== null) onChange(next); }}>
    <SelectTrigger size="sm" aria-label={label} className="min-w-0">
      <span className="min-w-0 flex-1 truncate">{selected?.label ?? value}</span>
    </SelectTrigger>
    <SelectPopup alignItemWithTrigger={false}>
      {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
    </SelectPopup>
  </Select>;
}

/** A tiny achromatic bar sparkline. `values` are non-negative counts; the
 *  tallest bar is full height. Pure presentation, no axis. */
function Sparkbars({ values, className }: { values: number[]; className?: string }) {
  const max = values.length ? Math.max(1, ...values) : 1;
  return (
    <div className={cn("flex h-8 items-end gap-0.75", className)} aria-hidden="true">
      {values.map((value, index) => (
        <div
          key={index}
          className={cn("min-h-[2px] flex-1 rounded-sm", value > 0 ? "bg-foreground/60" : "bg-foreground/10")}
          style={{ height: `${Math.round((value / max) * 100)}%` }}
        />
      ))}
    </div>
  );
}
