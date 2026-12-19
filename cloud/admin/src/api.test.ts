// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Api, ApiError } from "./api";
import { SignInError, WorkosUnreachable } from "./auth";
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

  it("createOrganization posts the name and returns the organization id", async () => {
    const cloud = new FakeCloud().on("POST /v1/organizations", {
      organization: { id: "org_new", name: "Acme Labs", workos_organization_id: "org_w", created_at: "2026-12-09T00:00:00Z" },
      owner: { id: "own_new", kind: "org", name: "Acme Labs", org_id: "org_new", role: "org_owner" },
    });
    const created = await apiFor(cloud).createOrganization("Acme Labs");
    expect(created).toEqual({ id: "org_new", name: "Acme Labs" });
    expect(cloud.sent).toHaveLength(1);
    expect(cloud.sent[0]?.body).toEqual({ name: "Acme Labs" });
  });

  it("team members, invitations and organization calls", async () => {
    const cloud = new FakeCloud()
      .on("PATCH /v1/organizations/org_1", { organization: { id: "org_1", name: "Acme Corp" } })
      .on("POST /v1/owners/own_org1/leave", { left: true })
      .on("PATCH /v1/organizations/org_1/teams/own_t1", { team: { id: "own_t1" } })
      .on("POST /v1/organizations/org_1/teams/own_t1/members", { member: {} })
      .on("GET /v1/organizations/org_1/invitations", { invitations: [{ id: "inv_1" }] })
      .on("POST /v1/organizations/org_1/invitations/inv_1/resend", { invitation: {} })
      .on("DELETE /v1/organizations/org_1/invitations/inv_1", { revoked: true });
    const api = apiFor(cloud);
    expect(await api.renameOrganization("org_1", "Acme Corp")).toEqual({ id: "org_1", name: "Acme Corp" });
    await api.leave("own_org1");
    await api.setShareApproval("org_1", "own_t1", true);
    await api.addTeamMember("org_1", "own_t1", "user_dee", "team_admin");
    expect(await api.invitations("org_1")).toEqual([{ id: "inv_1" }]);
    await api.resendInvitation("org_1", "inv_1");
    await api.cancelInvitation("org_1", "inv_1");
    expect(cloud.sent.map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/organizations/org_1", { name: "Acme Corp" }],
      ["POST", "/v1/owners/own_org1/leave", undefined],
      ["PATCH", "/v1/organizations/org_1/teams/own_t1", { share_requires_approval: true }],
      ["POST", "/v1/organizations/org_1/teams/own_t1/members", { person_id: "user_dee", role: "team_admin" }],
      ["GET", "/v1/organizations/org_1/invitations", undefined],
      ["POST", "/v1/organizations/org_1/invitations/inv_1/resend", undefined],
      ["DELETE", "/v1/organizations/org_1/invitations/inv_1", undefined],
    ]);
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

  it("ends the session when WorkOS refuses the early refresh, and keeps it when WorkOS is unreachable", async () => {
    const cloud = new FakeCloud().on("GET /v1/me", { person: { id: "p" }, owners: [] });
    const refused = new Api(
      { api: API },
      { accessToken: async () => Promise.reject(new SignInError("refused")), refresh: async () => {} },
      "web_0123456789abcdef01234567",
      cloud.fetch,
    );
    const out = vi.fn();
    refused.onSignedOut = out;
    await expect(refused.me()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(out).toHaveBeenCalledWith("unauthorized");

    const offline = new Api(
      { api: API },
      { accessToken: async () => Promise.reject(new WorkosUnreachable("offline")), refresh: async () => {} },
      "web_0123456789abcdef01234567",
      cloud.fetch,
    );
    const kept = vi.fn();
    offline.onSignedOut = kept;
    await expect(offline.me()).rejects.toMatchObject({ status: 0, code: "network" });
    expect(kept).not.toHaveBeenCalled();
    expect(cloud.sent).toHaveLength(0);

    const late = new FakeCloud().on("GET /v1/me", () => refusal(401, "unauthorized"));
    const retry = new Api(
      { api: API },
      { accessToken: async () => "t", refresh: async () => Promise.reject(new WorkosUnreachable("offline")) },
      "web_0123456789abcdef01234567",
      late.fetch,
    );
    retry.onSignedOut = kept;
    await expect(retry.me()).rejects.toMatchObject({ code: "network" });
    expect(kept).not.toHaveBeenCalled();
  });

  it("revokes its own device", async () => {
    const cloud = new FakeCloud().on("DELETE /v1/devices/web_0123456789abcdef01234567", { device: {} });
    await apiFor(cloud).revokeDevice();
    expect(cloud.sent.map((sent) => `${sent.method} ${sent.path}`)).toEqual(["DELETE /v1/devices/web_0123456789abcdef01234567"]);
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

  it("reads again after a busy answer's Retry-After, twice at most, and never sends a change again", async () => {
    let answers = 0;
    const cloud = new FakeCloud().on("GET /v1/me", () =>
      answers++ < 2 ? busy("busy", "5") : { person: { id: "p" }, owners: [] },
    );
    const api = apiFor(cloud);
    const waits: number[] = [];
    api.sleep = async (ms) => {
      waits.push(ms);
    };
    await api.me();
    expect(cloud.sent).toHaveLength(3);
    expect(waits).toEqual([5000, 5000]);

    const stuck = new FakeCloud().on("GET /v1/me", () => busy("busy", "600"));
    const tired = apiFor(stuck);
    const long: number[] = [];
    tired.sleep = async (ms) => {
      long.push(ms);
    };
    await expect(tired.me()).rejects.toThrow("Bridge Cloud is busy");
    expect(stuck.sent).toHaveLength(3);
    expect(long).toEqual([10_000, 10_000]);

    const change = new FakeCloud().on("POST /v1/organizations", () => busy("busy", "5"));
    const once = apiFor(change);
    once.sleep = async () => {
      throw new Error("a change must not wait to go again");
    };
    await expect(once.createOrganization("Acme")).rejects.toThrow("Bridge Cloud is busy");
    expect(change.sent).toHaveLength(1);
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

const busy = (error: string, retryAfter: string) => Response.json({ error }, { status: 503, headers: { "retry-after": retryAfter } });
