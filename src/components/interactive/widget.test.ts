// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { CLIENT_SCRIPT } from "./widget";

describe("the block client", () => {
  it("answers the host's ping with host.pong, so the host knows the block still responds (A15)", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} });
    const post = vi.spyOn(window, "postMessage").mockImplementation(() => undefined);
    // oxlint-disable-next-line no-new-func -- runs the client exactly as the block frame does
    new Function(CLIENT_SCRIPT)();
    window.dispatchEvent(new MessageEvent("message", { data: { bridge: 1, type: "ping" }, source: window }));
    expect(post).toHaveBeenCalledWith({ bridge: 1, id: 0, method: "host.pong" }, "*");
    window.dispatchEvent(new MessageEvent("message", { data: { bridge: 1, type: "ping" }, source: null }));
    expect(post).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
