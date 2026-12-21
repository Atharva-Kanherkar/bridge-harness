import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Ban, Check, ChevronDown, Download, ExternalLink, RotateCcw, SearchX, Share2, ShieldCheck, Trash2, Users, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CloudOwner, SharedSkill, SharedSkillList, SharedSkillPublishPreview } from "../protocol/generated/protocol";
import type { CommunitySkill, PersonalSkill, SkillAction, SkillActionResult, SkillCatalog, SkillPreview, SkillProvider } from "../types";
import { cn } from "@/lib/utils";
import { ScreenHeading } from "./ui/screen";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { SelectField } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/skeleton";

const providerLabel = (provider: SkillProvider) => provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : "OpenCode";
const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const RISK_BADGE = { low: "success", elevated: "error", moderate: "warning" } as const;
const riskBadge = (risk: string) => RISK_BADGE[risk as keyof typeof RISK_BADGE] ?? "warning";

/** Bytes as the Skills page shows them. */
export const sizeLabel = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;

const LEFT_OUT: Record<string, string> = { hidden: "hidden file", symlink: "link", not_text: "not text", unsupported_path: "name Bridge Cloud refuses" };

type Scope = "community" | "personal" | "team" | "org";

const ownerLabel = (owner: CloudOwner) => owner.kind === "org" ? `${owner.name} (organization)` : owner.name;

const isOrgAdmin = (role: string) => role === "org_owner" || role === "org_admin";

/** Whether Bridge Cloud lets this person remove anyone's skill from `owner`'s
 *  page: a team's admins and its organization's admins, an organization's
 *  admins. Any other role, including one added later, cannot. */
export const adminsPage = (owner: CloudOwner | undefined, owners: CloudOwner[]) => {
  if (!owner) return false;
  if (owner.kind === "org") return isOrgAdmin(owner.role);
  if (owner.kind !== "team") return false;
  return owner.role === "team_admin" || owners.some(other => other.kind === "org" && !!owner.orgId && other.orgId === owner.orgId && isOrgAdmin(other.role));
};

const plainMarkdown = (file: { path: string; text: string }) => /\.(md|markdown)$/i.test(file.path) && !file.text.trimStart().startsWith("#!");

/** A shared skill's files in reading order: SKILL.md, then anything an agent
 *  could run, then the rest. */
export const readingOrder = <T extends { path: string; text: string }>(files: T[]) =>
  files.map((file, index) => ({ file, index, rank: file.path === "SKILL.md" ? 0 : plainMarkdown(file) ? 2 : 1 }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ file, rank }) => ({ file, runnable: rank === 1 }));

/** The skills a person can add to their agents, the ones already on this
 *  Mac, and the ones their team and organization share. The Store's toolbar
 *  holds the search. */
