// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isThemeLink } from "@/themes/link";
import { App, REVALIDATE_MS } from "./App";
import type { Boot } from "./boot";
import { NOT_CHECKED } from "./Page";
import shellHtml from "../index.html?raw";
import entrySource from "./main.tsx?raw";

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

  it("runs an HTML block in the sandbox host's frame when the site has one", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("Before\n\n```html id=calc\n<b>x</b>\n```\n\nAfter", { sharedSnapshot: { calc: { count: "2" } } })));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, sandboxOrigin: "https://sandbox.example" });
    const frame = host.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("https://sandbox.example/frame/v1/html");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.closest("[data-comment-skip]")).not.toBeNull();
    expect(host.querySelector("[data-interactive-block=calc]")).not.toBeNull();
    expect(host.textContent).not.toContain("This HTML block shows in Bridge only.");
    expect(host.querySelector("b")).toBeNull();
  });

  it.each([
    ["an HTML block", "Before\n\n```html\n<b>x</b>\n```", true],
    ["an HTML block inside a toggle", "<details><summary>More</summary>\n\n```html\n<b>x</b>\n```\n\n</details>", true],
    ["an app block", 'Before\n\n```app\n{"app":"issues"}\n```', true],
    ["no block", "Before\n\n```ts\nlet x = 1;\n```", false],
  ])("says who made a public page with %s", async (_, markdown, said) => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(bundle(markdown)));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, sandboxOrigin: "https://sandbox.example" });
    expect(host.querySelector("article")).not.toBeNull();
    const note = [...host.querySelectorAll("[role=note]")].find((found) => found.textContent === NOT_CHECKED);
    expect(note !== undefined).toBe(said);
    // An export copies the article, so the warning stays out of it.
    if (note) expect(note.closest("article")).toBeNull();
  });

  it("gives no such warning on a private page, in an embed, or on a site that runs no blocks", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(bundle("Before\n\n```html\n<b>x</b>\n```")));
    window.history.replaceState(null, "", `/a/${ART}`);
    await render({ mode: "private", title: "Launch plan", artifactId: ART, role: "owner", version: HASH, currentVersion: HASH, viewerSharedWrites: false, sandboxOrigin: "https://sandbox.example" } as Boot);
    expect(host.querySelector("iframe")).not.toBeNull();
    expect(host.textContent).not.toContain(NOT_CHECKED);
    for (const boot of [{ embed: true }, {}]) {
      act(() => root.unmount());
      root = createRoot(host);
      window.history.replaceState(null, "", boot.embed ? "/p/pub_token/embed" : "/p/pub_token");
      await render({ mode: "public", title: "Launch plan", currentVersion: HASH, ...boot });
      expect(host.textContent).toContain("Before");
      expect(host.textContent).not.toContain(NOT_CHECKED);
    }
  });

  it("fills the reading area with a page that is one HTML block, and not with a block among words", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(bundle("\n```html id=calc\n<b>x</b>\n```\n")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, sandboxOrigin: "https://sandbox.example" });
    expect(host.querySelector("[data-page-mode] [data-interactive-block=calc][data-fill] iframe")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    fetch.mockImplementation(async () => Response.json(bundle("Before\n\n```html id=calc\n<b>x</b>\n```\n")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, sandboxOrigin: "https://sandbox.example" });
    expect(host.querySelector("[data-interactive-block=calc] iframe")).not.toBeNull();
    expect(host.querySelector("[data-page-mode], [data-fill]")).toBeNull();
  });

  it.each([
    ["alone", "```html id=calc\n<input>\n```\n"],
    ["in a toggle", "<details><summary>More</summary>\n\n```html id=calc\n<input>\n```\n\n</details>\n"],
  ])("keeps the running block %s when a republish adds, moves or removes words around it", async (_, block) => {
    window.history.replaceState(null, "", "/p/pub_token");
    const texts = [block, `${block}\nBelow\n`, `Above\n\n${block}\nBelow\n`, `Above\n\n${block}`, `${block}\nBelow\n`, `Above\n\n${block}`, block];
    let at = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => (String(input).endsWith("/pointer") ? Response.json({ current_version: String(at).repeat(64) }) : Response.json(bundle(texts[at]!))));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, sandboxOrigin: "https://sandbox.example" });
    const frame = host.querySelector("iframe");
    expect(frame).not.toBeNull();
    // Moving an iframe reloads it as surely as making a new one.
    const moved = vi.fn();
    const watch = new MutationObserver((records) => {
      if (records.some((record) => [...record.removedNodes, ...record.addedNodes].some((node) => node.contains(frame)))) moved();
    });
    watch.observe(host, { childList: true, subtree: true });
    for (at = 1; at < texts.length; at += 1) {
      await act(async () => window.dispatchEvent(new Event("pageshow")));
      for (let i = 0; i < 6; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      for (const words of ["Above", "Below"]) expect(host.textContent?.includes(words), `${at} ${words}`).toBe(texts[at]!.includes(words));
      expect(host.querySelector("iframe"), String(at)).toBe(frame);
      expect(moved, String(at)).not.toHaveBeenCalled();
    }
    watch.disconnect();
  });

  it("shows a theme with the picture of its page, and its CSS as text", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const css = ".chat-markdown { color: red }";
    const theme = { version: 1, name: "Film", appearance: "dark", colors: { canvas: "#101418" }, css, picture: { id: "assets/0123456789abcdef.png", dim: 0, blur: 0, solid: 86, x: 50, y: 50 } };
    const sha256 = `0123456789abcdef${"0".repeat(48)}`;
    const page = { ...bundle(`\`\`\`bridge-theme\n${JSON.stringify(theme)}\n\`\`\``), images: [{ sha256, shortHash: "0123456789abcdef", mime: "image/png" }] };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(page));
    await render({ mode: "public", title: "Film", currentVersion: HASH, sandboxOrigin: null });
    for (let tries = 0; tries < 50 && !host.querySelector("[data-theme-half]"); tries += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(host.querySelector("[data-theme-half] img")?.getAttribute("src")).toBe(`/p/pub_token/assets/${sha256}`);
    expect(host.querySelector("[data-theme-css-text] pre")?.textContent).toBe(css);
    expect(host.querySelector("style")).toBeNull();
  });

  it("shows a color theme from its checked colors only, with its credit", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const theme = { version: 1, name: "Night sky", appearance: "dark", colors: { canvas: "#101418", text: "#f0f0f0" }, source: { publisher: "Ana", license: "MIT", url: "https://a.b/night" } };
    const fence = (value: unknown) => `\`\`\`bridge-theme\n${JSON.stringify(value)}\n\`\`\``;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle(`${fence(theme)}\n\n${fence({ ...theme, colors: { canvas: "url(https://evil.example)" } })}`)));
    await render({ mode: "public", title: "Night sky", currentVersion: HASH, sandboxOrigin: null });
    for (let tries = 0; tries < 50 && !host.querySelector("[data-theme-half]"); tries += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const halves = [...host.querySelectorAll<HTMLElement>("[data-theme-half]")];
    expect(halves.map((half) => [half.dataset.themeHalf, half.style.getPropertyValue("--background")])).toEqual([["dark", "#101418"]]);
    expect(host.querySelector("[data-theme-credit]")?.textContent).toContain("By Ana, MIT license");
    expect(host.querySelector("[data-theme-credit] a")?.getAttribute("rel")).toContain("noopener");
    expect(host.querySelector("pre")?.textContent).toContain("evil.example");
    expect([...host.querySelectorAll("[style]")].filter((node) => node.getAttribute("style")!.includes("evil"))).toEqual([]);
  });

  it("has one button per theme, which opens Bridge with that theme", async () => {
    const token = `pub_${"Ab9_".repeat(10)}xyz`;
    const fence = (name: string) => `\`\`\`bridge-theme\n${JSON.stringify({ version: 1, name, appearance: "dark", colors: { canvas: "#101418" } })}\n\`\`\``;
    const page = bundle(`${fence("Night")}\n\n<details>\n<summary>More</summary>\n\n${fence("Dusk")}\n\n</details>`);
    const links = () => [...host.querySelectorAll("a")].filter((link) => link.textContent === "Add to Bridge").map((link) => link.getAttribute("href"));
    const drawn = async (boot: Boot) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => (String(input).includes("/bundle/") ? Response.json(page) : new Response(null, { status: 503 })));
      await render(boot);
      for (let tries = 0; tries < 50 && host.querySelectorAll("[data-theme-half]").length < 2; tries += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    };
    window.history.replaceState(null, "", `/p/${token}`);
    await drawn({ mode: "public", title: "Night", currentVersion: HASH, sandboxOrigin: null });
    expect(links()).toEqual([`bridge://theme/p/${token}`, `bridge://theme/p/${token}/2`]);
    expect(links().every((link) => isThemeLink(link!))).toBe(true);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Download theme file");

    // An earlier version is only looked at: Bridge would add the latest one.
    const old: Boot = { mode: "private", artifactId: ART, role: "viewer", title: "Night", currentVersion: IMAGE, version: HASH, history: true };
    act(() => root.unmount());
    root = createRoot(host);
    await drawn(old);
    expect(links()).toEqual([]);
    act(() => root.unmount());
    root = createRoot(host);
    await drawn({ ...old, currentVersion: HASH });
    expect(links()).toEqual([`bridge://theme/a/${ART}`, `bridge://theme/a/${ART}/2`]);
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

  it("reads in the same type as a note in Bridge, before and after the page lands", async () => {
    expect(entrySource).toContain('import "@/fonts";');
    window.history.replaceState(null, "", "/p/pub_token");
    let answer: (response: Response) => void = () => {};
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    // The note style spaces the page. A gap or a flex column of the page's own would add to it.
    const reads = () => [/^note-md(?! flex)/.test(host.querySelector("article")!.className) && !host.querySelector("article")!.className.includes("gap-"), host.querySelector("article h1")?.classList.contains("font-reading")];
    expect(reads()).toEqual([true, true]);
    await act(async () => answer(Response.json(bundle("Ready to ship."))));
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(host.textContent).toContain("Ready to ship.");
    expect(reads()).toEqual([true, true]);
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
    const shell = /<div id="root">([\s\S]*)<\/div>\s*<\/body>/.exec(shellHtml)?.[1] ?? "";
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

describe("export and embed", () => {
  it("offers Markdown, HTML and PDF to a reader", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("Hello")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    const trigger = [...host.querySelectorAll("button")].find((button) => button.textContent === "Export");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    await act(async () => trigger?.click());
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toEqual(["Markdown", "HTML", "PDF"]);
    expect(host.textContent).toContain("Shared from Bridge");
  });

  it("opens child-page links in a new tab from an embed, inside toggles too", async () => {
    window.history.replaceState(null, "", "/p/pub_token/embed");
    const child = "art_CHILDCHILDCHILDCHILDCHIL";
    const nested = "art_NESTEDNESTEDNESTEDNESTED";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(bundle(`<page url="bridge://a/${child}">Child</page>\n\n<details><summary>More</summary>\n\n<page url="bridge://a/${nested}">Nested</page>\n\n</details>`)),
    );
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, embed: true });
    const links = [...host.querySelectorAll("article a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([`/a/${child}`, `/a/${nested}`]);
    expect(links[1]?.closest("details")).not.toBeNull();
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });

  it("keeps child-page links in the same tab outside an embed", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle('<page url="bridge://a/art_CHILDCHILDCHILDCHILDCHIL">Child</page>')));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    expect(host.querySelector("article a")?.hasAttribute("target")).toBe(false);
  });

  it("drops Export and the footer in an embed, for a link to the full page", async () => {
    window.history.replaceState(null, "", "/p/pub_token/embed");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(bundle("Hello")));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, embed: true });
    expect(fetch).toHaveBeenCalledWith(`/p/pub_token/bundle/${HASH}.json`, expect.anything());
    expect(host.textContent).toContain("Hello");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Export")).toBe(false);
    expect(host.textContent).not.toContain("Shared from Bridge");
    const open = [...host.querySelectorAll("a")].find((link) => link.textContent === "Open in Bridge");
    expect(open?.getAttribute("href")).toBe("/p/pub_token");
    expect(open?.getAttribute("target")).toBe("_blank");
    expect(open?.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("a revoked link", () => {
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  };
  function embedWithPointer(status: () => number) {
    window.history.replaceState(null, "", "/p/pub_token/embed");
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/p/pub_token/pointer") return status() === 200 ? Response.json({ current_version: HASH }) : new Response(null, { status: status() });
      return Response.json(bundle("A text-only page"));
    });
  }

  it("clears a mounted embed once the pointer stops answering, within the cache window", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let status = 200;
      const fetch = embedWithPointer(() => status);
      await render({ mode: "public", title: "Launch plan", currentVersion: HASH, embed: true });
      await act(async () => vi.advanceTimersByTime(REVALIDATE_MS));
      await settle();
      expect(host.textContent).toContain("A text-only page");
      status = 404;
      await act(async () => vi.advanceTimersByTime(REVALIDATE_MS));
      await settle();
      expect(REVALIDATE_MS).toBeLessThan(30_000);
      expect(host.querySelector("article")).toBeNull();
      expect(host.textContent).toContain("You don't have access to this page");
      const pointers = fetch.mock.calls.filter(([input]) => String(input) === "/p/pub_token/pointer");
      expect(pointers).toHaveLength(2);
      expect(pointers[0]?.[1]).toEqual(expect.objectContaining({ cache: "no-store" }));
      await act(async () => vi.advanceTimersByTime(REVALIDATE_MS * 3));
      expect(fetch.mock.calls.filter(([input]) => String(input) === "/p/pub_token/pointer")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks again when the tab comes back, and keeps the page through a server error", async () => {
    let status = 503;
    embedWithPointer(() => status);
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH, embed: true });
    await act(async () => window.dispatchEvent(new Event("pageshow")));
    await settle();
    expect(host.textContent).toContain("A text-only page");
    status = 404;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(host.querySelector("article")).toBeNull();
    expect(host.textContent).toContain("You don't have access to this page");
  });
});

