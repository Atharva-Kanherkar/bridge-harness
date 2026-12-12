import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Radio } from "@base-ui/react/radio";
import { Check, CornerDownLeft, Import, ListFilter, Plus, Search, SlidersHorizontal, WandSparkles, Waypoints, Workflow as WorkflowIcon, X } from "lucide-react";
import { MAX_WORKFLOW_IMPORT_BYTES, WORKFLOW_IMPORT_TOO_LARGE, bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CloudOwner, ForkSessionResult, Project, Workflow, WorkflowDefinition, WorkflowDraft, WorkflowImportResult, WorkflowOptions, WorkflowRun, WorkflowSettingsSnapshot, WorkflowSummary, WorkflowTemplate } from "../protocol/generated/protocol";
import { openExternalUrl } from "../externalLinks";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScreenHeading } from "./ui/screen";
import { AppTabs } from "@/components/ui/app-tabs";
import { AppToolbar, ToolbarSeparator, type AppCrumb } from "@/components/ui/app-toolbar";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { AutomationsPanel } from "./AutomationsPanel";
import { WorkflowDetail, WorkflowDetailActions, type WorkflowDetailProps } from "./workflows/WorkflowDetail";
import { WorkflowEditor, type EditorSubmit } from "./workflows/WorkflowEditor";
import { CLAUDE_CONNECTORS_URL, WorkflowRunView } from "./workflows/WorkflowRunView";
import { ACTIVE_RUN_STATUSES, costLine, triggerSummary } from "./workflows/format";
import { WorkflowTemplates } from "./workflows/WorkflowTemplates";
import { ErrorNote, ownerLabel, shareErrorText, writableTeams } from "./workflows/parts";
import { LIBRARY_FILTERS, WorkflowLibrary, filterLibrary, type LibraryFilter } from "./workflows/WorkflowLibrary";
import { RadioGroup } from "@/components/ui/radio-group";
import { WorkflowInbox } from "./workflows/WorkflowInbox";
import { needsYouCount } from "./workflows/notify";
import { RowButton } from "@/components/ui/row";
import { Checkbox } from "@/components/ui/checkbox";
import { SkeletonRows } from "@/components/ui/skeleton";
import { useNow } from "../useNow";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

type Tab = "workflows" | "templates" | "inbox" | "native";
type Editing = { workflow: Workflow | null; initial?: WorkflowDefinition | null; notes?: string[] } | null;

const requestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);

export { connectorTrouble } from "./workflows/WorkflowLibrary";

