import type { SessionStartupPhase } from "./types";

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
  hasPendingWork: boolean;
  stopping?: boolean;
  switchingToLabel: string | null;
  compactingSince: number | null;
  waitingForUser?: boolean;
  streamingThought?: boolean;
  runningTool?: boolean;
  streamingReply?: boolean;
  hiddenWork?: boolean;
  latestPhase: SessionStartupPhase | null;
  startedAt: number | null;
  now: number;
  reducedMotion: boolean;
}

export interface TurnLiveView {
  phase: TurnLivePhase;
  mounted: boolean;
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
