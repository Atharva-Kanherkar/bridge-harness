// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTER_GRACE_MS, chooseLink, installExternalLinkHandler, isExternalUrl, openExternalUrl, openInSystemBrowser, setInternalLinkRouter, setLinkChooser } from "./externalLinks";
import { isLocalUrl, isWebUrl } from "./externalUrl";

const open = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-shell", () => ({ open }));

// These cases are the desktop webview, where the shell plugin owns opening.
beforeEach(() => { (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}; });

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  open.mockClear();
  setInternalLinkRouter(undefined);
  setLinkChooser(undefined);
  document.body.innerHTML = "";
});

/** One anchor in the document, clicked the way a reader would. Returns whether
 * the click was prevented — i.e. whether the webview was stopped from
 * navigating itself. */
function clickAnchor(href: string, attributes: Record<string, string> = {}): boolean {
  const anchor = document.createElement("a");
  anchor.href = href;
  for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
  anchor.textContent = "link";
  document.body.appendChild(anchor);
  return !anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
}

describe("isExternalUrl", () => {
  it("accepts http, https, and mailto", () => {
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("http://example.com")).toBe(true);
    expect(isExternalUrl("mailto:a@example.com")).toBe(true);
  });

  it("rejects everything else, including schemes a webview could otherwise hand off to another app", () => {
    expect(isExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isExternalUrl("#anchor")).toBe(false);
    expect(isExternalUrl("/local/path")).toBe(false);
  });
});

