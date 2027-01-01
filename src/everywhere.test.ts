import { describe, expect, it } from "vitest";
import {
  allowsUnrestricted, formatMinutes, groupSessionsByDay, LAST_TRY_LABEL, lastTryWords, latencyLabel, pausedNow, percentLabel, sourceChipLabel,
  statusLine, withAppAccess, withConnector, withUnrestricted, type EverywhereLastTryOutcome, type EverywhereNativeStatus,
} from "./everywhere";
import type { EverywhereSettings, EverywhereWorkSession } from "./protocol/generated/protocol";

const settings = (patch: Partial<EverywhereSettings> = {}): EverywhereSettings => ({
  enabled: true, provider: "claude", model: "haiku", tabTwice: true, askEnabled: true, askIncludeFrontApp: true,
  hideFromScreenShare: true, captureLevel: "shared", defaultAccess: "suggest", pauseMs: 500, paused: false, pausedUntil: null,
  showEdgeHandle: true, apps: [], connectorLookups: "ask", connectors: [], ...patch,
});

const granted: EverywhereNativeStatus = { supported: true, accessibility: true, screenRecording: true, running: true, lastTry: null };

describe("everywhere helpers", () => {
  it("formats durations the way a person reads them", () => {
    expect(formatMinutes(0.4)).toBe("1 min");
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(60)).toBe("1 h");
    expect(formatMinutes(80)).toBe("1 h 20 min");
  });

  it("names a suggestion's sources once each, then counts the rest", () => {
    expect(sourceChipLabel([])).toBe("");
    expect(sourceChipLabel(["Mail"])).toBe("From Mail");
    expect(sourceChipLabel(["Mail", "Mail", " Slack "])).toBe("From Mail and Slack");
    expect(sourceChipLabel(["Mail", "Slack", "Linear", "Bridge memory"])).toBe("From Mail, Slack and 2 more");
  });

  it("reads rates and response times", () => {
    expect(percentLabel(6429)).toBe("64%");
    expect(percentLabel(null)).toBe("–");
    expect(latencyLabel(850)).toBe("850 ms");
    expect(latencyLabel(1234)).toBe("1.2 s");
    expect(latencyLabel(undefined)).toBe("–");
  });

  it("states Off, Paused, Needs Accessibility and On", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    expect(statusLine(settings({ enabled: false }), granted, now).label).toBe("Off");
    const paused = statusLine(settings({ paused: true, pausedUntil: "2026-12-05T13:00:00Z" }), granted, now);
    expect(paused.label).toMatch(/^Paused until /);
    expect(statusLine(settings({ paused: true }), granted, now).label).toBe("Paused");
    expect(statusLine(settings(), { ...granted, accessibility: false }, now).label).toBe("Needs Accessibility");
    expect(statusLine(settings(), granted, now)).toMatchObject({ label: "On", tone: "success" });
    expect(statusLine(settings(), { supported: false, accessibility: false, screenRecording: false, running: false, lastTry: null }, now).detail).toContain("Mac app");
  });

  it("says why nothing appeared on the last try, in words a person reads", () => {
    const at = Date.parse("2026-12-05T12:00:00Z");
    expect(lastTryWords({ app: "Mail", outcome: "suggested", detail: null, atMs: at })).toBe("Mail · suggested");
    expect(lastTryWords({ app: "Mail", outcome: "no_field", detail: null, atMs: at })).toBe("Mail · no text field here");
    expect(lastTryWords({ app: "Slack", outcome: "no_caret", detail: null, atMs: at })).toBe("Slack · caret position unknown");
    expect(lastTryWords({ app: "iTerm2", outcome: "not_read", detail: null, atMs: at })).toBe("iTerm2 · Everywhere does not read this app");
    expect(lastTryWords({ app: "Mail", outcome: "nothing_to_suggest", detail: null, atMs: at })).toBe("Mail · nothing to suggest");
    expect(lastTryWords({ app: "Slack", outcome: "error", detail: "rate_limit", atMs: at })).toBe("Slack · error: rate_limit");
    expect(lastTryWords({ app: "Mail", outcome: "something_newer" as EverywhereLastTryOutcome, detail: null, atMs: at })).toBe("Mail · something newer");
    // The same seven outcomes the native layer reports (EverywhereLastTry.Outcome).
    expect(Object.keys(LAST_TRY_LABEL).sort()).toEqual(["composing", "error", "no_caret", "no_field", "not_read", "nothing_to_suggest", "suggested"]);
  });

  it("treats a pause whose time has passed as over", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    expect(pausedNow(settings({ paused: true, pausedUntil: "2026-12-05T11:00:00Z" }), now)).toBe(false);
    expect(pausedNow(settings({ paused: true, pausedUntil: "2026-12-05T12:30:00Z" }), now)).toBe(true);
  });

  it("groups sessions by the day they started, newest first", () => {
    const now = new Date(2026, 11, 5, 15, 0);
    const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
    const session = (id: string, started: string): EverywhereWorkSession => ({
      id, name: id, summary: "", namedBy: "model", startedAt: started, endedAt: started, minutes: 30, apps: [], open: false,
    });
    const days = groupSessionsByDay([session("old", at(2, 9)), session("morning", at(5, 9)), session("afternoon", at(5, 14)), session("late", at(4, 22))], now);
    expect(days.map(day => day.label).slice(0, 2)).toEqual(["Today", "Yesterday"]);
    expect(days[0].sessions.map(item => item.id)).toEqual(["afternoon", "morning"]);
    expect(days).toHaveLength(3);
  });

  it("keeps one rule per app and per connector", () => {
    const once = withAppAccess(settings(), "com.apple.mail", "Mail", "remember");
    const twice = withAppAccess(once, "com.apple.mail", "Mail", "off");
    expect(twice.apps).toEqual([{ bundleId: "com.apple.mail", name: "Mail", access: "off" }]);
    const linear = { harness: "claude", server: "claude.ai Linear", readOnly: true };
    const off = withConnector(settings(), linear, false);
    expect(off.connectors).toEqual([{ harness: "claude", server: "claude.ai Linear", enabled: false }]);
    expect(withConnector(off, linear, true).connectors).toEqual([]);
    // A connector on a harness without read-only limits starts off, so the rule switches it on.
    const notion = { harness: "codex", server: "notion", readOnly: false };
    const on = withConnector(settings(), notion, true);
    expect(on.connectors).toEqual([{ harness: "codex", server: "notion", enabled: true }]);
    expect(withConnector(on, notion, false).connectors).toEqual([]);
  });

  it("allows a harness without read-only limits once, and takes it back", () => {
    expect(allowsUnrestricted(settings(), "codex")).toBe(false);
    const allowed = withUnrestricted(settings(), "codex", true);
    expect(allowed.unrestrictedHarnesses).toEqual(["codex"]);
    expect(allowsUnrestricted(allowed, "codex")).toBe(true);
    expect(withUnrestricted(allowed, "codex", true).unrestrictedHarnesses).toEqual(["codex"]);
    expect(withUnrestricted(allowed, "codex", false).unrestrictedHarnesses).toEqual([]);
  });
});
