import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Download, ExternalLink, RotateCcw, SearchX, ShieldCheck, Trash2, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CommunitySkill, SkillAction, SkillActionResult, SkillCatalog, SkillPreview, SkillProvider } from "../types";
import { cn } from "@/lib/utils";
import { ScreenHeading } from "./ui/screen";
import { Alert, AlertAction, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { SkeletonRows } from "@/components/ui/skeleton";

const providerLabel = (provider: SkillProvider) => provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : "OpenCode";
const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const RISK_BADGE = { low: "success", elevated: "error", moderate: "warning" } as const;
const riskBadge = (risk: string) => RISK_BADGE[risk as keyof typeof RISK_BADGE] ?? "warning";

/** The skills a person can add to their agents, and the ones already on this
 *  Mac. The Store's toolbar holds the search. */
export function SkillMarketplace({ query }: { query: string }) {
  const [catalog, setCatalog] = useState<SkillCatalog>();
  const [scope, setScope] = useState<"community" | "personal">("community");
  const [provider, setProvider] = useState<SkillProvider | "all">("all");
  const [expanded, setExpanded] = useState<string>();
  const [preview, setPreview] = useState<SkillPreview>();
  const [results, setResults] = useState<SkillActionResult[]>([]);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => { try { setCatalog(await bridgeApi.skillCatalog()); setFailure(undefined); } catch (error) { setFailure(friendlyError(error, "Couldn't load the skills.")); } }, []);
  // oxlint-disable-next-line react/set-state-in-effect -- refresh sets state only from its answer, after an await
  useEffect(() => { void refresh(); }, [refresh]);
  const community = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (catalog?.community ?? []).filter(skill => (provider === "all" || skill.compatibility.includes(provider)) && (!needle || `${skill.name} ${skill.description} ${skill.source} ${skill.categories.join(" ")}`.toLowerCase().includes(needle)));
  }, [catalog, provider, query]);
  const personal = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (catalog?.personal ?? []).filter(skill => (provider === "all" || skill.providers.includes(provider)) && (!needle || `${skill.name} ${skill.description}`.toLowerCase().includes(needle)));
  }, [catalog, provider, query]);
  const request = async (skill: CommunitySkill, action: SkillAction, targets: SkillProvider[]) => {
    setBusy(true); setResults([]); setFailure(undefined);
    try { setPreview(await bridgeApi.previewSkillChange(skill.id, action, targets)); }
    catch (error) { setFailure(friendlyError(error, "Couldn't prepare that skill change.")); }
    finally { setBusy(false); }
  };
  const execute = async () => {
    if (!preview) return;
    setBusy(true);
    try { setResults(await bridgeApi.executeSkillChange(preview.confirmationId)); setPreview(undefined); await refresh(); }
    catch (error) { setFailure(friendlyError(error, "Couldn't apply that skill change.")); setPreview(undefined); }
    finally { setBusy(false); }
  };
  return <>
    <ScreenHeading title="Skills" description={scope === "community" ? "Add workflows such as reviewing code or creating documents." : "Skills already on this Mac. Manage their files in the app that installed them."} className="mb-4" action={<>
      <FilterMenu label="Catalog" value={scope} options={[{ value: "community" as const, label: "Community", hint: catalog && String(catalog.community.length) }, { value: "personal" as const, label: "Personal", hint: catalog && String(catalog.personal.length) }]} onChange={setScope} />
      <FilterMenu label="Provider" value={provider} options={(["all", "codex", "claude", "opencode"] as const).map(value => ({ value, label: value === "all" ? "All providers" : providerLabel(value) }))} onChange={setProvider} />
    </>} />
    {failure && <Alert variant="error" className="mb-5"><AlertTriangle aria-hidden="true" /><AlertTitle>{failure}</AlertTitle>{!catalog && <AlertAction><Button variant="outline" onClick={() => void refresh()}><RotateCcw aria-hidden="true" />Try again</Button></AlertAction>}</Alert>}
    {!catalog && !failure && <SkeletonRows label="Reading local capabilities" rows={5} lead="tile" />}
    {!!results.length && <section role="status" aria-label="Skill results" className="mb-5 flex items-start gap-3 rounded-control bg-foreground/6 px-4 py-2.5 text-ui">
      <div className="min-w-0 flex-1">{results.map(result => <p key={`${result.provider}:${result.action}`} className="flex items-start gap-2 py-0.5 text-foreground/75">{result.success ? <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-success" /> : <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-destructive" />}<span className="min-w-0 break-words"><b className="font-medium text-foreground">{providerLabel(result.provider)}:</b> {result.error ? friendlyError(result.error, "The change failed.") : result.message}</span></p>)}</div>
      <Button variant="ghost" size="icon-compact" aria-label="Dismiss skill results" tooltip="Dismiss" onClick={() => setResults([])}><X aria-hidden="true" /></Button>
    </section>}
    {catalog && scope === "community" && (community.length === 0
      ? <PaneState icon={SearchX} title="No matching skills">Try another search or provider.</PaneState>
      : community.map(skill => <CommunityRow key={skill.id} skill={skill} installer={catalog.installer} busy={busy} open={expanded === skill.id}
        onToggle={() => setExpanded(expanded === skill.id ? undefined : skill.id)} onRequest={(action, targets) => void request(skill, action, targets)} />))}
    {catalog && scope === "personal" && (personal.length === 0
      ? <PaneState icon={SearchX} title="No matching Personal Skills">Skills you add to a coding agent on this Mac show here.</PaneState>
      : personal.map(skill => <article key={skill.id}><ListRow rule="always" title={skill.name} description={<span className="line-clamp-2">{skill.description || "Local skill"}</span>}
        end={skill.providers.map(item => <Badge key={item} variant="secondary">{providerLabel(item)}</Badge>)} /></article>))}
    <Dialog open={!!preview} onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}>{preview && <DialogContent showCloseButton={!busy}><DialogHeader><div className="flex items-start gap-3"><AlertTriangle className="mt-0.5 shrink-0 text-warning" size={16}/><div><DialogTitle>Confirm {preview.action}</DialogTitle><DialogDescription className="mt-1">Review the exact source and requested access before Bridge changes the selected providers.</DialogDescription></div></div></DialogHeader><DialogPanel><dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2.5 border-y border-foreground/8 py-4 text-ui sm:grid-cols-[88px_1fr]"><dt className="text-muted-foreground">Skill</dt><dd className="break-words text-foreground">{preview.skill.name}</dd><dt className="text-muted-foreground">Source</dt><dd className="break-all text-muted-foreground">{preview.skill.sourceUrl}</dd><dt className="text-muted-foreground">Pinned ref</dt><dd className="break-all font-mono text-muted-foreground">{preview.skill.pinnedRef}</dd><dt className="text-muted-foreground">Targets</dt><dd className="text-muted-foreground">{preview.targets.map(providerLabel).join(" + ")}</dd><dt className="text-muted-foreground">Permissions</dt><dd className="break-words text-muted-foreground">{preview.skill.permissions.join(", ")}</dd><dt className="text-muted-foreground">Risk</dt><dd className="break-words text-muted-foreground">{preview.skill.risk}: {preview.skill.riskSummary}</dd><dt className="text-muted-foreground">Files</dt><dd className="text-muted-foreground">{preview.skill.fileCount} via {preview.installer}</dd></dl><ul className="mt-3 space-y-1 text-meta text-muted-foreground">{preview.changes.map(change => <li key={change} className="break-words">• {change}</li>)}</ul></DialogPanel><DialogFooter variant="bare"><Button variant="ghost" loading={busy} onClick={() => setPreview(undefined)}>Cancel</Button><Button loading={busy} onClick={() => void execute()}>Confirm once</Button></DialogFooter></DialogContent>}</Dialog>
  </>;
}