/** Each queued run's place in line, oldest first. */
export function queuePositions(runs: WorkflowRun[]): Map<string, number> {
  const queued = runs.filter(run => run.status === "queued" && !run.sessionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return new Map(queued.map((run, index) => [run.id, index + 1]));
}

export function WorkflowsScreen({ projects, onContinueInChat, initialTab = "workflows", initialDraft = null, onDraftOpened, focusRun = null, onRunFocused }: {
  projects: Project[];
  onContinueInChat: (result: ForkSessionResult) => void;
  initialTab?: Tab;
  /** A draft made elsewhere (Save as workflow), opened in the editor once. */
  initialDraft?: WorkflowDraft | null;
  onDraftOpened?: () => void;
  /** A run to open on arrival (from Mission Control or a notification). */
  focusRun?: { workflowId: string; runId: string } | null;
  onRunFocused?: () => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [rows, setRows] = useState<WorkflowSummary[] | null>(null);
  const [options, setOptions] = useState<WorkflowOptions | null>(null);
  const [selected, setSelected] = useState<Workflow | null>(null);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [openRun, setOpenRun] = useState<WorkflowRun | null>(null);
  const [editing, setEditing] = useState<Editing>(() => initialDraft ? { workflow: null, initial: initialDraft.definition, notes: initialDraft.notes } : null);
  const [settings, setSettings] = useState<WorkflowSettingsSnapshot | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [allRuns, setAllRuns] = useState<WorkflowRun[]>([]);
  const [describe, setDescribe] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<WorkflowImportResult | null>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const wasSearching = useRef(false);
  // Opening or dismissing search moves focus. Remounting the library when
  // switching tabs must leave focus on the tab, even with an active query.
  useLayoutEffect(() => {
    if (searchOpen) searchInput.current?.focus();
    else if (wasSearching.current) searchButton.current?.focus();
    wasSearching.current = searchOpen;
  }, [searchOpen]);
  const importInput = useRef<HTMLInputElement>(null);
  const describeField = useRef<HTMLInputElement>(null);
  const importToken = useRef(0);
  const importRun = useRef(0);
  // A layout effect runs in the same commit as the change, before an import
  // that was waiting can resolve and read the token.
  useLayoutEffect(() => {
    importToken.current += 1;
  }, [editing, selected?.id, tab]);
  const [refreshing, setRefreshing] = useState(false);
  const selectedId = useLatest(selected?.id ?? null);
  const now = useNow(60_000);
  // The draft box's long example needs the wide layout; the scroll area is as
  // wide as main, which the container queries below measure too.
  const scroller = useRef<HTMLDivElement>(null);
  const wide = useWiderThan(scroller, 760);
  const [owners, setOwners] = useState<CloudOwner[]>([]);
  const [sharing, setSharing] = useState<Workflow | null>(null);
  const [shareTeamId, setShareTeamId] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareFailure, setShareFailure] = useState<string | null>(null);
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  // Only teams whose workflows the person can edit and delete afterwards.
  const teams = writableTeams(owners);
  // The workflow that was open when it left this Mac (a team removed the
  // person, or the team deleted it): its open run stays readable.
  const [removedId, setRemovedId] = useState<string | null>(null);

  // The teams a workflow can be shared with, read only while Workflows sync
  // is on: with sync off, sharing is refused anyway and Bridge Cloud is not
  // asked anything.
  useEffect(() => {
    let ticket = 0;
    const loadOwners = async () => {
      const request = ++ticket;
      try {
        const status = await bridgeApi.syncStatus();
        if (request !== ticket) return;
        const next = status.available && status.collections.some(entry => entry.collection === "workflow" && entry.enabled)
          ? (await bridgeApi.listCloudOwners()).owners
          : [];
        if (request === ticket) setOwners(next);
      } catch {
        if (request === ticket) setOwners([]);
      }
    };
    void loadOwners();
    const stop = bridgeApi.onAccountChanged(() => {
      setOwners([]);
      void loadOwners();
    });
    return () => { ticket += 1; void stop.then(unlisten => unlisten()).catch(() => undefined); };
  }, []);

  const refreshList = useCallback(async (): Promise<WorkflowSummary[] | null> => {
    try {
      const [list, recent] = await Promise.all([bridgeApi.listWorkflows(), bridgeApi.listWorkflowRuns({ limit: 100 })]);
      setAllRuns(recent.runs);
      setRows(list.workflows);
      return list.workflows;
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't load the workflows."));
      setRows(current => current ?? []);
      return null;
    }
  }, []);

  const refreshSelected = useCallback(async (workflowId: string) => {
    const [snapshot, history] = await Promise.all([
      bridgeApi.getWorkflow(workflowId),
      bridgeApi.listWorkflowRuns({ workflowId, limit: 20 }),
    ]);
    setSelected(snapshot.workflow);
    setRemovedId(current => current === workflowId ? null : current);
    setRuns(history.runs);
    setOpenRun(current => current ? history.runs.find(run => run.id === current.id) ?? current : current);
  }, []);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- refreshList sets state only from its answer, after an await
    void refreshList();
    bridgeApi.workflowOptions().then(setOptions).catch(reason => setError(friendlyError(reason, "Couldn't load the workflow options.")));
    bridgeApi.readWorkflowSettings().then(setSettings).catch(() => {});
  }, [refreshList]);

  useEffect(() => {
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const follow = () => {
      const id = selectedId.current;
      void refreshList().then(list => {
        // Gone from the list: the open run keeps what it was last sent.
        if (id && list && !list.some(row => row.id === id)) setRemovedId(id);
        else if (id) void refreshSelected(id).catch(() => {});
      });
    };
    // A run's change carries the whole run: the open one takes it at once,
    // even if its workflow is deleted right after (a removed member's run).
    const followRun = ({ run }: { run: WorkflowRun }) => {
      setOpenRun(current => current?.id === run.id ? run : current);
      follow();
    };
    void bridgeApi.onWorkflowsChanged(follow).then(stop => disposed ? stop() : unlisten.push(stop));
    void bridgeApi.onWorkflowRunChanged(followRun).then(stop => disposed ? stop() : unlisten.push(stop));
    // A team's workflows are there only for the signed-in person who belongs
    // to the team: signing out, or in as someone else, changes the list.
    const account = bridgeApi.onAccountChanged(follow);
    return () => {
      disposed = true;
      unlisten.forEach(stop => stop());
      void account.then(stop => stop()).catch(() => undefined);
    };
  }, [refreshList, refreshSelected, selectedId]);

  // A drafted workflow opens in the editor before it paints; telling the
  // parent it was taken is the parent's state, so that waits for the commit.
  useResetOnChange([initialDraft], () => {
    if (!initialDraft) return;
    setEditorError(null);
    setSelected(null);
    setEditing({ workflow: null, initial: initialDraft.definition, notes: initialDraft.notes });
  });
  useEffect(() => {
    if (initialDraft) onDraftOpened?.();
  }, [initialDraft, onDraftOpened]);

  const draftFromText = async () => {
    const text = describe.trim();
    if (!text) {
      describeField.current?.focus();
      return;
    }
    setDrafting(true);
    setError(null);
    try {
      const { draft } = await bridgeApi.draftWorkflowFromText(text);
      setEditorError(null);
      setEditing({ workflow: null, initial: draft.definition, notes: draft.notes });
      setDescribe("");
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't draft a workflow from that description."));
    } finally {
      setDrafting(false);
    }
  };

  const openDraft = (draft: WorkflowDraft) => {
    setEditorError(null);
    setSelected(null);
    setEditing({ workflow: null, initial: draft.definition, notes: draft.notes });
  };

  // An n8n or Zapier export becomes drafts; nothing is saved until Save.
  // `importToken` moves on whenever the screen does (an editor opens, a
  // workflow or tab is chosen) and when another import starts, so a result
  // that arrives late is dropped instead of replacing what the person opened.
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    const token = ++importToken.current;
    const run = ++importRun.current;
    const current = () => importToken.current === token;
    setError(null);
    setImported(null);
    if (file.size > MAX_WORKFLOW_IMPORT_BYTES) {
      setError(WORKFLOW_IMPORT_TOO_LARGE);
      return;
    }
    setImporting(true);
    try {
      const result = await bridgeApi.draftWorkflowFromImport(await file.text());
      if (!current()) return;
      if (result.drafts.length === 1) openDraft(result.drafts[0].draft);
      else setImported(result);
    } catch (reason) {
      if (current()) setError(friendlyError(reason, "Couldn't import that file."));
    } finally {
      if (importRun.current === run) setImporting(false);
    }
  };

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refreshList();
      if (selectedId.current) await refreshSelected(selectedId.current);
    } catch (reason) {
      setError(friendlyError(reason, "Something went wrong with the workflow. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const open = (id: string) => void act(() => refreshSelected(id));
  // Opening a run reads it (see the effect below): the inbox and the sidebar
  // count stop asking.
  const openRunOf = useCallback(async (run: WorkflowRun) => {
    await refreshSelected(run.workflowId);
    setOpenRun(run);
  }, [refreshSelected]);

  // A finished run that is open has been seen: opened from a list, or watched
  // until it finished.
  useEffect(() => {
    if (!openRun?.unread || ACTIVE_RUN_STATUSES.includes(openRun.status)) return;
    const id = openRun.id;
    void bridgeApi.markWorkflowRunsRead([id]).then(() => {
      setOpenRun(current => current?.id === id ? { ...current, unread: false } : current);
      setAllRuns(current => current.map(candidate => candidate.id === id ? { ...candidate, unread: false } : candidate));
    }).catch(() => {});
  }, [openRun?.id, openRun?.unread, openRun?.status]);

  useEffect(() => {
    if (!focusRun) return;
    bridgeApi.listWorkflowRuns({ workflowId: focusRun.workflowId, limit: 50 })
      .then(({ runs: found }) => {
        const run = found.find(candidate => candidate.id === focusRun.runId);
        if (run) void openRunOf(run);
      })
      .catch(reason => setError(friendlyError(reason, "Couldn't open that workflow run.")))
      .finally(() => onRunFocused?.());
  }, [focusRun, onRunFocused, openRunOf]);
  const runWorkflow = (workflowId: string, dryRun: boolean) => act(async () => {
    const result = await bridgeApi.runWorkflow(workflowId, requestId(), dryRun);
    await refreshSelected(workflowId);
    setOpenRun(result.run);
  });

  // "Copy to personal": the copy is the person's own, approved by nobody, and
  // opens at once so they can review and approve it.
  // Not through `act`: it would refresh the shared workflow again, by the id
  // the screen held before this render.
  const copyToPersonal = async (workflowId: string) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await bridgeApi.copyWorkflowToPersonal(workflowId);
      setOpenRun(null);
      await refreshList();
      await refreshSelected(saved.workflow.id);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't copy the workflow."));
    } finally {
      setBusy(false);
    }
  };

  const openShare = (workflow: Workflow) => {
    setSharing(workflow);
    setShareTeamId(teams[0]?.id ?? "");
    setShareFailure(null);
    setShareNotice(null);
  };
  const confirmShare = async () => {
    if (!sharing || !shareTeamId) return;
    setShareBusy(true);
    setShareFailure(null);
    try {
      const result = await bridgeApi.shareWorkflow(sharing.id, shareTeamId);
      setSharing(null);
      setShareNotice(`Shared with ${result.teamName}. Your own workflow is unchanged.`);
      await refreshList();
    } catch (reason) {
      setShareFailure(shareErrorText(reason));
    } finally {
      setShareBusy(false);
    }
  };

  const refreshConnectors = async () => {
    setRefreshing(true);
    try {
      setOptions(await bridgeApi.refreshWorkflowConnectors());
    } catch (reason) {
      setEditorError(friendlyError(reason, "Couldn't refresh the connectors."));
    } finally {
      setRefreshing(false);
    }
  };

  // Try a template: save it unapproved (nothing runs on its own) and dry-run
  // it, so the person sees what it would do before approving anything.
  const tryTemplate = (template: WorkflowTemplate) => act(async () => {
    const saved = await bridgeApi.saveWorkflow(null, template.definition);
    let event = null;
    if (template.definition.trigger.kind === "event") {
      const preview = await bridgeApi.previewWorkflowTrigger(template.definition.trigger).catch(() => null);
      event = preview?.samples[0] ?? null;
    }
    const result = await bridgeApi.runWorkflow(saved.workflow.id, requestId(), true, event);
    await refreshList();
    await refreshSelected(saved.workflow.id);
    setTab("workflows");
    setOpenRun(result.run);
  });

  const customizeTemplate = (template: WorkflowTemplate) => {
    const notes = [
      ...template.missing.map(app => `Connect ${app[0].toUpperCase()}${app.slice(1)} in Claude first; until then this workflow cannot reach it.`),
      ...(template.needsProject ? ["Choose the project it works on."] : []),
    ];
    setEditorError(null);
    setSelected(null);
    setEditing({ workflow: null, initial: template.definition, notes });
  };

  const submitEditor = async ({ definition, approve, dryRun, event }: EditorSubmit) => {
    setBusy(true);
    setEditorError(null);
    try {
      const saved = await bridgeApi.saveWorkflow(editing?.workflow?.id ?? null, definition);
      let workflow = saved.workflow;
      if (approve && saved.needsApproval) workflow = (await bridgeApi.approveWorkflow(workflow.id, workflow.revisionId)).workflow;
      setEditing(null);
      await refreshList();
      await refreshSelected(workflow.id);
      if (dryRun) {
        const result = await bridgeApi.runWorkflow(workflow.id, requestId(), true, event ?? null);
        setOpenRun(result.run);
      }
    } catch (reason) {
      setEditorError(friendlyError(reason, "Couldn't save the workflow."));
    } finally {
      setBusy(false);
    }
  };

  const projectName = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const newWorkflow = () => { setEditorError(null); setEditing({ workflow: null }); };
  const backToLibrary = () => { setOpenRun(null); setSelected(null); };
  const needsYouRuns = needsYouCount(allRuns);
  const visible = rows ? filterLibrary(rows, query, filter) : null;
  const filtered = query.trim() !== "" || filter !== "all";
  const clearFilters = () => { setQuery(""); setSearchOpen(false); setFilter("all"); };

  const removed = selected !== null && removedId === selected.id;
  let body;
  let crumbs: AppCrumb[] = [];
  let actions: ReactNode = null;
  if (selected && openRun) {
    crumbs = [{ label: "Library", onClick: backToLibrary }, { label: selected.definition.name, onClick: () => setOpenRun(null) }];
    body = <WorkflowRunView workflow={selected} run={openRun} removed={removed} onBack={() => setOpenRun(null)} onContinue={onContinueInChat} queuePosition={queuePositions(allRuns).get(openRun.id) ?? null}/>;
  } else if (selected && !removed) {
    const summary = rows?.find(row => row.id === selected.id);
    crumbs = [{ label: "Library", onClick: backToLibrary }];
    const detail: WorkflowDetailProps = {
      workflow: selected, runs, projects, nextRunAt: summary?.nextRunAt ?? null, busy,
      estimatedCost: costLine(summary?.averageRunCostMicrousd, summary?.monthlyCostEstimateMicrousd),
      onBack: () => setSelected(null),
      onRun: dryRun => void runWorkflow(selected.id, dryRun),
      onToggle: () => void act(() => bridgeApi.setWorkflowEnabled(selected.id, !selected.enabled)),
      onApprove: () => void act(() => bridgeApi.approveWorkflow(selected.id, selected.revisionId)),
      onEdit: () => { setEditorError(null); setEditing({ workflow: selected }); },
      onDelete: () => setConfirmDelete(true),
      onCopy: () => void copyToPersonal(selected.id),
      onRevoke: identity => void act(() => bridgeApi.revokeAlwaysAllow(selected.id, identity)),
      onShare: teams.length > 0 ? () => openShare(selected) : undefined,
      onOpenRun: run => void act(() => openRunOf(run)),
    };
    actions = <WorkflowDetailActions {...detail}/>;
    body = <WorkflowDetail {...detail}/>;
  } else {
    actions = <>
      <Button variant="toolbar" size="icon-toolbar" aria-label="Workflow settings" tooltip="Workflow settings" onClick={() => setSettingsOpen(true)}><SlidersHorizontal strokeWidth={1.6}/></Button>
      <ToolbarSeparator/>
      <Button variant="toolbar-primary" size="toolbar" disabled={busy} onClick={newWorkflow}><Plus strokeWidth={1.6}/>New workflow</Button>
    </>;
    body = <>
      <ScreenHeading title="Library" action={<>
        {tab === "workflows" && (searchOpen
          ? <LibrarySearch inputRef={searchInput} value={query} onChange={setQuery} onClose={() => { setQuery(""); setSearchOpen(false); }}/>
          : <Button ref={searchButton} variant="toolbar" size="icon-toolbar" aria-label="Search workflows" tooltip="Search" onClick={() => setSearchOpen(true)}><Search strokeWidth={1.6}/></Button>)}
        {tab === "workflows" && <FilterMenu value={filter} onChange={setFilter}/>}
        <Button variant="toolbar-outline" size="toolbar" loading={importing} tooltip="Import an n8n or Zapier export" onClick={() => importInput.current?.click()}><Import strokeWidth={1.6}/>Import</Button>
        <input ref={importInput} type="file" accept=".json,application/json" className="hidden" aria-label="Choose an n8n or Zapier export"
          onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void importFile(file); }}/>
      </>}/>
      <form className="mb-4 flex h-11 items-center gap-3 rounded-app-field border border-foreground/12 bg-foreground/3 pr-2.5 pl-4 text-ui" onSubmit={event => { event.preventDefault(); void draftFromText(); }}>
        <WandSparkles size={16} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/68"/>
        <Input ref={describeField} unstyled size="bare" look="app-field" className="min-w-0 flex-1" aria-label="Describe a job" value={describe} onChange={event => setDescribe(event.target.value)} disabled={drafting}
          placeholder={wide ? "Describe a workflow, like “Summarize open issues every Friday”" : "Describe a job to automate"}/>
        <Button variant="toolbar-tinted" size="toolbar" type="submit" loading={drafting} tooltip="Draft a workflow from this"><CornerDownLeft strokeWidth={1.6}/>Draft</Button>
      </form>
      {imported && <section aria-label="Imported workflows" className="mb-4 overflow-hidden rounded-app-field border border-foreground/12">
        <div className="flex items-center gap-2 py-2 pr-2.5 pl-4">
          <p className="min-w-0 flex-1 text-meta text-foreground/70">{imported.drafts.length} workflows from {imported.format === "zapier" ? "Zapier" : "n8n"}. Open each to review it; nothing is saved until you save it.</p>
          <Button variant="toolbar" size="icon-toolbar" tooltip="Dismiss" aria-label="Dismiss imported workflows" onClick={() => setImported(null)}><X strokeWidth={1.6}/></Button>
        </div>
        <div className="divide-y divide-foreground/8 border-t border-foreground/8">{imported.drafts.map((item, index) => (
          <RowButton key={`${index}-${item.sourceName}`} size="bare" tone="plain" shape="flush" className="w-full" onClick={() => openDraft(item.draft)}>
            <span className="flex min-w-0 flex-1 items-center gap-3 px-4 py-2.5">
              <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{item.sourceName}</span>
              <span className="shrink-0 text-meta text-foreground/65">{triggerSummary(item.draft.definition.trigger)} · {item.draft.notes.length} {item.draft.notes.length === 1 ? "note" : "notes"}</span>
            </span>
          </RowButton>
        ))}</div>
      </section>}
      <AppTabs label="Workflows sections" value={tab} onChange={setTab} tabs={[
        { value: "workflows", label: "All", count: rows?.length },
        { value: "inbox", label: "Inbox", count: needsYouRuns > 0 ? needsYouRuns : undefined, countLabel: needsYouRuns > 0 ? `${needsYouRuns} need you` : undefined },
        { value: "templates", label: "Templates" },
        { value: "native", label: "Native schedules" },
      ]}/>
      {tab === "native" ? <div className="mt-4"><AutomationsPanel embedded/></div>
        : tab === "templates" ? <WorkflowTemplates busy={busy} onTry={template => void tryTemplate(template)} onCustomize={customizeTemplate}/>
        : tab === "inbox" ? <WorkflowInbox runs={allRuns} names={new Map((rows ?? []).map(row => [row.id, row.name]))} onOpenRun={run => void act(() => openRunOf(run))} onChanged={() => void refreshList()}/>
        : visible === null
        ? <SkeletonRows label="Loading workflows" rows={4} lead="icon" trailing className="mt-4" />
        : rows?.length === 0
          ? <div className="mt-6 flex flex-col items-center rounded-app-field border border-dashed border-foreground/14 px-6 py-12 text-center">
            <div className="flex size-11 items-center justify-center rounded-app border border-foreground/10 bg-foreground/4 text-foreground/68"><WorkflowIcon size={18} strokeWidth={1.6}/></div>
            <h2 className="mt-4 text-message font-semibold text-foreground">Automate a job you do every day</h2>
            <Button variant="toolbar-primary" size="toolbar" className="mt-5" onClick={newWorkflow}><Plus strokeWidth={1.6}/>New workflow</Button>
          </div>
          : visible.length === 0 && filtered
            ? <div role="status" className="mt-10 flex flex-col items-center gap-3 text-center">
              <p className="text-ui wrap-anywhere text-foreground/70">No workflows match{query.trim() ? ` “${query.trim()}”` : ""}{filter !== "all" ? ` in ${LIBRARY_FILTERS.find(entry => entry.value === filter)?.label}` : ""}.</p>
              <Button variant="toolbar-outline" size="toolbar" onClick={clearFilters}>Clear filters</Button>
            </div>
            : <WorkflowLibrary rows={visible} projectName={projectName} now={now} busy={busy} onOpen={open}
              onRun={id => void runWorkflow(id, false)} onReconnect={() => void openExternalUrl(CLAUDE_CONNECTORS_URL)}/>}
    </>;
  }

  return <div className="flex h-full min-h-0 flex-col">
    <AppToolbar icon={Waypoints} name="Workflows" crumbs={crumbs}>{actions}</AppToolbar>
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto w-full max-w-page-wide px-4 pt-7 pb-12 @min-[540px]/main:px-6 @min-[760px]/main:px-8">
    {body}
    {removed && !openRun && <p role="status" className="mt-3 rounded-panel border border-border bg-card px-4 py-2.5 text-caption text-foreground">That workflow is no longer on this Mac.</p>}
    {shareNotice && <p role="status" className="mt-3 rounded-panel border border-border bg-card px-4 py-2.5 text-caption text-foreground">{shareNotice}</p>}
    <ErrorNote message={error}/>
    <WorkflowEditor key={editing ? (editing.workflow?.revisionId ?? (editing.initial ? `draft-${editing.initial.name}` : "new")) : "closed"} open={!!editing} workflow={editing?.workflow ?? null} initial={editing?.initial ?? null} notes={editing?.notes ?? []}
      options={options} projects={projects} busy={busy} error={editorError} onCancel={() => setEditing(null)} onSubmit={submit => void submitEditor(submit)}
      onRefreshConnectors={() => void refreshConnectors()} refreshing={refreshing}/>
    <Dialog open={confirmDelete} onOpenChange={next => { if (!next && !busy) setConfirmDelete(false); }}>{confirmDelete && selected && <DialogContent showCloseButton={!busy}>
      <DialogHeader><DialogTitle>{selected.owner ? "Delete this workflow for the team?" : "Delete this workflow?"}</DialogTitle><DialogDescription>{selected.owner
        ? `It is removed from ${ownerLabel(selected.owner)} for every member, with each member's runs of it. Copies members made to personal stay.`
        : "Its runs and their record go too. Chats you continued from a run stay."}</DialogDescription></DialogHeader>
      <DialogPanel><p className="rounded-panel border border-border bg-muted p-3 text-caption text-foreground">{selected.definition.name}</p></DialogPanel>
      <DialogFooter><Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void act(async () => {
        await bridgeApi.deleteWorkflow(selected.id);
        setConfirmDelete(false);
        setSelected(null);
      })}>Delete</Button></DialogFooter>
    </DialogContent>}</Dialog>
    <Dialog open={Boolean(sharing)} onOpenChange={next => { if (!next && !shareBusy) setSharing(null); }}>
      <DialogContent aria-label="Share workflow with team" className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Share workflow with team</DialogTitle>
          <DialogDescription>The team gets the definition only. Each member approves it for themselves and runs it with their own connectors. Your workflow stays as it is.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 px-6 pb-2">
          {sharing && <p className="rounded-md border border-border bg-background px-3 py-2 text-caption text-foreground">{sharing.definition.name}</p>}
          <RadioGroup aria-label="Choose a team" value={shareTeamId} onValueChange={setShareTeamId} disabled={shareBusy}>
            <div className="grid gap-1.5">
              {teams.map(team => {
                const parent = team.parentOwnerId ? owners.find(owner => owner.id === team.parentOwnerId) : undefined;
                const chosen = shareTeamId === team.id;
                return <Radio.Root key={team.id} value={team.id} nativeButton
                  render={<Button variant={chosen ? "secondary" : "outline"} size="lg" className="w-full justify-between text-left" />}>
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="truncate font-medium">{team.name}</span>
                    {parent && <span className="truncate text-caption text-muted-foreground">{parent.name}</span>}
                  </span>
                  {chosen && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
                </Radio.Root>;
              })}
            </div>
          </RadioGroup>
          {shareFailure && <p role="alert" className="text-caption text-destructive">{shareFailure}</p>}
        </div>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={shareBusy} onClick={() => setSharing(null)}>Cancel</Button>
          <Button loading={shareBusy} disabled={!shareTeamId} onClick={() => void confirmShare()}>Share with team</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <WorkflowSettingsDialog open={settingsOpen} snapshot={settings} onClose={() => setSettingsOpen(false)} onSaved={next => { setSettings(next); void refreshList(); }}/>
  </div></div></div>;
}

