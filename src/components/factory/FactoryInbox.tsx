// The Factory inbox: one queue of everything waiting on a person, in four
// groups (needs approval, blocked, ready to merge, snoozed), escalated cards
// first. Laid out like a notifications inbox: each card says what it asks,
// offers its answers, and can be snoozed or escalated. Who may answer is the
// daemon's call; a card the caller cannot answer says why.
import { useCallback, useEffect, useState } from "react";
import { BellOff, ExternalLink, Inbox, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import { shortSha } from "../../factoryCockpit";
import { INBOX_GROUPS, SNOOZE_CHOICES, backAt, cardKey, cardQuestion, decisionBadges, groupCards, snoozeUntil, waitingFor } from "../../factoryTeam";
import type { FactoryInboxCard, InboxResult } from "../../protocol/generated/protocol";

export type InboxApi = Pick<typeof bridgeApi, "factoryInbox" | "factoryDecisionResolve" | "factoryDecisionSnooze" | "factoryDecisionEscalate" | "factoryBlueprintApprove">;

export function FactoryInbox({ api, repoId, onOpenProof, now = () => new Date() }: {
  api: InboxApi;
  repoId?: string;
  /** Open a task's proof. Without it, cards offer no Proof link. */
  onOpenProof?: (taskId: string) => void;
  now?: () => Date;
}) {
  const [inbox, setInbox] = useState<InboxResult>();
  const [error, setError] = useState<string>();
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads(count => count + 1), []);

  useEffect(() => {
    let live = true;
    api.factoryInbox(repoId).then(
      next => { if (live) { setInbox(next); setError(undefined); } },
      failure => { if (live) setError(friendlyError(failure, "Couldn't read the inbox.")); },
    );
    return () => { live = false; };
  }, [api, repoId, reloads]);

  const grouped = inbox ? groupCards(inbox.cards) : undefined;
  return <section aria-label="Factory inbox" className="flex min-h-0 flex-col gap-3 p-4">
    <header className="flex items-center gap-2">
      <h2 className="text-ui font-medium">Inbox</h2>
      {inbox && <span className="text-caption text-muted-foreground tabular-nums">{inbox.cards.length} waiting</span>}
      <Button className="ml-auto" size="xs" variant="ghost" onClick={reload}><RefreshCw aria-hidden />Refresh</Button>
    </header>
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    {!inbox && !error && <SkeletonRegion label="Reading the inbox"><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></SkeletonRegion>}
    {inbox && inbox.cards.length === 0 && <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><Inbox aria-hidden /></EmptyMedia>
        <EmptyTitle>Nothing is waiting on you</EmptyTitle>
        <EmptyDescription>Decisions, held runs and attested pull requests show up here.</EmptyDescription>
      </EmptyHeader>
    </Empty>}
    {grouped && inbox && inbox.cards.length > 0 && INBOX_GROUPS.map(({ group, label, empty }) => <section key={group} aria-label={`${label}, ${grouped[group].length}`} className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 text-caption font-medium text-muted-foreground">
        {label}<Badge size="sm" variant="muted">{grouped[group].length}</Badge>
      </h3>
      {grouped[group].length === 0
        ? <p className="text-caption text-muted-foreground">{empty}</p>
        : grouped[group].map(card => <InboxCard key={cardKey(card)} card={card} api={api} now={now} onChanged={reload} onOpenProof={onOpenProof} />)}
    </section>)}
  </section>;
}

function InboxCard({ card, api, now, onChanged, onOpenProof }: {
  card: FactoryInboxCard;
  api: InboxApi;
  now: () => Date;
  onChanged: () => void;
  onOpenProof?: (taskId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const decision = card.decision ?? undefined;
  const act = async (what: string, action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      setError(undefined);
      onChanged();
    } catch (failure) {
      setError(friendlyError(failure, `Couldn't ${what}.`));
    } finally {
      setBusy(false);
    }
  };
  const snoozed = card.group === "snoozed" && decision?.snoozeUntil;
  const where = [card.taskTitle, card.repoId].filter(Boolean).join(" · ");

  return <Card aria-label={`${card.title}: ${cardQuestion(card)}`}><div className="flex flex-col gap-2 px-3 py-2.5">
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      <span className="font-medium text-foreground">{card.title}</span>
      {where && <span className="truncate">{where}</span>}
      {decision && decisionBadges(decision).map(badge => <Badge key={badge.label} size="sm" variant={badge.tone}>
        {badge.tone === "warning" && <TriangleAlert className="size-3" aria-hidden />}{badge.label}
      </Badge>)}
      <span className="ml-auto shrink-0 tabular-nums">{snoozed ? backAt(snoozed, now()) : waitingFor(card.since, now())}</span>
    </div>
    <p className="text-ui">{cardQuestion(card)}</p>
    <div className="flex flex-wrap items-center gap-1.5">
      {decision && decision.options.map(option => <Button key={option} size="xs" variant={option === decision.recommended ? "default" : "outline"}
        disabled={busy || !card.canResolve} onClick={() => void act("answer this card", () => api.factoryDecisionResolve(decision.id, option))}>
        {option}
      </Button>)}
      {card.blueprintRevisionId && card.blueprintSha256 && <>
        <Button size="xs" disabled={busy || !card.canResolve}
          onClick={() => void act("approve the Blueprint", () => api.factoryBlueprintApprove(card.runId, card.blueprintRevisionId!, card.blueprintSha256!))}>
          <ShieldCheck aria-hidden />Approve Blueprint
        </Button>
        <span className="font-mono text-caption text-muted-foreground">{shortSha(card.blueprintSha256)}</span>
      </>}
      {card.group === "readyToMerge" && card.prUrl && <Button size="xs" variant="outline" onClick={() => void openExternalUrl(card.prUrl!)}>
        <ExternalLink aria-hidden />Open pull request
      </Button>}
      {card.taskId && onOpenProof && <Button size="xs" variant="ghost" onClick={() => onOpenProof(card.taskId!)}>Proof</Button>}
      {decision && !snoozed && card.canResolve && <span className="ml-auto flex items-center gap-1" role="group" aria-label="Snooze">
        <span className="flex items-center gap-1 text-caption text-muted-foreground"><BellOff className="size-3" aria-hidden />Snooze</span>
        {SNOOZE_CHOICES.map(choice => <Button key={choice.hours} size="xs" variant="ghost" disabled={busy}
          aria-label={`Snooze for ${choice.label}`}
          onClick={() => void act("snooze this card", () => api.factoryDecisionSnooze(decision.id, snoozeUntil(choice.hours, now())))}>
          {choice.label}
        </Button>)}
      </span>}
      {decision && !decision.escalatedAt && <Button className={snoozed || !card.canResolve ? "ml-auto" : undefined} size="xs" variant="ghost" disabled={busy}
        onClick={() => void act("escalate this card", () => api.factoryDecisionEscalate(decision.id))}>
        Escalate
      </Button>}
    </div>
    {card.blockedReason && <p className="text-caption text-muted-foreground">{card.blockedReason}</p>}
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
  </div></Card>;
}
