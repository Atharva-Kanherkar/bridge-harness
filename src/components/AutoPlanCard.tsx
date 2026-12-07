import { useState } from "react";
import { Check, CheckSquare, Cpu, FileText, MessageSquare, Network, PencilLine, Play, Plus, SlidersHorizontal, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { friendlyError } from "../errors";
import type { ConversationItem } from "../transcript/item";
import type {
  AutoDeliverable,
  AutoEvidenceRequest,
  AutoGoalKind,
  AutoGoalSpec,
  AutoResourceRequest,
  DeliverableKind,
  EvidenceKind,
  GpuKind,
  WorkspaceSessionKind,
} from "../types";

const GOAL_KINDS: readonly AutoGoalKind[] = [
  "code_change",
  "new_project",
  "ml_model",
  "research_document",
  "data_analysis",
  "other",
];

const DELIVERABLE_KINDS: readonly DeliverableKind[] = [
  "branch",
  "file",
  "directory",
  "model_weights",
  "dataset",
  "document",
  "report",
];

const EVIDENCE_KINDS: readonly EvidenceKind[] = [
  "command_log",
  "test_report",
  "metrics",
  "plot",
  "screenshot",
  "video",
  "document",
  "notebook",
  "model_card",
  "reproduce_script",
  "citation_report",
  "toolchain_ledger",
  "other",
];

const GPU_KINDS: readonly GpuKind[] = ["any", "cuda", "rocm", "metal", "vulkan"];

export type AutoPlanCardData = {
  planId: string;
  summary: string;
  steps: string[];
  goalSpec?: AutoGoalSpec;
  evidence: AutoEvidenceRequest[];
  verificationChecklist: string[];
  revision: number;
  executionMode: WorkspaceSessionKind;
  feedback?: string;
  nonInteractive: boolean;
  status: "pending" | "approved" | "superseded" | "cancelled";
};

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

function formatMemory(memoryMib: number): string {
  if (memoryMib >= 1024 && memoryMib % 1024 === 0) {
    return `${memoryMib / 1024} GiB RAM`;
  }
  return `${memoryMib} MiB RAM`;
}

function formatWallClock(secs: number): string {
  if (secs >= 3600 && secs % 3600 === 0) {
    return `${secs / 3600}h limit`;
  }
  return `${Math.max(1, Math.round(secs / 60))}m limit`;
}

function formatResourceSummary(resources: AutoResourceRequest): string[] {
  const parts = [
    `${resources.cpus} CPU`,
    formatMemory(resources.memoryMib),
    `${resources.diskGib} GiB disk`,
    formatWallClock(resources.maxWallClockSecs),
  ];
  if (resources.gpu) {
    const vram = resources.gpu.minVramGib ? ` (${resources.gpu.minVramGib} GiB VRAM)` : "";
    parts.push(`${resources.gpu.count}x ${resources.gpu.kind} GPU${vram}`);
  }
  return parts;
}

function cloneGoalSpec(spec: AutoGoalSpec): AutoGoalSpec {
  return {
    goalKind: spec.goalKind,
    deliverables: (spec.deliverables ?? []).map((item) => ({
      id: item.id,
      kind: item.kind,
      path: item.path ?? "",
      inGit: Boolean(item.inGit),
    })),
    evidence: (spec.evidence ?? []).map((item) => ({
      id: item.id,
      criterion: item.criterion,
      kinds: [...(item.kinds ?? [])],
      hint: item.hint ?? "",
    })),
    resources: {
      cpus: spec.resources?.cpus ?? 4,
      memoryMib: spec.resources?.memoryMib ?? 4096,
      diskGib: spec.resources?.diskGib ?? 20,
      maxWallClockSecs: spec.resources?.maxWallClockSecs ?? 3600,
      gpu: spec.resources?.gpu ? { ...spec.resources.gpu } : null,
    },
  };
}

function sanitizeGoalSpec(draft: AutoGoalSpec): AutoGoalSpec {
  const deliverables: AutoDeliverable[] = draft.deliverables
    .map((item, idx) => ({
      id: item.id.trim() || `deliverable-${idx + 1}`,
      kind: item.kind,
      path: item.path?.trim() ? item.path.trim() : null,
      inGit: item.inGit,
    }));
  const evidence: AutoEvidenceRequest[] = draft.evidence
    .filter((item) => item.criterion.trim().length > 0)
    .map((item, idx) => ({
      id: item.id.trim() || `evidence-${idx + 1}`,
      criterion: item.criterion.trim(),
      kinds: item.kinds.length > 0 ? item.kinds : ["other"],
      hint: item.hint?.trim() ? item.hint.trim() : null,
    }));
  const positive = (value: number, fallback: number, min: number) =>
    Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
  return {
    goalKind: draft.goalKind,
    deliverables,
    evidence,
    resources: {
      cpus: positive(draft.resources.cpus, 4, 1),
      memoryMib: positive(draft.resources.memoryMib, 4096, 256),
      diskGib: positive(draft.resources.diskGib, 20, 1),
      maxWallClockSecs: positive(draft.resources.maxWallClockSecs, 3600, 60),
      gpu: draft.resources.gpu
        ? {
            kind: draft.resources.gpu.kind,
            count: positive(draft.resources.gpu.count, 1, 1),
            minVramGib:
              draft.resources.gpu.minVramGib && draft.resources.gpu.minVramGib > 0
                ? Math.floor(draft.resources.gpu.minVramGib)
                : null,
          }
        : null,
    },
  };
}

const INPUT_CLS =
  "h-7 rounded-sm border border-border bg-background px-2 text-caption text-foreground focus:outline-none focus:ring-1 focus:ring-ring";

function AutoGoalSpecEditor({
  initialSpec,
  busy,
  onSave,
  onClose,
}: {
  initialSpec: AutoGoalSpec;
  busy: boolean;
  onSave: (feedback: string, spec: AutoGoalSpec) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<AutoGoalSpec>(() => cloneGoalSpec(initialSpec));
  const [feedback, setFeedback] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const updateDeliverable = (index: number, patch: Partial<AutoDeliverable>) => {
    setDraft((prev) => ({
      ...prev,
      deliverables: prev.deliverables.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    }));
  };

  const addDeliverable = () => {
    setDraft((prev) => ({
      ...prev,
      deliverables: [
        ...prev.deliverables,
        { id: `deliverable-${prev.deliverables.length + 1}`, kind: "file", path: "", inGit: true },
      ],
    }));
  };

  const removeDeliverable = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      deliverables: prev.deliverables.filter((_, idx) => idx !== index),
    }));
  };

  const updateEvidence = (index: number, patch: Partial<AutoEvidenceRequest>) => {
    setDraft((prev) => ({
      ...prev,
      evidence: prev.evidence.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    }));
  };

  const toggleEvidenceKind = (index: number, kind: EvidenceKind) => {
    setDraft((prev) => ({
      ...prev,
      evidence: prev.evidence.map((item, idx) => {
        if (idx !== index) return item;
        const exists = item.kinds.includes(kind);
        return {
          ...item,
          kinds: exists ? item.kinds.filter((entry) => entry !== kind) : [...item.kinds, kind],
        };
      }),
    }));
  };

  const addEvidence = () => {
    setDraft((prev) => ({
      ...prev,
      evidence: [
        ...prev.evidence,
        { id: `evidence-${prev.evidence.length + 1}`, criterion: "", kinds: ["command_log"], hint: "" },
      ],
    }));
  };

  const removeEvidence = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      evidence: prev.evidence.filter((_, idx) => idx !== index),
    }));
  };

  const handleSubmit = async () => {
    const cleaned = sanitizeGoalSpec(draft);
    if (cleaned.evidence.length === 0) {
      setValidationError("Keep at least one evidence criterion.");
      return;
    }
    setValidationError(null);
    await onSave(feedback.trim(), cleaned);
  };

  return (
    <div
      data-slot="auto-goal-spec-editor"
      className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-caption font-medium text-muted-foreground" htmlFor="auto-spec-goal-kind">
          Goal kind
        </label>
        <select
          id="auto-spec-goal-kind"
          aria-label="Goal kind"
          value={draft.goalKind}
          disabled={busy}
          onChange={(event) => setDraft((prev) => ({ ...prev, goalKind: event.target.value as AutoGoalKind }))}
          className={cn(INPUT_CLS, "capitalize")}
        >
          {GOAL_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {formatKindLabel(kind)}
            </option>
          ))}
        </select>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-caption font-medium text-muted-foreground">Deliverables</span>
          <Button type="button" variant="outline" size="xs" onClick={addDeliverable} disabled={busy}>
            <Plus className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Add deliverable
          </Button>
        </div>
        {draft.deliverables.map((item, idx) => (
          <div key={`del-${idx}`} className="flex flex-wrap items-center gap-1.5">
            <input
              type="text"
              aria-label={`Deliverable ${idx + 1} id`}
              value={item.id}
              disabled={busy}
              placeholder="id"
              onChange={(event) => updateDeliverable(idx, { id: event.target.value })}
              className={cn(INPUT_CLS, "w-28 font-mono")}
            />
            <select
              aria-label={`Deliverable ${idx + 1} kind`}
              value={item.kind}
              disabled={busy}
              onChange={(event) => updateDeliverable(idx, { kind: event.target.value as DeliverableKind })}
              className={cn(INPUT_CLS, "capitalize")}
            >
              {DELIVERABLE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {formatKindLabel(kind)}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label={`Deliverable ${idx + 1} path`}
              value={item.path ?? ""}
              disabled={busy}
              placeholder="relative/path (optional)"
              onChange={(event) => updateDeliverable(idx, { path: event.target.value })}
              className={cn(INPUT_CLS, "min-w-36 flex-1 font-mono")}
            />
            <label className="inline-flex items-center gap-1 text-caption text-muted-foreground">
              <input
                type="checkbox"
                aria-label={`Deliverable ${idx + 1} in git`}
                checked={item.inGit}
                disabled={busy}
                onChange={(event) => updateDeliverable(idx, { inGit: event.target.checked })}
                className="accent-foreground"
              />
              In git
            </label>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              aria-label={`Remove deliverable ${idx + 1}`}
              onClick={() => removeDeliverable(idx)}
              disabled={busy}
            >
              <Trash2 className="size-3" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-caption font-medium text-muted-foreground">Evidence requests</span>
          <Button type="button" variant="outline" size="xs" onClick={addEvidence} disabled={busy}>
            <Plus className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Add evidence
          </Button>
        </div>
        {draft.evidence.map((item, idx) => (
          <div key={`ev-${idx}`} className="space-y-1.5 rounded-sm border border-border bg-card p-2">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label={`Evidence ${idx + 1} criterion`}
                value={item.criterion}
                disabled={busy}
                placeholder="What should be shown?"
                onChange={(event) => updateEvidence(idx, { criterion: event.target.value })}
                className={cn(INPUT_CLS, "min-w-0 flex-1")}
              />
              <Button
                type="button"
                variant="quiet"
                size="xs"
                aria-label={`Remove evidence ${idx + 1}`}
                onClick={() => removeEvidence(idx)}
                disabled={busy}
              >
                <Trash2 className="size-3" strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </div>
            <input
              type="text"
              aria-label={`Evidence ${idx + 1} hint`}
              value={item.hint ?? ""}
              disabled={busy}
              placeholder="Hint (optional)"
              onChange={(event) => updateEvidence(idx, { hint: event.target.value })}
              className={cn(INPUT_CLS, "w-full")}
            />
            <div className="flex flex-wrap gap-1" role="group" aria-label={`Evidence ${idx + 1} kinds`}>
              {EVIDENCE_KINDS.map((kind) => {
                const active = item.kinds.includes(kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    disabled={busy}
                    aria-pressed={active}
                    onClick={() => toggleEvidenceKind(idx, kind)}
                    className={cn(
                      "rounded-sm border px-1.5 py-px font-mono text-micro transition-colors",
                      active
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-muted/30 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {formatKindLabel(kind)}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-1.5">
        <span className="text-caption font-medium text-muted-foreground">Sandbox resources</span>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="space-y-0.5 text-micro text-muted-foreground">
            <span>CPUs</span>
            <input
              type="number"
              min={1}
              aria-label="Sandbox CPUs"
              value={draft.resources.cpus}
              disabled={busy}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  resources: { ...prev.resources, cpus: Number(event.target.value) },
                }))
              }
              className={cn(INPUT_CLS, "w-full font-mono tabular-nums")}
            />
          </label>
          <label className="space-y-0.5 text-micro text-muted-foreground">
            <span>Memory (MiB)</span>
            <input
              type="number"
              min={256}
              step={256}
              aria-label="Sandbox memory MiB"
              value={draft.resources.memoryMib}
              disabled={busy}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  resources: { ...prev.resources, memoryMib: Number(event.target.value) },
                }))
              }
              className={cn(INPUT_CLS, "w-full font-mono tabular-nums")}
            />
          </label>
          <label className="space-y-0.5 text-micro text-muted-foreground">
            <span>Disk (GiB)</span>
            <input
              type="number"
              min={1}
              aria-label="Sandbox disk GiB"
              value={draft.resources.diskGib}
              disabled={busy}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  resources: { ...prev.resources, diskGib: Number(event.target.value) },
                }))
              }
              className={cn(INPUT_CLS, "w-full font-mono tabular-nums")}
            />
          </label>
          <label className="space-y-0.5 text-micro text-muted-foreground">
            <span>Wall clock (s)</span>
            <input
              type="number"
              min={60}
              step={60}
              aria-label="Sandbox wall clock seconds"
              value={draft.resources.maxWallClockSecs}
              disabled={busy}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  resources: { ...prev.resources, maxWallClockSecs: Number(event.target.value) },
                }))
              }
              className={cn(INPUT_CLS, "w-full font-mono tabular-nums")}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <label className="inline-flex items-center gap-1.5 text-micro text-muted-foreground">
            <span>GPU</span>
            <select
              aria-label="Sandbox GPU kind"
              value={draft.resources.gpu?.kind ?? "none"}
              disabled={busy}
              onChange={(event) => {
                const val = event.target.value;
                setDraft((prev) => ({
                  ...prev,
                  resources: {
                    ...prev.resources,
                    gpu:
                      val === "none"
                        ? null
                        : {
                            kind: val as GpuKind,
                            count: prev.resources.gpu?.count ?? 1,
                            minVramGib: prev.resources.gpu?.minVramGib ?? null,
                          },
                  },
                }));
              }}
              className={INPUT_CLS}
            >
              <option value="none">None</option>
              {GPU_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
          {draft.resources.gpu && (
            <>
              <label className="inline-flex items-center gap-1 text-micro text-muted-foreground">
                <span>Count</span>
                <input
                  type="number"
                  min={1}
                  aria-label="Sandbox GPU count"
                  value={draft.resources.gpu.count}
                  disabled={busy}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      resources: {
                        ...prev.resources,
                        gpu: prev.resources.gpu
                          ? { ...prev.resources.gpu, count: Number(event.target.value) }
                          : null,
                      },
                    }))
                  }
                  className={cn(INPUT_CLS, "w-16 font-mono tabular-nums")}
                />
              </label>
              <label className="inline-flex items-center gap-1 text-micro text-muted-foreground">
                <span>Min VRAM (GiB)</span>
                <input
                  type="number"
                  min={0}
                  aria-label="Sandbox GPU min VRAM GiB"
                  value={draft.resources.gpu.minVramGib ?? ""}
                  disabled={busy}
                  placeholder="any"
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      resources: {
                        ...prev.resources,
                        gpu: prev.resources.gpu
                          ? {
                              ...prev.resources.gpu,
                              minVramGib: event.target.value ? Number(event.target.value) : null,
                            }
                          : null,
                      },
                    }))
                  }
                  className={cn(INPUT_CLS, "w-20 font-mono tabular-nums")}
                />
              </label>
            </>
          )}
        </div>
      </div>

      <label className="block space-y-0.5 text-micro text-muted-foreground">
        <span>Revision note (optional)</span>
        <input
          type="text"
          aria-label="Revision note"
          value={feedback}
          disabled={busy}
          placeholder="Explain why the spec changed"
          onChange={(event) => setFeedback(event.target.value)}
          className={cn(INPUT_CLS, "w-full")}
        />
      </label>

      {validationError && (
        <p role="alert" className="text-caption text-destructive">
          {validationError}
        </p>
      )}

      <div className="flex items-center gap-2 pt-1">
        <Button type="button" size="xs" onClick={() => void handleSubmit()} disabled={busy} aria-busy={busy || undefined}>
          <Check className="size-3" strokeWidth={2} aria-hidden="true" />
          Save revision
        </Button>
        <Button type="button" variant="quiet" size="xs" onClick={onClose} disabled={busy}>
          Discard
        </Button>
      </div>
    </div>
  );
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
  const feedback = typeof item.data.feedback === "string" && item.data.feedback.trim()
    ? item.data.feedback
    : undefined;
  const nonInteractive = item.data.nonInteractive === true;
  const rawStatus = item.status ?? "pending";
  const status: AutoPlanCardData["status"] =
    rawStatus === "approved" ? "approved"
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
    feedback,
    nonInteractive,
    status,
  };
}

