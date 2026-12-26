import type { SessionStartupPhase } from "./types";

/**
 * Pure turn-level live state machine for the persistent transcript tail row.
 * Kept free of timers and subscriptions so every phase transition and elapsed
 * counter is testable against synthetic timestamps rather than real clocks.
 */

// A short wait is just thinking; a counter only earns its place once the wait
// is long enough that the reader starts to wonder.
const ELAPSED_VISIBLE_AFTER_MS = 10_000;

export type TurnLivePhase =
  | "idle"
  | "switching"
  | "compacting"
  | "stopping"
  | "waiting_for_user"
  | "streaming_thought"
  | "running_tool"
  | "streaming_reply"
  | "thinking_gap";

export interface TurnLiveInput {
  /** A turn or pending send is active. */
  hasPendingWork: boolean;
  /** An interrupt/stop has been requested for the active turn. */
  stopping?: boolean;
  /** A model switch is in flight: the incoming model's display label. Wins
   *  over every other label, and mounts the row even with no pending work —
   *  the switch is Bridge's own activity, not the agent's. */
  switchingToLabel: string | null;
  /** The harness is compacting its context: when that began, or `null`. Wins
   *  over every turn phase, because during a compaction nothing is being
   *  thought or streamed, and "Thinking" would be the one word that is wrong.
   *  A switch still outranks it. */
  compactingSince: number | null;
  /** An approval, permission, or question card in the current turn is waiting
   *  on the user, so the card owns focus rather than a pulsing status row. */
  waitingForUser?: boolean;
  /** A reasoning item in the current turn is actively streaming. */
  streamingThought?: boolean;
  /** A tool call in the current turn is actively running. */
  runningTool?: boolean;
  /** An assistant message in the current turn is actively streaming visible text. */
  streamingReply?: boolean;
  /** The turn is doing work this chat is set not to draw. */
  hiddenWork?: boolean;
  /** The furthest cold-start phase observed so far, or `null` if none has. */
  latestPhase: SessionStartupPhase | null;
  /** When `hasPendingWork` (or model switch) first became true, or `null`. */
  startedAt: number | null;
  now: number;
  reducedMotion: boolean;
}

export interface TurnLiveView {
  phase: TurnLivePhase;
  /** Whether the persistent tail status row should be in the tree at all. */
  mounted: boolean;
  /** True while visible prose is streaming: the label hides and only the
   *  breathing harness mark stays in place, so the DOM node never unmounts. */
  quiet: boolean;
  label: string;
  showElapsed: boolean;
  elapsedSeconds: number;
  reducedMotion: boolean;
}

const IDLE_VIEW: TurnLiveView = {
  phase: "idle",
  mounted: false,
  quiet: false,
  label: "",
  showElapsed: false,
  elapsedSeconds: 0,
  reducedMotion: false,
};

/// One label for every startup phase: spawning, handshake and session open are
/// Bridge's plumbing, and narrating each one was loading copy. The breathing
/// mark and the elapsed counter already say the turn is alive.
function phaseLabel(_phase: SessionStartupPhase | null): string {
  return "Thinking";
}

function elapsedFrom(since: number | null, now: number): { showElapsed: boolean; elapsedSeconds: number } {
  const elapsedMs = since !== null ? Math.max(0, now - since) : 0;
  return {
    showElapsed: elapsedMs >= ELAPSED_VISIBLE_AFTER_MS,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
  };
}

export function computeTurnLiveState(input: TurnLiveInput): TurnLiveView {
  const {
    hasPendingWork,
    stopping = false,
    switchingToLabel,
    compactingSince,
    waitingForUser = false,
    streamingThought = false,
    runningTool = false,
    streamingReply = false,
    hiddenWork = false,
    latestPhase,
    startedAt,
    now,
    reducedMotion,
  } = input;

  // A switch in flight owns the row outright: it mounts without pending work
  // and outranks every turn phase.
  if (switchingToLabel) {
    return {
      phase: "switching",
      mounted: true,
      quiet: false,
      label: `Switching to ${switchingToLabel}`,
      ...elapsedFrom(startedAt, now),
      reducedMotion,
    };
  }

  // Counted from the compaction's own start, not the turn's: an automatic one
  // begins mid-turn, and a counter reading the whole turn's age would claim a
  // compaction that just started has been running for minutes.
  if (compactingSince !== null) {
    return {
      phase: "compacting",
      mounted: true,
      quiet: false,
      label: "Compacting context",
      ...elapsedFrom(compactingSince, now),
      reducedMotion,
    };
  }

  if (!hasPendingWork) {
    return { ...IDLE_VIEW, reducedMotion };
  }

  if (stopping) {
    return {
      phase: "stopping",
      mounted: true,
      quiet: false,
      label: "Stopping",
      showElapsed: false,
      elapsedSeconds: 0,
      reducedMotion,
    };
  }

  // When an approval, permission, or question card is waiting on the reader,
  // the agent is paused and the card owns focus.
  if (waitingForUser) {
    return {
      phase: "waiting_for_user",
      mounted: false,
      quiet: false,
      label: "",
      showElapsed: false,
      elapsedSeconds: 0,
      reducedMotion,
    };
  }

  const elapsed = elapsedFrom(startedAt, now);

  if (streamingThought) {
    return {
      phase: "streaming_thought",
      mounted: true,
      quiet: false,
      label: "Thinking",
      ...elapsed,
      reducedMotion,
    };
  }

  if (runningTool || (hiddenWork && !streamingReply)) {
    return {
      phase: "running_tool",
      mounted: true,
      quiet: false,
      label: "Working",
      ...elapsed,
      reducedMotion,
    };
  }

  if (streamingReply) {
    return {
      phase: "streaming_reply",
      mounted: true,
      quiet: true,
      label: "",
      showElapsed: false,
      elapsedSeconds: 0,
      reducedMotion,
    };
  }

  return {
    phase: "thinking_gap",
    mounted: true,
    quiet: false,
    label: phaseLabel(latestPhase),
    ...elapsed,
    reducedMotion,
  };
}

/** How long a turn may say nothing before Bridge offers to stop it. */
export const QUIET_AFTER_MS = 45_000;

/**
 * Whether a running turn has gone quiet. The silence counts from the later of
 * the chat's last event and the moment the turn had nothing left to show:
 * right after Send the last event belongs to the turn before, and may be hours
 * old. `silentSince` is null while the turn is visibly busy or is waiting on
 * the reader.
 */
export function turnWentQuiet({ silentSince, lastEventAt, now }: { silentSince: number | null; lastEventAt: number; now: number }): boolean {
  return silentSince !== null && lastEventAt > 0 && now - Math.max(silentSince, lastEventAt) > QUIET_AFTER_MS;
}
