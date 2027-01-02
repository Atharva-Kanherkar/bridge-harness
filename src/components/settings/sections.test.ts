import { describe, expect, it } from "vitest";
import { ALL_PAGES, canonicalSection, PAGES, RAIL_GROUPS } from "./sections";

describe("settings pages", () => {
  it("puts every page in the rail, grouped, with Updates in the footer", () => {
    expect(RAIL_GROUPS.map(group => group.label)).toEqual(["Basics", "Agents & models", "Data", "Advanced"]);
    expect(RAIL_GROUPS.map(group => group.pages)).toEqual([
      ["account", "general", "themes", "notifications", "voice", "composer", "shortcuts", "everywhere", "menuBar", "iphone", "slack"],
      ["chatDefaults", "codingAgents", "models", "agents", "permissions", "keys", "machines", "cloud"],
      ["import", "archives", "data"],
      ["workers", "prompts"],
    ]);
    expect(ALL_PAGES).toEqual([...RAIL_GROUPS.flatMap(group => group.pages), "updates"]);
    expect(new Set(ALL_PAGES).size).toBe(Object.keys(PAGES).length);
  });

  it("keeps retired ids as aliases so old deep links still open the right page", () => {
    expect(canonicalSection("appearance")).toBe("general");
    expect(canonicalSection("storage")).toBe("data");
    expect(canonicalSection("harnesses")).toBe("codingAgents");
    expect(canonicalSection("history")).toBe("import");
    expect(canonicalSection("keys")).toBe("keys");
    // Browser clones are off, so they are not a settings page.
  });
});