export function SkillMarketplace({ query }: { query: string }) {
  const [catalog, setCatalog] = useState<SkillCatalog>();
  const [scope, setScope] = useState<Scope>("community");
  const [provider, setProvider] = useState<SkillProvider | "all">("all");
  const [expanded, setExpanded] = useState<string>();
  const [preview, setPreview] = useState<SkillPreview>();
  const [results, setResults] = useState<SkillActionResult[]>([]);
  const [notice, setNotice] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [owners, setOwners] = useState<CloudOwner[]>([]);
  const [chosen, setChosen] = useState<Partial<Record<"team" | "org", string>>>({});
  const [shared, setShared] = useState<SharedSkillList>();
  const [sharedFailure, setSharedFailure] = useState<{ ownerId: string; message: string }>();
  const [publishing, setPublishing] = useState<{ skill: PersonalSkill; ownerId: string }>();
  const [removing, setRemoving] = useState<SharedSkill>();
  const sharedTicket = useRef(0);
  const refresh = useCallback(async () => { try { setCatalog(await bridgeApi.skillCatalog()); setFailure(undefined); } catch (error) { setFailure(friendlyError(error, "Couldn't load the skills.")); } }, []);
  // oxlint-disable-next-line react/set-state-in-effect -- refresh sets state only from its answer, after an await
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    let ticket = 0;
    const load = async () => {
      const request = ++ticket;
      try {
        const status = await bridgeApi.syncStatus();
        const next = status.available ? (await bridgeApi.listCloudOwners()).owners : [];
        if (request === ticket) setOwners(next);
      } catch {
        if (request === ticket) setOwners([]);
      }
    };
    void load();
    const stop = bridgeApi.onAccountChanged(() => {
      sharedTicket.current += 1;
      setOwners([]); setShared(undefined); setSharedFailure(undefined);
      void load();
    });
    return () => { ticket += 1; void stop.then(unlisten => unlisten()).catch(() => undefined); };
  }, []);
  const teams = useMemo(() => owners.filter(owner => owner.kind === "team"), [owners]);
  const orgs = useMemo(() => owners.filter(owner => owner.kind === "org"), [owners]);
  const pool = scope === "team" ? teams : scope === "org" ? orgs : [];
  const owner = scope === "team" || scope === "org" ? pool.find(item => item.id === chosen[scope]) ?? pool[0] : undefined;
  const ownerId = owner?.id;
  // Only the newest list request lands. A remove or an account change also
  // takes a ticket, so an older answer (another team's, or this team's from
  // before) never replaces what is shown.
  const loadShared = useCallback(async (id: string) => {
    const ticket = ++sharedTicket.current;
    try {
      const next = await bridgeApi.listSharedSkills(id);
      if (ticket !== sharedTicket.current) return;
      setShared(next); setSharedFailure(undefined);
    } catch (error) {
      if (ticket !== sharedTicket.current) return;
      setSharedFailure({ ownerId: id, message: friendlyError(error, "Couldn't load the shared skills.") });
    }
  }, []);
  // oxlint-disable-next-line react/set-state-in-effect -- loadShared sets state only from its answer, after an await
  useEffect(() => { if (ownerId) void loadShared(ownerId); }, [ownerId, loadShared]);
  // A scope whose owners went away (signed out, left the team) falls back.
  const shownScope: Scope = (scope === "team" && teams.length === 0) || (scope === "org" && orgs.length === 0) ? "community" : scope;
  const needle = query.trim().toLowerCase();
  const community = useMemo(() => (catalog?.community ?? []).filter(skill => (provider === "all" || skill.compatibility.includes(provider)) && (!needle || `${skill.name} ${skill.description} ${skill.source} ${skill.categories.join(" ")}`.toLowerCase().includes(needle))), [catalog, provider, needle]);
  const personal = useMemo(() => (catalog?.personal ?? []).filter(skill => (provider === "all" || skill.providers.includes(provider)) && (!needle || `${skill.name} ${skill.description}`.toLowerCase().includes(needle))), [catalog, provider, needle]);
  const sharedRows = useMemo(() => (shared && shared.ownerId === ownerId ? shared.skills : []).filter(skill => (provider === "all" || skill.harnesses.includes(provider)) && (!needle || `${skill.name} ${skill.description} ${skill.authorName ?? ""}`.toLowerCase().includes(needle))), [shared, ownerId, provider, needle]);
  const sharedLoaded = !!shared && shared.ownerId === ownerId;
  const sharedError = sharedFailure && sharedFailure.ownerId === ownerId ? sharedFailure.message : undefined;
  const request = async (skillId: string, action: SkillAction, targets: SkillProvider[]) => {
    setBusy(true); setResults([]); setNotice(undefined); setFailure(undefined);
    try { setPreview(await bridgeApi.previewSkillChange(skillId, action, targets)); }
    catch (error) { setFailure(friendlyError(error, "Couldn't prepare that skill change.")); }
    finally { setBusy(false); }
  };
  const execute = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      setResults(await bridgeApi.executeSkillChange(preview.confirmationId)); setPreview(undefined);
      await refresh();
      if (ownerId && (shownScope === "team" || shownScope === "org")) await loadShared(ownerId);
    }
    catch (error) { setFailure(friendlyError(error, "Couldn't apply that skill change.")); setPreview(undefined); }
    finally { setBusy(false); }
  };
  const removeFromPage = async (skill: SharedSkill) => {
    setBusy(true);
    const ticket = ++sharedTicket.current;
    try {
      const left = await bridgeApi.removeSharedSkill(skill.ownerId, skill.recordId);
      if (ticket === sharedTicket.current) setShared(left);
      setNotice(`Removed ${skill.name} from ${owners.find(item => item.id === skill.ownerId)?.name ?? "the page"}. Teammates who installed it keep their copy.`);
      setRemoving(undefined);
    }
    catch (error) { setFailure(friendlyError(error, "Couldn't remove that skill.")); setRemoving(undefined); }
    finally { setBusy(false); }
  };
  const scopes = [
    { value: "community" as const, label: "Community", hint: catalog && String(catalog.community.length) },
    { value: "personal" as const, label: "Personal", hint: catalog && String(catalog.personal.length) },
    ...(teams.length ? [{ value: "team" as const, label: "Team" }] : []),
    ...(orgs.length ? [{ value: "org" as const, label: "Org" }] : []),
  ];
  const description = shownScope === "community" ? "Add workflows such as reviewing code or creating documents."
    : shownScope === "personal" ? "Skills already on this Mac. Manage their files in the app that installed them."
    : "Skills your teammates shared. Read every file before you install one.";
  const canRemoveFromPage = (skill: SharedSkill) => skill.mine || adminsPage(owner, owners);
  return <>
    <ScreenHeading title="Skills" description={description} className="mb-4" action={<>
      <FilterMenu label="Catalog" value={shownScope} options={scopes} onChange={setScope} />
      {(shownScope === "team" || shownScope === "org") && pool.length > 1 && owner && <FilterMenu label={shownScope === "team" ? "Team" : "Organization"} value={owner.id} options={pool.map(item => ({ value: item.id, label: item.name }))} onChange={id => setChosen(current => ({ ...current, [shownScope]: id }))} />}
      <FilterMenu label="Provider" value={provider} options={(["all", "codex", "claude", "opencode"] as const).map(value => ({ value, label: value === "all" ? "All providers" : providerLabel(value) }))} onChange={setProvider} />
    </>} />
    {failure && <Alert variant="error" className="mb-5"><AlertTriangle aria-hidden="true" /><AlertTitle>{failure}</AlertTitle>{!catalog && <AlertAction><Button variant="outline" onClick={() => void refresh()}><RotateCcw aria-hidden="true" />Try again</Button></AlertAction>}</Alert>}
    {!catalog && !failure && <SkeletonRows label="Reading local capabilities" rows={5} lead="tile" />}
    {(!!results.length || notice) && <section role="status" aria-label="Skill results" className="mb-5 flex items-start gap-3 rounded-control bg-foreground/6 px-4 py-2.5 text-ui">
      <div className="min-w-0 flex-1">
        {notice && <p className="flex items-start gap-2 py-0.5 text-foreground/75"><Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-success" /><span className="min-w-0 break-words">{notice}</span></p>}
        {results.map(result => <p key={`${result.provider}:${result.action}`} className="flex items-start gap-2 py-0.5 text-foreground/75">{result.success ? <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-success" /> : <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-destructive" />}<span className="min-w-0 break-words"><b className="font-medium text-foreground">{providerLabel(result.provider)}:</b> {result.error ? friendlyError(result.error, "The change failed.") : result.message}</span></p>)}
      </div>
      <Button variant="ghost" size="icon-compact" aria-label="Dismiss skill results" tooltip="Dismiss" onClick={() => { setResults([]); setNotice(undefined); }}><X aria-hidden="true" /></Button>
    </section>}
    {catalog && shownScope === "community" && (community.length === 0
      ? <PaneState icon={SearchX} title="No matching skills">Try another search or provider.</PaneState>
      : community.map(skill => <CommunityRow key={skill.id} skill={skill} installer={catalog.installer} busy={busy} open={expanded === skill.id}
        onToggle={() => setExpanded(expanded === skill.id ? undefined : skill.id)} onRequest={(action, targets) => void request(skill.id, action, targets)} />))}
    {catalog && shownScope === "personal" && (personal.length === 0
      ? <PaneState icon={SearchX} title="No matching Personal Skills">Skills you add to a coding agent on this Mac show here.</PaneState>
      : personal.map(skill => <article key={skill.id}><ListRow rule="always" title={skill.name} description={<span className="line-clamp-2">{skill.description || "Local skill"}</span>}
        end={<>
          {skill.providers.map(item => <Badge key={item} variant="secondary">{providerLabel(item)}</Badge>)}
          {skill.id.startsWith("shared:")
            // A teammate's skill Bridge installed: removable here even after it left its page or Bridge Cloud is out of reach.
            ? <Button variant="destructive-ghost" size="compact" disabled={busy} onClick={() => void request(skill.id, "uninstall", skill.providers)}><Trash2 aria-hidden="true" />Remove</Button>
            : teams.length + orgs.length > 0 && <Button variant="outline" size="compact" disabled={busy} onClick={() => setPublishing({ skill, ownerId: (teams[0] ?? orgs[0]).id })}><Share2 aria-hidden="true" />Share</Button>}
        </>} /></article>))}
    {(shownScope === "team" || shownScope === "org") && owner && <>
      {sharedError && <Alert variant="error" className="mb-5"><AlertTriangle aria-hidden="true" /><AlertTitle>{sharedError}</AlertTitle><AlertAction><Button variant="outline" onClick={() => void loadShared(owner.id)}><RotateCcw aria-hidden="true" />Try again</Button></AlertAction></Alert>}
      {!sharedLoaded && !sharedError && <SkeletonRows label={`Reading ${owner.name}'s skills`} rows={3} lead="tile" />}
      {sharedLoaded && shared?.disabled && shared.skills.length === 0 && <PaneState icon={Ban} title="Shared skills are off">Your organization turned shared skills off. An admin can turn them on in the console's Policy page.</PaneState>}
      {/* An admin still sees the skills with sharing off, to remove them. */}
      {sharedLoaded && shared?.disabled && shared.skills.length > 0 && <Alert variant="warning" className="mb-5"><Ban aria-hidden="true" /><AlertTitle>Shared skills are off</AlertTitle><AlertDescription>Members can't see or share these. As an admin you can still remove them, or turn shared skills on in the console's Policy page.</AlertDescription></Alert>}
      {sharedLoaded && (!shared?.disabled || shared.skills.length > 0) && (sharedRows.length === 0
        ? <PaneState icon={Users} title={needle || provider !== "all" ? "No matching shared skills" : "Nothing shared here yet"}>{needle || provider !== "all" ? "Try another search or provider." : `Share one of your Personal skills with ${owner.name} from the Personal list.`}</PaneState>
        : sharedRows.map(skill => <SharedRow key={skill.id} skill={skill} busy={busy} sharingOff={!!shared?.disabled} open={expanded === skill.id} canRemove={canRemoveFromPage(skill)} ownerName={owner.name}
          onToggle={() => setExpanded(expanded === skill.id ? undefined : skill.id)} onRequest={(action, targets) => void request(skill.id, action, targets)} onRemove={() => setRemoving(skill)} />))}
    </>}
    <Dialog open={!!preview} onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}>{preview && <DialogContent showCloseButton={!busy}>
      <DialogHeader><div className="flex items-start gap-3"><AlertTriangle className="mt-0.5 shrink-0 text-warning" size={16}/><div><DialogTitle>Confirm {preview.action}</DialogTitle><DialogDescription className="mt-1">{preview.shared ? "Read every file before Bridge writes it into the selected providers' skill folders." : preview.skill.id.startsWith("shared:") ? "Bridge changes only the copy it installed on this Mac." : "Review the exact source and requested access before Bridge changes the selected providers."}</DialogDescription></div></div></DialogHeader>
      <DialogPanel>{preview.shared ? <SharedPreview preview={preview} /> : preview.skill.id.startsWith("shared:") ? <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2.5 border-y border-foreground/8 py-4 text-ui sm:grid-cols-[88px_1fr]"><dt className="text-muted-foreground">Skill</dt><dd className="break-words text-foreground">{preview.skill.name}</dd><dt className="text-muted-foreground">Installed</dt><dd className="text-muted-foreground">{preview.skill.pinnedRef}</dd><dt className="text-muted-foreground">Targets</dt><dd className="text-muted-foreground">{preview.targets.map(providerLabel).join(" + ")}</dd></dl> : <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2.5 border-y border-foreground/8 py-4 text-ui sm:grid-cols-[88px_1fr]"><dt className="text-muted-foreground">Skill</dt><dd className="break-words text-foreground">{preview.skill.name}</dd><dt className="text-muted-foreground">Source</dt><dd className="break-all text-muted-foreground">{preview.skill.sourceUrl}</dd><dt className="text-muted-foreground">Pinned ref</dt><dd className="break-all font-mono text-muted-foreground">{preview.skill.pinnedRef}</dd><dt className="text-muted-foreground">Targets</dt><dd className="text-muted-foreground">{preview.targets.map(providerLabel).join(" + ")}</dd><dt className="text-muted-foreground">Permissions</dt><dd className="break-words text-muted-foreground">{preview.skill.permissions.join(", ")}</dd><dt className="text-muted-foreground">Risk</dt><dd className="break-words text-muted-foreground">{preview.skill.risk}: {preview.skill.riskSummary}</dd><dt className="text-muted-foreground">Files</dt><dd className="text-muted-foreground">{preview.skill.fileCount} via {preview.installer}</dd></dl>}<ul className="mt-3 space-y-1 text-meta text-muted-foreground">{preview.changes.map(change => <li key={change} className="break-words">• {change}</li>)}</ul></DialogPanel>
      <DialogFooter variant="bare"><Button variant="ghost" loading={busy} onClick={() => setPreview(undefined)}>Cancel</Button><Button loading={busy} onClick={() => void execute()}>Confirm once</Button></DialogFooter>
    </DialogContent>}</Dialog>
    {publishing && <PublishDialog skill={publishing.skill} ownerId={publishing.ownerId} owners={[...teams, ...orgs]} onClose={() => setPublishing(undefined)}
      onShared={(made, ownerName) => { setPublishing(undefined); setNotice(`Shared ${made.name} with ${ownerName} as version ${made.version}.`); }} />}
    <Dialog open={!!removing} onOpenChange={open => { if (!open && !busy) setRemoving(undefined); }}>{removing && <DialogContent showCloseButton={!busy}>
      <DialogHeader><DialogTitle>Remove {removing.name} from {owner?.name ?? "this page"}?</DialogTitle><DialogDescription>Teammates can no longer install it. Anyone who installed it keeps their copy until they remove it.</DialogDescription></DialogHeader>
      <DialogFooter><Button variant="ghost" disabled={busy} onClick={() => setRemoving(undefined)}>Cancel</Button><Button variant="destructive" loading={busy} onClick={() => void removeFromPage(removing)}>Remove</Button></DialogFooter>
    </DialogContent>}</Dialog>
  </>;
}

