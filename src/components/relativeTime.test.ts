import { describe, expect, it } from "vitest";
import { relativeTime } from "./relativeTime";

const NOW = new Date("2026-08-19T12:00:00.000Z");

describe("relativeTime", () => {
  it("rounds to the unit a human would say", () => {
    expect(relativeTime("2026-08-19T11:59:31.000Z", NOW)).toBe("just now");
    expect(relativeTime("2026-08-19T11:48:00.000Z", NOW)).toBe("12m ago");
    expect(relativeTime("2026-08-19T09:00:00.000Z", NOW)).toBe("3h ago");
    expect(relativeTime("2026-08-17T09:00:00.000Z", NOW)).toBe("2d ago");
    expect(relativeTime("not a time", NOW)).toBe("at an unknown time");
  });
});
