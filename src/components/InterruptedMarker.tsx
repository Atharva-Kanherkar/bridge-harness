import { AlertTriangle, FileDiff, PenLine } from "lucide-react";
import type { Session } from "../types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isWorkerSession } from "./sidebarChats";

export const INTERRUPTED_TITLE = "This chat was cut off";
export const INTERRUPTED_EXPLANATION =
  "Bridge closed before the last turn finished. Some files may be half-written.";

export const DRAFT_FOLLOW_UP = "Draft a follow-up";

export const CONTINUATION_TEXT =
  "Bridge closed before your last turn finished, so some files may be half-written. Check the current state of the files, then carry on from where you left off.";

export function isInterrupted(session: Pick<Session, "status" | "stopReason"> | null | undefined): boolean {
  return session?.status === "stopped" && session.stopReason === "interrupted";
}

export function appendContinuation(draft: string, text: string = CONTINUATION_TEXT): string {
  if (!draft.trim()) return text;
  if (draft.includes(text)) return draft;
  return `${draft.replace(/\s+$/, "")}\n${text}`;
}

export function continuesInComposer(session: Pick<Session, "parentSessionId" | "kind">): boolean {
  return !isWorkerSession(session) && session.kind !== "harness_subagent";
}

export type CutOffReview = { scope: "chat" | "folder"; files: number };

export function reviewLabel(review: CutOffReview): string {
  return `Review ${review.scope} changes · ${review.files} ${review.files === 1 ? "file" : "files"}`;
}

export function InterruptedMarker({ onContinue, review, onReview }: {
  onContinue?: () => void;
  review?: CutOffReview;
  onReview?: () => void;
}) {
  const reviewable = review && review.files > 0 && onReview;
  return (
    <Alert variant="warning" role="status" aria-label={INTERRUPTED_TITLE} data-interrupted-marker="">
      <AlertTriangle aria-hidden="true"/>
      <AlertTitle>{INTERRUPTED_TITLE}</AlertTitle>
      <AlertDescription>
        <p>{INTERRUPTED_EXPLANATION}</p>
        {(reviewable || onContinue) && <div className="flex flex-wrap items-center gap-2 pt-1">
          {reviewable && <Button
            variant="outline"
            size="sm"
            onClick={() => onReview()}
            tooltip={review.scope === "chat"
              ? "Every file this chat changed, not only the turn that was cut off."
              : "Everything uncommitted in this folder, not only this chat's changes."}
          >
            <FileDiff aria-hidden="true"/>{reviewLabel(review)}
          </Button>}
          {onContinue && <Button
            variant="outline"
            size="sm"
            onClick={() => onContinue()}
            tooltip="Puts a note in the message box. Nothing is sent until you send it."
          >
            <PenLine aria-hidden="true"/>{DRAFT_FOLLOW_UP}
          </Button>}
        </div>}
      </AlertDescription>
    </Alert>
  );
}