/** What a shared skill's install writes: who wrote it and every file. */
function SharedPreview({ preview }: { preview: SkillPreview }) {
  const shared = preview.shared!;
  return <>
    <Alert variant="warning" className="mb-4"><AlertTriangle aria-hidden="true" /><AlertTitle>{preview.skill.riskSummary}</AlertTitle><AlertDescription>{preview.skill.permissions.join(", ")}.</AlertDescription></Alert>
    <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-2.5 border-y border-foreground/8 py-4 text-ui sm:grid-cols-[88px_1fr]">
      <dt className="text-muted-foreground">Skill</dt><dd className="break-words text-foreground">{preview.skill.name}</dd>
      <dt className="text-muted-foreground">Shared by</dt><dd className="break-words text-muted-foreground">{shared.authorName ?? "A teammate"}</dd>
      <dt className="text-muted-foreground">Version</dt><dd className="text-muted-foreground">{shared.version}</dd>
      <dt className="text-muted-foreground">Targets</dt><dd className="text-muted-foreground">{preview.targets.map(providerLabel).join(" + ")}</dd>
      <dt className="text-muted-foreground">Files</dt><dd className="text-muted-foreground">{shared.files.length}, {sizeLabel(shared.files.reduce((sum, file) => sum + new TextEncoder().encode(file.text).length, 0))}</dd>
    </dl>
    <div className="mt-4 space-y-2" aria-label="Files in this skill">
      {readingOrder(shared.files).map(({ file, runnable }) => <details key={file.path} open={file.path === "SKILL.md" || runnable} className="rounded-control border border-foreground/8">
        <summary className="cursor-pointer px-3 py-2 font-mono text-caption text-foreground/80">{file.path}{runnable && <Badge variant="warning" className="ml-2">An agent may run this</Badge>}</summary>
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words border-t border-foreground/8 px-3 py-2 font-mono text-caption text-foreground/75">{file.text}</pre>
      </details>)}
    </div>
  </>;
}

