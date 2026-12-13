// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Boot } from "./boot";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HASH = "a".repeat(64);
const IMAGE = "b".repeat(64);
const ART = "art_ABCDEFGHIJKLMNOPQRSTUVWX";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(boot: Boot | null) {
  await act(async () => {
    root.render(<App boot={boot} />);
  });
  // Let fetches resolve and the page draw.
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

function bundle(markdown: string, extra: Record<string, unknown> = {}) {
  return {
    schema: 1,
    title: "Launch plan",
    markdown,
    features: [],
    databases: [],
    apps: [],
    images: [{ shortHash: "0123456789abcdef", sha256: IMAGE, mime: "image/png", width: 10, height: 10 }],
    ...extra,
  };
}

describe("viewer states", () => {
  it("asks a signed-out reader to sign in, and names nothing", async () => {
    await render({ mode: "signed_out", signIn: `/auth/start?next=%2Fa%2F${ART}` });
    expect(host.textContent).toContain("Sign in to view this page");
    expect(host.querySelector("a")?.getAttribute("href")).toBe(`/auth/start?next=%2Fa%2F${ART}`);
  });

  it("asks an invited reader to open the page, and accepts only by posting back", async () => {
    await render({ mode: "invite" });
    expect(host.textContent).toContain("You're invited to a Bridge page");
    const form = host.querySelector("form");
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.getAttribute("action")).toBe(window.location.pathname);
    expect(form?.querySelector("button[type=submit]")?.textContent).toBe("Open the page");
  });

  it("offers Request access only when the server says the reader may ask", async () => {
    await render({ mode: "no_access", canRequest: false, artifactId: null });
    expect(host.textContent).toContain("You don't have access to this page");
    expect(host.querySelector("button")).toBeNull();

    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 202 }));
    await render({ mode: "no_access", canRequest: true, artifactId: ART });
    const button = host.querySelector("button");
    expect(button?.textContent).toBe("Request access");
    await act(async () => button?.click());
    for (let i = 0; i < 3; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(fetch).toHaveBeenCalledWith(`/api/a/${ART}/access-requests`, expect.objectContaining({ method: "POST", body: JSON.stringify({ role: "viewer" }) }));
    expect(host.textContent).toContain("Request sent");
  });

  it.each([
    ["policy_off", "Shared pages are off"],
    ["taken_down", "This page was taken down"],
    ["unpublished", "This page is not published"],
  ] as const)("explains %s", async (mode, text) => {
    await render({ mode, canRequest: false, artifactId: null });
    expect(host.textContent).toContain(text);
  });

  it("shows not found without boot data", async () => {
    await render(null);
    expect(host.textContent).toContain("Page not found");
  });
});