describe("checking the pointer", () => {
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  };
  const resume = async () => {
    await act(async () => window.dispatchEvent(new Event("pageshow")));
    await settle();
  };
  const B = "b".repeat(64);
  const C = "c".repeat(64);

  it("clears an older version once its reader loses history, and keeps it while history is on", async () => {
    window.history.replaceState(null, "", `/a/${ART}/v/${HASH}`);
    let history = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === `/a/${ART}/pointer`) return Response.json({ current_version: C, allow_history: history });
      return Response.json(bundle("The old text"));
    });
    await render({ mode: "private", artifactId: ART, role: "viewer", title: "T", currentVersion: C, version: HASH, history: true });
    await resume();
    expect(host.textContent).toContain("The old text");
    history = false;
    await resume();
    expect(host.querySelector("article")).toBeNull();
    expect([...host.querySelectorAll("button")].some((node) => node.textContent === "Export")).toBe(false);
    expect(host.textContent).toContain("You don't have access to this page");
  });

  it("keeps the page while a republish's bundle fails, and shows it on the next check", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    let failures = 1;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/p/pub_token/pointer") return Response.json({ current_version: B });
      if (url === `/p/pub_token/bundle/${B}.json`) return failures-- > 0 ? new Response(null, { status: 503 }) : Response.json(bundle("Version B"));
      return Response.json(bundle("Version A"));
    });
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    await resume();
    expect(host.textContent).toContain("Version A");
    expect(host.textContent).not.toContain("didn't load");
    await resume();
    expect(host.textContent).toContain("Version B");
    expect(fetch.mock.calls.filter(([input]) => String(input) === `/p/pub_token/bundle/${B}.json`)).toHaveLength(2);
  });

  it("moves a private viewer and a commenter on the latest version to a republish, even without history", async () => {
    for (const role of ["viewer", "commenter"]) {
      window.history.replaceState(null, "", `/a/${ART}`);
      let failures = 1;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === `/a/${ART}/pointer`) return Response.json({ current_version: B, allow_history: false });
        if (url === `/a/${ART}/bundle/${B}.json`) return failures-- > 0 ? new Response(null, { status: 503 }) : Response.json(bundle("Version B"));
        if (url.startsWith(`/api/a/${ART}/comments`)) return Response.json({ role, can_comment: role !== "viewer", can_resolve_any: false, can_send_to_agent: false, threads: [] });
        return Response.json(bundle("Version A"));
      });
      await render({ mode: "private", artifactId: ART, role, title: "T", currentVersion: HASH, version: HASH, history: false });
      expect(host.textContent).toContain("Version A");
      await resume();
      // A is no longer this reader's to read; B failed once, so the page waits for the next check.
      expect(host.textContent).not.toContain("Version A");
      expect(host.textContent).not.toContain("You don't have access to this page");
      await resume();
      expect(host.textContent).toContain("Version B");
      expect(host.textContent).not.toContain("You don't have access to this page");
      act(() => root.unmount());
      root = createRoot(host);
      vi.restoreAllMocks();
    }
  });

  for (const late of ["resolves", "fails"] as const) {
    it(`keeps a newer version when the first load ${late} late`, async () => {
      window.history.replaceState(null, "", "/p/pub_token");
      let release: (value: Response) => void = () => {};
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/p/pub_token/pointer") return Response.json({ current_version: B });
        if (url === `/p/pub_token/bundle/${B}.json`) return Response.json(bundle("Version B"));
        return new Promise<Response>((resolve) => (release = resolve));
      });
      await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
      await resume();
      expect(host.textContent).toContain("Version B");
      await act(async () => release(late === "resolves" ? Response.json(bundle("Version A")) : new Response(null, { status: 503 })));
      await settle();
      expect(host.textContent).toContain("Version B");
      expect(host.textContent).not.toContain("didn't load");
      await resume();
      expect(host.textContent).toContain("Version B");
      expect(fetch.mock.calls.filter(([input]) => String(input) === `/p/pub_token/bundle/${B}.json`)).toHaveLength(1);
    });
  }

  it("keeps the first load when it lands before a check names the same version", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/p/pub_token/pointer" ? Response.json({ current_version: HASH }) : Response.json(bundle("Version A")),
    );
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    await resume();
    expect(host.textContent).toContain("Version A");
    expect(fetch.mock.calls.filter(([input]) => String(input).includes("/bundle/"))).toHaveLength(1);
  });

  it("drops a load for a version a restore made obsolete, and starts one load however often a check wants it", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    let pointer = B;
    let release: (value: Response) => void = () => {};
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/p/pub_token/pointer") return Response.json({ current_version: pointer });
      if (url === `/p/pub_token/bundle/${B}.json`) return new Promise<Response>((resolve) => (release = resolve));
      return Response.json(bundle("Version A"));
    });
    const bRequests = () => fetch.mock.calls.filter(([input]) => String(input) === `/p/pub_token/bundle/${B}.json`).length;
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    await resume();
    await resume();
    expect(bRequests()).toBe(1);
    pointer = HASH;
    await resume();
    await act(async () => release(Response.json(bundle("Version B"))));
    await settle();
    expect(host.textContent).toContain("Version A");
    expect(host.textContent).not.toContain("Version B");
    pointer = B;
    await resume();
    expect(bRequests()).toBe(2);
    await act(async () => release(Response.json(bundle("Version B"))));
    await settle();
    expect(host.textContent).toContain("Version B");
  });

  it("ignores an older check that answers last", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    const answers: ((value: Response) => void)[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/a/${ART}/pointer`) return new Promise<Response>((resolve) => answers.push(resolve));
      if (url === `/a/${ART}/bundle/${C}.json`) return Response.json(bundle("Version C"));
      if (url === `/a/${ART}/bundle/${B}.json`) return Response.json(bundle("Version B"));
      return Response.json(bundle("Version A"));
    });
    await render({ mode: "private", artifactId: ART, role: "owner", title: "T", currentVersion: HASH, version: HASH, history: true });
    await resume();
    await resume();
    expect(answers).toHaveLength(2);
    await act(async () => answers[1]!(Response.json({ current_version: C, allow_history: true })));
    await settle();
    expect(host.textContent).toContain("Version C");
    await act(async () => answers[0]!(Response.json({ current_version: B, allow_history: true })));
    await settle();
    expect(host.textContent).toContain("Version C");
    expect(fetch.mock.calls.some(([input]) => String(input) === `/a/${ART}/bundle/${B}.json`)).toBe(false);
  });
});

describe("comments on a shared page", () => {
  const thread = (id: string, extra: Record<string, unknown> = {}) => ({
    thread_id: id,
    anchor: null,
    resolved: false,
    resolved_by_name: null,
    dispatch: null,
    comments: [{ id, thread_id: id, parent_id: null, body: `Thread ${id}`, actor: "person", author_name: "Ada", label: "Ada", mine: false, deleted: false, created_at: "2026-12-01T10:00:00Z" }],
    ...extra,
  });
  const list = (role: string, threads: unknown[]) => ({
    role,
    can_comment: role !== "viewer",
    can_resolve_any: role === "editor" || role === "owner",
    can_send_to_agent: role === "editor" || role === "owner",
    threads,
  });
  const reading = (role: string, version = HASH) => ({ mode: "private" as const, artifactId: ART, role, title: "Launch plan", currentVersion: HASH, version, history: false });

  function serve(listed: unknown) {
    const posts: { url: string; body: unknown }[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(".json")) return Response.json(bundle("We ship **on Friday** after the docs land.\n\nAnother line."));
      if (url === `/api/a/${ART}/comments` && !init?.method) return Response.json(listed);
      if (url.startsWith(`/api/a/${ART}/comments`)) {
        posts.push({ url, body: JSON.parse(String(init?.body ?? "null")) });
        return Response.json({}, { status: 201 });
      }
      return new Response(null, { status: 404 });
    });
    return { fetch, posts };
  }
  const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim().startsWith(label) || node.getAttribute("aria-label") === label);
  const settle = async () => { for (let i = 0; i < 4; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0))); };
  const press = async (label: string) => {
    const target = button(label);
    if (!target) throw new Error(`no button ${label}: ${host.textContent}`);
    await act(async () => target.click());
    await settle();
  };
  const type = async (label: string, value: string) => {
    const field = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { setter.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
  };

  it("a viewer reads threads, with a quote the page lost under Detached, and cannot write", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    serve(list("viewer", [
      thread("c1", { anchor: { exact: "on Friday", prefix: "ship ", suffix: "", start_utf16: 0, end_utf16: 9 } }),
      thread("c2", { anchor: { exact: "on Thursday", prefix: "", suffix: "", start_utf16: 0, end_utf16: 11 } }),
    ]));
    await render(reading("viewer"));
    await press("Comments");
    const rail = host.querySelector("aside[aria-label='Comments']")!;
    expect(rail.querySelector("section[aria-label='Threads']")?.textContent).toContain("on Friday");
    expect(rail.querySelector("section[aria-label='Detached']")?.textContent).toContain("on Thursday");
    expect(rail.querySelector("textarea")).toBeNull();
    expect(button("Reply")).toBeUndefined();
    expect(button("Resolve")).toBeUndefined();
  });

  it("a commenter quotes a selection, and the comment goes with its anchor and version", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    const { posts } = serve(list("commenter", []));
    await render(reading("commenter"));
    const strong = host.querySelector("article strong")!.firstChild!;
    const range = document.createRange();
    range.setStart(strong, 3);
    range.setEnd(strong, 9);
    Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 0, 0);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-comment-skip] button")!.click());
    await settle();
    expect(host.querySelector("aside blockquote")?.textContent).toBe("Friday");
    expect(host.textContent).not.toContain("Ask the agent");
    await type("Comment on this passage", "Too soon?");
    await act(async () => host.querySelector<HTMLFormElement>("aside form")!.requestSubmit());
    await settle();
    expect(posts).toEqual([{ url: `/api/a/${ART}/comments`, body: { body: "Too soon?", anchor: { exact: "Friday", prefix: "We ship on ", suffix: " after the docs land. Another li", start_utf16: 11, end_utf16: 17, version_hash: HASH } } }]);
  });

  it("gives a page that is one HTML block the window, with its title in the bar and Comments beside it", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    const { fetch } = serve(list("commenter", [thread("c1")]));
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input, init) => (String(input).includes("/bundle/") ? Response.json(bundle("```html id=calc\n<b>x</b>\n```\n")) : answer(input, init)));
    await render({ ...reading("commenter"), sandboxOrigin: "https://sandbox.example" } as Boot);
    const block = host.querySelector("[data-interactive-block=calc]")!;
    expect(block.closest("[class*='max-w-']")).toBeNull();
    expect(host.querySelector("header")?.textContent).toContain("Launch plan");
    expect(host.querySelector("article h1")?.textContent).toBe("Launch plan");
    const frame = host.querySelector("iframe");
    await press("Comments");
    // In the window wherever the page is scrolled, and the block is not remounted to make room.
    expect(host.querySelector("aside[aria-label='Comments']")?.classList.contains("fixed")).toBe(true);
    expect(host.querySelector("iframe")).toBe(frame);
  });

  it("closes Comments on Escape, but not while a comment is being written", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    serve(list("commenter", [thread("c1")]));
    await render(reading("commenter"));
    await press("Comments");
    const escape = (target: EventTarget) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await escape(host.querySelector("aside textarea")!);
    expect(host.querySelector("aside[aria-label='Comments']")).not.toBeNull();
    await escape(document.body);
    expect(host.querySelector("aside[aria-label='Comments']")).toBeNull();
  });

  it("prints the page only: the Export menu, Comments and the quote popover hide", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    serve(list("commenter", [thread("c1")]));
    await render(reading("commenter"));
    // The quote popover first: the menu's focus would clear the selection.
    const strong = host.querySelector("article strong")!.firstChild!;
    const range = document.createRange();
    range.setStart(strong, 3);
    range.setEnd(strong, 9);
    Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 0, 0);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const quote = host.querySelector("article")!.closest("[class~='relative']")!.querySelector(":scope > [data-comment-skip]");
    expect(quote?.classList.contains("print:hidden")).toBe(true);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await press("Comments");
    expect(button("Comments")?.closest(".print\\:hidden")).not.toBeNull();
    expect(host.querySelector("aside[aria-label='Comments']")?.closest(".print\\:hidden")).not.toBeNull();
    await press("Export");
    const panel = document.body.querySelector('[role="menu"]');
    expect(panel?.closest(".print\\:hidden")).not.toBeNull();
    expect(host.contains(panel)).toBe(false);
  });

  it("an editor sends a thread to the agent and resolves it; a request waiting on the owner says so", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    const { posts } = serve(list("editor", [
      thread("c1"),
      thread("c2", { dispatch: { id: "d1", comment_id: "c2", status: "queued", requested_by_name: "Ada", waiting_for_owner: true, waiting_for_you: false } }),
    ]));
    await render(reading("editor"));
    await press("Comments");
    expect(host.textContent).toContain("Waiting for the owner");
    expect([...host.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "Send to agent")).toHaveLength(1);
    await press("Send to agent");
    await press("Resolve");
    expect(posts.map((post) => post.url)).toEqual([`/api/a/${ART}/comments/c1/dispatch`, `/api/a/${ART}/comments/c1/resolve`]);
    expect(posts[1].body).toEqual({ resolved: true });
  });

  it("a failed request says why", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    serve(list("editor", [
      thread("c2", { dispatch: { id: "d1", comment_id: "c2", status: "failed", requested_by_name: "Ada", waiting_for_owner: false, waiting_for_you: false, error_code: "no_agent" } }),
    ]));
    await render(reading("editor"));
    await press("Comments");
    expect(host.textContent).toContain("Failed");
    expect(host.textContent).toContain("no signed-in agent that can answer without tools");
  });

  it("says why a change was refused", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(".json")) return Response.json(bundle("Text"));
      if (!init?.method) return Response.json(list("editor", [thread("c1")]));
      return Response.json({ error: "policy_refused" }, { status: 403 });
    });
    await render(reading("editor"));
    await press("Comments");
    await press("Send to agent");
    expect(host.querySelector("[role='alert']")?.textContent).toContain("doesn't let agents answer");
  });

  it("keeps a comment the agent could not take, and says so", async () => {
    window.history.replaceState(null, "", `/a/${ART}`);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(".json")) return Response.json(bundle("Text"));
      if (!init?.method) return Response.json(list("editor", []));
      return Response.json({ error: "dispatch_rate_limited", retry_after_seconds: 60 }, { status: 429 });
    });
    await render(reading("editor"));
    await press("Comments");
    await type("Comment on the page", "Hello");
    await act(async () => host.querySelector<HTMLFormElement>("aside form")!.requestSubmit());
    await settle();
    expect(host.querySelector("[role='alert']")?.textContent).toContain("Your comment is saved");
    expect(host.querySelector<HTMLTextAreaElement>("textarea[aria-label='Comment on the page']")?.value).toBe("");
  });

  it("asks for no comments on a public link or an earlier version", async () => {
    window.history.replaceState(null, "", "/p/pub_token");
    const { fetch } = serve(list("viewer", []));
    await render({ mode: "public", title: "Launch plan", currentVersion: HASH });
    window.history.replaceState(null, "", `/a/${ART}`);
    await render({ ...reading("editor"), currentVersion: "c".repeat(64), history: true });
    expect(fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/comments"))).toEqual([]);
    expect(button("Comments")).toBeUndefined();
  });
});
