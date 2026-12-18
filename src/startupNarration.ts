import type { SessionStartupPhase } from "./types";

const COLLAPSE_LINGER_MS = 2000;
const ELAPSED_VISIBLE_AFTER_MS = 10_000;

export interface NarrationInput {
  hasPendingWork: boolean;
  streaming: boolean;
  hiddenWork?: boolean;
  switchingToLabel: string | null;
  compactingSince: number | null;
  latestPhase: SessionStartupPhase | null;
  startedAt: number | null;
  streamStartedAt: number | null;
  now: number;
  reducedMotion: boolean;
}

export interface NarrationView {
  mounted: boolean;
  collapsed: boolean;
  label: string;
  showElapsed: boolean;
  elapsedSeconds: number;
  reducedMotion: boolean;
}

const MOUNTED_NONE: NarrationView = {
  mounted: false,
  collapsed: false,
  label: "",
  showElapsed: false,
  elapsedSeconds: 0,
  reducedMotion: false,
};

function phaseLabel(_phase: SessionStartupPhase | null): string {
  return "Thinking";
}

export function computeNarration(input: NarrationInput): NarrationView {
  const { hasPendingWork, streaming, hiddenWork = false, switchingToLabel, compactingSince, latestPhase, startedAt, streamStartedAt, now, reducedMotion } = input;
  if (switchingToLabel) {
    const elapsedMs = startedAt !== null ? Math.max(0, now - startedAt) : 0;
    return {
      mounted: true,
      collapsed: false,
      label: `Switching to ${switchingToLabel}`,
      showElapsed: elapsedMs >= ELAPSED_VISIBLE_AFTER_MS,
      elapsedSeconds: Math.floor(elapsedMs / 1000),
      reducedMotion,
    };
  }
  if (compactingSince !== null) {
    const elapsedMs = Math.max(0, now - compactingSince);
    return {
      mounted: true,
      collapsed: false,
      label: "Compacting context",
      showElapsed: elapsedMs >= ELAPSED_VISIBLE_AFTER_MS,
      elapsedSeconds: Math.floor(elapsedMs / 1000),
      reducedMotion,
    };
  }
  const lingering = streamStartedAt !== null && now - streamStartedAt < COLLAPSE_LINGER_MS;
  const mounted = hasPendingWork && (!streaming || lingering);
  if (!mounted) return { ...MOUNTED_NONE, reducedMotion };
  const unseen = hiddenWork && !streaming;
  const collapsed = streamStartedAt !== null && !unseen;
  const elapsedMs = startedAt !== null ? Math.max(0, now - startedAt) : 0;
  return {
    mounted: true,
    collapsed,
    label: collapsed ? "" : unseen ? "Working" : phaseLabel(latestPhase),
    showElapsed: !collapsed && elapsedMs >= ELAPSED_VISIBLE_AFTER_MS,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
    reducedMotion,
  };
}