/** One community skill. Its row opens what installing it would mean. */
function CommunityRow({ skill, installer, busy, open, onToggle, onRequest }: {
  skill: CommunitySkill;
  installer: string;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onRequest: (action: SkillAction, targets: SkillProvider[]) => void;
}) {
  const installed = skill.providerStates.filter(state => state.installed);
  const installable = skill.providerStates.filter(state => !state.installed && !state.receiptError).map(state => state.provider);
  const managed = installed.filter(state => state.managed);
  return <article className="border-b border-foreground/8">
    <ListRow rule="none" className="min-h-[72px]" title={skill.name} onOpen={onToggle} expanded={open} chevron={false}
      lead={<span className="grid size-9 place-items-center rounded-tile border border-border bg-accent font-display text-meta font-semibold text-foreground" aria-hidden="true">{skill.name.slice(0, 2).toUpperCase()}</span>}
      badge={<>
        {skill.official && <ShieldCheck size={13} className="shrink-0 text-info" aria-label="Official publisher" />}
        <Badge variant={riskBadge(skill.risk)}>{skill.risk} risk</Badge>
      </>}
      description={<>
        <p className={open ? undefined : "line-clamp-1"}>{skill.description}</p>
        <p className="mt-1">{[`${compactNumber.format(skill.installs)} installs`, skill.source].join(" · ")}{installed.length > 0 && <span className="text-success"> · Installed: {installed.map(state => providerLabel(state.provider)).join(" + ")}</span>}</p>
      </>}
      end={<ChevronDown size={15} strokeWidth={1.6} aria-hidden="true" className={cn("text-foreground/50 transition-transform", open && "rotate-180")} />} />
    {open && <div className="pb-5 pl-13 text-ui text-foreground/75">
      <p className="text-meta font-medium text-foreground/65">Estimated access</p>
      <div className="mt-1.5 flex flex-wrap gap-1.5">{skill.permissions.map(permission => <Badge key={permission} variant="outline">{permission}</Badge>)}</div>
      <p className="mt-3 max-w-2xl leading-relaxed">{skill.riskSummary}</p>
      {skill.providerStates.filter(state => state.receiptError).map(state => <p key={state.provider} className="mt-2 break-words text-destructive"><b className="font-medium">{providerLabel(state.provider)}:</b> {friendlyError(state.receiptError, "Its install record couldn't be read.")}</p>)}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-caption text-foreground/65">
        <a href={skill.sourceUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-2 hover:text-foreground hover:underline">Source<ExternalLink size={11} aria-hidden="true" /></a>
        <span>pin {skill.pinnedRef.slice(0, 10)}</span><span>{skill.fileCount} files</span><span>{installer}</span>
      </div>
      <div className="mt-4 flex flex-wrap gap-1.5">
        {installable.map(target => <Button key={target} variant="outline" disabled={busy} onClick={() => onRequest("install", [target])}><Download aria-hidden="true" />Install for {providerLabel(target)}</Button>)}
        {installable.length > 1 && <Button variant="outline" disabled={busy} onClick={() => onRequest("install", installable)}>Install for all</Button>}
        {managed.filter(state => state.updateAvailable).map(state => <Button key={`update-${state.provider}`} variant="outline" disabled={busy} onClick={() => onRequest("install", [state.provider])}><Download aria-hidden="true" />Update {providerLabel(state.provider)}</Button>)}
        {managed.filter(state => state.rollbackAvailable).map(state => <Button key={`rollback-${state.provider}`} variant="outline" disabled={busy} onClick={() => onRequest("rollback", [state.provider])}><RotateCcw aria-hidden="true" />Rollback {providerLabel(state.provider)}</Button>)}
        {managed.map(state => <Button key={`remove-${state.provider}`} variant="destructive-ghost" disabled={busy} onClick={() => onRequest("uninstall", [state.provider])}><Trash2 aria-hidden="true" />Remove {providerLabel(state.provider)}</Button>)}
      </div>
    </div>}
  </article>;
}
