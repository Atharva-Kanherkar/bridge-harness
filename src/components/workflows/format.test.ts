import { describe, expect, it } from "vitest";
import { Archive, AtSign, CalendarClock, CalendarDays, CalendarRange, GitPullRequestArrow, Inbox, Repeat, Sunrise, Waypoints } from "lucide-react";
import type { WorkflowTrigger } from "../../protocol/generated/protocol";
import { nextRunLabel, nextRunSentence, presetCron, presetFor, relativeTime, runAgo, runStamp, runStatusLabel, shortTrigger, triggerSummary } from "./format";
import { workflowGlyph } from "./glyphs";

describe("workflow format", () => {
  it("says common schedules in words and shows others as cron", () => {
    expect(triggerSummary({ kind: "manual" })).toBe("On demand");
    expect(triggerSummary({ kind: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" })).toBe("Weekdays at 09:00");
    expect(triggerSummary({ kind: "schedule", cron: "30 16 * * 5", timezone: "UTC" })).toBe("Fridays at 16:30");
    expect(triggerSummary({ kind: "schedule", cron: "15 * * * *", timezone: "UTC" })).toBe("Every hour at :15");
    expect(triggerSummary({ kind: "schedule", cron: "0 9 1,15 * *", timezone: "UTC" })).toBe("Cron 0 9 1,15 * *");
  });

  it("round-trips presets through cron", () => {
    for (const cron of ["0 9 * * *", "0 9 * * 1-5", "30 16 * * 5", "15 * * * *"]) {
      const preset = presetFor({ kind: "schedule", cron, timezone: "UTC" });
      expect(presetCron(preset.preset, preset.time, preset.weekday, preset.custom)).toBe(cron);
    }
    expect(presetFor({ kind: "manual" }).preset).toBe("manual");
  });

  it("reads times relative to now", () => {
    const now = Date.parse("2026-10-29T10:00:00Z");
    expect(relativeTime("2026-10-30T00:00:00Z", now)).toBe("in 14h");
    expect(relativeTime("2026-10-29T08:00:00Z", now)).toBe("2h ago");
    expect(relativeTime(null, now)).toBeNull();
  });
});

// The library's sample clock: Friday 10 January 2025, 16:24, read in the
// runner's own zone so a local "today" is the same day the times are built in.
const NOW = new Date(2025, 0, 10, 16, 24).getTime();
const at = (days: number, hour: number, minute = 0) => new Date(2025, 0, 10 + days, hour, minute).toISOString();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const schedule = (cron: string): WorkflowTrigger => ({ kind: "schedule", cron, timezone: "Asia/Tokyo" });

describe("library cells", () => {
  it("names a trigger in a few words", () => {
    expect(shortTrigger({ kind: "event", event: "gmail_message_received" })).toBe("New email");
    expect(shortTrigger({ kind: "event", event: "github_review_requested" })).toBe("Review requested");
    expect(shortTrigger(schedule("0 16 * * 5"))).toBe("Fridays at 16:00");
    expect(shortTrigger(schedule("0 9 * * 1-5"))).toBe("Weekdays at 09:00");
    expect(shortTrigger(schedule("0 18 * * *"))).toBe("Daily at 18:00");
    expect(shortTrigger({ kind: "manual" })).toBe("On demand");
  });

  it("says when a run happened", () => {
    expect(runAgo(ago(3), NOW)).toBe("3 min ago");
    expect(runAgo(ago(24), NOW)).toBe("24 min ago");
    expect(runAgo(ago(60), NOW)).toBe("1 hr ago");
    expect(runAgo(ago(444), NOW)).toBe("7 hr ago");
    expect(runAgo(ago(1344), NOW)).toBe("Yesterday");
    expect(runAgo(ago(6144), NOW)).toBe("4 days ago");
    expect(runAgo(ago(0.2), NOW)).toBe("Just now");
    expect(runAgo(null, NOW)).toBeNull();
  });

  it("says when a workflow runs next", () => {
    const row = (overrides: Partial<Parameters<typeof nextRunLabel>[0]>) => nextRunLabel({ approved: true, enabled: true, trigger: schedule("0 9 * * 1-5"), nextRunAt: null, ...overrides }, NOW);
    expect(row({ trigger: { kind: "event", event: "gmail_message_received" } })).toEqual({ label: "On event" });
    expect(row({ nextRunAt: at(7, 16) })).toEqual({ label: "Next Friday" });
    expect(row({ nextRunAt: at(3, 9) })).toEqual({ label: "Mon, 09:00" });
    expect(row({ nextRunAt: at(0, 18) })).toEqual({ label: "Today, 18:00" });
    expect(row({ nextRunAt: at(1, 9) })).toEqual({ label: "Tomorrow, 09:00" });
    expect(row({ nextRunAt: at(10, 9) })).toEqual({ label: "Jan 20, 09:00" });
    expect(row({ enabled: false, nextRunAt: at(3, 10) })).toEqual({ label: "Paused", paused: true });
    expect(row({ approved: false })).toEqual({ label: "Needs approval" });
    expect(row({ nextRunAt: at(-1, 9) })).toEqual({ label: "Jan 9, 09:00" });
    expect(row({ nextRunAt: null })).toEqual({ label: "Not scheduled" });
  });

  it("stamps runs and the next run in the details", () => {
    expect(runStamp(at(0, 9), NOW)).toBe("Today, 09:00");
    expect(runStamp(at(-1, 9), NOW)).toBe("Yesterday, 09:00");
    expect(runStamp(at(-2, 9), NOW)).toBe("Wed, 09:00");
    expect(runStamp(at(-9, 9), NOW)).toBe("Jan 1, 09:00");
    expect(runStamp(null, NOW)).toBe("");
    expect(nextRunSentence(at(3, 9), NOW)).toBe("Next run Monday at 09:00");
    expect(nextRunSentence(at(0, 18), NOW)).toBe("Next run today at 18:00");
    expect(nextRunSentence(at(1, 9), NOW)).toBe("Next run tomorrow at 09:00");
    expect(nextRunSentence(at(7, 16), NOW)).toBe("Next run next Friday at 16:00");
    expect(nextRunSentence(at(-1, 9), NOW)).toBe("Next run Jan 9 at 09:00");
    expect(nextRunSentence(null, NOW)).toBeNull();
    expect(runStatusLabel("waiting_approval")).toBe("Waiting for you");
  });
});

describe("workflowGlyph", () => {
  const glyph = (name: string, trigger: WorkflowTrigger) => workflowGlyph({ name, trigger });
  it("draws what starts a workflow", () => {
    expect(glyph("Inbox triage", { kind: "event", event: "gmail_message_received" })).toBe(Inbox);
    expect(glyph("Review requests", { kind: "event", event: "github_review_requested" })).toBe(GitPullRequestArrow);
    expect(glyph("Mentions", { kind: "event", event: "slack_mention" })).toBe(AtSign);
    expect(glyph("Release notes", schedule("0 16 * * 5"))).toBe(CalendarClock);
    expect(glyph("Morning briefing", schedule("0 9 * * 1-5"))).toBe(Sunrise);
    expect(glyph("Issue digest", schedule("0 18 * * *"))).toBe(CalendarRange);
    expect(glyph("Invoices", schedule("0 9 1 * *"))).toBe(CalendarDays);
    expect(glyph("Pulse", schedule("*/15 * * * *"))).toBe(Repeat);
    expect(glyph("Ad hoc", { kind: "manual" })).toBe(Waypoints);
  });

  it("gives a cleanup its archive box, whatever starts it", () => {
    expect(glyph("Archive stale drafts", schedule("0 10 * * 1"))).toBe(Archive);
    expect(glyph("Clean up branches", { kind: "manual" })).toBe(Archive);
  });
});
