import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pinsClassicLook, SCREEN_VIEWS, windowLook } from "./classicLook";
import { APP_VIEWS, type AppView } from "./navigationHistory";

const SETTINGS = new Set<AppView>(["settings", "archives", "saved-setups", "briefing-settings"]);
const look = (view: AppView, { paradigm = "single", hasSession = false, personalAppId = null }: {
  paradigm?: "single" | "grid"; hasSession?: boolean; personalAppId?: string | null;
} = {}) => pinsClassicLook({ view, paradigm, hasSession, settingsView: SETTINGS.has(view), personalAppId });

describe("pinsClassicLook", () => {
  it("leaves Mission Control's toolbar and lists on the standard; its stage pins itself", () => {
    expect(look("mission-control")).toBe(false);
    expect(look("mission-control", { hasSession: true })).toBe(false);
    expect(look("workspace", { paradigm: "grid", hasSession: true })).toBe(false);
    const stage = readFileSync(join(__dirname, "components/MissionControl.tsx"), "utf8");
    expect(stage).toMatch(/<LookProvider look="chat"><div data-look="classic"/);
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

describe("windowLook", () => {
  it("keeps chat and New chat on chat's controls", () => {
    expect(windowLook({ view: "workspace", paradigm: "single" })).toBe("chat");
  });

  it("puts every other screen on the standard", () => {
    for (const view of APP_VIEWS.filter(view => view !== "workspace")) expect(windowLook({ view, paradigm: "single" }), view).toBe("app");
    expect(windowLook({ view: "workspace", paradigm: "grid" })).toBe("app");
  });
});
