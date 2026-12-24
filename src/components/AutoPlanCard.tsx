import { useState } from "react";
import { Ban, Check, CheckSquare, CircleAlert, Clock, ExternalLink, FileText, GitBranch, GitCommitHorizontal, GitPullRequest, MessageSquare, Network, PencilLine, Play, RotateCcw, Terminal, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonDot } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { friendlyError } from "../errors";
import type { ConversationItem } from "../transcript/item";
import type { AutoRunBlocked, AutoRunOutcomeStatus, AutoRunStage } from "../transcript/events";
import type { AutoEvidenceRequest, AutoGoalSpec, AutoSandboxSetup, WorkspaceSessionKind } from "../types";
import { AutoRunReport, AutoSandboxChoice, STAGE_LABEL, useSandboxChoice, type LoadSandbox } from "./AutoSandboxChoice";

export type AutoRunOutcome = {
  status: AutoRunOutcomeStatus;
  text: string;
  error?: string;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  commitsAhead?: number;
  commandsPassed?: number;
  commandsFailed?: number;
  deliveryError?: string;
  blocked?: AutoRunBlocked;
};

export type AutoPlanCardData = {
  planId: string;
  summary: string;
  steps: string[];
  goalSpec?: AutoGoalSpec;
  evidence: AutoEvidenceRequest[];
  verificationChecklist: string[];
  revision: number;
  executionMode: WorkspaceSessionKind;
  goal?: string;
  feedback?: string;
  error?: string;
  nonInteractive: boolean;
  status: "planning" | "failed" | "pending" | "approved" | "superseded" | "cancelled";
  /** How the approved run ended, once it has. */
  outcome?: AutoRunOutcome;
  /** The plan runs in a closed sandbox. */
  inSandbox: boolean;
  stage?: AutoRunStage;
};

const OUTCOME_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function safeHttpUrl(value: unknown): string | undefined {
  const raw = optionalText(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function readOutcome(value: unknown): AutoRunOutcome | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.status !== "string" || !OUTCOME_STATUSES.has(candidate.status)) return undefined;
  return {
    status: candidate.status as AutoRunOutcomeStatus,
    text: optionalText(candidate.text) ?? "",
    error: optionalText(candidate.error),
    branch: optionalText(candidate.branch),
    prNumber: optionalCount(candidate.prNumber),
    prUrl: safeHttpUrl(candidate.prUrl),
    commitsAhead: optionalCount(candidate.commitsAhead),
    commandsPassed: optionalCount(candidate.commandsPassed),
    commandsFailed: optionalCount(candidate.commandsFailed),
    deliveryError: optionalText(candidate.deliveryError),
    blocked: candidate.blocked as AutoRunBlocked | undefined,
  };
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function readGoalSpec(value: unknown): AutoGoalSpec | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<AutoGoalSpec>;
  if (typeof candidate.goalKind !== "string" || !Array.isArray(candidate.evidence)) return undefined;
  return candidate as AutoGoalSpec;
}

function formatKindLabel(kind: string): string {
  return kind.replace(/_/g, " ");
}

/** Extract normalized Auto plan fields from a transcript `ConversationItem`. */
export function readAutoPlanCardData(item: ConversationItem): AutoPlanCardData {
  const planId = typeof item.data.planId === "string" ? item.data.planId : "";
  const summary = typeof item.data.summary === "string" && item.data.summary.trim()
    ? item.data.summary
    : item.text;
  const steps = readStringList(item.data.steps);
  const goalSpec = readGoalSpec(item.data.goalSpec);
  const legacyChecklist = readStringList(item.data.verificationChecklist);
  const evidence: AutoEvidenceRequest[] = goalSpec
    ? goalSpec.evidence.filter((req) => typeof req?.criterion === "string" && req.criterion.trim().length > 0)
    : legacyChecklist.map((criterion, index) => ({
        id: `check-${index + 1}`,
        criterion,
        kinds: [],
      }));
  const verificationChecklist = goalSpec
    ? evidence.map((req) => req.criterion)
    : legacyChecklist;
  const revision = typeof item.data.revision === "number" && Number.isFinite(item.data.revision) && item.data.revision >= 0
    ? item.data.revision
    : 1;
  const executionMode: WorkspaceSessionKind = item.data.executionMode === "direct" ? "direct" : "orchestrator";
  const goal = optionalText(item.data.goal);
  const feedback = optionalText(item.data.feedback);
  const error = optionalText(item.data.error);
  const nonInteractive = item.data.nonInteractive === true;
  const rawStatus = item.status ?? "pending";
  const status: AutoPlanCardData["status"] =
    rawStatus === "planning" ? "planning"
    : rawStatus === "failed" ? "failed"
    : rawStatus === "approved" ? "approved"
    : rawStatus === "superseded" ? "superseded"
    : rawStatus === "cancelled" ? "cancelled"
    : "pending";
  return {
    planId,
    summary,
    steps,
    goalSpec,
    evidence,
    verificationChecklist,
    revision,
    executionMode,
    goal,
    feedback,
    error,
    nonInteractive,
    status,
    outcome: readOutcome(item.data.outcome),
    inSandbox: item.data.sandbox !== undefined,
    stage: typeof item.data.stage === "string" && item.data.stage in STAGE_LABEL ? item.data.stage as AutoRunStage : undefined,
  };
}

