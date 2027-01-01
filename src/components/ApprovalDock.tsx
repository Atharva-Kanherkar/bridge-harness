import { createContext, useCallback, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { orgChanges, sharingChanges, useApprovalStatuses } from "../approvalChange";
import type { ConversationItem } from "../transcript/item";
import { approvalAsks, type ApprovalAsk } from "../transcript/waitingApprovals";
import { AgentSharingCard } from "./AgentSharingCard";
import { OrgChangeCard } from "./OrgChangeCard";

const NO_ASKS: ApprovalAsk[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();

/** The keys of the rows whose request waits at the message box; such a row draws one line instead of its card. */
export const DockedApprovals = createContext<ReadonlySet<string>>(NO_KEYS);

/**
 * Where a surface lets its chat put what waits for the person: right above its
 * message box. Takes no room while empty. The card shrinks to what the slot is
 * given and scrolls inside, so a surface that can be much shorter than the
 * window places the slot in its own column and caps it there (`max-h-1/2`).
 */
export function ApprovalSlot({ slotRef, className }: { slotRef: (element: HTMLElement | null) => void; className?: string }) {
  return <div ref={slotRef} data-approval-slot="" className={cn("flex min-h-0 flex-col", className)} />;
}

type Waiting = {
  /** What the card at the message box lists: what waits, then stays as a receipt until the next turn. */
  listed: ApprovalAsk[];
  docked: ReadonlySet<string>;
  onDecide: (approvalId: string) => void;
};

/** What a chat's message box holds. Nothing unless `enabled`: a surface with no slot keeps every card in the chat. */
export function useWaitingApprovals(items: readonly ConversationItem[], { enabled, sessionId, latestTurn, blocked }: {
  enabled: boolean;
  sessionId?: string;
  latestTurn: number;
  blocked: boolean;
}): Waiting {
  const asks = useMemo(() => enabled ? approvalAsks(items, { latestTurn, blocked }) : NO_ASKS, [enabled, items, latestTurn, blocked]);
  const sharing = useApprovalStatuses(sharingChanges, idsOf(asks, "sharing"), sessionId);
  const organization = useApprovalStatuses(orgChanges, idsOf(asks, "organization"), sessionId);
  // The turn each request was answered in, here at the message box.
  const [answered, setAnswered] = useState<ReadonlyMap<string, number>>(new Map());
  const onDecide = useCallback((approvalId: string) => setAnswered(held => new Map(held).set(approvalId, latestTurn)), [latestTurn]);

  const waits = (ask: ApprovalAsk) => ask.kind === "decision" || (ask.kind === "sharing" ? sharing : organization).get(ask.approvalId) === "pending";
  // What stops the agent comes first: the rest can wait under the fold of a tall card.
  const listed = [
    ...asks.filter(ask => ask.kind === "decision"),
    ...asks.filter(ask => ask.kind !== "decision" && (waits(ask) || answered.get(ask.approvalId) === latestTurn)),
  ];
  const keys = asks.filter(waits).map(ask => ask.item.key).join("\n");
  const docked = useMemo(() => keys ? new Set(keys.split("\n")) : NO_KEYS, [keys]);
  return { listed, docked, onDecide };
}

function idsOf(asks: readonly ApprovalAsk[], kind: "sharing" | "organization"): string[] {
  return asks.flatMap(ask => ask.kind === kind ? [ask.approvalId] : []);
}

/** The card above the message box: every request that waits for the person, each answered on its own. */
export function ApprovalDock({ slot, waiting, sessionId, drawDecision }: {
  slot: HTMLElement | null;
  waiting: Waiting;
  sessionId?: string;
  drawDecision: (item: ConversationItem) => ReactNode;
}) {
  const { listed, docked, onDecide } = waiting;
  if (!slot || !listed.length) return null;
  return createPortal(<section
    aria-label="Waiting for your approval"
    data-approval-dock={docked.size}
    data-own-look=""
    className="mb-2 max-h-[40vh] min-h-0 divide-y divide-border-card overflow-y-auto overscroll-contain rounded-card border border-border-card bg-card shadow-float"
  >
    {docked.size > 1 && <p className="px-4 py-2 text-meta text-muted-foreground sm:px-5">{docked.size} requests need your approval</p>}
    {listed.map(ask => ask.kind === "decision"
      ? <div key={ask.item.key}>{drawDecision(ask.item)}</div>
      : ask.kind === "sharing"
        ? <AgentSharingCard key={ask.approvalId} approvalId={ask.approvalId} sessionId={sessionId} place="box" onDecide={() => onDecide(ask.approvalId)}/>
        : <OrgChangeCard key={ask.approvalId} approvalId={ask.approvalId} sessionId={sessionId} place="box" onDecide={() => onDecide(ask.approvalId)}/>)}
  </section>, slot);
}
