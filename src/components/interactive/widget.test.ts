// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_SCRIPT } from "./widget";

type Client = { bridge: { copy: (text: string) => Promise<unknown> } };

/** Runs the client as a block's frame does. `window` is a stand-in because
 *  `window.bridge` cannot be replaced once it is set. */
function startClient(frame = {} as Client) {
  const post = vi.spyOn(window, "postMessage").mockImplementation(() => undefined);
  // oxlint-disable-next-line no-new-func -- runs the client exactly as the block frame does
  new Function("window", CLIENT_SCRIPT)(frame);
  return post;
}

/** Each run's window listeners, so one test's client never answers another's events. */
let added: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    added.push([type, listener, options]);
    add(type, listener, options);
  });
});

afterEach(() => {
  for (const [type, listener, options] of added) window.removeEventListener(type, listener, options);
  added = [];
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the block client", () => {
  it("echoes the host's ping nonce in host.pong, so the host knows the block still responds (A15)", () => {
    const post = startClient();
    window.dispatchEvent(new MessageEvent("message", { data: { bridge: 1, type: "ping", nonce: "n1" }, source: window }));
    expect(post).toHaveBeenCalledWith({ bridge: 1, id: 0, method: "host.pong", params: { nonce: "n1" } }, "*");
    window.dispatchEvent(new MessageEvent("message", { data: { bridge: 1, type: "ping" }, source: null }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  const report = (message: string) => ({ bridge: 1, id: 0, method: "host.error", params: { message } });

  it("reports the first uncaught error and nothing after it (A15)", () => {
    const post = startClient();
    window.dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }));
    expect(post).not.toHaveBeenCalled();
    window.dispatchEvent(new ErrorEvent("error", { message: "Uncaught TypeError: x is null" }));
    window.dispatchEvent(new ErrorEvent("error", { message: "second" }));
    expect(post.mock.calls).toEqual([[report("Uncaught TypeError: x is null"), "*"]]);
  });

  it("reports a library that did not load by its address, and no image (A15)", () => {
    const post = startClient();
    const image = document.createElement("img");
    const script = document.createElement("script");
    script.type = "text/plain";
    script.src = "https://cdn.jsdelivr.net/npm/missing.js";
    document.body.append(image, script);
    image.dispatchEvent(new Event("error"));
    expect(post).not.toHaveBeenCalled();
    script.dispatchEvent(new Event("error"));
    expect(post.mock.calls).toEqual([[report("Could not load https://cdn.jsdelivr.net/npm/missing.js"), "*"]]);
  });

  it("reports an unhandled rejection, but not the reader saying no (A15)", () => {
    const post = startClient();
    const reject = (reason: unknown) => window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
    reject(Object.assign(new Error("The reader did not agree"), { code: "declined" }));
    expect(post).not.toHaveBeenCalled();
    reject(new Error("no data"));
    expect(post.mock.calls).toEqual([[report("Unhandled rejection: no data"), "*"]]);
  });

  it("copy asks the host (A15)", () => {
    const frame = {} as Client;
    const post = startClient(frame);
    void frame.bridge.copy("hello");
    expect(post.mock.calls).toEqual([[{ bridge: 1, id: 1, method: "host.copy", params: { text: "hello" } }, "*"]]);
  });
});
