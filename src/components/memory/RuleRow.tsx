import { useEffect, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DisclosureRow, Reveal } from "@/components/ui/disclosure";
import { Textarea } from "@/components/ui/textarea";
import type { MemoryRecord, TasteEvidence } from "../../protocol/generated/protocol";
import type { MemoryStory } from "../../types";
import { useResetOnChange } from "../../useResetOnChange";
import type { Undo } from "../../useUndo";
import { count, day, reasonOf, rowKey } from "./model";
import { ChatName, LaterChats, Step, StorySkeleton, Timeline } from "./story";
import type { Answers, Stories } from "./useMemoryData";

export type RuleKind = "code_prefer" | "review_prefer" | "review_avoid";
/** Who follows a rule, and how. */
export const RULE_KIND: Record<RuleKind, string> = {
  code_prefer: "Agents: do it this way",
  review_prefer: "Reviews: raise this",
  review_avoid: "Reviews: don't raise this",
};

/** `project:owner/repo` as `owner/repo`; the account scope as every project. */
export const placeLabel = (scopeKey: string) => scopeKey.startsWith("project:") ? scopeKey.slice("project:".length) : scopeKey === "account:local" ? "Every project" : scopeKey;

const VERDICT: Record<string, string> = {
  kept: "Kept", edited: "Edited", dropped: "Dropped", fixed: "Fixed", resolved: "Resolved", ignored: "Ignored", allowed: "Allowed", declined: "Declined", corrected: "You said",
};

export const isShared = (rule: MemoryRecord) => rule.visibility === "org" || rule.visibility === "team";
const isFixed = (rule: MemoryRecord) => Boolean(rule.readOnly || rule.locked);
const isLearned = (rule: MemoryRecord) => !isShared(rule) && rule.provenance !== "user_explicit";
const ownerOf = (rule: MemoryRecord) => rule.cloudOwnerName?.trim() || (rule.visibility === "org" ? "Your organization" : "Your team");

/** A rule's trust, signed, one decimal. */
const trust = (score: number) => `${score > 0 ? "+" : score < 0 ? "−" : ""}${Math.abs(score).toFixed(1)}`;

/** What was said or decided that the rule rests on. */
function Evidence({ evidence }: { evidence: TasteEvidence }) {
  return <ul aria-label="What this rule rests on" className="space-y-1">
    {evidence.signals.map(signal => signal.source === "chat_correction"
      ? <li key={signal.id} className="text-foreground"><q>{signal.title}</q> <time dateTime={signal.at} className="text-meta text-foreground/65">{day(signal.at)}</time></li>
      : <li key={signal.id} className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-foreground/65">{VERDICT[signal.verdict] ?? signal.verdict}</span>
        <span className="min-w-0 text-foreground wrap-anywhere">{signal.title}</span>
        {(signal.path || signal.prNumber != null) && <span className="font-mono text-caption text-foreground/65 wrap-anywhere">{[signal.path, signal.prNumber != null && `#${signal.prNumber}`].filter(Boolean).join(" ")}</span>}
      </li>)}
    {evidence.swept > 0 && <li className="text-meta text-foreground/65">and {count(evidence.swept, "older decision")} no longer kept</li>}
  </ul>;
}

function originOf(rule: MemoryRecord, evidence: TasteEvidence | null): string {
  if (isShared(rule)) return `${ownerOf(rule)} set this for everyone there`;
  if (rule.provenance === "user_explicit") return `You wrote this rule, ${day(rule.createdAt)}`;
  const signals = evidence?.signals ?? [];
  const corrections = signals.filter(signal => signal.source === "chat_correction").length;
  if (corrections > 0 && corrections === signals.length) return corrections === 1 ? "You corrected an agent" : `You corrected an agent ${corrections} times`;
  const decisions = rule.evidenceCount ?? signals.length;
  return decisions > 0 ? `Learned from ${count(decisions, "decision")} you made` : `Learned from your reviews, ${day(rule.createdAt)}`;
}