/** Share a Personal skill with a team or organization: the destination,
 *  then exactly what uploads and what stays on this Mac. */
function PublishDialog({ skill, ownerId, owners, onClose, onShared }: {
  skill: PersonalSkill;
  ownerId: string;
  owners: CloudOwner[];
  onClose: () => void;
  onShared: (made: SharedSkill, ownerName: string) => void;
}) {
  const [target, setTarget] = useState(ownerId);
  const [preview, setPreview] = useState<SharedSkillPublishPreview>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Bumped by "Preview again": a failed share used up its confirmation.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    bridgeApi.previewSharedSkillPublish(skill.id, target).then(
      next => { if (current) setPreview(next); },
      error => { if (current) setFailure(friendlyError(error, "Couldn't prepare that skill for sharing.")); },
    );
    return () => { current = false; };
  }, [skill.id, target, attempt]);
  const destination = owners.find(item => item.id === target);
  const share = async () => {
    if (!preview) return;
    setBusy(true);
    try { onShared(await bridgeApi.publishSharedSkill(preview.confirmationId), destination?.name ?? "your team"); }
    catch (error) { setFailure(friendlyError(error, "Couldn't share that skill.")); setPreview(undefined); }
    finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}><DialogContent showCloseButton={!busy}>
    <DialogHeader><DialogTitle>Share {skill.name}</DialogTitle><DialogDescription>Everyone on the page you pick can read every file and install it into their agents.</DialogDescription></DialogHeader>
    <DialogPanel>
      <SelectField label="Share with" value={target} options={owners.map(item => ({ value: item.id, label: ownerLabel(item) }))} onChange={next => { setTarget(next); setPreview(undefined); setFailure(undefined); }} disabled={busy} className="w-full" />
      {failure && <Alert variant="error" className="mt-4"><AlertTriangle aria-hidden="true" /><AlertTitle>{failure}</AlertTitle><AlertAction><Button variant="outline" disabled={busy} onClick={() => { setFailure(undefined); setPreview(undefined); setAttempt(count => count + 1); }}><RotateCcw aria-hidden="true" />Preview again</Button></AlertAction></Alert>}
      {!preview && !failure && <SkeletonRows label="Reading the skill's files" rows={3} className="mt-4" />}
      {preview && <div className="mt-4 text-ui">
        <p className="text-foreground/80">{preview.replacesVersion ? `Replaces your version ${preview.replacesVersion} as version ${preview.replacesVersion + 1}.` : `Shares as ${preview.slug}.`} {preview.files.length} {preview.files.length === 1 ? "file" : "files"}, {sizeLabel(preview.bytes)}, for {preview.harnesses.map(providerLabel).join(" + ")}.</p>
        <p className="mt-3 text-meta font-medium text-foreground/65">Uploads</p>
        <ul aria-label="Files that upload" className="mt-1 space-y-0.5 font-mono text-caption text-foreground/75">{preview.files.map(file => <li key={file.path} className="flex justify-between gap-3"><span className="min-w-0 break-all">{file.path}</span><span className="shrink-0 text-muted-foreground">{sizeLabel(file.bytes)}</span></li>)}</ul>
        {preview.leftOut.length > 0 && <>
          <p className="mt-3 text-meta font-medium text-foreground/65">Stays on this Mac</p>
          <ul aria-label="Files left out" className="mt-1 space-y-0.5 font-mono text-caption text-muted-foreground">{preview.leftOut.map(item => <li key={item.path} className="flex justify-between gap-3"><span className="min-w-0 break-all">{item.path}</span><span className="shrink-0">{LEFT_OUT[item.reason] ?? item.reason}</span></li>)}</ul>
        </>}
      </div>}
    </DialogPanel>
    <DialogFooter variant="bare"><Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button><Button loading={busy} disabled={!preview} onClick={() => void share()}><Share2 aria-hidden="true" />Share</Button></DialogFooter>
  </DialogContent></Dialog>;
}