/** Whether `ref`'s element is at least `width` px wide, following resizes. */
function useWiderThan(ref: RefObject<HTMLElement>, width: number): boolean {
  const [wider, setWider] = useState(true);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () => setWider(node.clientWidth >= width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, width]);
  return wider;
}

/** The library's search, opened from its icon: narrows by name as you type; Escape clears and closes it. */
function LibrarySearch({ inputRef, value, onChange, onClose }: { inputRef: RefObject<HTMLInputElement>; value: string; onChange: (value: string) => void; onClose: () => void }) {
  return <div className="flex h-[29px] w-56 items-center gap-2 rounded-app border border-foreground/14 pr-1 pl-2.5 text-ui focus-within:border-foreground/30">
    <Search size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/68"/>
    <Input unstyled size="bare" look="app-field" className="min-w-0 flex-1" aria-label="Search workflows" placeholder="Search workflows" ref={inputRef} value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); } }}/>
    {/* Collapsing on blur moves Filter and Import between pointer down and click. */}
    <Button variant="inherit" size="icon-2xs" aria-label={value ? "Clear search" : "Close search"} onClick={onClose}><X strokeWidth={1.6}/></Button>
  </div>;
}

/** Filter: which workflows the library lists, by state. */
function FilterMenu({ value, onChange }: { value: LibraryFilter; onChange: (value: LibraryFilter) => void }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 180, height: 220 });
  const current = LIBRARY_FILTERS.find(entry => entry.value === value);
  return <>
    <Button ref={menu.triggerRef} variant={value === "all" ? "toolbar" : "toolbar-tinted"} size="toolbar" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>
      <ListFilter strokeWidth={1.6}/>{value === "all" ? "Filter" : current?.label}
    </Button>
    <MenuPanel controller={menu} label="Filter workflows" look="app">
      {LIBRARY_FILTERS.map(entry => <MenuItem key={entry.value} look="app" role="menuitemradio" checked={entry.value === value} label={entry.label}
        trailing={entry.value === value ? <Check size={14} strokeWidth={1.6} className="ml-auto" aria-hidden="true"/> : undefined}
        onClick={() => { onChange(entry.value); menu.close(); }}/>)}
    </MenuPanel>
  </>;
}

