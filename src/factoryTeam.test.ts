import { describe, expect, it } from "vitest";
import { barPercent, formatRate, formatSpan, groupCards, snoozeUntil, waitingFor } from "./factoryTeam";
import { inboxFixture } from "./components/factory/teamFixture";

const now = new Date("2026-12-06T09:00:00.000Z");

describe("factoryTeam", () => {
  it("groups every card under its group", () => {
    const grouped = groupCards(inboxFixture().cards);
    expect(Object.fromEntries(Object.entries(grouped).map(([group, cards]) => [group, cards.length]))).toEqual({ needsApproval: 2, blocked: 1, readyToMerge: 1, snoozed: 1 });
  });

  it("words waiting times, spans and rates", () => {
    expect(waitingFor("2026-12-06T08:55:00.000Z", now)).toBe("waiting 5m");
    expect(waitingFor("2026-12-06T09:30:00.000Z", now)).toBe("waiting 0m");
    expect(waitingFor("2026-12-04T09:00:00.000Z", now)).toBe("waiting 2d");
    expect(formatSpan(59 * 60)).toBe("59m");
    expect(formatSpan(4 * 3600)).toBe("4h 0m");
    expect(formatSpan(50 * 3600)).toBe("2d 2h");
    expect(formatSpan(null)).toBe("—");
    expect(formatRate(1 / 3)).toBe("33%");
    expect(formatRate(undefined)).toBe("—");
  });

  it("snoozes from now and keeps small bars visible", () => {
    expect(snoozeUntil(24, now)).toBe("2026-12-07T09:00:00.000Z");
    expect(barPercent(0, 10)).toBe(0);
    expect(barPercent(1, 1_000)).toBe(2);
    expect(barPercent(5, 0)).toBe(0);
    expect(barPercent(10, 10)).toBe(100);
  });
});
