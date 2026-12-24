import { MessageSquare, Network, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SegmentedRadio } from "@/components/ui/segmented";
import { Tip } from "@/components/ui/tooltip";
import type { AutoRunState, WorkspaceSessionKind } from "../types";

export const SESSION_MODES: ReadonlyArray<{ id: WorkspaceSessionKind; label: string; description: string; icon: typeof Network }> = [
  { id: "orchestrator", label: "Orchestrator", description: "Bridge plans the work and delegates to workers.", icon: Network },
  { id: "direct", label: "Direct", description: "Talk to the selected harness directly, with no Bridge orchestration.", icon: MessageSquare },
];

export function sessionModeDescription(mode: WorkspaceSessionKind): string {
  return SESSION_MODES.find(item => item.id === mode)!.description;
}

/** How a new workspace chat runs. Chosen once, before the first message: the
 *  session keeps its kind for every later turn. */
export function SessionModeToggle({ value, onChange, disabled, describedBy }: {
  value: WorkspaceSessionKind;
  onChange: (mode: WorkspaceSessionKind) => void;
  disabled?: boolean;
  /** Id of the visible explanation of the active mode. */
  describedBy?: string;
}) {
  return <SegmentedRadio
    label="Chat mode"
    describedBy={describedBy}
    value={value}
    options={SESSION_MODES.map(mode => {
      const Icon = mode.icon;
      return { value: mode.id, label: <><Icon className="size-3" strokeWidth={1.75} aria-hidden="true" /><span className="@max-lg/new-chat-footer:sr-only">{mode.label}</span></>, hint: mode.description };
    })}
    onChange={onChange}
    disabled={disabled}
  />;
}

export type ChatRunMode = "normal" | "auto";

export const CHAT_RUN_MODES: ReadonlyArray<{ id: ChatRunMode; label: string; description: string; icon: typeof MessageSquare }> = [
  { id: "normal", label: "Normal", description: "Interactive chat, turn by turn with normal prompts.", icon: MessageSquare },
  { id: "auto", label: "Auto", description: "Inspects the repo read-only to draft a plan for your approval, then runs unattended in an isolated worktree, keeps this Mac awake, and returns with a draft PR and command proof.", icon: Sparkles },
];

export function chatRunModeDescription(mode: ChatRunMode): string {
  return CHAT_RUN_MODES.find(item => item.id === mode)!.description;
}

/** Top-centered `Normal | Auto` switch inside the regular chat pane.
 *  Pairs with either `Direct` or `Orchestrator` and locks after the first message. */
export function AutoModeToggle({ value, onChange, disabled, describedBy, className }: {
  value: ChatRunMode;
  onChange?: (mode: ChatRunMode) => void;
  disabled?: boolean;
  describedBy?: string;
  className?: string;
}) {
  return <SegmentedRadio
    label="Run mode"
    describedBy={describedBy}
    className={className}
    value={value}
    options={CHAT_RUN_MODES.map(mode => {
      const Icon = mode.icon;
      return {
        value: mode.id,
        label: <><Icon className="size-3" strokeWidth={1.75} aria-hidden="true" />{mode.label}</>,
        hint: mode.description,
        data: { "data-auto-mode": mode.id },
      };
    })}
    onChange={onChange}
    disabled={disabled}
  />;
}

const AUTO_RUN_STATE_PRESENTATION: Record<AutoRunState, { label: string; variant: "info" | "success" | "error" | "muted" }> = {
  planning: { label: "Planning", variant: "muted" },
  awaiting_plan_approval: { label: "Awaiting approval", variant: "info" },
  running: { label: "Running", variant: "info" },
  verifying: { label: "Verifying", variant: "info" },
  completed: { label: "Completed", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  cancelled: { label: "Cancelled", variant: "muted" },
};

/** Where an Auto chat's run stands, beside the locked run-mode switch. Renders
 *  nothing for a state this build does not know. */
export function AutoRunStatePill({ state }: { state: AutoRunState | null | undefined }) {
  const presentation = state && Object.hasOwn(AUTO_RUN_STATE_PRESENTATION, state) ? AUTO_RUN_STATE_PRESENTATION[state] : undefined;
  if (!presentation) return null;
  const badge = <Badge variant={presentation.variant} size="sm" data-auto-run-state={state}>
    <span className="sr-only">Auto run: </span>{presentation.label}
  </Badge>;
  if (state === "running" || state === "verifying") {
    return <Tip label="Running unattended — keeping this Mac awake until the turn ends"><span className="inline-flex">{badge}</span></Tip>;
  }
  return badge;
}
