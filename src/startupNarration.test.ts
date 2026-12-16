import { describe, expect, it } from "vitest";
import { computeNarration, type NarrationInput } from "./startupNarration";

const base: NarrationInput = {
  hasPendingWork: true,
  streaming: false,
  switchingToLabel: null,
  compactingSince: null,
  latestPhase: null,
  startedAt: 0,
  streamStartedAt: null,
  now: 0,
  reducedMotion: false,
};

describe("computeNarration", () => {
  it("is unmounted with no pending work", () => {
    const view = computeNarration({ ...base, hasPendingWork: false });
    expect(view.mounted).toBe(false);
  });

  it("says Thinking through every cold-start phase, never narrating Bridge's plumbing", () => {
    for (const latestPhase of ["spawning", "handshake", "session_open"] as const) {
      expect(computeNarration({ ...base, latestPhase }).label).toBe("Thinking");
    }
  });

  it("defaults to Thinking once no cold-start phase is in flight", () => {
    const view = computeNarration({ ...base, latestPhase: null });
    expect(view.label).toBe("Thinking");
  });

  it("never names a model or harness in a phase label", () => {
    for (const latestPhase of [null, "spawning", "handshake", "session_open"] as const) {
      expect(computeNarration({ ...base, latestPhase }).label).not.toMatch(/OpenCode|Codex|Claude|Sonnet|reading your message/);
    }
  });

  it("hides the elapsed counter before 10s and shows it from 10s on", () => {
    const before = computeNarration({ ...base, startedAt: 0, now: 9999 });
    expect(before.showElapsed).toBe(false);
    const at = computeNarration({ ...base, startedAt: 0, now: 10_000 });
    expect(at.showElapsed).toBe(true);
    expect(at.elapsedSeconds).toBe(10);
  });

  // The switch state is Bridge's own activity: it mounts without pending
  // work, outranks every phase label, and vanishes the moment it is cleared.
  it("narrates a model switch even with no pending work", () => {
    const view = computeNarration({ ...base, hasPendingWork: false, switchingToLabel: "Opus" });
    expect(view.mounted).toBe(true);
    expect(view.label).toBe("Switching to Opus");
  });

  it("lets the switch outrank a cold-start phase and the reading label", () => {
    const view = computeNarration({ ...base, latestPhase: "handshake", switchingToLabel: "GPT Luna" });
    expect(view.label).toBe("Switching to GPT Luna");
  });

  it("shows the switch's elapsed counter from 10s, like every other wait", () => {
    expect(computeNarration({ ...base, switchingToLabel: "Opus", startedAt: 0, now: 9999 }).showElapsed).toBe(false);
    const at = computeNarration({ ...base, switchingToLabel: "Opus", startedAt: 0, now: 10_400 });
    expect(at.showElapsed).toBe(true);
    expect(at.elapsedSeconds).toBe(10);
  });

  // A compaction is the harness's own work. Nothing is being thought or
  // streamed while it runs, so the row must stop saying "Thinking".
  it("narrates a compaction as the one thing happening, not as thinking", () => {
    const view = computeNarration({ ...base, compactingSince: 0, latestPhase: "session_open" });
    expect(view.mounted).toBe(true);
    expect(view.collapsed).toBe(false);
    expect(view.label).toBe("Compacting context");
  });

  it("keeps the compaction row up past the first-token handoff", () => {
    const view = computeNarration({ ...base, compactingSince: 0, streaming: true, streamStartedAt: 0, now: 60_000 });
    expect(view.mounted).toBe(true);
    expect(view.label).toBe("Compacting context");
  });

  it("lets a model switch outrank a compaction", () => {
    const view = computeNarration({ ...base, compactingSince: 0, switchingToLabel: "Opus" });
    expect(view.label).toBe("Switching to Opus");
  });

  it("counts a compaction from its own start, not the turn's", () => {
    // The turn began at 0, the compaction at 100s: an automatic one starts
    // mid-turn, and must not open claiming it has run for 100s.
    const early = computeNarration({ ...base, compactingSince: 100_000, startedAt: 0, now: 105_000 });
    expect(early.showElapsed).toBe(false);
    const late = computeNarration({ ...base, compactingSince: 100_000, startedAt: 0, now: 112_400 });
    expect(late.showElapsed).toBe(true);
    expect(late.elapsedSeconds).toBe(12);
  });

  it("unmounts as soon as the switch clears with nothing pending", () => {
    const view = computeNarration({ ...base, hasPendingWork: false, switchingToLabel: null });
    expect(view.mounted).toBe(false);
  });

  it("collapses the label the instant streaming starts, but keeps the row mounted", () => {
    const view = computeNarration({ ...base, streaming: true, streamStartedAt: 0, now: 0 });
    expect(view.mounted).toBe(true);
    expect(view.collapsed).toBe(true);
    expect(view.label).toBe("");
  });

  it("unmounts 2s after the first token, not an instant sooner", () => {
    const lingering = computeNarration({ ...base, streaming: true, streamStartedAt: 0, now: 1999 });
    expect(lingering.mounted).toBe(true);
    const gone = computeNarration({ ...base, streaming: true, streamStartedAt: 0, now: 2000 });
    expect(gone.mounted).toBe(false);
  });

  it("never remounts on hasPendingWork alone once streaming is lingering", () => {
    // hasPendingWork stays true through the whole lingering window in
    // practice; this pins that the mount decision comes from the lingering
    // clock, not from streaming flipping true and false around it.
    const view = computeNarration({ ...base, hasPendingWork: true, streaming: true, streamStartedAt: 500, now: 1200 });
    expect(view.mounted).toBe(true);
  });

  it("passes the reduced-motion flag through even when unmounted", () => {
    const view = computeNarration({ ...base, hasPendingWork: false, reducedMotion: true });
    expect(view.reducedMotion).toBe(true);
  });

  // Contract: testing/feat-tool-calls-in-chat.md, T6.
  it("stays and says Working while the turn works out of sight, and gives way to a drawn stream", () => {
    const hidden = computeNarration({ ...base, hiddenWork: true, now: 60_000 });
    expect([hidden.mounted, hidden.collapsed, hidden.label, hidden.showElapsed]).toEqual([true, false, "Working", true]);
    // Prose was drawn and settled, and the turn went back to hidden calls.
    const again = computeNarration({ ...base, hiddenWork: true, streamStartedAt: 1_000, now: 60_000 });
    expect([again.mounted, again.collapsed, again.label]).toEqual([true, false, "Working"]);
    const drawn = computeNarration({ ...base, hiddenWork: true, streaming: true, streamStartedAt: 1_000, now: 60_000 });
    expect(drawn.mounted).toBe(false);
    expect(computeNarration({ ...base, hiddenWork: true, compactingSince: 0 }).label).toBe("Compacting context");
    expect(computeNarration({ ...base, hiddenWork: true, hasPendingWork: false }).mounted).toBe(false);
  });
});