describe("reading a page", () => {
  it("draws a public page from its bundle, with images from the link's own route", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("Hello **world**\n\n![Chart](assets/0123456789abcdef.png)\n\n```html\n<b>x</b>\n```")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    expect(fetch).toHaveBeenCalledWith(`/p/pub_token/bundle/${HASH}.json`, expect.anything());
    expect(host.querySelector("h1")?.textContent).toBe("Launch plan");
    expect(host.querySelector("strong")?.textContent).toBe("world");
    expect(host.querySelector("img")?.getAttribute("src")).toBe(`/p/pub_token/assets/${IMAGE}`);
    expect(host.textContent).toContain("This HTML block shows in Bridge only.");
    expect(host.querySelector("b")).toBeNull();
    expect(document.title).toBe("Launch plan");
  });

  it("moves to a newer version once when an image misses after a republish", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const v2 = "c".repeat(64);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/p/pub_token/bundle/${HASH}.json`) return Response.json(bundle("First\n\n![Chart](assets/0123456789abcdef.png)"));
      if (url === "/p/pub_token/pointer") return Response.json({ current_version: v2 });
      if (url === `/p/pub_token/bundle/${v2}.json`) return Response.json(bundle("Second", { images: [] }));
      return new Response(null, { status: 404 });
    });
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    expect(host.textContent).toContain("First");
    await act(async () => {
      host.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(fetch).toHaveBeenCalledWith("/p/pub_token/pointer", expect.objectContaining({ cache: "no-store" }));
    expect(fetch).toHaveBeenCalledWith(`/p/pub_token/bundle/${v2}.json`, expect.anything());
    expect(host.textContent).toContain("Second");
  });

  it("asks the pointer only once when the version has not moved", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/p/pub_token/pointer") return Response.json({ current_version: HASH });
      return Response.json(bundle("First\n\n![Chart](assets/0123456789abcdef.png)"));
    });
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    for (const _ of [1, 2]) {
      await act(async () => {
        host.querySelector("img")?.dispatchEvent(new Event("error"));
      });
      for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    }
    const urls = fetch.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => url === "/p/pub_token/pointer")).toHaveLength(1);
    expect(urls.filter((url) => url.includes("/bundle/"))).toHaveLength(1);
  });

  it("keeps a reader on an older version there when an image misses", async () => {
    window.history.replaceState(null, "", `/a/${ART}/v/${HASH}`);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("Old\n\n![Chart](assets/0123456789abcdef.png)")));
    await render({ mode: "private", artifactId: ART, role: "viewer", title: "T", currentVersion: "c".repeat(64), version: HASH, history: true });
    await act(async () => {
      host.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([`/a/${ART}/bundle/${HASH}.json`]);
  });

  it("renders a hostile title and Markdown as text", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const hostile = `</script><img src=x onerror="window.pwned=1">`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle(`${hostile}\n\n<details><summary>${hostile}</summary>\nx\n</details>`, { title: hostile })));
    await render({ mode: "public", title: hostile, currentVersion: HASH });
    expect(host.querySelector('img[src="x"]')).toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe(hostile);
    expect((window as { pwned?: number }).pwned).toBeUndefined();
  });

  it("draws an embedded database and a link to another shared page", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    const database = {
      blockId: "db-1",
      title: "Tasks",
      columns: [{ id: "c1", name: "Status", type: "select" }],
      rows: [{ id: "r1", title: "Write docs", cells: { c1: "Done" } }],
      truncated: true,
      totalRows: 1200,
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(bundle('<database block="db-1">Tasks</database>\n<page url="bridge://a/art_ZZZZZZZZZZZZZZZZZZZZZZZZ">Next</page>', { databases: [database], features: ["database"] })),
    );
    await render({ mode: "private", artifactId: ART, role: "viewer", title: "Launch plan", currentVersion: HASH, version: HASH, history: false });
    expect(host.querySelector("table")?.textContent).toContain("Write docs");
    expect(host.querySelector("table")?.textContent).toContain("Done");
    expect(host.textContent).toContain("Showing 1 of 1200 rows.");
    expect(host.querySelector('a[href="/a/art_ZZZZZZZZZZZZZZZZZZZZZZZZ"]')?.textContent).toBe("Next");
  });

  it("says when the reader is on an older version", async () => {
    window.history.replaceState(null, "", `/a/${ART}/v/${"c".repeat(64)}`);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("old text")));
    await render({ mode: "private", artifactId: ART, role: "editor", title: "Launch plan", currentVersion: HASH, version: "c".repeat(64), history: true });
    expect(fetch).toHaveBeenCalledWith(`/a/${ART}/bundle/${"c".repeat(64)}.json`, expect.anything());
    expect(host.textContent).toContain("You're reading an earlier version.");
    expect(host.querySelector(`a[href="/a/${ART}"]`)).not.toBeNull();
  });

  it("shows the page's shape with its title while the bundle is on the way, then the page", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    let answer: (response: Response) => void = () => {};
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    const waiting = host.querySelector('[role="status"][aria-busy="true"]');
    expect(waiting?.getAttribute("aria-label")).toBe("Opening the page");
    expect(waiting?.querySelector("h1")?.textContent).toBe("Launch plan");
    expect(waiting?.querySelectorAll(".skeleton-shimmer").length).toBeGreaterThanOrEqual(5);
    expect(host.textContent).not.toMatch(/Loading/);

    await act(async () => answer(Response.json(bundle("Ready to ship."))));
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(host.querySelector('[aria-busy="true"]')).toBeNull();
    expect(host.querySelectorAll("h1")).toHaveLength(1);
    expect(host.querySelector("h1")?.textContent).toBe("Launch plan");
    expect(host.textContent).toContain("Ready to ship.");
  });

  it("holds an image's place with a shimmer until its bytes arrive", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("![Chart](assets/0123456789abcdef.png)")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    const image = host.querySelector("img")!;
    expect(image.classList.contains("skeleton-shimmer")).toBe(true);
    expect(image.getAttribute("aria-busy")).toBe("true");
    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(image.classList.contains("skeleton-shimmer")).toBe(false);
    expect(image.hasAttribute("aria-busy")).toBe(false);
  });

  it("draws the page's shape in the shell before the script runs, with no loading copy", () => {
    const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url).href), "utf8");
    const shell = /<div id="root">([\s\S]*)<\/div>\s*<\/body>/.exec(html)?.[1] ?? "";
    expect(shell).toContain('role="status"');
    expect(shell).toContain('aria-label="Opening the page"');
    expect(shell.match(/skeleton-shimmer/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(shell).not.toMatch(/Loading/);
  });

  it("offers a retry when the bundle does not load", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 404 }));
    await render({ mode: "public", title: "x", currentVersion: HASH });
    expect(host.textContent).toContain("This page didn't load");
  });
});
