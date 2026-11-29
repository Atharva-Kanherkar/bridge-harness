import { afterEach, describe, expect, it, vi } from "vitest";
import {
  call,
  callJson,
  change,
  CLIENT_ID,
  defaultSession,
  FakeWorkOS,
  makeKey,
  mintToken,
  pull,
  push,
  signIn,
} from "./helpers";

const EMAIL = "log-probe@example.com";
const NAME = "Probe Person";
const PAYLOAD_MARKER = "payload-marker-5e1f";
const RECORD_ID = "record_marker_77a0";
const SUB = "user_log_probe";
const DEVICE = "dev_log_probe_01";

const ALLOWED_KEYS = new Set(["event", "method", "route", "status", "code", "error", "ms"]);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logs", () => {
  it("never carry a token, payload, email, name, header value or id", async () => {
    const lines: string[] = [];
    const key = await makeKey("kid_log");
    const workos = new FakeWorkOS();
    workos.publish(CLIENT_ID, key);
    workos.install();
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      });
    }

    const profile = btoa(JSON.stringify({ email: EMAIL, name: NAME }))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const token = await mintToken({ key, sub: SUB });
    await call("/v1/me", { token, device: DEVICE, headers: { "x-bridge-profile": profile } });
    const who = await signIn(key, SUB, DEVICE);
    await push(who, [
      change({ id: RECORD_ID, payload: { secret: PAYLOAD_MARKER } }),
      change({ id: "x", collection: "Bad_Name", payload: { secret: PAYLOAD_MARKER } }),
      change({ id: "y", payload: { blob: PAYLOAD_MARKER.repeat(10_000) } }),
    ]);
    await pull(who);
    // Failures log too: a bad body, a forged token, an unknown path, a wrong method.
    await call(`/v1/owners/${who.ownerId}/records:push`, {
      method: "POST",
      token,
      device: DEVICE,
      headers: { "content-type": "application/json" },
      body: undefined,
    });
    await callJson("/v1/me", { token: `${token.slice(0, -4)}AAAA`, device: DEVICE });
    await call(`/v1/${PAYLOAD_MARKER}`);
    await call("/v1/me", { method: "PATCH" });

    expect(lines.length).toBeGreaterThanOrEqual(8);
    const forbidden = [
      token,
      token.split(".")[2] ?? token,
      EMAIL,
      NAME,
      PAYLOAD_MARKER,
      RECORD_ID,
      SUB,
      defaultSession(SUB),
      DEVICE,
      who.ownerId,
      profile,
    ];
    for (const line of lines) {
      for (const value of forbidden) expect(line).not.toContain(value);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed).every((k) => ALLOWED_KEYS.has(k)), line).toBe(true);
      expect(parsed.event).toBe("request");
    }
    expect(lines.map((line) => (JSON.parse(line) as { route: string }).route)).toContain(
      "/v1/owners/:owner_id/records:push",
    );
  });
});