const STATUS_LABEL: Record<AutoPlanCardData["status"], string> = {
  pending: "Awaiting approval",
  approved: "Approved · unattended",
  superseded: "Superseded",
  cancelled: "Cancelled",
};

/** Inline plan & verification checklist gate card rendered in the transcript
 *  for Auto mode chats. Never branches on harness identity. */
export function AutoPlanCard({
  item,
  readOnly = false,
  onApprove,
  onRequestChanges,
  onReviseSpec,
  onCancel,
}: {
  item: ConversationItem;
  readOnly?: boolean;
  onApprove?: (planId: string) => Promise<void> | void;
  onRequestChanges?: (planId: string, revision: number) => void;
  onReviseSpec?: (planId: string, feedback: string, goalSpec: AutoGoalSpec) => Promise<void> | void;
  onCancel?: () => Promise<void> | void;
}) {
  const plan = readAutoPlanCardData(item);
  const [busy, setBusy] = useState<"approve" | "cancel" | "revise" | null>(null);
  const [editingSpec, setEditingSpec] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = plan.status === "pending";
  const canEditSpec = pending && !readOnly && Boolean(onReviseSpec && plan.planId && plan.goalSpec);
  const ModeIcon = plan.executionMode === "direct" ? MessageSquare : Network;
  const modeLabel = plan.executionMode === "direct" ? "Direct" : "Orchestrator";
  const modeHint = plan.executionMode === "direct"
    ? "Selected harness runs build, self-review, and verification"
    : "Orchestrator delegates build, review, and QA to available Bridge subagents";
  const resourceParts = plan.goalSpec?.resources ? formatResourceSummary(plan.goalSpec.resources) : [];

  const handleApprove = async () => {
    if (!onApprove || !plan.planId || busy) return;
    setBusy("approve");
    setError(null);
    try {
      await onApprove(plan.planId);
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't approve the plan."));
    } finally {
      setBusy(null);
    }
  };

  const handleReviseSpec = async (feedback: string, goalSpec: AutoGoalSpec) => {
    if (!onReviseSpec || !plan.planId || busy) return;
    setBusy("revise");
    setError(null);
    try {
      await onReviseSpec(plan.planId, feedback, goalSpec);
      setEditingSpec(false);
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't revise the goal spec."));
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
      role={pending ? "region" : "status"}
      aria-label={plan.revision > 0 ? `Auto plan revision v${plan.revision}` : "Auto run status"}
      data-slot="auto-plan-card"
      data-auto-plan-status={plan.status}
      data-auto-plan-revision={plan.revision}
      className={cn(
        "my-3.5 min-w-0 overflow-hidden rounded-lg border border-border bg-card",
        (plan.status === "superseded" || plan.status === "cancelled") && "opacity-75",
      )}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2.5 sm:px-4">
        <FileText className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <b className="text-meta font-medium text-foreground">
          {plan.revision > 0 ? "Plan & checklist" : (item.title || "Auto run")}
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
        <span
          className={cn(
            "ml-auto inline-flex items-center gap-1 text-caption font-medium",
            plan.status === "approved"
              ? "text-success"
              : plan.status === "pending"
                ? "text-foreground"
                : "text-muted-foreground",
          )}
        >
          {plan.status === "approved" && <Check className="size-3" strokeWidth={2} aria-hidden="true" />}
          {STATUS_LABEL[plan.status]}
        </span>
      </header>

      <div className="space-y-3 px-3.5 py-3 sm:px-4">
        {plan.summary && (
          <p className="text-ui text-foreground">{plan.summary}</p>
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

        {plan.evidence.length > 0 && !editingSpec && (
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

        {resourceParts.length > 0 && !editingSpec && (
          <div
            data-slot="auto-plan-resources"
            className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5 text-micro text-muted-foreground"
          >
            <Cpu className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            {resourceParts.map((part) => (
              <span
                key={part}
                className="rounded-sm border border-border bg-muted/30 px-1.5 py-px font-mono tabular-nums"
              >
                {part}
              </span>
            ))}
          </div>
        )}

        {editingSpec && canEditSpec && plan.goalSpec && (
          <AutoGoalSpecEditor
            initialSpec={plan.goalSpec}
            busy={busy === "revise"}
            onSave={handleReviseSpec}
            onClose={() => {
              setEditingSpec(false);
              setError(null);
            }}
          />
        )}

        {error && (
          <p role="alert" className="text-caption text-destructive">
            {error}
          </p>
        )}
      </div>

      {pending && !readOnly && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3.5 py-2.5 sm:px-4">
          <Button
            size="xs"
            onClick={() => void handleApprove()}
            disabled={!onApprove || !plan.planId || busy !== null}
            aria-busy={busy === "approve" || undefined}
          >
            <Play className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Approve & Run
          </Button>
          {canEditSpec && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setEditingSpec((prev) => !prev);
                setError(null);
              }}
              disabled={busy !== null}
              aria-expanded={editingSpec}
            >
              <SlidersHorizontal className="size-3" strokeWidth={1.75} aria-hidden="true" />
              {editingSpec ? "Close editor" : "Edit spec"}
            </Button>
          )}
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

      {plan.status === "approved" && (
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
