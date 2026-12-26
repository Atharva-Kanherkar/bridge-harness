import { describe, expect, it } from "vitest";
import { compactTokens, contextRingText, contextTone } from "./contextReading";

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