describe("openExternalUrl", () => {
  it("hands external URLs to the shell plugin", async () => {
    await openExternalUrl("https://example.com/docs");
    expect(open).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("silently ignores non-external URLs", async () => {
    await openExternalUrl("javascript:alert(1)");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("installExternalLinkHandler", () => {
  it("intercepts a left-click on an external anchor and routes it through the shell plugin", () => {
    installExternalLinkHandler();
    const anchor = document.createElement("a");
    anchor.href = "https://example.com";
    anchor.textContent = "link";
    document.body.appendChild(anchor);

    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    const prevented = !anchor.dispatchEvent(event);

    expect(prevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://example.com");
  });

  it("leaves non-external anchors alone", () => {
    installExternalLinkHandler();
    const anchor = document.createElement("a");
    anchor.href = "#section";
    document.body.appendChild(anchor);

    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    const prevented = !anchor.dispatchEvent(event);

    expect(prevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("the internal link router", () => {
  it("routes a note link inside the app and never opens a browser", async () => {
    installExternalLinkHandler();
    const url = "bridge://p/01a1bc34-8f0f-7013-a72c-51e46d404d3c";
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);
    expect(clickAnchor(url)).toBe(true);
    expect(router).toHaveBeenCalledWith(url, { anchor: expect.any(HTMLAnchorElement), command: false });

    // With nothing to take it, the click still goes nowhere.
    setInternalLinkRouter(undefined);
    expect(clickAnchor(url)).toBe(true);
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
    expect(router).toHaveBeenCalledTimes(1);
  });

  it("routes a shared page's app link inside the app and never opens a browser", async () => {
    installExternalLinkHandler();
    const url = "bridge://a/art_0123456789abcdefABCDEFgh";
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);
    expect(clickAnchor(url)).toBe(true);
    expect(router).toHaveBeenCalledWith(url, { anchor: expect.any(HTMLAnchorElement), command: false });
    setInternalLinkRouter(undefined);
    expect(clickAnchor(url)).toBe(true);
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
  });

  it("tells the router when a note link was clicked with Command", () => {
    installExternalLinkHandler();
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);
    const anchor = document.createElement("a");
    anchor.href = "bridge://p/page-1";
    document.body.appendChild(anchor);
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
    expect(router).toHaveBeenCalledWith("bridge://p/page-1", { anchor, command: true });
  });

  it("keeps a URL it takes inside the app", async () => {
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);

    await openExternalUrl("https://github.com/bridge/harness/pull/12");

    expect(router).toHaveBeenCalledWith("https://github.com/bridge/harness/pull/12");
    expect(open).not.toHaveBeenCalled();
  });

  it("falls through to the browser when the router declines", async () => {
    setInternalLinkRouter(vi.fn().mockReturnValue(false));

    await openExternalUrl("https://example.com/docs");

    expect(open).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("waits for a router that answers asynchronously", async () => {
    setInternalLinkRouter(() => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 0)));

    await openExternalUrl("https://github.com/bridge/harness/pull/12");

    expect(open).not.toHaveBeenCalled();
  });

  it("never strands a link on a router that throws or rejects", async () => {
    setInternalLinkRouter(() => { throw new Error("no repository"); });
    await openExternalUrl("https://example.com/one");
    expect(open).toHaveBeenCalledWith("https://example.com/one");

    setInternalLinkRouter(() => Promise.reject(new Error("gh is gone")));
    await openExternalUrl("https://example.com/two");
    expect(open).toHaveBeenCalledWith("https://example.com/two");
  });

  it("never offers the router a URL it would not have opened anyway", async () => {
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);

    await openExternalUrl("javascript:alert(1)");

    expect(router).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("goes back to the browser once the router is cleared", async () => {
    setInternalLinkRouter(vi.fn().mockReturnValue(true));
    setInternalLinkRouter(undefined);

    await openExternalUrl("https://example.com/docs");

    expect(open).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("is bypassed by an explicit system-browser open", async () => {
    setInternalLinkRouter(vi.fn().mockReturnValue(true));

    await openInSystemBrowser("https://github.com/bridge/harness/pull/12");

    expect(open).toHaveBeenCalledWith("https://github.com/bridge/harness/pull/12");
  });

  it("offers a clicked anchor to the router before the browser", async () => {
    installExternalLinkHandler();
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);

    const prevented = clickAnchor("https://github.com/bridge/harness/pull/12");
    await Promise.resolve();

    expect(prevented).toBe(true);
    expect(router).toHaveBeenCalledWith("https://github.com/bridge/harness/pull/12");
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves an anchor marked as a deliberate escape to the browser", async () => {
    installExternalLinkHandler();
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);

    // A check's log URL is often shaped like a page the pane can render; the
    // affordance says it means to leave, so it leaves.
    const prevented = clickAnchor("https://github.com/bridge/harness/pull/12/checks", { "data-system-browser": "" });
    await Promise.resolve();

    expect(prevented).toBe(true);
    expect(router).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("https://github.com/bridge/harness/pull/12/checks");
  });

  it("still declines the clicks it always declined", async () => {
    installExternalLinkHandler();
    const router = vi.fn().mockReturnValue(true);
    setInternalLinkRouter(router);

    const anchor = document.createElement("a");
    anchor.href = "https://github.com/bridge/harness/pull/12";
    document.body.appendChild(anchor);
    // Registered after the interceptor, so it runs after it: the click still
    // reaches the guard, jsdom just does not try to navigate afterwards.
    const swallow = (event: Event) => event.preventDefault();
    document.addEventListener("click", swallow);
    // A middle click, which the reader means as "open somewhere else".
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 1 }));
    // A click something nearer the target already handled.
    anchor.addEventListener("click", event => event.preventDefault());
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    // And an in-page anchor, which was never the browser's to open.
    clickAnchor("#section");
    await Promise.resolve();
    document.removeEventListener("click", swallow);

    expect(router).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("in a browser tab", () => {
  beforeEach(() => { delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; });

  it("opens a new tab without an opener instead of calling the shell plugin", async () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    await openInSystemBrowser("https://github.com/acme/repo");
    expect(windowOpen).toHaveBeenCalledWith("https://github.com/acme/repo", "_blank", "noopener,noreferrer");
    expect(open).not.toHaveBeenCalled();
  });

  it("still lets the router take a link first", async () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    setInternalLinkRouter(() => true);
    await openExternalUrl("https://github.com/acme/repo/pull/1");
    expect(windowOpen).not.toHaveBeenCalled();
    setInternalLinkRouter(() => false);
    await openExternalUrl("https://example.com");
    expect(windowOpen).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
  });

  describe("with a router that waits on the backend", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function reservedTab() {
      return { opener: {} as unknown, close: vi.fn(), location: { replace: vi.fn() } };
    }
    function slowRouter(answer: boolean, ms = 1_500) {
      setInternalLinkRouter(() => new Promise(resolve => setTimeout(() => resolve(answer), ms)));
    }

    it("reserves a tab before the click stops counting and sends it on when the router declines", async () => {
      const tab = reservedTab();
      const windowOpen = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
      slowRouter(false);
      const opening = openExternalUrl("https://github.com/someone/else/pull/1");
      await vi.advanceTimersByTimeAsync(ROUTER_GRACE_MS - 1);
      expect(windowOpen).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(windowOpen).toHaveBeenCalledWith("", "_blank");
      expect(tab.opener).toBeNull();
      await vi.advanceTimersByTimeAsync(1_500);
      await opening;
      expect(tab.location.replace).toHaveBeenCalledWith("https://github.com/someone/else/pull/1");
      expect(windowOpen).toHaveBeenCalledTimes(1);
    });

    it("closes the reserved tab when the router takes the link", async () => {
      const tab = reservedTab();
      vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
      slowRouter(true);
      const opening = openExternalUrl("https://github.com/acme/repo/pull/2");
      await vi.advanceTimersByTimeAsync(2_000);
      await opening;
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.location.replace).not.toHaveBeenCalled();
    });

    it("never reserves a tab for a router that answers in time", async () => {
      const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
      slowRouter(false, ROUTER_GRACE_MS / 2);
      const opening = openExternalUrl("https://example.com");
      await vi.advanceTimersByTimeAsync(ROUTER_GRACE_MS * 4);
      await opening;
      expect(windowOpen).toHaveBeenCalledTimes(1);
      expect(windowOpen).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
    });

    it("still tries a plain new tab when the reservation was blocked", async () => {
      const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
      slowRouter(false);
      const opening = openExternalUrl("https://example.com/slow");
      await vi.advanceTimersByTimeAsync(2_000);
      await opening;
      expect(windowOpen.mock.calls).toEqual([["", "_blank"], ["https://example.com/slow", "_blank", "noopener,noreferrer"]]);
    });
  });

  it("refuses schemes outside the allowlist", async () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    await openInSystemBrowser("javascript:alert(1)");
    expect(windowOpen).not.toHaveBeenCalled();
  });
});

describe("links in chat text", () => {
  function chatAnchor(href: string, attributes: Record<string, string> = {}, text = "md"): HTMLAnchorElement {
    document.body.innerHTML = `<div data-conversation-content><div class="${text}"><a>link</a></div></div>`;
    const anchor = document.querySelector("a")!;
    anchor.setAttribute("href", href);
    for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
    return anchor;
  }
  const click = (anchor: Element, init: MouseEventInit = {}) => anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));

  beforeEach(() => installExternalLinkHandler());

  it("asks where to open instead of opening", () => {
    const chooser = vi.fn(async () => {});
    setLinkChooser(chooser);
    const anchor = chatAnchor("https://example.com/docs");
    click(anchor, { clientX: 12, clientY: 34 });
    expect(chooser).toHaveBeenCalledWith({ url: "https://example.com/docs", beside: anchor, point: { x: 12, y: 34 }, direct: false });
    expect(open).not.toHaveBeenCalled();
  });

  it("marks a Command-click as direct", () => {
    const chooser = vi.fn(async () => {});
    setLinkChooser(chooser);
    click(chatAnchor("https://example.com/docs"), { metaKey: true });
    expect(chooser).toHaveBeenCalledWith(expect.objectContaining({ direct: true }));
  });

  it("leaves mail, deliberate escapes, and links outside the words alone", async () => {
    const chooser = vi.fn(async () => {});
    setLinkChooser(chooser);
    click(chatAnchor("mailto:a@example.com"));
    click(chatAnchor("https://example.com/run", { "data-system-browser": "" }));
    click(chatAnchor("https://example.com/card", {}, "card"));
    clickAnchor("https://example.com/elsewhere");
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(4));
    expect(chooser).not.toHaveBeenCalled();
  });

  it("opens the link when no menu is mounted", async () => {
    await chooseLink({ url: "https://example.com/docs", beside: document.body, direct: false });
    expect(open).toHaveBeenCalledWith("https://example.com/docs");
  });
});

describe("isLocalUrl", () => {
  it.each(["http://localhost:1420/", "http://127.0.0.1:1420/?preview=design-system", "http://app.localhost/", "http://[::1]:3000", "http://0.0.0.0:8000"])("knows %s is this computer", url => {
    expect(isLocalUrl(url)).toBe(true);
  });
  it.each(["https://example.com", "https://localhost.example.com", "http://127.0.0.1.example.com", "https://example.com/?next=http://localhost", "not a url"])("does not mistake %s for it", url => {
    expect(isLocalUrl(url)).toBe(false);
  });
});

describe("isWebUrl", () => {
  it("needs a host and a real port", () => {
    expect(isWebUrl("http://localhost:1420/")).toBe(true);
    expect(isWebUrl("http://localhost:port/")).toBe(false);
    expect(isWebUrl("https://")).toBe(false);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
  });
});
