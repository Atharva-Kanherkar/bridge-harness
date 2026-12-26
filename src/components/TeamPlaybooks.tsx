import { useCallback, useEffect, useState } from "react";
import { Radio } from "@base-ui/react/radio";
import { Check, Send, Sparkles, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup } from "@/components/ui/radio-group";
import { ScreenHeading } from "@/components/ui/screen";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CloudOwner, MemoryRecord, Playbook, PlaybookDraft } from "../protocol/generated/protocol";
import { NoRows, RowGroup } from "./memory/sections";

// Team playbooks (#1440) from Bridge: propose one of your own rules to a team
// or the whole organization, where an admin decides it, and see what became
// of your proposals. A chat can only leave a draft here; nothing reaches the
// team until you press Send. An admin can also have their own agent draft a
// rule from a team's last 28 days; it waits in the console as a candidate.

export const STATUS_LABEL: Record<string, string> = {
  candidate: "Waiting for an admin",
  active: "Published",
  flagged: "Published",
  dismissed: "Declined",
  withdrawn: "Withdrawn",
  retired: "Retired",
};

const MAX_TITLE = 120;

/** A title from a rule's text: its first line, cut at a word within the limit. */
export function titleFrom(body: string): string {
  const line = body.trim().split("\n")[0] ?? "";
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Where a person may propose: their organizations and teams, organization first. */
export const proposeTargets = (owners: CloudOwner[]) => owners.filter(owner => (owner.kind === "org" || owner.kind === "team") && owner.orgId);

const targetLabel = (owner: CloudOwner, owners: CloudOwner[]) =>
  owner.kind === "org" ? `${owner.name} (whole organization)` : owners.find(other => other.id === owner.parentOwnerId)?.name ? `${owner.name} · ${owners.find(other => other.id === owner.parentOwnerId)?.name}` : owner.name;

const isOrgAdmin = (role: string) => role === "org_owner" || role === "org_admin";

/** Where a person may have an agent draft: organizations they administer and their teams, and teams they are an admin of. */
export const draftTargets = (owners: CloudOwner[]) => {
  const adminOrgs = new Set(owners.filter(owner => owner.kind === "org" && owner.orgId && isOrgAdmin(owner.role)).map(owner => owner.orgId));
  return proposeTargets(owners).filter(owner => adminOrgs.has(owner.orgId) || (owner.kind === "team" && owner.role === "team_admin"));
};

function TargetPicker({ owners, value, onChange, disabled, label = "Propose to", choices = proposeTargets(owners) }: {
  owners: CloudOwner[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  label?: string;
  choices?: CloudOwner[];
}) {
  return <RadioGroup aria-label={label} value={value} onValueChange={onChange} disabled={disabled}>
    <div className="grid gap-1.5">
      {choices.map(owner => {
        const selected = value === owner.id;
        return <Radio.Root key={owner.id} value={owner.id} nativeButton
          render={<Button variant={selected ? "secondary" : "outline"} className="w-full justify-between text-left" />}>
          <span className="truncate font-medium">{targetLabel(owner, owners)}</span>
          {selected && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
        </Radio.Root>;
      })}
    </div>
  </RadioGroup>;
}

/** Propose to my team: one personal rule, its text as is, for an admin to decide. */
export function ProposeDialog({ rule, owners, onClose, onDone }: { rule: MemoryRecord | undefined; owners: CloudOwner[]; onClose: () => void; onDone: (message: string) => void }) {
  const targets = proposeTargets(owners);
  const [title, setTitle] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    if (!rule) return;
    // oxlint-disable-next-line react/set-state-in-effect -- reset the form for the rule just opened
    setTitle(titleFrom(rule.body));
    setTarget(targets.find(owner => owner.kind === "team")?.id ?? targets[0]?.id ?? "");
    setFailure(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rule?.id]);

  const propose = async () => {
    const owner = targets.find(item => item.id === target);
    if (!rule || !owner?.orgId) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await bridgeApi.proposePlaybook({
        orgId: owner.orgId,
        targetOwnerId: owner.id,
        title: title.trim(),
        text: rule.body,
        ruleKind: rule.kind,
        pathGlobs: rule.pathGlobs ?? [],
      });
      onDone(`Proposed to ${owner.name}. An admin decides it; you'll see the answer under Team playbooks.`);
    } catch (cause) {
      setFailure(friendlyError(cause, "Couldn't propose that rule."));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open={Boolean(rule)} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent aria-label="Propose to my team" className="max-w-md" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>Propose to my team</DialogTitle>
        <DialogDescription>An admin of the team reviews it and may publish it to every agent there. Your own rule stays as it is.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pb-2">
        {rule && <p className="text-ui text-foreground">{rule.body}</p>}
        <Input aria-label="Title" maxLength={MAX_TITLE} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} />
        <TargetPicker owners={owners} value={target} onChange={setTarget} disabled={busy} />
        {failure && <p role="alert" className="text-meta text-destructive">{failure}</p>}
      </div>
      <DialogFooter variant="bare" className="items-center">
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={!target || !title.trim()} onClick={() => void propose()}>Propose</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

type DraftOutcome = { tone: "done" | "nothing" | "failed"; message: string };

/** Draft with an agent: pick a team, and the admin's briefing agent drafts one rule from its last 28 days. */
export function AgentDraftDialog({ open, owners, onClose }: { open: boolean; owners: CloudOwner[]; onClose: () => void }) {
  const targets = draftTargets(owners);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<DraftOutcome>();

  useEffect(() => {
    if (!open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- reset the dialog each time it opens
    setTarget(targets.find(owner => owner.kind === "team")?.id ?? targets[0]?.id ?? "");
    setOutcome(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const draft = async () => {
    const owner = targets.find(item => item.id === target);
    if (!owner?.orgId) return;
    setBusy(true);
    setOutcome(undefined);
    try {
      const result = await bridgeApi.draftOrgPlaybook({ orgId: owner.orgId, targetOwnerId: owner.id });
      if (result.status === "ready" && result.playbook) {
        setOutcome({ tone: "done", message: `Drafted for ${owner.name}: ${result.playbook.title}. Review it in the console under Playbooks; nothing reaches the team until an admin publishes it.` });
      } else if (result.status === "nothing") {
        setOutcome({ tone: "nothing", message: `Nothing worth proposing for ${owner.name}. ${result.detail ?? ""}`.trim() });
      } else {
        setOutcome({ tone: "failed", message: result.detail ?? "The agent could not draft a playbook." });
      }
    } catch (cause) {
      setOutcome({ tone: "failed", message: friendlyError(cause, "Couldn't draft a playbook.") });
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogContent aria-label="Draft with an agent" className="max-w-md" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>Draft with an agent</DialogTitle>
        <DialogDescription>
          Your briefing agent reads the team's last 28 days of agent usage (figures only: no prompts, no code, no names) and drafts one rule, or says nothing stands out. It waits in the console for an admin.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pb-2">
        <TargetPicker owners={owners} choices={targets} label="Draft for" value={target} onChange={setTarget} disabled={busy} />
        {busy && <p role="status" className="text-meta text-muted-foreground">Drafting. This can take a few minutes.</p>}
        {outcome && <p role={outcome.tone === "failed" ? "alert" : "status"} data-outcome={outcome.tone}
          className={outcome.tone === "failed" ? "text-meta text-destructive" : "text-meta text-foreground"}>{outcome.message}</p>}
      </div>
      <DialogFooter variant="bare" className="items-center">
        <Button variant="ghost" disabled={busy} onClick={onClose}>{outcome ? "Close" : "Cancel"}</Button>
        <Button loading={busy} disabled={!target} onClick={() => void draft()}>{outcome ? "Draft again" : "Draft"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function DraftRow({ draft, owners, onSend, onDiscard, busy }: {
  draft: PlaybookDraft;
  owners: CloudOwner[];
  busy: boolean;
  onSend: (target: string | undefined) => void;
  onDiscard: () => void;
}) {
  const choices = proposeTargets(owners).filter(owner => owner.orgId === draft.orgId);
  const [target, setTarget] = useState(draft.targetOwnerId ?? "");
  return <li data-playbook-draft={draft.draftId} className="grid gap-2 py-3">
    <div className="flex flex-wrap items-baseline gap-x-3">
      <span className="min-w-0 flex-1 text-ui font-medium text-foreground">{draft.title}</span>
      <span className="text-meta text-muted-foreground">{draft.targetName ? `For ${draft.targetName}` : `In ${draft.orgName}`} · drafted in a chat</span>
    </div>
    <p className="whitespace-pre-wrap text-meta text-foreground">{draft.text}</p>
    {draft.reason && <p className="text-meta text-muted-foreground">{`Why: ${draft.reason}`}</p>}
    {!draft.targetOwnerId && <TargetPicker owners={choices} value={target} onChange={setTarget} disabled={busy} />}
    <div className="flex justify-end gap-1.5">
      <Button variant="ghost" size="compact" disabled={busy} aria-label={`Discard draft: ${draft.title}`} onClick={onDiscard}><Trash2 className="size-3" aria-hidden="true" /> Discard</Button>
      <Button size="compact" disabled={busy || !target} aria-label={`Send draft: ${draft.title}`} onClick={() => onSend(target || undefined)}><Send className="size-3" aria-hidden="true" /> Send</Button>
    </div>
  </li>;
}

function ProposalRow({ playbook, owners }: { playbook: Playbook; owners: CloudOwner[] }) {
  const target = owners.find(owner => owner.id === playbook.targetOwnerId);
  const status = STATUS_LABEL[playbook.status ?? ""] ?? playbook.status;
  return <li data-playbook={playbook.playbookId} className="grid gap-1 py-3">
    <div className="flex flex-wrap items-baseline gap-x-3">
      <span className="min-w-0 flex-1 text-ui text-foreground">{playbook.title}</span>
      {target && <span className="text-meta text-muted-foreground">{target.name}</span>}
    </div>
    <p className="text-meta text-muted-foreground" data-status={playbook.status}>{playbook.comment ? `${status}: ${playbook.comment}` : status}</p>
  </li>;
}

/** Drafts from chats and the person's own proposals, across their organizations. */
export function TeamPlaybooks({ owners, refresh, onError }: { owners: CloudOwner[]; refresh: number; onError: (message: string) => void }) {
  const [drafts, setDrafts] = useState<PlaybookDraft[]>([]);
  const [proposals, setProposals] = useState<Playbook[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [drafting, setDrafting] = useState(false);
  const canDraft = draftTargets(owners).length > 0;
  const orgIds = [...new Set(owners.filter(owner => owner.kind === "org" && owner.orgId).map(owner => owner.orgId as string))];
  const orgKey = orgIds.join(",");

  const load = useCallback(async () => {
    const [waiting, ...mine] = await Promise.all([bridgeApi.listPlaybookDrafts(), ...orgKey.split(",").filter(Boolean).map(orgId => bridgeApi.listMyPlaybooks(orgId))]);
    setDrafts(waiting.drafts);
    setProposals(mine.flatMap(list => list.proposals));
    setLoaded(true);
  }, [orgKey]);

  useEffect(() => {
    if (!orgKey) return;
    // oxlint-disable-next-line react/set-state-in-effect -- load sets state only from its answers, after an await
    void load().catch(cause => onError(friendlyError(cause, "Couldn't load your team playbooks.")));
    // onError is the parent's, often a new function each render; reading it must not reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, orgKey, refresh]);

  if (!orgKey) return null;

  const resolve = async (draft: PlaybookDraft, action: "send" | "discard", target?: string) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await bridgeApi.resolvePlaybookDraft({ draftId: draft.draftId, action, targetOwnerId: target ?? null });
      setDrafts(result.drafts);
      if (result.proposed) {
        setNotice(`Sent: ${result.proposed.title}. An admin decides it.`);
        await load();
      }
    } catch (cause) {
      onError(friendlyError(cause, action === "send" ? "Couldn't send that draft." : "Couldn't discard that draft."));
    } finally {
      setBusy(false);
    }
  };

  return <>
    <ScreenHeading title="Team playbooks" description="Rules for everyone on a team. An admin decides each one, and you see the answer here."
      action={canDraft && <Button variant="outline" onClick={() => setDrafting(true)}><Sparkles aria-hidden="true" />Draft with an agent</Button>} />
    {canDraft && <AgentDraftDialog open={drafting} owners={owners} onClose={() => setDrafting(false)} />}
    {notice && <p role="status" className="mb-6 rounded-control bg-foreground/5 px-4 py-2.5 text-ui text-foreground">{notice}</p>}
    {loaded && drafts.length + proposals.length === 0 && <NoRows>Nothing yet. Open one of your rules and propose it to your team.</NoRows>}
    {drafts.length > 0 && <RowGroup title="Drafted in a chat" note="Nothing was sent">
      <ul aria-label="Playbook drafts" className="divide-y divide-foreground/8">
        {drafts.map(draft => <DraftRow key={draft.draftId} draft={draft} owners={owners} busy={busy}
          onSend={target => void resolve(draft, "send", target)} onDiscard={() => void resolve(draft, "discard")} />)}
      </ul>
    </RowGroup>}
    {proposals.length > 0 && <RowGroup title="What you proposed">
      <ul aria-label="My proposals" className="divide-y divide-foreground/8">
        {proposals.map(playbook => <ProposalRow key={playbook.playbookId} playbook={playbook} owners={owners} />)}
      </ul>
    </RowGroup>}
  </>;
}