function RuleStory({ rule, story, evidence, neverUsed }: { rule: MemoryRecord; story: MemoryStory | null; evidence: TasteEvidence | null; neverUsed: boolean }) {
  const reason = reasonOf(rule);
  const later = story?.chatCount ?? 0;
  const after = rule.pausedReason ? rule.pausedReason
    : rule.status === "proposed" ? "Nobody follows it until you say yes"
    : later > 0 ? `${later.toLocaleString()} later ${later === 1 ? "chat was" : "chats were"} given this rule`
    : neverUsed ? "Not used yet" : "No later chat has been given this rule yet";
  return <Timeline label="Where this rule came from">
    <Step title={originOf(rule, evidence)}>
      {evidence && evidence.signals.length + evidence.swept > 0 && <Evidence evidence={evidence} />}
      {!evidence && !isShared(rule) && isLearned(rule) && <p className="text-foreground/65">Couldn't load what it rests on.</p>}
      {reason && <p className="text-foreground">{reason}</p>}
      {story?.source && <p className="flex min-w-0 items-baseline gap-1 text-foreground/65">in <ChatName chat={story.source} /></p>}
    </Step>
    <Step title={after} index={1} last>
      {story && later > 0 && rule.status === "active" && <LaterChats story={story} />}
      {isLearned(rule) && rule.status !== "proposed" && <p className="text-meta text-foreground/65"><span className="text-foreground/80 tabular-nums">Trust {trust(rule.outcomeScore ?? 0)}.</span> It goes up when you keep what the rule led to and down when you drop it, and it halves every 60 days.</p>}
      {rule.locked && <p className="flex items-center gap-1.5 text-meta text-foreground/65"><Lock aria-hidden="true" className="size-3.5 shrink-0" />Locked by {ownerOf(rule)}</p>}
    </Step>
  </Timeline>;
}

function RuleEditor({ rule, onSave, onDone }: { rule: MemoryRecord; onSave: (body: string) => Promise<boolean>; onDone: () => void }) {
  const [body, setBody] = useState(rule.body);
  const [busy, setBusy] = useState(false);
  const blocked = busy || !body.trim() || body.trim() === rule.body;
  const save = async () => {
    setBusy(true);
    if (await onSave(body.trim())) onDone(); else setBusy(false);
  };
  return <div role="group" aria-label="Edit rule" className="pt-1 pb-4">
    <Textarea autoFocus rows={2} aria-label="Rule text" value={body} disabled={busy} onChange={event => setBody(event.target.value)} onKeyDown={event => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !blocked) { event.preventDefault(); void save(); }
      else if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); onDone(); }
    }} />
    <div className="mt-3 flex items-center justify-end gap-2">
      <Button variant="ghost" disabled={busy} onClick={onDone}>Cancel</Button>
      <Button variant="outline" loading={busy} disabled={blocked} onClick={() => void save()}>Save</Button>
    </div>
  </div>;
}

export type RuleActions = {
  /** Answers whether it was saved. */
  edit: (rule: MemoryRecord, body: string) => Promise<boolean>;
  pause: (rule: MemoryRecord) => void;
  resume: (rule: MemoryRecord) => void;
  pin: (rule: MemoryRecord) => void;
  remove: (rule: MemoryRecord) => void;
  answer: (rule: MemoryRecord, keep: boolean) => void;
  share?: (rule: MemoryRecord) => void;
  /** Propose it to a team or the organization, for an admin to decide. */
  propose?: (rule: MemoryRecord) => void;
};

