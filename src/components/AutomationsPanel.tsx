import { SkeletonRows } from "@/components/ui/skeleton";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, CircleAlert, CircleCheck, CircleDashed, Clock3, Pause, PencilLine, Play, Plus, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { AutomationAction, AutomationActionResult, AutomationCapability, AutomationCatalog, AutomationProvider, SaveAutomationParams, UnifiedAutomation } from "../types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { cn } from "@/lib/utils";
import { HarnessMark } from "./harnessMarks";
import { useNow } from "../useNow";

const PROVIDER_LABELS: Record<AutomationProvider, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", opencode: "OpenCode" };
const providerLabel = (provider: AutomationProvider) => PROVIDER_LABELS[provider] ?? provider;
const CRON_HINT = "Five fields: minute hour day-of-month month day-of-week.";
const looksLikeCron = (expression: string) => expression.trim().split(/\s+/).length === 5;
const capabilityLabel = (capability: AutomationCapability) => capability === "runNow" ? "Run now" : capability[0].toUpperCase() + capability.slice(1);

function relativeTime(epochMs: number | null, now: number): string | null {
  if (!epochMs) return null;
  const delta = epochMs - now;
  const magnitude = Math.abs(delta);
  const unit = magnitude < 60_000 ? [1_000, "s"] as const : magnitude < 3_600_000 ? [60_000, "m"] as const : magnitude < 86_400_000 ? [3_600_000, "h"] as const : [86_400_000, "d"] as const;
  const amount = Math.max(1, Math.round(magnitude / unit[0]));
  return delta >= 0 ? `in ${amount}${unit[1]}` : `${amount}${unit[1]} ago`;
}

type DraftState = SaveAutomationParams & { mode: "create" | "edit" };

