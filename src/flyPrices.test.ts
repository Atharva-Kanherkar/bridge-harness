import { describe, expect, it } from "vitest";
import { flyHourly, nearestFlyRegion } from "./flyPrices";

describe("Fly.io prices and regions", () => {
  it("prices an hour by size and region", () => {
    expect(flyHourly("medium", "iad")).toBe("$0.07");
    expect(flyHourly("medium", "nrt")).toBe("$0.09");
    expect(flyHourly("large", "iad")).toBe("$0.14");
  });

  it("starts with the region closest to the person's clock", () => {
    const offsets = { iad: 300, sjc: 480, lhr: 0, fra: -60, sin: -330, nrt: -540 };
    for (const [region, offset] of Object.entries(offsets)) expect(nearestFlyRegion(offset), region).toBe(region);
  });
});