const STATUS_LABEL: Record<AutoPlanCardData["status"], string> = {
  planning: "Drafting plan",
  failed: "Plan failed",
  pending: "Awaiting approval",
  approved: "Approved · unattended",
  superseded: "Superseded",
  cancelled: "Cancelled",
};

const OUTCOME_PRESENTATION: Record<AutoRunOutcomeStatus, {
  label: string;
  variant: "success" | "error" | "warning" | "muted";
  icon: typeof Check;
}> = {
  completed: { label: "Completed", variant: "success", icon: Check },
  failed: { label: "Failed", variant: "error", icon: CircleAlert },
  timed_out: { label: "Timed out", variant: "warning", icon: Clock },
  cancelled: { label: "Cancelled", variant: "muted", icon: Ban },
};

/** Inline plan & verification checklist gate card rendered in the transcript
 *  for Auto mode chats. Never branches on harness identity. */
export function AutoPlanCard({
  item,
  readOnly = false,
  onApprove,
  onLoadSandbox,
  onRequestChanges,
  onRetry,
  onCancel,
}: {
  item: ConversationItem;
  readOnly?: boolean;
  onApprove?: (planId: string, sandbox?: AutoSandboxSetup) => Promise<void> | void;
  onLoadSandbox?: LoadSandbox;
  onRequestChanges?: (planId: string, revision: number) => void;
  onRetry?: (prompt: string) => Promise<void> | void;
  onCancel?: () => Promise<void> | void;
}) {
  const plan = readAutoPlanCardData(item);
  const [busy, setBusy] = useState<"approve" | "retry" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = plan.status === "pending";
  const choice = useSandboxChoice(plan.planId, pending && !readOnly, onLoadSandbox);
  const planning = plan.status === "planning";
  const failed = plan.status === "failed";
  const retryPrompt = plan.feedback ?? plan.goal;
  const outcome = plan.outcome ? { ...plan.outcome, ...OUTCOME_PRESENTATION[plan.outcome.status] } : undefined;
  const ModeIcon = plan.executionMode === "direct" ? MessageSquare : Network;
  const modeLabel = plan.executionMode === "direct" ? "Direct" : "Orchestrator";
  const modeHint = plan.executionMode === "direct"
    ? "Selected harness runs build, self-review, and verification"
    : "Orchestrator delegates build, review, and QA to available Bridge subagents";

  const showSummary = Boolean(plan.summary) && !(outcome && plan.revision === 0) && !failed;
  const failureText = failed ? (plan.error ?? (plan.summary || "Planning did not produce a valid plan.")) : undefined;
  const hasBody = showSummary || Boolean(failureText) || Boolean(plan.feedback) || plan.steps.length > 0 || plan.evidence.length > 0 || Boolean(error) || Boolean(choice) || Boolean(outcome?.deliveryError || outcome?.blocked);

  const handleApprove = async () => {
    if (!onApprove || !plan.planId || busy) return;
    setBusy("approve");
    setError(null);
    try {
      if (choice?.setup) await onApprove(plan.planId, choice.setup);
      else await onApprove(plan.planId);
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't approve the plan."));
    } finally {
      setBusy(null);
    }
  };

  const handleRetry = async () => {
    if (!onRetry || !retryPrompt || busy) return;
    setBusy("retry");
    setError(null);
    try {
      await onRetry(retryPrompt);
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't retry planning."));
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (!onCancel || busy) return;
    setBusy("cancel");
    setError(null);
    try {
      await onCancel();
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't cancel the Auto run."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      role={pending || failed ? "region" : "status"}
      aria-label={plan.revision > 0 ? `Auto plan revision v${plan.revision}` : "Auto run status"}
      data-slot="auto-plan-card"
      data-auto-plan-status={plan.status}
      data-auto-plan-revision={plan.revision}
      data-auto-run-outcome={outcome?.status}
      className={cn(
        "my-3.5 min-w-0 overflow-hidden wrap-anywhere rounded-lg border border-border bg-card",
        (plan.status === "superseded" || plan.status === "cancelled") && "opacity-75",
      )}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2.5 sm:px-4">
        <FileText className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <b className="text-meta font-medium text-foreground">
          {plan.revision > 0 ? "Plan & checklist" : (outcome ? "Auto run" : (item.title || "Auto run"))}
        </b>
        {plan.revision > 0 && (
          <span className="rounded-sm border border-border px-1.5 py-px font-mono text-micro text-muted-foreground">
            v{plan.revision}
          </span>
        )}
        {plan.revision > 0 && (
          <Tip label={modeHint}>
            <span className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-px text-micro font-medium text-foreground">
              <ModeIcon className="size-2.5 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              {modeLabel}
            </span>
          </Tip>
        )}
        {plan.revision > 0 && plan.goalSpec && (
          <span className="rounded-sm border border-border bg-muted/30 px-1.5 py-px text-micro text-muted-foreground capitalize">
            {formatKindLabel(plan.goalSpec.goalKind)}
          </span>
        )}
        {outcome ? (
          <Badge variant={outcome.variant} size="sm" className="ml-auto">
            <outcome.icon aria-hidden="true" />
            {outcome.label}
          </Badge>
        ) : failed ? (
          <Badge variant="error" size="sm" className="ml-auto">
            <CircleAlert aria-hidden="true" />
            {STATUS_LABEL.failed}
          </Badge>
        ) : <span
          className={cn(
            "ml-auto inline-flex items-center gap-1 text-caption font-medium",
            plan.status === "approved"
              ? "text-success"
              : plan.status === "pending"
                ? "text-foreground"
                : "text-muted-foreground",
          )}
        >
          {planning && <SkeletonDot />}
          {plan.status === "approved" && <Check className="size-3" strokeWidth={2} aria-hidden="true" />}
          {plan.status === "approved" && plan.inSandbox ? "Approved · closed sandbox" : STATUS_LABEL[plan.status]}
        </span>}
      </header>

      {hasBody && (
        <div className="space-y-3 px-3.5 py-3 sm:px-4">
          {showSummary && (
            <p className={cn("text-ui", planning ? "text-muted-foreground" : "text-foreground")}>{plan.summary}</p>
          )}

          {failureText && (
            <p role="alert" className="text-ui text-destructive">
              {failureText}
            </p>
          )}

          {plan.feedback && (
            <p className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-caption text-muted-foreground">
              <span className="font-medium text-foreground">Change requested:</span> {plan.feedback}
            </p>
          )}

          {plan.steps.length > 0 && (
            <div>
              <h3 className="mb-1.5 text-caption font-medium text-muted-foreground">Plan steps</h3>
              <ol className="space-y-1.5">
                {plan.steps.map((step, index) => (
                  <li key={`${index}-${step}`} className="flex items-start gap-2 text-ui text-foreground">
                    <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-border font-mono text-micro text-muted-foreground tabular-nums">
                      {index + 1}
                    </span>
                    <span className="min-w-0 leading-snug">{step}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {plan.evidence.length > 0 && (
            <div>
              <h3 className="mb-1.5 text-caption font-medium text-muted-foreground">
                {plan.goalSpec ? "Evidence requests" : "Verification checklist"}
              </h3>
              <ul className="space-y-1.5">
                {plan.evidence.map((req, index) => (
                  <li key={`${req.id || index}-${req.criterion}`} className="flex items-start gap-2 text-ui text-muted-foreground">
                    <CheckSquare className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                    <div className="min-w-0 space-y-1">
                      <span className="block leading-snug text-foreground">{req.criterion}</span>
                      {Array.isArray(req.kinds) && req.kinds.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          {req.kinds.map((kind) => (
                            <span
                              key={kind}
                              className="rounded-sm border border-border bg-muted/40 px-1.5 py-px font-mono text-micro text-muted-foreground"
                            >
                              {formatKindLabel(kind)}
                            </span>
                          ))}
                        </div>
                      )}
                      {req.hint && (
                        <p className="text-caption text-muted-foreground">{req.hint}</p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {choice && <AutoSandboxChoice choice={choice} disabled={busy !== null} />}

          <AutoRunReport deliveryError={outcome?.deliveryError} blocked={outcome?.blocked} />

          {error && (
            <p role="alert" className="text-caption text-destructive">
              {error}
            </p>
          )}
        </div>
      )}

      {pending && !readOnly && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2.5 sm:px-4">
          <Button
            size="xs"
            onClick={() => void handleApprove()}
            disabled={!onApprove || !plan.planId || busy !== null || choice?.loading}
            aria-busy={busy === "approve" || undefined}
          >
            <Play className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Approve & Run
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => onRequestChanges?.(plan.planId, plan.revision)}
            disabled={!onRequestChanges || !plan.planId || busy !== null}
          >
            <PencilLine className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Request changes
          </Button>
          <Button
            variant="quiet"
            size="xs"
            className="ml-auto"
            onClick={() => void handleCancel()}
            disabled={!onCancel || busy !== null}
            aria-busy={busy === "cancel" || undefined}
          >
            <X className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Cancel
          </Button>
        </footer>
      )}

      {planning && !readOnly && onCancel && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2 sm:px-4">
          <span className="text-caption text-muted-foreground">
            Read-only pass — no files will be edited until you approve.
          </span>
          <Button
            variant="quiet"
            size="xs"
            className="ml-auto"
            onClick={() => void handleCancel()}
            disabled={busy !== null}
            aria-busy={busy === "cancel" || undefined}
          >
            <X className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Cancel
          </Button>
        </footer>
      )}

      {failed && !readOnly && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2.5 sm:px-4">
          {retryPrompt && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void handleRetry()}
              disabled={!onRetry || busy !== null}
              aria-busy={busy === "retry" || undefined}
            >
              <RotateCcw className="size-3" strokeWidth={1.75} aria-hidden="true" />
              Retry
            </Button>
          )}
          <Button
            variant="quiet"
            size="xs"
            className="ml-auto"
            onClick={() => void handleCancel()}
            disabled={!onCancel || busy !== null}
            aria-busy={busy === "cancel" || undefined}
          >
            <X className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Cancel
          </Button>
        </footer>
      )}

      {outcome && (
        <footer className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-border bg-muted/20 px-3.5 py-2 text-caption text-muted-foreground sm:px-4">
          <outcome.icon
            className={cn(
              "size-3 shrink-0",
              outcome.status === "completed" && "text-success",
              outcome.status === "failed" && "text-destructive",
              outcome.status === "timed_out" && "text-warning",
            )}
            strokeWidth={2}
            aria-hidden="true"
          />
          <span className={cn("min-w-0", outcome.status === "failed" && "text-destructive")}>
            {outcome.status === "failed" ? (outcome.error ?? (outcome.text || "The Auto run failed.")) : outcome.text}
          </span>
          {outcome.branch && (
            <span className="inline-flex min-w-0 items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-px font-mono text-micro text-foreground">
              <GitBranch className="size-3 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <span className="truncate">{outcome.branch}</span>
            </span>
          )}
          {outcome.commitsAhead !== undefined && outcome.commitsAhead > 0 && (
            <span className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-px font-mono text-micro text-muted-foreground tabular-nums">
              <GitCommitHorizontal className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {outcome.commitsAhead} {outcome.commitsAhead === 1 ? "commit" : "commits"}
            </span>
          )}
          {outcome.prUrl && (
            <a
              href={outcome.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-sm border border-border bg-card px-1.5 py-px font-mono text-micro font-medium text-foreground transition-colors hover:bg-accent"
            >
              <GitPullRequest className="size-3 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              {outcome.prNumber !== undefined ? `PR #${outcome.prNumber}` : "Pull request"}
              <ExternalLink className="size-2.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            </a>
          )}
          {((outcome.commandsPassed ?? 0) > 0 || (outcome.commandsFailed ?? 0) > 0) && (
            <Tip label="Commands observed by Bridge during this run">
              <span className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-px font-mono text-micro text-muted-foreground tabular-nums">
                <Terminal className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                {[
                  (outcome.commandsPassed ?? 0) > 0 ? `${outcome.commandsPassed} passed` : null,
                  (outcome.commandsFailed ?? 0) > 0 ? `${outcome.commandsFailed} failed` : null,
                ].filter(Boolean).join(", ")}
              </span>
            </Tip>
          )}
        </footer>
      )}

      {!outcome && plan.inSandbox && plan.status === "approved" && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2 text-caption text-muted-foreground sm:px-4">
          <SkeletonDot />
          <span role="status">{plan.stage ? STAGE_LABEL[plan.stage] : "Starting the sandbox"}</span>
          {!readOnly && onCancel && (
            <Button variant="quiet" size="xs" className="ml-auto" onClick={() => void handleCancel()} disabled={busy !== null} aria-busy={busy === "cancel" || undefined}>
              <X className="size-3" strokeWidth={1.75} aria-hidden="true" />
              Cancel
            </Button>
          )}
        </footer>
      )}

      {!outcome && !plan.inSandbox && plan.status === "approved" && (
        <footer className="flex items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2 text-caption text-muted-foreground sm:px-4">
          <Check className="size-3 shrink-0 text-success" strokeWidth={2} aria-hidden="true" />
          <span>
            {plan.nonInteractive
              ? "Approved. Running end-to-end with no further prompts."
              : "Plan approved."}
          </span>
        </footer>
      )}
    </section>
  );
}
