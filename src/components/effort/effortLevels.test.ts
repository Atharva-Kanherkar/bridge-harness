import { describe, expect, it } from "vitest";
import { carryEffort, effortIndex, effortLabel, effortLevelsFrom, effortMeaning, effortName, hasGatedLevel, isTopEffort, supportedEffortLevelsOf } from "./effortLevels";

describe("effort vocabulary", () => {
  it("never hides a wire value it has not seen", () => {
    expect(effortLabel("turbo")).toBe("Turbo");
    expect(effortMeaning("turbo")).toBe("");
  });

  it("builds de-duplicated levels and locates the current one", () => {
    const levels = effortLevelsFrom(["low", "high", "high", "xhigh"]);
    expect(levels.map(level => level.value)).toEqual(["low", "high", "xhigh"]);
    expect(effortIndex(levels, "high")).toBe(1);
    expect(effortIndex(levels, "medium")).toBe(-1);
    expect(effortLevelsFrom(undefined)).toEqual([]);
  });
});

describe("the top of a ladder", () => {
  it("names a level in full, and one it has not seen as itself", () => {
    expect(["medium", "xhigh", "max", "turbo"].map(effortName)).toEqual(["Medium", "Extra", "Max", "Turbo"]);
  });

  it("gates only a ladder that ends in ultracode", () => {
    expect(hasGatedLevel(effortLevelsFrom(["high", "max", "ultracode"]))).toBe(true);
    expect(hasGatedLevel(effortLevelsFrom(["high", "max", "ultra"]))).toBe(false);
    expect(hasGatedLevel(effortLevelsFrom(["ultracode"]))).toBe(false);
  });

  it("counts the last plain level and the gated one as the top", () => {
    const levels = effortLevelsFrom(["high", "max", "ultracode"]);
    expect(["high", "max", "ultracode", "gone", null].map(value => isTopEffort(levels, value))).toEqual([false, true, true, false, false]);
    expect(isTopEffort(effortLevelsFrom(["high"]), "high")).toBe(false);
  });
});

describe("effort across a model switch", () => {
  const adapters = [
    { id: "claude", defaultModel: "sonnet", models: [
      { id: "sonnet", label: "Sonnet", tier: "standard" as const, defaultForTier: true, supportedEffortLevels: ["low", "high", "xhigh"] },
      { id: "haiku", label: "Haiku", tier: "fast" as const, defaultForTier: true },
    ] },
  ];

  it("resolves the adapter's default model when none is named", () => {
    expect(supportedEffortLevelsOf(adapters, "claude", null)).toEqual(["low", "high", "xhigh"]);
    expect(supportedEffortLevelsOf(adapters, "claude", "haiku")).toEqual([]);
    expect(supportedEffortLevelsOf(adapters, "claude", "retired")).toEqual([]);
    expect(supportedEffortLevelsOf(adapters, "codex", null)).toEqual([]);
  });

  it("keeps a level the new model supports and drops one it does not", () => {
    expect(carryEffort(["low", "high", "xhigh"], "high")).toBe("high");
    expect(carryEffort(["low", "high", "xhigh"], "max")).toBeUndefined();
    expect(carryEffort([], "high")).toBeUndefined();
    expect(carryEffort(["low"], null)).toBeUndefined();
  });
});
