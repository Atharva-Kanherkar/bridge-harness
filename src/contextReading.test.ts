import { describe, expect, it } from "vitest";
import { compactCopy, compactTokens, compactionOwnerText, contextRingText, contextTone, fillsUnknown, forecastText, formatTokens, lensSummary, percentOf, roleTitle } from "./contextReading";

describe("context reading", () => {
  it("words the ring with and without a reading", () => {
    expect(contextRingText(41.6, "Opus")).toEqual({ label: "Context window: 42% used", tooltip: "42% of Opus's context window", text: "42%" });
    expect(contextRingText(null)).toEqual({ label: "Context window: no reading yet", tooltip: "No context reading yet", text: "–" });
  });

  it("tones the ring from the pressure thresholds", () => {
    expect(contextTone(null)).toBe("unknown");
    expect(contextTone(10)).toBe("healthy");
    expect(contextTone(99)).toBe("critical");
  });

  it("shortens token counts", () => {
    expect(compactTokens(950)).toBe("950");
    expect(compactTokens(12_345)).toBe("12.3k");
    expect(compactTokens(200_000)).toBe("200k");
    expect(compactTokens(1_000_000)).toBe("1M");
  });
});

describe("context lens words", () => {
  it("counts live windows", () => {
    expect(lensSummary(1, 1)).toBe("1 live · 1 window");
    expect(lensSummary(1, 3)).toBe("1 live · 3 windows");
  });

  it("names a window by its role", () => {
    expect(roleTitle({ role: "chat", label: "x" })).toBe("Chat");
    expect(roleTitle({ role: "orchestrator", label: "x" })).toBe("Orchestrator");
    expect(roleTitle({ role: "worker", label: "Worker 2" })).toBe("Worker 2");
  });

  it("writes a share of the window", () => {
    expect(percentOf(1, 0)).toBe("0%");
    expect(percentOf(25, 100)).toBe("25%");
    expect(percentOf(1, 300)).toBe("0.3%");
  });

  it("forecasts the turns left", () => {
    expect(forecastText({ forecast: null })).toBeNull();
    expect(forecastText({ forecast: { turnsRemaining: 1, growthPerTurn: 12_000, samples: 3 }, autoCompactTokens: 150_000 })).toEqual({
      turns: "1 turn",
      rest: " until it compacts, at ~12k per turn.",
    });
  });

  it("words the compact button per harness", () => {
    expect(compactCopy("claude", "Claude Code", null).label).toBe("Compact");
    expect(compactCopy("cursor", "Cursor", null)).toMatchObject({ native: false, label: "Checkpoint" });
    expect(compactCopy("cursor", "Cursor", "harness").native).toBe(true);
  });

  it("says who compacts the window", () => {
    expect(compactionOwnerText("harness", "Codex")).toMatch(/^Codex compacts this window itself/);
    expect(compactionOwnerText("bridge", "Codex")).toMatch(/Bridge checkpoints it/);
    expect(fillsUnknown("Codex")).toBe("Codex reports how full the window is but not what is in it.");
    expect(formatTokens(1234.4)).toBe("1,234");
  });
});
