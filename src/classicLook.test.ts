import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pinsClassicLook, SCREEN_VIEWS } from "./classicLook";
import { APP_VIEWS, type AppView } from "./navigationHistory";

const SETTINGS = new Set<AppView>(["settings", "archives", "saved-setups", "briefing-settings"]);
const look = (view: AppView, { paradigm = "single", hasSession = false, personalAppId = null }: {
  paradigm?: "single" | "grid"; hasSession?: boolean; personalAppId?: string | null;
} = {}) => pinsClassicLook({ view, paradigm, hasSession, settingsView: SETTINGS.has(view), personalAppId });

describe("pinsClassicLook", () => {
  it("pins Mission Control, with or without a selected chat", () => {
    expect(look("mission-control")).toBe(true);
    expect(look("mission-control", { hasSession: true })).toBe(true);
  });

  it("pins the grid paradigm, which renders Mission Control in the workspace", () => {
    expect(look("workspace", { paradigm: "grid", hasSession: true })).toBe(true);
  });

  it("pins the New chat screen", () => {
    expect(look("workspace")).toBe(true);
  });

  it("leaves an open chat on the new look", () => {
    expect(look("workspace", { hasSession: true })).toBe(false);
  });

  it("leaves every other screen on the new look, whatever the paradigm", () => {
    const others = APP_VIEWS.filter(view => view !== "workspace" && view !== "mission-control" && view !== "personal-app");
    for (const view of others) {
      expect(look(view), view).toBe(false);
      expect(look(view, { paradigm: "grid", hasSession: true }), `${view} in grid`).toBe(false);
    }
    expect(look("personal-app", { personalAppId: "app-1" })).toBe(false);
  });

  it("lists exactly the views App's main chain renders ahead of Mission Control", () => {
    // classicLook mirrors a ternary chain in App.tsx; read the chain so the
    // two cannot drift apart.
    const app = readFileSync(join(__dirname, "App.tsx"), "utf8");
    const chain = app.slice(app.indexOf("<main className="), app.indexOf('view === "mission-control" || paradigm === "grid" ?'));
    const ahead = new Set([...chain.matchAll(/view === "([a-z-]+)"(?: && personalAppId)? \? </g)].map(match => match[1]));
    ahead.delete("personal-app");
    expect([...ahead].sort()).toEqual([...SCREEN_VIEWS].sort());
    expect(chain).toContain("settingsView ?");
  });
});
