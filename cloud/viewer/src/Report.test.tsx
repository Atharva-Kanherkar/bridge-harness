// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { readBoot } from "./boot";
import { pageOf } from "./Report";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let rendered: { sitekey: string; action: string } | null;
let latest: { "error-callback": () => void; "timeout-callback": () => void } | null = null;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  rendered = null;
  window.history.replaceState(null, "", "/p/pub_token/report");
  window.turnstile = {
    render: (_box, options) => {
      rendered = { sitekey: options.sitekey, action: options.action };
      latest = options;
      options.callback("turnstile-ok");
      return "w1";
    },
    reset: vi.fn(),
    remove: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  delete window.turnstile;
});

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function pick(label: string) {
  const radio = [...host.querySelectorAll("label")].find((node) => node.textContent === label)?.querySelector("[role=radio], button, span[data-slot=radio]") as HTMLElement | null;
  await act(async () => radio?.click());
}

function boot(json: unknown) {
  document.head.innerHTML = `<script type="application/json" id="bridge-boot">${JSON.stringify(json)}</script>`;
  return readBoot();
}

describe("report", () => {
  it("reads the report boot and refuses a malformed site key", () => {
    expect(boot({ mode: "report", title: "Plan", siteKey: "0x4AAAAAAA_b-1" })).toEqual({ mode: "report", title: "Plan", siteKey: "0x4AAAAAAA_b-1" });
    expect(boot({ mode: "report", title: "Plan", siteKey: "<script>" })).toEqual({ mode: "report", title: "Plan", siteKey: null });
    expect(pageOf("/p/pub_x/report")).toBe("/p/pub_x");
  });

  it("links to the report page from a public page's footer, and not from a private one", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const page = { schema: 1, title: "Plan", markdown: "hello", features: [], databases: [], apps: [], images: [] };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(page), { status: 200 }));
    await act(async () => root.render(<App boot={{ mode: "public", title: "Plan", currentVersion: "a".repeat(64) }} />));
    await settle();
    const report = [...host.querySelectorAll("footer a")].find((link) => link.textContent === "Report");
    expect(report?.getAttribute("href")).toBe("/p/pub_token/report");
    window.history.replaceState(null, "", "/a/art_ABCDEFGHIJKLMNOPQRSTUVWX");
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () =>
      root.render(
        <App boot={{ mode: "private", artifactId: "art_ABCDEFGHIJKLMNOPQRSTUVWX", role: "viewer", title: "Plan", currentVersion: "a".repeat(64), version: "b".repeat(64), history: false }} />,
      ),
    );
    await settle();
    expect(host.querySelector("footer")?.textContent).toBe("Shared from Bridge");
  });

  it("sends reason, note and the Turnstile token, then thanks the reader", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}', { status: 202 }));
    await act(async () => root.render(<App boot={{ mode: "report", title: "Launch plan", siteKey: "site-key" }} />));
    await settle();
    expect(rendered).toEqual({ sitekey: "site-key", action: "report" });
    expect(host.textContent).toContain("Report this page");
    expect(host.textContent).toContain("Launch plan");
    const send = [...host.querySelectorAll("button")].find((button) => button.textContent === "Send report") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await pick("Phishing or a scam");
    const note = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(note, "asks for a bank login");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await settle();
    expect(fetched).toHaveBeenCalledOnce();
    const [url, init] = fetched.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/p/pub_token/report");
    expect(JSON.parse(String(init.body))).toEqual({ reason: "phishing", detail: "asks for a bank login", turnstile: "turnstile-ok" });
    expect(host.textContent).toContain("Thanks for the report");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/p/pub_token");
  });

  it("says when the bot check failed and resets the widget", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"error":"turnstile_failed"}', { status: 403 }));
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    await settle();
    await pick("Something else");
    const send = [...host.querySelectorAll("button")].find((button) => button.textContent === "Send report") as HTMLButtonElement;
    await act(async () => send.click());
    await settle();
    expect(host.textContent).toContain("The bot check didn't pass");
    expect(window.turnstile?.reset).toHaveBeenCalledWith("w1");
  });

  it("offers a retry when the check errors or times out, and removes the widget on unmount", async () => {
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    await settle();
    await pick("Something else");
    const send = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Send report") as HTMLButtonElement;
    for (const callback of ["error-callback", "timeout-callback"] as const) {
      await act(async () => latest?.[callback]());
      expect(host.textContent).toContain("The bot check stopped.");
      expect(send().disabled).toBe(true);
      const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try the check again");
      await act(async () => retry?.click());
      expect(window.turnstile?.reset).toHaveBeenCalledWith("w1");
      expect(host.textContent).not.toContain("The bot check stopped.");
    }
    const remove = window.turnstile?.remove;
    act(() => root.unmount());
    expect(remove).toHaveBeenCalledWith("w1");
    root = createRoot(host);
  });

  it("adds the Turnstile script once while it loads", async () => {
    delete window.turnstile;
    document.head.innerHTML = "";
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    const scripts = document.head.querySelectorAll('script[src*="challenges.cloudflare.com"]');
    expect(scripts).toHaveLength(1);
    // Settle the load so the next test starts with none in flight.
    await act(async () => scripts[0]?.dispatchEvent(new Event("error")));
  });

  it("sends one report for a double click, and reads only turnstile_failed as the bot check", async () => {
    let release: (response: Response) => void = () => undefined;
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((resolve) => (release = resolve)));
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    await settle();
    await pick("Something else");
    const send = [...host.querySelectorAll("button")].find((button) => button.textContent === "Send report") as HTMLButtonElement;
    const form = host.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(fetched).toHaveBeenCalledOnce();
    expect(send.getAttribute("aria-busy")).toBe("true");
    await act(async () => release(new Response('{"error":"cross_origin"}', { status: 403 })));
    await settle();
    const alert = host.querySelector("[role=alert]");
    expect(alert?.textContent).toBe("Couldn't send the report. Try again.");
    expect(host.textContent).not.toContain("The bot check didn't pass");
  });

  it("keeps an error raised during render, ignores callbacks after unmount, and survives a throwing reset", async () => {
    const turnstile = window.turnstile;
    if (!turnstile) throw new Error("no stub");
    turnstile.render = (_box, options) => {
      latest = options;
      options["error-callback"]();
      return "w1";
    };
    turnstile.reset = vi.fn(() => {
      throw new Error("unknown widget");
    });
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    await settle();
    expect(host.textContent).toContain("The bot check stopped.");
    const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try the check again");
    await act(async () => retry?.click());
    expect(host.textContent).not.toContain("The bot check stopped.");
    const stale = latest;
    act(() => root.unmount());
    expect(() => stale?.["error-callback"]()).not.toThrow();
    root = createRoot(host);
  });

  it("removes the widget once the report is accepted, and sends nothing more", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}', { status: 202 }));
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    await settle();
    await pick("Something else");
    const form = host.querySelector("form") as HTMLFormElement;
    const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await act(async () => submit());
    await settle();
    expect(host.textContent).toContain("Thanks for the report");
    expect(window.turnstile?.remove).toHaveBeenCalledWith("w1");
    await act(async () => submit());
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("drops a script that loads without Turnstile, so a retry adds a fresh one", async () => {
    delete window.turnstile;
    document.head.innerHTML = "";
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: "site-key" }} />));
    const script = document.head.querySelector('script[src*="challenges.cloudflare.com"]');
    await act(async () => script?.dispatchEvent(new Event("load")));
    await settle();
    expect(document.head.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
    expect(host.textContent).toContain("The bot check didn't load.");
  });

  it("says reporting is unavailable without a site key", async () => {
    await act(async () => root.render(<App boot={{ mode: "report", title: "Plan", siteKey: null }} />));
    expect(host.textContent).toContain("Reporting isn't available here right now.");
  });
});
