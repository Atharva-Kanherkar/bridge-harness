import { CircleAlert, Copy, X } from "lucide-react";
import type { Session, SessionEntry } from "../types";
import type { ContinuedHarness } from "../launch";
import { handoffLabel, handoffNotice, handoffStage, type HandoffCopy } from "../handoff";
import { Button } from "@/components/ui/button";
import { SkeletonDot } from "@/components/ui/skeleton";
import { ToastCard, ToastGroup } from "./ToastCard";

/** A chat on its way over from another agent, or why it did not arrive. */
export interface HandoffArrival {
  harness: ContinuedHarness;
  nativeSessionId: string;
  error?: string;
}

export function HandoffToast({ arrival, onRetry, onDismiss }: { arrival: HandoffArrival; onRetry: () => void; onDismiss: () => void }) {
  const label = handoffLabel(arrival.harness);
  const failed = arrival.error !== undefined;
  return <ToastGroup>
    <ToastCard
      toastKey={`${arrival.harness}:${arrival.nativeSessionId}`}
      durationMs={null}
      onDismiss={onDismiss}
      icon={failed
        ? <CircleAlert size={16} aria-hidden="true" className="shrink-0 text-warning" />
        : <SkeletonDot />}
      body={<>
        <span className="block text-ui font-medium leading-snug text-foreground">{failed ? "This chat didn't come over" : `Your ${label} chat is on its way`}</span>
        {failed && <span className="block text-meta text-muted-foreground">{arrival.error}</span>}
      </>}
      footer={failed ? <Button variant="outline" size="compact" onClick={onRetry}>Try again</Button> : undefined}
    />
  </ToastGroup>;
}

/** Above the composer of a copied chat: what can happen to the original. */
export function HandoffNotice({ copy, session, entries, onDismiss }: { copy: HandoffCopy; session: Session; entries: readonly SessionEntry[]; onDismiss: () => void }) {
  const stage = handoffStage(copy, session, entries);
  const notice = handoffNotice(copy, stage);
  return <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
    <div data-handoff={stage} className="u-glass-soft flex max-w-full items-start gap-2 rounded-card px-3.5 py-2 text-xs text-muted-foreground" role="status">
      <Copy size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span><span className="font-medium text-foreground">{notice.headline}</span><span className="block">{notice.detail}</span></span>
      <Button variant="ghost" size="icon-compact" className="shrink-0" aria-label="Dismiss" onClick={onDismiss}><X aria-hidden="true" /></Button>
    </div>
  </div>;
}
