import { describe, expect, it } from "vitest";
import { parseBannerPermission, parseNotificationAction } from "./nativeNotify";

describe("parseNotificationAction", () => {
  it("accepts the shell's actions", () => {
    expect(parseNotificationAction({ action: "allow-once", sessionId: "s", eventId: 9 })).toEqual({ action: "allow-once", sessionId: "s", eventId: 9 });
    expect(parseNotificationAction({ action: "decline", sessionId: "s", eventId: 9 })).toEqual({ action: "decline", sessionId: "s", eventId: 9 });
    expect(parseNotificationAction({ action: "open", sessionId: "s", eventId: null })).toEqual({ action: "open", sessionId: "s", eventId: null });
  });

  it("refuses to resolve without an approval to resolve", () => {
    expect(parseNotificationAction({ action: "allow-once", sessionId: "s", eventId: null })).toBeNull();
    expect(parseNotificationAction({ action: "accept-all", sessionId: "s", eventId: 9 })).toBeNull();
    expect(parseNotificationAction({ action: "open" })).toBeNull();
  });
});

describe("parseBannerPermission", () => {
  it("accepts the statuses the macOS shell reports", () => {
    for (const status of ["allowed", "off", "notAsked", "unavailable"] as const) {
      expect(parseBannerPermission({ status, appName: "Bridge (dev)" })).toEqual({ status, appName: "Bridge (dev)" });
    }
  });

  it("names the app Bridge when the shell does not, and refuses unknown statuses", () => {
    expect(parseBannerPermission({ status: "off" })).toEqual({ status: "off", appName: "Bridge" });
    expect(parseBannerPermission({ status: "authorized", appName: "Bridge" })).toBeNull();
    expect(parseBannerPermission(null)).toBeNull();
    expect(parseBannerPermission("allowed")).toBeNull();
  });
});
