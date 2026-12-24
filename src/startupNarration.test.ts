import { describe, expect, it } from "vitest";
import { computeTurnLiveState, openTurnStartedAt, type TurnLiveInput } from "./startupNarration";
import { asWireKind } from "./transcript/wire";
import type { AgentEvent, SessionEntry } from "./types";

const base: TurnLiveInput = {
  hasPendingWork: true,
  stopping: false,
  switchingToLabel: null,
  compactingSince: null,
  waitingForUser: false,
  streamingThought: false,
  runningTool: false,
  streamingReply: false,
  hiddenWork: false,
  latestPhase: null,
  startedAt: 0,
  now: 0,
  reducedMotion: false,
};

describe("computeTurnLiveState", () => {
  it("is idle and unmounted with no pending work", () => {
    const view = computeTurnLiveState({ ...base, hasPendingWork: false });
    expect(view.phase).toBe("idle");
    expect(view.mounted).toBe(false);
  });

  it("says Thinking through every cold-start phase, never narrating Bridge's plumbing", () => {
    for (const latestPhase of ["spawning", "handshake", "session_open"] as const) {
      const view = computeTurnLiveState({ ...base, latestPhase });
      expect(view.phase).toBe("thinking_gap");
      expect(view.label).toBe("Thinking");
    }
  });

  it("defaults to Thinking once no cold-start phase is in flight", () => {
    const view = computeTurnLiveState({ ...base, latestPhase: null });
    expect(view.phase).toBe("thinking_gap");
    expect(view.label).toBe("Thinking");
  });

  it("never names a model or harness in a phase label", () => {
    for (const latestPhase of [null, "spawning", "handshake", "session_open"] as const) {
      expect(computeTurnLiveState({ ...base, latestPhase }).label).not.toMatch(/OpenCode|Codex|Claude|Sonnet|reading your message/);
    }
  });

  it("hides the elapsed counter before 10s and shows it from 10s on", () => {
    const before = computeTurnLiveState({ ...base, startedAt: 0, now: 9999 });
    expect(before.showElapsed).toBe(false);
    const at = computeTurnLiveState({ ...base, startedAt: 0, now: 10_000 });
    expect(at.showElapsed).toBe(true);
    expect(at.elapsedSeconds).toBe(10);
  });

  // The switch state is Bridge's own activity: it mounts without pending
  // work, outranks every phase label, and vanishes the moment it is cleared.
  it("narrates a model switch even with no pending work", () => {
    const view = computeTurnLiveState({ ...base, hasPendingWork: false, switchingToLabel: "Opus" });
    expect(view.phase).toBe("switching");
    expect(view.mounted).toBe(true);
    expect(view.label).toBe("Switching to Opus");
  });

  it("lets the switch outrank a cold-start phase and compaction", () => {
    const view = computeTurnLiveState({ ...base, latestPhase: "handshake", compactingSince: 0, switchingToLabel: "GPT Luna" });
    expect(view.phase).toBe("switching");
    expect(view.label).toBe("Switching to GPT Luna");
  });

  it("shows the switch's elapsed counter from 10s, like every other wait", () => {
    expect(computeTurnLiveState({ ...base, switchingToLabel: "Opus", startedAt: 0, now: 9999 }).showElapsed).toBe(false);
    const at = computeTurnLiveState({ ...base, switchingToLabel: "Opus", startedAt: 0, now: 10_400 });
    expect(at.showElapsed).toBe(true);
    expect(at.elapsedSeconds).toBe(10);
  });

  // A compaction is the harness's own work. Nothing is being thought or
  // streamed while it runs, so the row must stop saying "Thinking".
  it("narrates a compaction as the one thing happening, not as thinking", () => {
    const view = computeTurnLiveState({ ...base, compactingSince: 0, latestPhase: "session_open" });
    expect(view.phase).toBe("compacting");
    expect(view.mounted).toBe(true);
    expect(view.quiet).toBe(false);
    expect(view.label).toBe("Compacting context");
  });

  it("keeps the compaction row up over active turn signals", () => {
    const view = computeTurnLiveState({ ...base, compactingSince: 0, streamingReply: true, now: 60_000 });
    expect(view.phase).toBe("compacting");
    expect(view.mounted).toBe(true);
    expect(view.label).toBe("Compacting context");
  });

  it("counts a compaction from its own start, not the turn's", () => {
    const early = computeTurnLiveState({ ...base, compactingSince: 100_000, startedAt: 0, now: 105_000 });
    expect(early.showElapsed).toBe(false);
    const late = computeTurnLiveState({ ...base, compactingSince: 100_000, startedAt: 0, now: 112_400 });
    expect(late.showElapsed).toBe(true);
    expect(late.elapsedSeconds).toBe(12);
  });

  it("unmounts as soon as the switch clears with nothing pending", () => {
    const view = computeTurnLiveState({ ...base, hasPendingWork: false, switchingToLabel: null });
    expect(view.mounted).toBe(false);
  });

  it("transitions to stopping in place when an interrupt is requested", () => {
    const view = computeTurnLiveState({ ...base, stopping: true, runningTool: true });
    expect(view.phase).toBe("stopping");
    expect(view.mounted).toBe(true);
    expect(view.quiet).toBe(false);
    expect(view.label).toBe("Stopping");
  });

  it("unmounts while waiting on an approval, permission, or question card", () => {
    const view = computeTurnLiveState({ ...base, waitingForUser: true });
    expect(view.phase).toBe("waiting_for_user");
    expect(view.mounted).toBe(false);
  });

  it("stays continuously mounted across an entire multi-step turn without gaps", () => {
    const steps: Array<[Partial<TurnLiveInput>, { phase: string; mounted: boolean; quiet: boolean; label: string }]> = [
      [{}, { phase: "thinking_gap", mounted: true, quiet: false, label: "Thinking" }],
      [{ streamingThought: true, now: 1_000 }, { phase: "streaming_thought", mounted: true, quiet: false, label: "Thinking" }],
      [{ now: 3_000 }, { phase: "thinking_gap", mounted: true, quiet: false, label: "Thinking" }],
      [{ runningTool: true, now: 3_200 }, { phase: "running_tool", mounted: true, quiet: false, label: "Working" }],
      [{ now: 9_800 }, { phase: "thinking_gap", mounted: true, quiet: false, label: "Thinking" }],
      [{ streamingReply: true, now: 11_000 }, { phase: "streaming_reply", mounted: true, quiet: true, label: "" }],
      [{ streamingReply: true, replyPaused: true, now: 12_500 }, { phase: "reply_paused", mounted: true, quiet: false, label: "Working" }],
      [{ hasPendingWork: false, now: 14_000 }, { phase: "idle", mounted: false, quiet: false, label: "" }],
    ];
    for (const [override, expected] of steps) {
      const view = computeTurnLiveState({ ...base, ...override });
      expect({ phase: view.phase, mounted: view.mounted, quiet: view.quiet, label: view.label }).toEqual(expected);
    }
  });

  it("passes the reduced-motion flag through even when unmounted", () => {
    const view = computeTurnLiveState({ ...base, hasPendingWork: false, reducedMotion: true });
    expect(view.reducedMotion).toBe(true);
  });

  // Contract: testing/feat-tool-calls-in-chat.md, T6.
  it("stays and says Working while the turn works out of sight, and goes quiet for a drawn reply", () => {
    const hidden = computeTurnLiveState({ ...base, hiddenWork: true, now: 60_000 });
    expect([hidden.mounted, hidden.quiet, hidden.label, hidden.showElapsed]).toEqual([true, false, "Working", true]);
    const drawn = computeTurnLiveState({ ...base, hiddenWork: true, streamingReply: true, now: 60_000 });
    expect([drawn.phase, drawn.mounted, drawn.quiet, drawn.label]).toEqual(["streaming_reply", true, true, ""]);
    expect(computeTurnLiveState({ ...base, hiddenWork: true, compactingSince: 0 }).label).toBe("Compacting context");
    expect(computeTurnLiveState({ ...base, hiddenWork: true, hasPendingWork: false }).mounted).toBe(false);
  });
});

