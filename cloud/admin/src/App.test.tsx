// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Api } from "./api";
import { App, signOut } from "./App";
import { PENDING_KEY } from "./auth";
import { DEVICE_KEY, deviceId } from "./device";
import { API, byText, cleanup, FakeCloud, refusal, render } from "./test/harness";

const config = { api: API, clientId: "client_test", workos: "https://workos.test", origin: "https://admin.test" };
const WORKOS_LOGOUT = "https://workos.test/user_management/sessions/logout?session_id=s&return_to=x";

afterEach(async () => {
  await cleanup();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("signed out", () => {
  it("waits on its own page for the person to sign in, and never starts AuthKit by itself", async () => {
    window.history.replaceState(null, "", "/signed-out");
    const host = await render(<App config={config} />);
    expect(host.textContent).toContain("You are signed out.");
    expect(byText("Sign in")).toBeTruthy();
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });
});

describe("sign out", () => {
  const apiWith = (cloud: FakeCloud) => new Api({ api: API }, { accessToken: async () => "t", refresh: async () => {} }, deviceId("user_ada"), cloud.fetch);

  it("revokes the console's device, forgets its id, then goes to WorkOS", async () => {
    const id = deviceId("user_ada");
    const cloud = new FakeCloud().on(`DELETE /v1/devices/${id}`, { device: {} });
    const api = apiWith(cloud);
    const out = vi.fn();
    api.onSignedOut = out;
    const go = vi.fn();
    await signOut(api, WORKOS_LOGOUT, go);
    expect(cloud.sent.map((sent) => `${sent.method} ${sent.path}`)).toEqual([`DELETE /v1/devices/${id}`]);
    expect(sessionStorage.getItem(DEVICE_KEY)).toBeNull();
    expect(go).toHaveBeenCalledWith(WORKOS_LOGOUT);
    expect(out).not.toHaveBeenCalled();
  });

  it("still signs out when Bridge Cloud refuses the revoke", async () => {
    const id = deviceId("user_ada");
    const cloud = new FakeCloud().on(`DELETE /v1/devices/${id}`, () => refusal(401, "device_revoked"));
    const go = vi.fn();
    await signOut(apiWith(cloud), WORKOS_LOGOUT, go);
    expect(sessionStorage.getItem(DEVICE_KEY)).toBeNull();
    expect(go).toHaveBeenCalledWith(WORKOS_LOGOUT);
  });
});
