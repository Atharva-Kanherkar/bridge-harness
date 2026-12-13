// Budgets (#1434), the pure parts: forecast, which thresholds fire, retry
// waits, the webhook signature, URL checks, masking and the alert text.

import { describe, expect, it } from "vitest";
import {
  alertMessage,
  backoffMs,
  checkAmount,
  checkSlackUrl,
  checkThresholds,
  checkWebhookUrl,
  daysLeftAfter,
  forecastOf,
  monthEnd,
  monthName,
  newlyCrossed,
  newSigningSecret,
  nextHour,
  percentOf,
  signatureHeader,
  signatureOf,
  stateOf,
  tomorrowInMonth,
  urlHint,
  usd,
} from "../src/budgets";

const USD = 1_000_000;

describe("forecast", () => {
  it("adds the last 7 days' pace for each day left and the rest of the seats", () => {
    // 10 Dec: 21 days left. $70 over 7 days is $10 a day.
    expect(daysLeftAfter("2026-12-10")).toBe(21);
    expect(forecastOf(40 * USD, 70 * USD, 15 * USD, "2026-12-10")).toBe((40 + 210 + 15) * USD);
  });

  it("is the total on the last day of the month", () => {
    expect(daysLeftAfter("2026-02-28")).toBe(0);
    expect(forecastOf(40 * USD, 70 * USD, 0, "2026-02-28")).toBe(40 * USD);
    expect(tomorrowInMonth("2026-02-28")).toBeNull();
    expect(tomorrowInMonth("2026-02-27")).toBe("2026-02-28");
    expect(monthEnd("2028-02-03")).toBe("2028-02-29");
  });
});

describe("thresholds", () => {
  it("fires every reached threshold once, lowest first", () => {
    expect(newlyCrossed([50, 80, 100], percentOf(41 * USD, 50 * USD), new Set())).toEqual([50, 80]);
    expect(newlyCrossed([50, 80, 100], 82, new Set([50, 80]))).toEqual([]);
    expect(newlyCrossed([50, 80, 100], 100, new Set([50, 80]))).toEqual([100]);
    expect(newlyCrossed([50, 80, 100], 49.99, new Set())).toEqual([]);
  });

  it("states a budget from its percent", () => {
    expect([stateOf(79.9), stateOf(80), stateOf(99.9), stateOf(100), stateOf(150)]).toEqual(["ok", "warning", "warning", "over", "over"]);
  });

  it("checks thresholds and sorts them", () => {
    expect(checkThresholds([100, 50])).toEqual([50, 100]);
    expect(checkThresholds([200])).toEqual([200]);
    for (const bad of [[], [0], [201], [50, 50], [1.5], ["80"], [1, 2, 3, 4, 5, 6], "80", null]) {
      expect(typeof checkThresholds(bad)).toBe("string");
    }
  });

  it("checks the amount", () => {
    expect(checkAmount(50 * USD)).toBe(50 * USD);
    for (const bad of [0, -1, 1.5, "50", 10_000_000_000_001, null]) expect(typeof checkAmount(bad)).toBe("string");
  });
});

describe("retries and schedule", () => {
  it("waits 1, 4, 16 and 64 minutes, then 6 hours at most", () => {
    const minutes = [1, 2, 3, 4, 5, 6].map((attempt) => backoffMs(attempt) / 60_000);
    expect(minutes).toEqual([1, 4, 16, 64, 256, 360]);
  });

  it("runs on the next whole hour", () => {
    const at = Date.parse("2026-12-10T10:20:00.000Z");
    expect(new Date(nextHour(at)).toISOString()).toBe("2026-12-10T11:00:00.000Z");
    expect(new Date(nextHour(Date.parse("2026-12-10T11:00:00.000Z"))).toISOString()).toBe("2026-12-10T12:00:00.000Z");
  });
});

