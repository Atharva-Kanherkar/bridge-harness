import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ShieldCheck } from "lucide-react";
import type { VerifySessionChangesRefusal, VerifySessionChangesResult } from "../types";
import { friendlyError } from "../errors";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

// "Verify these changes", shared by the Changes pane and the Work pane's
// overview. The host derives what changed and picks the reviewer; this only
// asks, and shows a refusal where the person asked.

/** Asks the host to open a gate for the chat's own changes. */
export type VerifyChanges = (checksOnly: boolean) => Promise<VerifySessionChangesResult>;

export type VerifyRefusal = { reason: VerifySessionChangesRefusal | "error"; message: string };

/**
 * One Verify request at a time. `scope` is the chat: a refusal belongs to the
 * chat that asked, so switching chats never shows another chat's reason.
 */
export function useVerifyChanges(verify: VerifyChanges | undefined, scope: string) {
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<(VerifyRefusal & { scope: string }) | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const run = useCallback(async (checksOnly: boolean) => {
    if (!verify) return;
    setPending(true);
    setRefusal(null);
    try {
      const result = await verify(checksOnly);
      if (!alive.current) return;
      if (result.kind === "refused") setRefusal({ reason: result.reason, message: result.message, scope });
    } catch (error) {
      if (alive.current) setRefusal({ reason: "error", message: friendlyError(error, "Couldn't start verifying these changes. Try again."), scope });
    } finally {
      if (alive.current) setPending(false);
    }
  }, [verify, scope]);
  return { pending, refusal: refusal?.scope === scope ? refusal : null, run };
}

export function VerifyButton({ pending, onClick, label = "Verify these changes", size = "xs" }: { pending: boolean; onClick: () => void; label?: string; size?: "xs" | "2xs" }) {
  return <Button variant="outline" size={size} loading={pending} onClick={onClick}
    tooltip="Run the build and tests, and have an agent from another model family review the diff">
    <ShieldCheck aria-hidden="true" />{label}
  </Button>;
}

/** The host's reason, inline. Without another model family, the checks can still run alone. */
export function VerifyRefusalNote({ refusal, pending, onChecksOnly, className }: { refusal: VerifyRefusal; pending: boolean; onChecksOnly: () => void; className?: string }) {
  return <Alert variant={refusal.reason === "error" ? "error" : "warning"} data-verify-refusal={refusal.reason} className={className}>
    <CircleAlert aria-hidden="true" />
    <AlertDescription>{refusal.message}</AlertDescription>
    {refusal.reason === "no_eligible_verifier" && <AlertAction>
      <Button variant="outline" size="xs" loading={pending} onClick={onChecksOnly}>Run checks only</Button>
    </AlertAction>}
  </Alert>;
}
