import { describe, expect, it } from "vitest";
import { placesEqual, recordPlace, type AppPlace, type AppView } from "./navigationHistory";

const workspace = (sessionId: string | null = null, paradigm: AppPlace["paradigm"] = "single"): AppPlace => ({ view: "workspace", sessionId, paradigm });

describe("recordPlace", () => {
  it("ignores a repeat of the current place", () => {
    const start = [workspace("a")];
    expect(recordPlace(start, 0, workspace("a"))).toEqual({ stack: start, index: 0 });
  });

  it("appends a new place and drops anything after the cursor", () => {
    const stack = [workspace("a"), workspace("b"), { view: "projects" as const, sessionId: "b", paradigm: "single" as const }];
    expect(recordPlace(stack, 0, { view: "work", sessionId: "a", paradigm: "single" })).toEqual({
      stack: [workspace("a"), { view: "work", sessionId: "a", paradigm: "single" }],
      index: 1,
    });
  });

  it("records Agent Fleet separately from a focused workspace session", () => {
    const focused = workspace("a", "single");
    expect(recordPlace([focused], 0, workspace("a", "grid"))).toEqual({
      stack: [focused, workspace("a", "grid")],
      index: 1,
    });
  });
});

describe("placesEqual", () => {
  it("treats a different session as a different place", () => {
    expect(placesEqual(workspace("a"), workspace("b"))).toBe(false);
    expect(placesEqual(workspace("a"), workspace("a"))).toBe(true);
  });

  it("treats a different view as a different place", () => {
    expect(placesEqual(workspace("a"), { view: "work", sessionId: "a", paradigm: "single" })).toBe(false);
  });

  it("keeps workflows and contextual tools separate from the marketplace", () => {
    const views: Record<AppView, true> = { workspace: true, "agent-fleet": true, "mission-control": true, work: true, projects: true, memory: true, notes: true, trails: true, marketplace: true, usage: true, pulls: true, reviews: true, bench: true, settings: true, workflows: true, archives: true, "saved-setups": true, "briefing-settings": true, "personal-app": true };
    expect(Object.keys(views)).toContain("workflows");
    const marketplace: AppPlace = { view: "marketplace", sessionId: null, paradigm: "single" };
    const scheduled: AppPlace = { ...marketplace, view: "workflows" };
    expect(recordPlace([marketplace], 0, scheduled).stack).toEqual([marketplace, scheduled]);
  });

  it("tells two personal apps apart, so back returns to the right one", () => {
    const first: AppPlace = { view: "personal-app", sessionId: null, paradigm: "single", appId: "slack-dm" };
    const second: AppPlace = { ...first, appId: "linear-triage" };
    expect(placesEqual(first, second)).toBe(false);
    expect(placesEqual(first, { ...first })).toBe(true);
    expect(placesEqual({ view: "notes", sessionId: null, paradigm: "single" }, { view: "notes", sessionId: null, paradigm: "single", appId: null })).toBe(true);
    expect(recordPlace([first], 0, second).stack).toEqual([first, second]);
  });
});