describe("webhook signature", () => {
  it("is hex HMAC-SHA256 of t.body, as a receiver recomputes it", async () => {
    // python3: hmac.new(b"whsec_test", b'1765000000.{"a":1}', hashlib.sha256).hexdigest()
    expect(await signatureOf("whsec_test", 1765000000, '{"a":1}')).toBe("bff821b803d16fd6792090a808f6943d2c920f931b611f5bc0a3299fb108c453");
    expect(await signatureHeader("whsec_test", 1765000000_999, '{"a":1}')).toBe(
      "t=1765000000,v1=bff821b803d16fd6792090a808f6943d2c920f931b611f5bc0a3299fb108c453",
    );
  });

  it("makes a fresh 32-byte secret each time", () => {
    const one = newSigningSecret();
    expect(one).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(newSigningSecret()).not.toBe(one);
  });
});

describe("URLs", () => {
  it("takes Slack incoming webhooks only", () => {
    const good = "https://hooks.slack.com/services/T000/B000/abcdefXYZ1";
    expect(checkSlackUrl(good)).toBe(good);
    for (const bad of ["http://hooks.slack.com/services/T/B/x", "https://hooks.slack.com.evil.io/services/x", "https://example.com/services/x", `https://hooks.slack.com/services/${"x".repeat(600)}`, 7]) {
      expect(checkSlackUrl(bad)).toHaveProperty("reason");
    }
  });

  it("takes https webhooks on public host names only", () => {
    expect(checkWebhookUrl("https://hooks.example.com/bridge?k=1")).toBe("https://hooks.example.com/bridge?k=1");
    for (const bad of [
      "http://hooks.example.com/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://localhost/x",
      "https://a.localhost/x",
      "https://intranet/x",
      "https://user:pw@hooks.example.com/x",
      "ftp://hooks.example.com/x",
      `https://hooks.example.com/${"x".repeat(2100)}`,
      "not a url",
    ]) {
      expect(checkWebhookUrl(bad)).toHaveProperty("reason");
    }
  });

  it("masks a URL to its host and last 4 characters", () => {
    const slack = "https://hooks.slack.com/services/T000/B000/abcdefXYZ1";
    expect(urlHint(slack)).toBe("hooks.slack.com/…XYZ1");
    expect(urlHint(slack)).not.toContain("T000");
    expect(urlHint("https://hooks.example.com/x")).toBe("hooks.example.com/…");
  });
});

describe("alert text", () => {
  const facts = {
    target_kind: "person" as const,
    target_name: "Ada Lovelace",
    month: "2026-12",
    threshold: 80,
    percent: 82,
    month_microusd: 50 * USD,
    spent: { api_key_microusd: 41 * USD, seats_microusd: 0, total_microusd: 41 * USD, unpriced_turns: 0 },
  };

  it("names the target, month, threshold and billed spend", () => {
    const message = alertMessage(facts);
    expect(message.subject).toBe("Agent budget: Ada Lovelace at 80% for December 2026");
    expect(message.text).toBe(
      [
        "Ada Lovelace has used 82% of the agent budget for December 2026.",
        "Billed spend so far: $41.00 of $50.00 ($41.00 API keys, $0.00 seats).",
        "This alert is for the 80% threshold.",
      ].join("\n"),
    );
    expect(message.text).not.toMatch(/equivalent/i);
  });

  it("says how many turns had no price", () => {
    expect(alertMessage({ ...facts, spent: { ...facts.spent, unpriced_turns: 3 } }).text).toContain("3 turns had no price and are not counted.");
    expect(alertMessage({ ...facts, spent: { ...facts.spent, unpriced_turns: 1 } }).text).toContain("1 turn has no price and is not counted.");
  });

  it("formats dollars and months", () => {
    expect([usd(0), usd(1_234_567_890), usd(5_000)]).toEqual(["$0.00", "$1,234.57", "$0.01"]);
    expect(monthName("2026-01")).toBe("January 2026");
  });
});
