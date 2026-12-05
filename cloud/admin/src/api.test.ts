// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Api, ApiError } from "./api";
import { GENERIC_MESSAGE, messageFor } from "./errors";
import { API, apiFor, FakeCloud, refusal } from "./test/harness";

describe("api client", () => {
  it("sends the token and device to the API's origin and refuses anywhere else", async () => {
    const cloud = new FakeCloud().on("GET /v1/me", { person: { id: "p" }, owners: [] });
    const api = apiFor(cloud);
    await api.me();
    expect(cloud.sent[0]?.url).toBe(`${API}/v1/me`);
    expect(cloud.sent[0]?.headers).toMatchObject({
      authorization: "Bearer token_test",
      "x-bridge-device": "web_0123456789abcdef01234567",
    });
    await api.me({ email: "ada@acme.test", name: "Ada Lovelace" });
    const profile = cloud.sent[1]?.headers["x-bridge-profile"] ?? "";
    expect(JSON.parse(atob(profile.replace(/-/g, "+").replace(/_/g, "/")))).toEqual({ email: "ada@acme.test", name: "Ada Lovelace" });
    expect(cloud.sent[0]?.headers["x-bridge-profile"]).toBeUndefined();
    for (const path of ["//evil.test/v1/me", "https://evil.test/v1/me", "/v2/me", "/../evil"]) {
      await expect(api.request("GET", path), path).rejects.toBeInstanceOf(ApiError);
    }
    expect(cloud.sent).toHaveLength(2);
  });

  it("refreshes once on 401 unauthorized, then gives up and says so", async () => {
    const cloud = new FakeCloud().on("GET /v1/me", refusal(401, "unauthorized"));
    let answers = 0;
    cloud.on("GET /v1/me", () => (answers++ === 0 ? refusal(401, "unauthorized") : { person: { id: "p" }, owners: [] }));
    const refresh = vi.fn(async () => {});
    const api = new Api({ api: API }, { accessToken: async () => "t", refresh }, "web_0123456789abcdef01234567", cloud.fetch);
    await api.me();
    expect(refresh).toHaveBeenCalledTimes(1);

    const always = new FakeCloud().on("GET /v1/me", () => refusal(401, "unauthorized"));
    const out = vi.fn();
    const stuck = new Api({ api: API }, { accessToken: async () => "t", refresh }, "web_0123456789abcdef01234567", always.fetch);
    stuck.onSignedOut = out;
    await expect(stuck.me()).rejects.toThrow(messageFor("unauthorized"));
    expect(always.sent).toHaveLength(2);
    expect(out).toHaveBeenCalledWith("unauthorized");
  });

  it("ends the session on device_revoked without retrying", async () => {
    const cloud = new FakeCloud().on("GET /v1/me", () => refusal(401, "device_revoked"));
    const api = apiFor(cloud);
    const out = vi.fn();
    api.onSignedOut = out;
    await expect(api.me()).rejects.toThrow("ended from another device");
    expect(cloud.sent).toHaveLength(1);
    expect(out).toHaveBeenCalledWith("device_revoked");
  });

  it("says a refusal in words, and an unknown code gets the generic line", async () => {
    const cloud = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", refusal(403, "role_required"))
      .on("GET /v1/organizations/org_1/people", refusal(418, "teapot"));
    const api = apiFor(cloud);
    await expect(api.teams("org_1")).rejects.toThrow("Your role in this organization does not allow that.");
    await expect(api.people("org_1")).rejects.toThrow(GENERIC_MESSAGE);
    const failing = new Api({ api: API }, { accessToken: async () => "t", refresh: async () => {} }, "web_0123456789abcdef01234567", async () => {
      throw new TypeError("offline");
    });
    await expect(failing.me()).rejects.toThrow("could not be reached");
  });
});
