import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ShieldCheck } from "lucide-react";
import type { VerifySessionChangesRefusal, VerifySessionChangesResult } from "../types";
import { NOT_REVIEWED_NOTE } from "../completionVerdict";
import { friendlyError } from "../errors";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// "Verify these changes", shared by the Changes pane and the Work pane's
// overview. The host derives what changed and picks the reviewer; this only
// asks, and says where the person asked what came of it.

/** Asks the host to open a gate for the chat's own changes. */
export type VerifyChanges = (checksOnly: boolean) => Promise<VerifySessionChangesResult>;

export type VerifyRefusal = { reason: VerifySessionChangesRefusal | "error"; message: string };

/** What an answered request did, in a line. */
export type VerifyStatus = { message: string; note?: string };

/** Refusals after which the person may still run the checks alone. */
const CHECKS_ONLY_REASONS: ReadonlySet<VerifyRefusal["reason"]> = new Set(["no_eligible_verifier", "mixed_authors"]);

const MIXED_AUTHORS_NOTE = "Agents from more than one model family changed these files, so no review ran.";

/** The status line for a gate the host returned. `known` is the gate the chat showed before the click. */
export function verifyStatus(result: Extract<VerifySessionChangesResult, { kind: "opened" }>, known: string | undefined, checksOnly: boolean, after: VerifyRefusal["reason"] | undefined): VerifyStatus {
  const { attemptId, verdict } = result.completion;
  const reused = attemptId === known;
  // Only a review that was asked for and could not be planned explains a
  // missing review; an older gate never gets this line.
  const note = !checksOnly ? undefined
    : after === "no_eligible_verifier" ? NOT_REVIEWED_NOTE
      : after === "mixed_authors" ? MIXED_AUTHORS_NOTE
        : undefined;
  if (verdict === "failed") return { message: "The reviewer could not start, so Bridge closed this check. The card in the chat says why.", note };
  if (verdict === "verified" || verdict === "waived") return { message: reused ? "These changes were already checked." : "The checks finished.", note };
  return { message: reused ? "These changes are already being verified." : checksOnly ? "The checks started." : "Verification started.", note };
}

/** Only a chat the person started can ask; the host refuses a worker with `not_top_level`. */
export function canVerifySession(session: { parentSessionId?: string | null; depth?: number | null }): boolean {
  return !session.parentSessionId && (session.depth ?? 0) === 0;
}

/** Brings the chat's verification card into view and focus. */
export function showVerificationCard(attemptId?: string) {
  if (typeof document === "undefined") return;
  const cards = document.querySelectorAll<HTMLElement>("[data-verification-card]");
  const card = [...cards].find(element => element.dataset.verificationCard === attemptId) ?? cards[cards.length - 1];
  if (!card) return;
  card.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  card.focus({ preventScroll: true });
}

/**
 * One Verify request at a time. `scope` is the chat: a refusal or a status
 * belongs to the chat that asked, so switching chats never shows another
 * chat's line. `knownAttemptId` is the gate the chat shows now, so a request
 * the host answers with that same gate reads as already running.
 */
export function useVerifyChanges(verify: VerifyChanges | undefined, scope: string, knownAttemptId?: string) {
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<(VerifyRefusal & { scope: string }) | null>(null);
  const [status, setStatus] = useState<(VerifyStatus & { scope: string; attemptId: string }) | null>(null);
  const alive = useRef(true);
  const known = useRef(knownAttemptId);
  useEffect(() => { known.current = knownAttemptId; }, [knownAttemptId]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const lastRefusal = refusal?.scope === scope ? refusal.reason : undefined;
  const run = useCallback(async (checksOnly: boolean) => {
    if (!verify) return;
    const before = known.current;
    setPending(true);
    setRefusal(null);
    setStatus(null);
    try {
      const result = await verify(checksOnly);
      if (!alive.current) return;
      if (result.kind === "refused") setRefusal({ reason: result.reason, message: result.message, scope });
      else setStatus({ ...verifyStatus(result, before, checksOnly, lastRefusal), scope, attemptId: result.completion.attemptId });
    } catch (error) {
      if (alive.current) setRefusal({ reason: "error", message: friendlyError(error, "Couldn't start verifying these changes. Try again."), scope });
    } finally {
      if (alive.current) setPending(false);
    }
  }, [verify, scope, lastRefusal]);
  return {
    pending,
    refusal: refusal?.scope === scope ? refusal : null,
    status: status?.scope === scope ? status : null,
    run,
  };
}

/** True of a checks-only gate too: the review is asked for, and runs only when another family can do it. */
export const VERIFY_TOOLTIP = "Check these changes against the base branch: the build and tests where Bridge finds them, and a review by an agent from another model family when one is available";

export function VerifyButton({ pending, onClick, label = "Verify these changes", size = "xs", disabled = false, tooltipSide }: { pending: boolean; onClick: () => void; label?: string; size?: "xs" | "2xs"; disabled?: boolean; tooltipSide?: "top" | "bottom" }) {
  return <Button variant="outline" size={size} loading={pending} disabled={disabled} onClick={onClick}
    aria-label="Verify these changes" tooltip={VERIFY_TOOLTIP} tooltipSide={tooltipSide}>
    <ShieldCheck aria-hidden="true" />{label}
  </Button>;
}

/** The host's reason, inline. Where only the review is out of reach, the checks can still run alone. */
export function VerifyRefusalNote({ refusal, pending, onChecksOnly, className }: { refusal: VerifyRefusal; pending: boolean; onChecksOnly: () => void; className?: string }) {
  return <Alert variant={refusal.reason === "error" ? "error" : "warning"} data-verify-refusal={refusal.reason} className={className}>
    <CircleAlert aria-hidden="true" />
    <AlertDescription>{refusal.message}</AlertDescription>
    {CHECKS_ONLY_REASONS.has(refusal.reason) && <AlertAction>
      <Button variant="outline" size="xs" loading={pending} onClick={onChecksOnly}>Run checks only</Button>
    </AlertAction>}
  </Alert>;
}

/** What the last request did, with a way to the card that carries the result. */
export function VerifyStatusNote({ status, className }: { status: VerifyStatus & { attemptId: string }; className?: string }) {
  return <p role="status" data-verify-status className={cn("text-caption", className)}>
    <span className="text-muted-foreground">{status.message} </span>
    <Button variant="text" size="inline" onClick={() => showVerificationCard(status.attemptId)}>Show the card</Button>
    {status.note && <span className="mt-0.5 block text-muted-foreground">{status.note}</span>}
  </p>;
}
