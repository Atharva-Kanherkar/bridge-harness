import { MessageSquare, Network, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SegmentedRadio } from "@/components/ui/segmented";
import { Tip } from "@/components/ui/tooltip";
import type { AutoRunState, WorkspaceSessionKind } from "../types";
import { AUTO_RUN_UNATTENDED, autoRunPresentation, CHAT_RUN_MODE_TEXT, chatRunModeDescription, SESSION_MODE_TEXT, sessionModeDescription, type ChatRunMode } from "../composerModes";

const SESSION_MODE_ICONS: Record<WorkspaceSessionKind, typeof Network> = { orchestrator: Network, direct: MessageSquare };
export const SESSION_MODES = SESSION_MODE_TEXT.map(mode => ({ ...mode, icon: SESSION_MODE_ICONS[mode.id] }));
export { sessionModeDescription };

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
      return { value: mode.id, label: <><Icon className="size-3" strokeWidth={1.75} aria-hidden="true" />{mode.label}</>, hint: mode.description };
    })}
    onChange={onChange}
    disabled={disabled}
  />;
}

export type { ChatRunMode };
const CHAT_RUN_MODE_ICONS: Record<ChatRunMode, typeof MessageSquare> = { normal: MessageSquare, auto: Sparkles };
export const CHAT_RUN_MODES = CHAT_RUN_MODE_TEXT.map(mode => ({ ...mode, icon: CHAT_RUN_MODE_ICONS[mode.id] }));
export { chatRunModeDescription };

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

/** Where an Auto chat's run stands, beside the locked run-mode switch. Renders
 *  nothing for a state this build does not know. */
export function AutoRunStatePill({ state }: { state: AutoRunState | null | undefined }) {
  const presentation = autoRunPresentation(state);
  if (!presentation) return null;
  const badge = <Badge variant={presentation.tone} size="sm" data-auto-run-state={state}>
    <span className="sr-only">Auto run: </span>{presentation.label}
  </Badge>;
  if (presentation.unattended) {
    return <Tip label={AUTO_RUN_UNATTENDED}><span className="inline-flex">{badge}</span></Tip>;
  }
  return badge;
}
