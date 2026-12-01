import { AlertTriangle } from "lucide-react";
import type { Session } from "../types";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isWorkerSession } from "./sidebarChats";

/// The marker's own words. Bridge knows the chat was mid-turn when it closed
/// and that the turn never finished; it does not know why it closed or what
/// the agent had already written, so it says neither.
export const INTERRUPTED_TITLE = "This chat was cut off";
export const INTERRUPTED_EXPLANATION =
  "Bridge closed before this chat's last turn finished. Files it was changing may be half-written.";

/// What Continue puts in the composer. It is never sent on its own: the person
/// reads it, edits it, and sends it when they are ready.
export const CONTINUATION_TEXT =
  "Bridge closed before your last turn finished, so some files may be half-written. Check the current state of the files, then carry on from where you left off.";

/// A chat the store found mid-turn when it opened. The mark lasts until the
/// chat starts its next turn; the server stops serving it then, and a chat
/// that is working again is never shown as cut off.
export function isInterrupted(session: Pick<Session, "status" | "stopReason"> | null | undefined): boolean {
  return session?.status === "stopped" && session.stopReason === "interrupted";
}

/// Continue never destroys a draft. An empty composer takes the text as it is;
/// a draft keeps its words, loses only trailing spaces and blank lines, and
/// gains the text on a new line below it, the way a visual's follow-up joins a
/// draft. Pressing Continue twice adds nothing.
export function appendContinuation(draft: string, text: string = CONTINUATION_TEXT): string {
  if (!draft.trim()) return text;
  if (draft.includes(text)) return draft;
  return `${draft.replace(/\s+$/, "")}\n${text}`;
}

/// Continue fills the main composer, so it is offered only where there is one:
/// not on a worker, whose view has the steer box instead, and not on a harness
/// subagent. The marker itself still shows there.
export function continuesInComposer(session: Pick<Session, "parentSessionId" | "kind">): boolean {
  return !isWorkerSession(session) && session.kind !== "harness_subagent";
}

export function InterruptedMarker({ onContinue }: { onContinue?: () => void }) {
  return (
    <Alert variant="warning" role="status" aria-label={INTERRUPTED_TITLE} data-interrupted-marker="">
      <AlertTriangle aria-hidden="true"/>
      <AlertTitle>{INTERRUPTED_TITLE}</AlertTitle>
      <AlertDescription><p>{INTERRUPTED_EXPLANATION}</p></AlertDescription>
      {onContinue && <AlertAction>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onContinue()}
          tooltip="Puts a note in the message box. Nothing is sent until you send it."
        >
          Continue
        </Button>
      </AlertAction>}
    </Alert>
  );
}
