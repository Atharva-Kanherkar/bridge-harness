/**
 * A sharing change an agent asked for that widens who can see a page (A6).
 *
 * The agent's `notes_share` (or `notes_publish`) answered `needs_approval`;
 * nothing has reached Bridge Cloud. This card reads the change Bridge stored
 * (never the agent's words about it), lists each change in plain words, and
 * lets the person approve it once or decline it. Approving sends exactly
 * what was stored; if sharing moved meanwhile Bridge sends nothing and says
 * so.
 */

import { Check, Globe, Share2, X } from "lucide-react";
import { sharingChanges, useApprovalRecord, type ApprovalVerdict } from "../approvalChange";
import { noteLink } from "../noteLinks";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ApprovalReceipt, WaitingBelow, approvalFrame, type ApprovalPlace } from "./approvalParts";

const HARNESS_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };

export function harnessName(harness: string): string {
  return HARNESS_NAMES[harness] ?? "The agent";
}

const SETTLED: Record<string, string> = {
  approved: "Shared as approved.",
  declined: "Declined. Nothing was shared.",
  expired: "This request expired. Nothing was shared.",
  moved: "Sharing changed since the agent asked. Nothing was sent; ask it again.",
  failed: "Bridge could not share it.",
};

export function AgentSharingCard({ approvalId, sessionId, readOnly = false, place = "chat", onDecide }: {
  approvalId: string;
  sessionId?: string;
  readOnly?: boolean;
  /** `box`: inside the card at the message box. `below`: the chat's row while that card holds the request. */
  place?: ApprovalPlace;
  onDecide?: () => void;
}) {
  const { change, gone, deciding: activeDecision, error } = useApprovalRecord(sharingChanges, approvalId, sessionId);
  const decide = (verdict: ApprovalVerdict) => {
    onDecide?.();
    void sharingChanges.decide(approvalId, verdict);
  };

  if (gone) {
    return (
      <div data-agent-sharing="gone" className={cn("flex items-center gap-2 text-meta text-muted-foreground", place === "box" && "px-4 py-2.5 sm:px-5")}>
        <Share2 size={13} aria-hidden="true" />
        <span>Sharing request not available: {gone}</span>
      </div>
    );
  }
  if (!change) {
    return (
      <div data-agent-sharing="loading" className="overflow-hidden rounded-card border border-border-card bg-card px-4 py-3.5 sm:px-5">
        <SkeletonRegion label="Sharing request" className="flex flex-col gap-2.5">
          <Skeleton index={0} width="title" className="h-4" />
          <Skeleton index={1} width="meta" />
          <Skeleton index={2} className="w-2/3" />
        </SkeletonRegion>
      </div>
    );
  }

  const pending = change.status === "pending";
  const busy = activeDecision !== null;
  const who = harnessName(change.harness);
  const title = change.pageTitle || "this page";
  const outcome = change.status === "failed" && change.error ? `${SETTLED.failed} ${change.error}` : SETTLED[change.status] ?? change.status;
  if (pending && place === "below") return <WaitingBelow icon={Share2}>{who} asks to share {title}</WaitingBelow>;
  if (!pending && place === "box") return <ApprovalReceipt approved={change.status === "approved"} title={title} href={noteLink(change.pageId)}>{outcome}</ApprovalReceipt>;
  const reachesPublic = change.changes.some(line => line.toLowerCase().includes("anyone on the internet"));
  const box = place === "box";
  const lines = (
    <ul className={box ? "text-meta text-foreground/90" : "flex flex-col gap-1 pl-6"}>
      {change.changes.map((line, index) => (
        <li key={`${index}:${line}`} className={box ? undefined : "list-disc text-body text-foreground/90"}>{line}</li>
      ))}
    </ul>
  );
  return (
    <section
      data-agent-sharing={change.status}
      aria-label={`${who} asks to share ${change.pageTitle || "a page"}`}
      className={approvalFrame(place)}
    >
      <div className={cn("flex px-4 py-3.5 sm:px-5", box ? "flex-wrap items-center justify-end gap-x-4 gap-y-2.5" : "flex-col gap-3")}>
        <header className={cn("flex min-w-0 items-start gap-2", box && "flex-1 basis-64")}>
          {reachesPublic
            ? <Globe size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            : <Share2 size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <div className="min-w-0">
            <h3 className="text-body font-medium text-foreground">
              {who} asks to share <span className="break-words">{title}</span>
            </h3>
            {box && lines}
            {pending && <p className="text-meta text-muted-foreground">
              Nothing changes until you approve. Approve only if you asked for this.
            </p>}
          </div>
        </header>
        {!box && lines}
        {!pending && (
          <p data-agent-sharing-outcome className={cn("text-meta", change.status === "approved" ? "text-foreground/85" : "text-muted-foreground")}>
            {outcome}
          </p>
        )}
        {error && <p role="alert" className={cn("text-meta text-destructive", box && "basis-full")}>{error}</p>}
        {pending && !readOnly && (
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" loading={activeDecision === "deny"} disabled={busy} onClick={() => decide("deny")}>
              <X size={13} aria-hidden="true" /> Decline
            </Button>
            <Button loading={activeDecision === "approve"} disabled={busy} onClick={() => decide("approve")}>
              <Check size={13} aria-hidden="true" /> Approve and share
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