describe("a reply that has stopped growing", () => {
  it("says Working with the turn's elapsed time", () => {
    const view = computeTurnLiveState({ ...base, streamingReply: true, replyPaused: true, now: 21_000 });
    expect([view.label, view.quiet, view.showElapsed, view.elapsedSeconds]).toEqual(["Working", false, true, 21]);
  });

  it("changes nothing without a streaming reply", () => {
    expect(computeTurnLiveState({ ...base, replyPaused: true }).phase).toBe("thinking_gap");
  });
});

describe("openTurnStartedAt", () => {
  const event = (kind: string, createdAt: string) => ({ kind: asWireKind(kind), createdAt }) as AgentEvent;
  const entry = (kind: string, createdAt: string) => ({ kind, createdAt }) as SessionEntry;
  const T1 = "2026-12-23T05:00:00Z";
  const T2 = "2026-12-23T05:10:00Z";

  it("reads the newest turn's start past the rows after it", () => {
    expect(openTurnStartedAt([event("turn.started", T1), event("turn.completed", T1), event("turn.started", T2), event("message.delta", T2)])).toBe(Date.parse(T2));
  });

  it("falls back to the stored history only when the live window holds no boundary", () => {
    const stored = [entry("turn.started", T1), entry("user.message", T1)];
    expect(openTurnStartedAt([event("message.delta", T2)], stored)).toBe(Date.parse(T1));
    expect(openTurnStartedAt([event("turn.completed", T2)], stored)).toBeNull();
  });

  it("is null for a settled turn, no turn, or an unreadable time", () => {
    expect(openTurnStartedAt([event("turn.started", T1), event("turn.completed", T2)])).toBeNull();
    expect(openTurnStartedAt([])).toBeNull();
    expect(openTurnStartedAt([event("turn.started", "now")])).toBeNull();
  });
});