/** One skill a team or organization shares. Its row opens what can be done
 *  with it on this Mac. */
function SharedRow({ skill, busy, sharingOff, open, canRemove, ownerName, onToggle, onRequest, onRemove }: {
  skill: SharedSkill;
  busy: boolean;
  /** The organization turned shared skills off: an admin may remove, never install or update. */
  sharingOff: boolean;
  open: boolean;
  canRemove: boolean;
  ownerName: string;
  onToggle: () => void;
  onRequest: (action: SkillAction, targets: SkillProvider[]) => void;
  onRemove: () => void;
}) {
  const installed = skill.installs.filter(state => state.installed);
  // A harness the author dropped is listed only to remove Bridge's copy.
  const installable = sharingOff ? [] : skill.installs.filter(state => !state.installed && !state.blocked && skill.harnesses.includes(state.provider)).map(state => state.provider);
  const updates = sharingOff ? [] : installed.filter(state => state.updateAvailable);
  return <article className="border-b border-foreground/8">
    <ListRow rule="none" className="min-h-[72px]" title={skill.name} onOpen={onToggle} expanded={open} chevron={false}
      lead={<span className="grid size-9 place-items-center rounded-tile border border-border bg-accent font-display text-meta font-semibold text-foreground" aria-hidden="true">{skill.name.slice(0, 2).toUpperCase()}</span>}
      badge={<>
        {skill.mine && <Badge variant="secondary">Yours</Badge>}
        {updates.length > 0 && <Badge variant="info">Update available</Badge>}
      </>}
      description={<>
        <p className={open ? undefined : "line-clamp-1"}>{skill.description || "No description"}</p>
        <p className="mt-1">{[`By ${skill.mine ? "you" : skill.authorName ?? "a teammate"}`, `version ${skill.version}`, `${skill.fileCount} ${skill.fileCount === 1 ? "file" : "files"}`, sizeLabel(skill.bytes)].join(" · ")}{installed.length > 0 && <span className="text-success"> · Installed: {installed.map(state => providerLabel(state.provider)).join(" + ")}</span>}</p>
      </>}
      end={<ChevronDown size={15} strokeWidth={1.6} aria-hidden="true" className={cn("text-foreground/50 transition-transform", open && "rotate-180")} />} />
    {open && <div className="pb-5 pl-13 text-ui text-foreground/75">
      <p className="max-w-2xl leading-relaxed">Shared on {ownerName}. Bridge has not reviewed it, so read its files in the install preview.</p>
      {skill.installs.filter(state => state.blocked).map(state => <p key={state.provider} className="mt-2 break-words text-destructive"><b className="font-medium">{providerLabel(state.provider)}:</b> {state.blocked}</p>)}
      <div className="mt-4 flex flex-wrap gap-1.5">
        {installable.map(target => <Button key={target} variant="outline" disabled={busy} onClick={() => onRequest("install", [target])}><Download aria-hidden="true" />Install for {providerLabel(target)}</Button>)}
        {installable.length > 1 && <Button variant="outline" disabled={busy} onClick={() => onRequest("install", installable)}>Install for all</Button>}
        {updates.map(state => <Button key={`update-${state.provider}`} variant="outline" disabled={busy} onClick={() => onRequest("install", [state.provider])}><Download aria-hidden="true" />Update {providerLabel(state.provider)} to version {skill.version}</Button>)}
        {installed.filter(state => state.rollbackAvailable).map(state => <Button key={`rollback-${state.provider}`} variant="outline" disabled={busy} onClick={() => onRequest("rollback", [state.provider])}><RotateCcw aria-hidden="true" />Rollback {providerLabel(state.provider)}</Button>)}
        {installed.map(state => <Button key={`remove-${state.provider}`} variant="destructive-ghost" disabled={busy} onClick={() => onRequest("uninstall", [state.provider])}><Trash2 aria-hidden="true" />Remove {providerLabel(state.provider)}</Button>)}
        {canRemove && <Button variant="destructive-ghost" disabled={busy} onClick={onRemove}><Trash2 aria-hidden="true" />Remove from {ownerName}</Button>}
      </div>
    </div>}
  </article>;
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
