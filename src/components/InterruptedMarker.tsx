import { AlertTriangle, FileDiff, PenLine } from "lucide-react";
import type { Session } from "../types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isWorkerSession } from "./sidebarChats";

/// The marker's own words. Bridge knows the chat was mid-turn when it closed
/// and that the turn never finished; it does not know why it closed or what
/// the agent had already written, so it says neither.
export const INTERRUPTED_TITLE = "This chat was cut off";
export const INTERRUPTED_EXPLANATION =
  "Bridge closed before the last turn finished. Some files may be half-written.";

/// The action that fills the composer says so in its name.
export const DRAFT_FOLLOW_UP = "Draft a follow-up";

/// What Draft a follow-up puts in the composer. It is never sent on its own: the person
/// reads it, edits it, and sends it when they are ready.
export const CONTINUATION_TEXT =
  "Bridge closed before your last turn finished, so some files may be half-written. Check the current state of the files, then carry on from where you left off.";

/// A chat the store found mid-turn when it opened. The mark lasts until the
/// chat starts its next turn; the server stops serving it then, and a chat
/// that is working again is never shown as cut off.
export function isInterrupted(session: Pick<Session, "status" | "stopReason"> | null | undefined): boolean {
  return session?.status === "stopped" && session.stopReason === "interrupted";
}

/// Drafting never destroys a draft. An empty composer takes the text as it is;
/// a draft keeps its words, loses only trailing spaces and blank lines, and
/// gains the text on a new line below it, the way a visual's follow-up joins a
/// draft. Pressing it twice adds nothing.
export function appendContinuation(draft: string, text: string = CONTINUATION_TEXT): string {
  if (!draft.trim()) return text;
  if (draft.includes(text)) return draft;
  return `${draft.replace(/\s+$/, "")}\n${text}`;
}

/// Drafting fills the main composer, so it is offered only where there is one:
/// not on a worker, whose view has the steer box instead, and not on a harness
/// subagent. The marker itself still shows there.
export function continuesInComposer(session: Pick<Session, "parentSessionId" | "kind">): boolean {
  return !isWorkerSession(session) && session.kind !== "harness_subagent";
}

/// The chat's own changes, or, while those cannot be measured, everything
/// uncommitted in its folder. Either way a count for the whole chat or
/// folder, never a claim about what the cut-off turn itself wrote.
export type CutOffReview = { scope: "chat" | "folder"; files: number };

export function reviewLabel(review: CutOffReview): string {
  return `Review ${review.scope} changes · ${review.files} ${review.files === 1 ? "file" : "files"}`;
}

export function InterruptedMarker({ onContinue, review, onReview }: {
  onContinue?: () => void;
  /** What the existing Changes action would show; drawn only with `onReview`. */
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
