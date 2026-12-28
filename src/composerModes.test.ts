import { describe, expect, it } from "vitest";
import { autoRunPresentation, chatLocation, cleanModelLabel, currentSpeed, speedOptions, speedTiersOf, STANDARD_SPEED } from "./composerModes";

const fast = { id: "fast", label: "Fast", description: "Faster output" };

describe("composer modes", () => {
  it("offers Standard first, and nothing for a model with no faster tier", () => {
    expect(speedOptions([])).toEqual([]);
    expect(speedOptions([fast]).map(option => option.id)).toEqual([STANDARD_SPEED, "fast"]);
  });

  it("reads an unknown or empty speed as Standard", () => {
    expect(currentSpeed([fast], "fast")).toBe("fast");
    expect(currentSpeed([fast], "turbo")).toBe(STANDARD_SPEED);
    expect(currentSpeed([fast], null)).toBe(STANDARD_SPEED);
  });

  it("finds the tiers of the adapter's default model when none is chosen", () => {
    const adapters = [{ id: "claude", defaultModel: "opus", models: [{ id: "opus", label: "Opus", tier: "frontier", speedTiers: [fast] }] }] as never;
    expect(speedTiersOf(adapters, "claude", null)).toEqual([fast]);
    expect(speedTiersOf(adapters, "codex", null)).toEqual([]);
  });

  it("says a run is unattended only while it runs or verifies", () => {
    expect(autoRunPresentation("running")).toEqual({ label: "Running", tone: "info", unattended: true });
    expect(autoRunPresentation("completed")?.unattended).toBe(false);
    expect(autoRunPresentation("toString" as never)).toBeNull();
    expect(autoRunPresentation(null)).toBeNull();
  });

  it("names where the chat runs, Git's branch first", () => {
    expect(chatLocation({ title: "bridge", branch: "main" }, "feat/x").location).toBe("bridge / feat/x");
    expect(chatLocation(null).location).toBe("No project / No branch");
  });

  it("drops vendor noise from a label but never empties it", () => {
    expect(cleanModelLabel("Big Pickle (Unlimited) []")).toBe("Big Pickle");
    expect(cleanModelLabel("[]")).toBe("[]");
  });
});
