// A task's verification in the Run Cockpit: one row per dimension with its
// checks, and whether the head carries a fresh signed attestation. Laid out
// like a pull request's checks list: worst status first in each row, the
// detail one click away.
import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Circle, Clock, Flag, MinusCircle, ShieldAlert, ShieldCheck, ShieldQuestion, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import {
  CHECK_TONE_LABEL,
  attestationState,
  checkTone,
  shortSha,
  verificationRows,
  type CheckTone,
  type DimensionRow,
} from "../../factoryCockpit";
import type { FactoryCheck, FactoryTask, FactoryVerificationDimension, VerificationGetResult } from "../../protocol/generated/protocol";

export type VerificationApi = Pick<typeof bridgeApi, "factoryVerification" | "factoryAttestationVerify">;

const TONE_ICON = { passed: CheckCircle2, failed: XCircle, error: AlertTriangle, pending: Clock, skipped: MinusCircle, flagged: Flag, none: Circle } as const;
const TONE_TEXT: Record<CheckTone, string> = {
  passed: "text-success",
  failed: "text-destructive",
  error: "text-destructive",
  pending: "text-muted-foreground",
  skipped: "text-muted-foreground",
  flagged: "text-warning",
  none: "text-muted-foreground",
};
export const BADGE_ICON = { success: ShieldCheck, warning: ShieldAlert, muted: ShieldQuestion } as const;

interface SignatureCheck {
  attestationId: string;
  valid: boolean;
  text: string;
}

export function VerificationPanel({ task, api, pollMs }: { task: FactoryTask; api: VerificationApi; pollMs: number }) {
  const [result, setResult] = useState<VerificationGetResult>();
  const [error, setError] = useState<string>();
  const [signature, setSignature] = useState<SignatureCheck>();
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const next = await api.factoryVerification(task.id);
        if (!live) return;
        setResult(next);
        setError(undefined);
      } catch (failure) {
        if (live) setError(friendlyError(failure, "Couldn't read this task's verification."));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), pollMs);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, task.id, pollMs]);

  const attestation = result?.attestation ?? undefined;
  const state = attestationState(result);
  const BadgeIcon = BADGE_ICON[state.tone];
  const shownSignature = signature && signature.attestationId === attestation?.id ? signature : undefined;

  const checkSignature = async () => {
    if (!attestation) return;
    setChecking(true);
    try {
      const verdict = await api.factoryAttestationVerify(attestation.id);
      const text = verdict.valid
        ? `Signature valid: signed by this Bridge (key ${verdict.keyId.slice(0, 12)}) for ${shortSha(verdict.commitSha)}.`
        : `Signature not valid: ${verdict.reason ?? "it does not match."}`;
      setSignature({ attestationId: attestation.id, valid: verdict.valid, text });
    } catch (failure) {
      setSignature({ attestationId: attestation.id, valid: false, text: friendlyError(failure, "Couldn't check the signature.") });
    } finally {
      setChecking(false);
    }
  };

  return <section aria-label="Verification" className="flex min-h-0 flex-col gap-2 px-3 py-2">
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant={state.tone} aria-label={`Attestation: ${state.label}`}><BadgeIcon className="size-3" aria-hidden />{state.label}</Badge>
      {result?.commitSha && <span className="font-mono text-caption text-muted-foreground">{shortSha(result.commitSha)}</span>}
      {attestation && !attestation.stale && <Button className="ml-auto" size="xs" variant="ghost" disabled={checking} onClick={() => void checkSignature()}>Check signature</Button>}
    </div>
    {shownSignature && <p role="status" className={cn("text-caption", shownSignature.valid ? "text-success" : "text-destructive")}>{shownSignature.text}</p>}
    {result?.signals.includes("test_mutation") && !attestation && <p className="text-caption text-warning">
      This commit changes existing tests. Answer its decision to accept the changes or send the task back.
    </p>}
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    {result && <VerificationRows checks={result.checks} />}
  </section>;
}

/** The nine dimensions, worst status first in each row, a row's checks one
 *  click away. Shared by the cockpit's drawer and the Proof page. */
export function VerificationRows({ checks }: { checks: FactoryCheck[] }) {
  const [expanded, setExpanded] = useState<FactoryVerificationDimension>();
  return <ul aria-label="Checks" className="flex flex-col">
    {verificationRows(checks).map(row => <Row key={row.dimension} row={row} open={expanded === row.dimension}
      onToggle={() => setExpanded(current => current === row.dimension ? undefined : row.dimension)} />)}
  </ul>;
}

function Row({ row, open, onToggle }: { row: DimensionRow; open: boolean; onToggle: () => void }) {
  const Icon = TONE_ICON[row.tone];
  const Chevron = open ? ChevronDown : ChevronRight;
  const empty = row.checks.length === 0;
  return <li data-tone={row.tone} className="flex flex-col">
    <RowButton size="sm" tone="muted" aria-expanded={empty ? undefined : open} disabled={empty} onClick={onToggle}
      aria-label={`${row.label}: ${CHECK_TONE_LABEL[row.tone]}`}>
      <Icon className={cn("size-3.5 shrink-0", TONE_TEXT[row.tone])} aria-hidden />
      <span className="truncate text-foreground">{row.label}</span>
      <span className={cn("ml-auto shrink-0 tabular-nums", TONE_TEXT[row.tone])}>{CHECK_TONE_LABEL[row.tone]}</span>
      {!empty && <Chevron className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
    </RowButton>
    {open && <ul aria-label={`${row.label} checks`} className="mb-1 ml-6 flex flex-col gap-1.5 border-l border-border pl-3">
      {row.checks.map(check => {
        const tone = checkTone(check);
        return <li key={check.id} className="flex flex-col gap-0.5 text-caption">
          <span className="flex items-center gap-2">
            <span className="font-mono">{check.name}</span>
            {check.modelFamily && <Badge variant="outline">{check.modelFamily}</Badge>}
            <span className={cn("ml-auto", TONE_TEXT[tone])}>{CHECK_TONE_LABEL[tone]}</span>
          </span>
          <span className="whitespace-pre-wrap text-muted-foreground">{check.summary}</span>
          {check.findings.length > 0 && <ul className="flex flex-col gap-0.5">
            {check.findings.map((finding, index) => <li key={index} className={cn(finding.severity === "error" ? "text-destructive" : finding.severity === "warning" ? "text-warning" : "text-muted-foreground")}>
              {finding.path && <span className="font-mono">{finding.path}{finding.line ? `:${finding.line}` : ""} </span>}{finding.message}
            </li>)}
          </ul>}
        </li>;
      })}
    </ul>}
  </li>;
}