/** One rule. It opens onto what it rests on and the chats that were given it. */
export function RuleRow({ rule, place, neverUsed = false, busy, open, onOpen, undo, stories, evidence, actions }: {
  rule: MemoryRecord;
  /** Name where it applies, where rules of several places are mixed. */
  place: boolean;
  neverUsed?: boolean;
  busy: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  undo: Undo;
  stories: Stories;
  evidence: Answers<TasteEvidence>;
  actions: RuleActions;
}) {
  const [editing, setEditing] = useState(false);
  useResetOnChange([open], () => { if (open) setEditing(false); });
  const own = !isShared(rule) && !isFixed(rule);
  const rests = isLearned(rule);
  const read = () => { stories.read(rule.id); if (rests) evidence.read(rule.id); };
  useEffect(() => {
    if (!open) return;
    stories.read(rule.id);
    if (rests) evidence.read(rule.id);
  }, [open, stories, evidence, rule.id, rests]);
  const story = stories.get(rule.id);
  const found = rests ? evidence.get(rule.id) : null;
  const meta: ReactNode[] = [
    RULE_KIND[rule.kind as RuleKind] ?? rule.kind,
    place && placeLabel(rule.scopeKey),
    rule.pathGlobs?.length ? <span key="paths" className="font-mono text-caption">{rule.pathGlobs.join(", ")}</span> : null,
    isShared(rule) && `set by ${ownerOf(rule)}`,
    rule.locked && "locked",
    rule.pinned && "pinned",
    neverUsed && !isShared(rule) && "not used yet",
    rule.status === "paused" && rule.pausedReason?.replace(/\.$/, "").replace(/^P/, "p"),
  ].filter(Boolean);
  return <Reveal open={!undo.hidden.has(rowKey(rule))}>
    <DisclosureRow data-taste-rule={rule.id} title={rule.body} open={open} onIntent={read} onToggle={() => onOpen(!open)}
      meta={meta.map((part, index) => <span key={index}>{index > 0 && " · "}{part}</span>)}
      end={isFixed(rule) ? undefined
        : rule.status === "proposed" ? <>
          <Button variant="ghost" size="compact" disabled={busy} aria-label={`No: ${rule.body}`} onClick={() => actions.answer(rule, false)}>No</Button>
          <Button variant="outline" size="compact" disabled={busy} aria-label={`Follow: ${rule.body}`} onClick={() => actions.answer(rule, true)}>Follow</Button>
        </>
        : rule.status === "paused" ? <Button variant="outline" size="compact" disabled={busy} aria-label={`Resume: ${rule.body}`} onClick={() => actions.resume(rule)}>Resume</Button> : undefined}>
      <Reveal open={!editing}>
        <div className="pt-1 select-text">
          {story === undefined || found === undefined ? <StorySkeleton /> : <RuleStory rule={rule} story={story} evidence={found} neverUsed={neverUsed} />}
          <div className="-ml-2 flex flex-wrap items-center gap-1 pt-3 pb-4 pl-7">
            {!isFixed(rule) && rule.status !== "proposed" && <>
              {rule.status === "active" && <Button variant="ghost" size="compact" onClick={() => setEditing(true)}>Edit</Button>}
              {rule.status === "active" && <Button variant="ghost" size="compact" disabled={busy} onClick={() => actions.pause(rule)}>Pause</Button>}
              {rests && rule.status === "active" && <Button variant="ghost" size="compact" disabled={busy} aria-pressed={Boolean(rule.pinned)} tooltip="A pinned rule never pauses itself" onClick={() => actions.pin(rule)}>{rule.pinned ? "Unpin" : "Pin"}</Button>}
              {own && actions.share && <Button variant="ghost" size="compact" disabled={busy} onClick={() => actions.share?.(rule)}>Share with team</Button>}
              {own && actions.propose && <Button variant="ghost" size="compact" disabled={busy} onClick={() => actions.propose?.(rule)}>Propose to my team</Button>}
              <Button variant="destructive-ghost" size="compact" disabled={busy} onClick={() => actions.remove(rule)}>Delete</Button>
            </>}
          </div>
        </div>
      </Reveal>
      <Reveal open={editing}><RuleEditor rule={rule} onSave={body => actions.edit(rule, body)} onDone={() => setEditing(false)} /></Reveal>
    </DisclosureRow>
  </Reveal>;
}
