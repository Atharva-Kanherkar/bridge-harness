// The words and rules of the composer's chips, kept apart from their menus so
// the phone (through phoneShared.ts) says exactly what the desktop says.

import type { SpeedTier } from "./protocol/generated/protocol";
import type { AdapterDescriptor, AutoRunState, WorkspaceSessionKind } from "./types";

export type AccessMode = "full" | "ask";

export const ACCESS_MODES: Record<AccessMode, { label: string; detail: string }> = {
  full: { label: "Full access", detail: "Agents act without asking. Approvals are granted for you." },
  ask: { label: "User approval", detail: "Bridge asks you before an agent runs something that needs permission." },
};

export const SESSION_MODE_TEXT: ReadonlyArray<{ id: WorkspaceSessionKind; label: string; description: string }> = [
  { id: "orchestrator", label: "Orchestrator", description: "Bridge plans the work and delegates to workers." },
  { id: "direct", label: "Direct", description: "Talk to the selected harness directly, with no Bridge orchestration." },
];

export function sessionModeDescription(mode: WorkspaceSessionKind): string {
  return SESSION_MODE_TEXT.find(item => item.id === mode)!.description;
}

export type ChatRunMode = "normal" | "auto";

export const CHAT_RUN_MODE_TEXT: ReadonlyArray<{ id: ChatRunMode; label: string; description: string }> = [
  { id: "normal", label: "Normal", description: "Interactive chat, turn by turn with normal prompts." },
  { id: "auto", label: "Auto", description: "Inspects the repo read-only to draft a plan for your approval, then runs unattended in an isolated worktree, keeps this Mac awake, and returns with a draft PR and command proof." },
];

export function chatRunModeDescription(mode: ChatRunMode): string {
  return CHAT_RUN_MODE_TEXT.find(item => item.id === mode)!.description;
}

export type AutoRunTone = "info" | "success" | "error" | "muted";

const AUTO_RUN_STATES: Record<AutoRunState, { label: string; tone: AutoRunTone }> = {
  planning: { label: "Planning", tone: "muted" },
  awaiting_plan_approval: { label: "Awaiting approval", tone: "info" },
  running: { label: "Running", tone: "info" },
  verifying: { label: "Verifying", tone: "info" },
  completed: { label: "Completed", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

export const AUTO_RUN_UNATTENDED = "Running unattended — keeping this Mac awake until the turn ends";

/** Where an Auto chat's run stands; null for a state this build does not know. */
export function autoRunPresentation(state: AutoRunState | null | undefined): { label: string; tone: AutoRunTone; unattended: boolean } | null {
  const presentation = state && Object.hasOwn(AUTO_RUN_STATES, state) ? AUTO_RUN_STATES[state] : undefined;
  if (!presentation) return null;
  return { ...presentation, unattended: state === "running" || state === "verifying" };
}

/** The wire value for going back to the provider's standard speed. */
export const STANDARD_SPEED = "standard";

export const STANDARD_SPEED_DETAIL = "The provider's normal speed and rate.";

/** The faster tiers a catalog lists for a model; `null` is the adapter's default. */
export function speedTiersOf(adapters: readonly Pick<AdapterDescriptor, "id" | "models" | "defaultModel">[], harness: string, model: string | null): SpeedTier[] {
  const adapter = adapters.find(item => item.id === harness);
  return adapter?.models.find(item => item.id === (model ?? adapter.defaultModel))?.speedTiers ?? [];
}

export type SpeedOption = { id: string; label: string; description?: string | null };

/** Standard first, then the model's faster tiers. Empty when it has none. */
export function speedOptions(tiers: readonly SpeedTier[]): SpeedOption[] {
  if (tiers.length === 0) return [];
  return [{ id: STANDARD_SPEED, label: "Standard", description: STANDARD_SPEED_DETAIL }, ...tiers];
}

/** Null, `standard` or an id the model no longer lists all read as Standard. */
export function currentSpeed(tiers: readonly SpeedTier[], value: string | null | undefined): string {
  return value && tiers.some(tier => tier.id === value) ? value : STANDARD_SPEED;
}

// Vendor noise at the tail of a catalog label. OpenCode Zen's free tier
// suffixes "(Unlimited)": it names the plan, not the model. Cursor reports a
// model whose variant brackets came through empty ("default[]"), which read as
// a rendering bug in the pill. Both are noise wherever Bridge shows the label
// as a name — the pill, the picker rows, and modelDisplayName alike. Repeated
// so a label carrying both, in either order, comes out clean.
const LABEL_NOISE_SUFFIX = /(?:\s*(?:\(unlimited\)|\[\s*\]))+\s*$/i;

/** Display-only cleanup of a catalog label. Ids and what a picker emits are
 *  never touched — only the text Bridge renders. */
export function cleanModelLabel(label: string): string {
  const cleaned = label.replace(LABEL_NOISE_SUFFIX, "").trim();
  // A label that is nothing but noise still has to name something.
  return cleaned || label.trim();
}

export const CONTEXT_TEXT = {
  lockReason: "Project, branch and work mode are fixed after the first message. Pick different ones in a new chat.",
  isolatedHelp: "This chat uses its own isolated worktree. The project checkout is unchanged.",
  noProjects: "Add a project to choose a repository for this chat.",
  noBranches: "No local branches",
  branchNeedsGit: "Choosing a branch needs a Git repository with at least one commit.",
  worktree: "Isolated worktree",
  worktreeHint: "Give this chat an isolated copy of the project in its own worktree.",
  worktreeNeedsGit: "An isolated worktree needs a Git repository with at least one commit.",
} as const;

/** "{project} / {branch}": where the chat runs. Git's HEAD wins over the stored branch. */
export function chatLocation(workspace: { title: string; branch?: string | null } | null | undefined, currentBranch?: string | null): { project: string; branch: string; location: string } {
  const project = workspace?.title ?? "No project";
  const branch = currentBranch || workspace?.branch || "No branch";
  return { project, branch, location: `${project} / ${branch}` };
}