function WorkflowSettingsDialog({ open, snapshot, onClose, onSaved }: {
  open: boolean;
  snapshot: WorkflowSettingsSnapshot | null;
  onClose: () => void;
  onSaved: (next: WorkflowSettingsSnapshot) => void;
}) {
  const [paused, setPaused] = useState(snapshot?.settings.paused ?? false);
  const [reserve, setReserve] = useState(snapshot?.settings.quotaReservePercent ?? 25);
  const [concurrent, setConcurrent] = useState(snapshot?.settings.maxConcurrentRuns ?? 2);
  const [error, setError] = useState<string | null>(null);
  useResetOnChange([open, snapshot], () => {
    if (!open) return;
    setPaused(snapshot?.settings.paused ?? false);
    setReserve(snapshot?.settings.quotaReservePercent ?? 25);
    setConcurrent(snapshot?.settings.maxConcurrentRuns ?? 2);
    setError(null);
  });
  const save = async () => {
    try {
      onSaved(await bridgeApi.writeWorkflowSettings({ paused, quotaReservePercent: reserve, maxConcurrentRuns: concurrent }));
      onClose();
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't save the workflow settings."));
    }
  };
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>{open && <DialogContent>
    <DialogHeader><DialogTitle>Workflow settings</DialogTitle><DialogDescription>These apply to every workflow.</DialogDescription></DialogHeader>
    <DialogPanel><div className="space-y-3">
      <label className="flex items-center gap-2 text-ui text-foreground"><Checkbox aria-label="Pause all workflows" checked={paused} onCheckedChange={checked => setPaused(checked === true)}/>Pause all workflows</label>
      <label className="block text-caption font-medium text-muted-foreground">Keep this much of each plan for my own chats (percent)
        <Input aria-label="Quota reserve" type="number" min={0} max={90} className="mt-1 w-28" value={reserve} onChange={event => setReserve(Number(event.target.value))}/>
      </label>
      <p className="text-caption text-muted-foreground">Workflows wait while a provider is above {100 - reserve}% of any usage window.</p>
      <label className="block text-caption font-medium text-muted-foreground">Run at most this many workflows at once
        <Input aria-label="Workflows at once" type="number" min={1} max={5} className="mt-1 w-28" value={concurrent} onChange={event => setConcurrent(Number(event.target.value))}/>
      </label>
      <p className="text-caption text-muted-foreground">The rest wait in line and start as soon as one finishes.</p>
      <ErrorNote message={error}/>
    </div></DialogPanel>
    <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={() => void save()}>Save</Button></DialogFooter>
  </DialogContent>}</Dialog>;
}
