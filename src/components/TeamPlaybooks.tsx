import { useCallback, useEffect, useState } from "react";
import { Radio } from "@base-ui/react/radio";
import { Check, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup } from "@/components/ui/radio-group";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CloudOwner, MemoryRecord, Playbook, PlaybookDraft } from "../protocol/generated/protocol";

// Team playbooks (#1440) from Bridge: propose one of your own rules to a team
// or the whole organization, where an admin decides it, and see what became
// of your proposals. A chat can only leave a draft here; nothing reaches the
// team until you press Send.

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

function TargetPicker({ owners, value, onChange, disabled }: { owners: CloudOwner[]; value: string; onChange: (id: string) => void; disabled?: boolean }) {
  return <RadioGroup aria-label="Propose to" value={value} onValueChange={onChange} disabled={disabled}>
    <div className="grid gap-1.5">
      {proposeTargets(owners).map(owner => {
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
        {rule && <p className="rounded-md border border-border bg-background px-3 py-2 text-meta text-foreground">{rule.body}</p>}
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

function DraftRow({ draft, owners, onSend, onDiscard, busy }: {
  draft: PlaybookDraft;
  owners: CloudOwner[];
  busy: boolean;
  onSend: (target: string | undefined) => void;
  onDiscard: () => void;
}) {
  const choices = proposeTargets(owners).filter(owner => owner.orgId === draft.orgId);
  const [target, setTarget] = useState(draft.targetOwnerId ?? "");
  return <li data-playbook-draft={draft.draftId} className="grid gap-2 px-4 py-3">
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
  return <li data-playbook={playbook.playbookId} className="grid gap-1 px-4 py-3">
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
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const orgIds = [...new Set(owners.filter(owner => owner.kind === "org" && owner.orgId).map(owner => owner.orgId as string))];
  const orgKey = orgIds.join(",");

  const load = useCallback(async () => {
    const [waiting, ...mine] = await Promise.all([bridgeApi.listPlaybookDrafts(), ...orgKey.split(",").filter(Boolean).map(orgId => bridgeApi.listMyPlaybooks(orgId))]);
    setDrafts(waiting.drafts);
    setProposals(mine.flatMap(list => list.proposals));
  }, [orgKey]);

  useEffect(() => {
    if (!orgKey) return;
    // oxlint-disable-next-line react/set-state-in-effect -- load sets state only from its answers, after an await
    void load().catch(cause => onError(friendlyError(cause, "Couldn't load your team playbooks.")));
    // onError is the parent's, often a new function each render; reading it must not reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, orgKey, refresh]);

  if (!orgKey || (drafts.length === 0 && proposals.length === 0)) return null;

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

  return <section aria-label="Team playbooks">
    <h2 className="mb-2 px-0.5 text-ui font-medium text-foreground">Team playbooks</h2>
    {notice && <p role="status" className="mb-2 rounded-panel border border-border bg-card px-4 py-2.5 text-meta text-foreground">{notice}</p>}
    {drafts.length > 0 && <>
      <p className="mb-1 px-0.5 text-meta text-muted-foreground">Drafted in a chat. Nothing was sent: check each one and send it, or discard it.</p>
      <ul aria-label="Playbook drafts" className="mb-4 divide-y divide-foreground/8 border-y border-foreground/8">
        {drafts.map(draft => <DraftRow key={draft.draftId} draft={draft} owners={owners} busy={busy}
          onSend={target => void resolve(draft, "send", target)} onDiscard={() => void resolve(draft, "discard")} />)}
      </ul>
    </>}
    {proposals.length > 0 && <ul aria-label="My proposals" className="divide-y divide-foreground/8 border-y border-foreground/8">
      {proposals.map(playbook => <ProposalRow key={playbook.playbookId} playbook={playbook} owners={owners} />)}
    </ul>}
  </section>;
}
