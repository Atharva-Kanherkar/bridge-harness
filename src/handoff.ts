// A chat `/bridge` brings over from another agent: what Bridge says while it
// arrives, and once it is here. Bridge continues a copy, so it also says when
// the original is no longer needed.

import type { ContinuedHarness } from "./launch";
import type { Session, SessionEntry } from "./types";

const LABELS: Record<ContinuedHarness, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

export function handoffLabel(harness: ContinuedHarness): string {
  return LABELS[harness];
}

/** A copied chat that is open in Bridge. */
export interface HandoffCopy {
  sessionId: string;
  harness: ContinuedHarness;
  nativeSessionId: string;
  /** Why the agent could not copy its own session, when Bridge's history is used instead. */
  reason?: string;
}

/**
 * `waiting`: the agent copies its session when it first starts here, so the
 * original must still exist. `settled`: the copy has a session of its own
 * and has answered in it. A turn that was stopped or failed is no answer.
 */
export function handoffStage(copy: HandoffCopy, session: Pick<Session, "id" | "providerSessionId">, entries: readonly SessionEntry[]): "waiting" | "settled" {
  const own = !!session.providerSessionId && session.providerSessionId !== copy.nativeSessionId;
  const answered = entries.some(entry => entry.sessionId === session.id && entry.kind === "turn.completed"
    && (entry.payload as { status?: string } | null)?.status === "completed");
  return own && answered ? "settled" : "waiting";
}

export function handoffNotice(copy: HandoffCopy, stage: "waiting" | "settled"): { headline: string; detail: string } {
  const label = handoffLabel(copy.harness);
  if (stage === "settled") {
    return { headline: "This chat now lives in Bridge.", detail: `You can delete the old one in ${label} if you like.` };
  }
  return {
    headline: `This is a copy of your ${label} chat.`,
    detail: copy.reason
      ? `You can close the old one. ${copy.reason} Bridge starts from the saved history.`
      : "You can close the old one. Keep it until the first reply here.",
  };
}