/** The providers' own schedules, as a tab of the Workflows screen. */
export function AutomationsPanel({ initialCatalog }: { initialCatalog?: AutomationCatalog } = {}) {
  const [catalog, setCatalog] = useState<AutomationCatalog | undefined>(initialCatalog);
  const [provider, setProvider] = useState<AutomationProvider | "all">("all");
  const [status, setStatus] = useState<UnifiedAutomation["status"] | "all">("all");
  const [expanded, setExpanded] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState<UnifiedAutomation>();
  const [draft, setDraft] = useState<DraftState>();
  const [results, setResults] = useState<Array<Pick<AutomationActionResult, "provider" | "message"> & { key: string }>>([]);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(!initialCatalog);
  const refreshGeneration = useRef(0);
  const now = useNow(60_000);

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    setLoading(true);
    try {
      const next = await bridgeApi.automationCatalog();
      if (generation !== refreshGeneration.current) return;
      setCatalog(next);
      setFailure(undefined);
    } catch (error) {
      if (generation === refreshGeneration.current) setFailure(friendlyError(error, "Couldn't load your automations."));
    } finally {
      if (generation === refreshGeneration.current) setLoading(false);
    }
  }, []);

  // oxlint-disable-next-line react/set-state-in-effect -- refresh raises its loading flag, shared with the Refresh button, and sets the rest from its answer
  useEffect(() => { void refresh(); }, [refresh]);

  const automations = useMemo(
    () => (catalog?.automations ?? []).filter(automation =>
      (provider === "all" || automation.provider === provider)
      && (status === "all" || automation.status === status)),
    [catalog, provider, status],
  );
  const providerState = (owner: AutomationProvider) => catalog?.providers.find(state => state.provider === owner);
  const supports = (owner: AutomationProvider, capability: AutomationCapability) => {
    const state = providerState(owner);
    // An unreadable store advertises its shape, not a working control.
    return !!state?.available && state.capabilities.includes(capability);
  };
  const canCreateClaude = supports("claude", "create");

  const act = async (automation: UnifiedAutomation, action: AutomationAction) => {
    setBusy(true); setFailure(undefined);
    try {
      const result = await bridgeApi.executeAutomationAction(automation.provider, automation.id, action);
      setResults(current => [...current, { provider: result.provider, message: result.message, key: `${result.id}:${result.action}:${Date.now()}` }]);
      await refresh();
    } catch (error) {
      setFailure(friendlyError(error, `Couldn't ${action === "runNow" ? "run" : action} that automation.`));
    } finally {
      setBusy(false); setConfirmDelete(undefined);
    }
  };

  const openCreate = () => setDraft({ mode: "create", provider: "claude", prompt: "", scheduleExpression: "0 9 * * 1-5", recurring: true });
  const openEdit = (automation: UnifiedAutomation) => setDraft({
    mode: "edit", provider: automation.provider, id: automation.id, prompt: automation.prompt,
    scheduleExpression: automation.schedule.expression, recurring: automation.recurring,
  });
  const saveDraft = async () => {
    if (!draft) return;
    setBusy(true); setFailure(undefined);
    try {
      const { mode: _mode, ...payload } = draft;
      const result = await bridgeApi.saveAutomation(payload);
      setResults(current => [...current, { provider: result.provider, message: result.message, key: `${result.id}:save:${Date.now()}` }]);
      setDraft(undefined);
      await refresh();
    } catch (error) {
      setFailure(friendlyError(error, "Couldn't save the automation."));
    } finally {
      setBusy(false);
    }
  };

  return <div className="mt-4">
    <div className="flex flex-wrap items-center gap-1.5">
      <FilterMenu label="Filter automations by provider" value={provider} onChange={setProvider}
        options={[{ value: "all", label: "All providers" }, ...(catalog?.providers ?? []).map(state => ({ value: state.provider, label: providerLabel(state.provider) }))]} />
      <FilterMenu label="Filter automations by status" value={status} onChange={setStatus}
        options={[{ value: "all", label: "All statuses" }, { value: "active", label: "Active" }, { value: "paused", label: "Paused" }]} />
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <Button variant="ghost" size="icon" aria-label="Refresh" tooltip="Refresh" disabled={busy} onClick={() => void refresh()}><RefreshCw aria-hidden="true"/></Button>
        {canCreateClaude && <Button variant="outline" disabled={busy} onClick={openCreate}><Plus aria-hidden="true"/>New Claude automation</Button>}
      </div>
    </div>

    {failure && <div role="alert" className="mt-4 flex items-start gap-3 rounded-control bg-destructive/10 px-4 py-3 text-ui text-destructive"><AlertTriangle size={15} strokeWidth={1.6} className="mt-0.5 shrink-0" aria-hidden="true"/><span className="min-w-0 break-words">{failure}</span></div>}
    {loading && !catalog && <SkeletonRows label="Reading native schedules" rows={4} lead="icon" trailing className="mt-4" />}
    {!loading && !catalog && <PaneState plain role="alert" icon={Clock3} title="Bridge could not read the native schedules." action={<Button variant="outline" onClick={() => void refresh()}><RefreshCw aria-hidden="true"/>Try again</Button>} />}
    {catalog && automations.length === 0 && <PaneState plain role="status" icon={Clock3} title={catalog.automations.length === 0 ? "No native automations yet." : "No automations match these filters."} />}
    {catalog && automations.length > 0 && <div className="mt-2">{automations.map(automation => {
      const key = `${automation.provider}:${automation.id}`;
      const open = expanded === key;
      const nextRun = relativeTime(automation.nextRunAt, now);
      const lastRun = relativeTime(automation.lastRunAt, now);
      const can = (capability: AutomationCapability) => supports(automation.provider, capability);
      return <article key={key} className="border-b border-foreground/8 last:border-0">
        <ListRow rule="none" lead={<HarnessMark harness={automation.provider} size={17}/>} title={automation.name} expanded={open} onOpen={() => setExpanded(open ? undefined : key)} chevron={false}
          badge={automation.status !== "active" && <Badge variant={automation.status === "paused" ? "warning" : "muted"}>{automation.status}</Badge>}
          description={[providerLabel(automation.provider), `${automation.schedule.human}${automation.recurring ? "" : " · one-shot"}`, nextRun && `next ${nextRun}`, lastRun && `last ran ${lastRun}`, automation.model].filter(Boolean).join(" · ")}
          end={<ChevronDown size={15} strokeWidth={1.6} aria-hidden="true" className={cn("pointer-events-none text-foreground/50 transition-transform", open && "rotate-180")}/>} />
        {open && <div className="pb-5 pl-8.5 text-ui text-foreground/75">
          <p className="max-w-3xl leading-relaxed whitespace-pre-wrap break-words">{automation.prompt}</p>
          <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-meta text-foreground/65"><span>{automation.schedule.kind}: {automation.schedule.expression}</span>{automation.effort && <span>effort {automation.effort}</span>}{automation.cwds.map(cwd => <span key={cwd} className="break-all">{cwd}</span>)}</p>
          {automation.runs.length > 0 && <ul className="mt-3 space-y-1.5">{automation.runs.map(run => {
            const said = run.status.toLowerCase();
            const glyph = said.includes("complete") ? { icon: CircleCheck, tint: "text-success" } : said.includes("fail") ? { icon: CircleAlert, tint: "text-destructive" } : { icon: CircleDashed, tint: "text-foreground/50" };
            return <li key={run.id} className="flex items-start gap-2.5 text-meta leading-5">{createElement(glyph.icon, { size: 15, strokeWidth: 1.6, "aria-label": run.status, className: cn("mt-0.5 shrink-0", glyph.tint) })}<span className="min-w-0 break-words">{run.title ?? run.id}{run.summary && `: ${run.summary}`}</span></li>;
          })}</ul>}
          <div className="mt-4 flex flex-wrap gap-1.5">
            {can("runNow") && <Button variant="outline" disabled={busy} onClick={() => void act(automation, "runNow")}><Play aria-hidden="true"/>Run now</Button>}
            {automation.status === "paused" && can("resume") && <Button variant="outline" disabled={busy} onClick={() => void act(automation, "resume")}><RotateCcw aria-hidden="true"/>Resume</Button>}
            {can("edit") && <Button variant="ghost" disabled={busy} onClick={() => openEdit(automation)}><PencilLine aria-hidden="true"/>Edit</Button>}
            {automation.status === "active" && can("pause") && <Button variant="ghost" disabled={busy} onClick={() => void act(automation, "pause")}><Pause aria-hidden="true"/>Pause</Button>}
            {can("delete") && <Button variant="destructive-ghost" disabled={busy} onClick={() => setConfirmDelete(automation)}><Trash2 aria-hidden="true"/>Delete</Button>}
          </div>
        </div>}
      </article>;
    })}</div>}

    <details className="group/support mt-6 text-ui text-foreground/70">
      <summary className="flex h-control w-fit cursor-default list-none items-center gap-2 rounded-control text-ui font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"><ChevronDown size={14} strokeWidth={1.6} aria-hidden="true" className="-rotate-90 transition-transform group-open/support:rotate-0"/>Provider support</summary>
      <div aria-label="Automation provider capabilities" role="group">
        {(catalog?.providers ?? []).map(state => {
          // An unreadable store's detail is the read error itself.
          const detail = state.available ? state.detail : friendlyError(state.detail, `${providerLabel(state.provider)}'s automations are unreadable.`);
          const can = state.available && state.capabilities.length ? state.capabilities.map(capabilityLabel).join(", ") : "No native automation controls";
          return <section key={state.provider} aria-label={`${providerLabel(state.provider)} automation support`}>
            <ListRow lead={<HarnessMark harness={state.provider} size={17}/>} title={providerLabel(state.provider)}
              description={<Tip label={detail}><span>{state.available ? `${state.count} native schedule${state.count === 1 ? "" : "s"}` : detail}{` · ${can}`}</span></Tip>} />
          </section>;
        })}
      </div>
    </details>
    {!!results.length && <div role="status" className="u-glass-popover fixed right-5 bottom-5 z-40 w-80 max-w-[calc(100vw-2.5rem)] rounded-float p-3.5"><Button variant="ghost" size="icon-compact" aria-label="Dismiss automation results" tooltip="Dismiss" onClick={() => setResults([])} className="absolute top-2 right-2"><X aria-hidden="true"/></Button>{results.map(result => <p key={result.key} className="flex gap-2 py-1 pr-7 text-meta text-foreground/70"><Check size={14} strokeWidth={1.6} aria-hidden="true" className="mt-0.5 shrink-0 text-success"/><span><b className="font-medium text-foreground">{providerLabel(result.provider)}:</b> {result.message}</span></p>)}</div>}

    <Dialog open={!!draft} onOpenChange={open => { if (!open && !busy) setDraft(undefined); }}>{draft && <DialogContent showCloseButton={!busy}><DialogHeader><DialogTitle>{draft.mode === "create" ? "New Claude automation" : "Edit Claude automation"}</DialogTitle><DialogDescription>Saved directly to Claude Code's native schedule file. Claude Code remains responsible for execution.</DialogDescription></DialogHeader><DialogPanel><div className="space-y-3"><label className="block text-meta font-medium text-muted-foreground">Prompt<Textarea aria-label="Automation prompt" className="mt-1" value={draft.prompt} onChange={event => setDraft(current => current ? { ...current, prompt: event.target.value } : current)}/></label><label className="block text-meta font-medium text-muted-foreground">Cron schedule<Input mono aria-label="Automation cron schedule" className="mt-1" value={draft.scheduleExpression} onChange={event => setDraft(current => current ? { ...current, scheduleExpression: event.target.value } : current)}/>{!!draft.scheduleExpression.trim() && !looksLikeCron(draft.scheduleExpression) && <p className="mt-1 text-meta text-destructive">{CRON_HINT}</p>}</label><label className="flex items-center gap-2 text-meta text-muted-foreground"><Checkbox checked={draft.recurring} onCheckedChange={checked => setDraft(current => current ? { ...current, recurring: checked === true } : current)}/>Recurring</label></div></DialogPanel><DialogFooter><Button variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>Cancel</Button><Button loading={busy} disabled={!draft.prompt.trim() || !looksLikeCron(draft.scheduleExpression)} onClick={() => void saveDraft()}>Save in Claude Code</Button></DialogFooter></DialogContent>}</Dialog>
    <Dialog open={!!confirmDelete} onOpenChange={open => { if (!open && !busy) setConfirmDelete(undefined); }}>{confirmDelete && <DialogContent showCloseButton={!busy}><DialogHeader><DialogTitle>Delete this automation?</DialogTitle><DialogDescription>This removes it from {providerLabel(confirmDelete.provider)}'s native schedule. There is no undo from Bridge.</DialogDescription></DialogHeader><DialogPanel><p className="rounded-control bg-foreground/6 px-4 py-3 text-ui text-foreground">{confirmDelete.name}</p></DialogPanel><DialogFooter><Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(undefined)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void act(confirmDelete, "delete")}>Delete</Button></DialogFooter></DialogContent>}</Dialog>
  </div>;
}
