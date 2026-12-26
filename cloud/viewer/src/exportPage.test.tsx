// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ExportTooLarge } from "@/artifactExport";
import { HTML_POLICY } from "../../../shared/interactive/frame";
import type { Bundle } from "./bundle";
import { articleHtml, blockSources } from "./exportPage";
import { Page } from "./Page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function page(): Bundle {
  return {
    schema: 1,
    title: "Plan",
    markdown: "Intro\n\n```html\n<p id=\"chart\">chart</p>\n```\n\n<details><summary>More</summary>\n\n```app\n{\"app\": \"triage-board\"}\n```\n\n</details>",
    features: [],
    databases: [],
    images: [],
    apps: [
      { blockId: "app-1", appId: "triage-board", version: 1, blockContentHash: "h", name: "Triage", intent: "", server: "s", reads: [], writes: [], viewHtml: "<div>board view</div>" },
    ],
  };
}

const asset = (sha256: string) => `/p/pub_t/assets/${sha256}`;

function article(): HTMLElement {
  const node = document.createElement("article");
  node.innerHTML = [
    '<h1 data-comment-skip="">Plan</h1>',
    '<p onclick="steal()">Intro <a href="javascript:alert(1)">x</a></p>',
    '<div data-export-block="html-1"><iframe src="https://sandbox.example/frame/v1"></iframe></div>',
    '<details><div data-export-block="app-1"><iframe src="https://sandbox.example/frame/v1"></iframe></div></details>',
    '<img src="/p/pub_t/assets/abc" alt="Chart" loading="lazy" aria-busy="true">',
    '<img src="/p/pub_t/assets/missing" alt="Gone">',
    "<script>alert(1)</script>",
    '<iframe src="https://evil.example"></iframe>',
  ].join("");
  return node;
}

describe("blockSources", () => {
  it("finds each HTML block's code and each app's view, inside toggles too", () => {
    expect(Object.fromEntries(blockSources(page()))).toEqual({ "html-1": { kind: "html", html: '<p id="chart">chart</p>' }, "app-1": { kind: "app", html: "<div>board view</div>" } });
  });
});

describe("articleHtml", () => {
  it("makes interactive blocks sandboxed frames, inlines images, and keeps no script or handler", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/abc") ? new Response(PNG, { headers: { "content-type": "image/png" } }) : new Response(null, { status: 404 }),
    ) as unknown as typeof fetch;
    const html = await articleHtml(article(), page(), asset, fetcher);
    const out = document.createElement("div");
    out.innerHTML = html;
    const frames = [...out.querySelectorAll("iframe")];
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame.hasAttribute("src")).toBe(false);
    }
    expect(frames[0]?.getAttribute("srcdoc")).toContain('<p id="chart">chart</p>');
    expect(frames[1]?.getAttribute("srcdoc")).toContain("<div>board view</div>");
    expect(out.querySelector("details iframe")).toBe(frames[1]);
    expect(out.querySelector("script")).toBeNull();
    expect(html).not.toContain("sandbox.example");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("aria-busy");
    const images = [...out.querySelectorAll("img")];
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(images[0]?.hasAttribute("loading")).toBe(false);
    expect(out.textContent).toContain("Gone");
    expect(fetcher).toHaveBeenCalledWith("/p/pub_t/assets/abc", { credentials: "same-origin" });
  });

  it("gives an HTML block its libraries and the page's images, and an app's view neither (A15)", async () => {
    const name = "assets/0123456789abcdef.png";
    const bundle = page();
    bundle.markdown = bundle.markdown.replace("chart</p>", `<img src="${name}"></p>`);
    bundle.images = [{ sha256: "full", shortHash: "0123456789abcdef" } as Bundle["images"][number]];
    bundle.apps[0]!.viewHtml = `<img src="${name}">`;
    const fetcher = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/p/pub_t/assets/full" ? new Response(PNG, { headers: { "content-type": "image/png" } }) : new Response(null, { status: 404 }),
    ) as unknown as typeof fetch;
    const out = document.createElement("div");
    out.innerHTML = await articleHtml(article(), bundle, asset, fetcher);
    const [html, app] = [...out.querySelectorAll("iframe")].map((frame) => frame.getAttribute("srcdoc") ?? "");
    expect(html).toContain('<img src="data:image/png;base64,');
    expect(html).toContain(HTML_POLICY);
    expect(app).toContain(`<img src="${name}">`);
    expect(app).not.toContain("cdnjs");
  });

  it("turns the notices of a site that runs no blocks into the blocks' own frames", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Page bundle={page()} asset={(sha) => `/p/pub_t/assets/${sha}`} blocks={null} />));
    const live = host.querySelector("article")!;
    expect(live.querySelector("iframe")).toBeNull();
    expect(live.textContent).toContain("This HTML block shows in Bridge only.");
    const html = await articleHtml(live, page(), asset, (async () => new Response(null, { status: 404 })) as unknown as typeof fetch);
    act(() => root.unmount());
    host.remove();
    const out = document.createElement("div");
    out.innerHTML = html;
    const frames = [...out.querySelectorAll("iframe")];
    expect(frames).toHaveLength(2);
    expect(frames[0]?.getAttribute("srcdoc")).toContain('<p id="chart">chart</p>');
    expect(frames[1]?.getAttribute("srcdoc")).toContain("<div>board view</div>");
    expect(out.querySelector("details iframe")).toBe(frames[1]);
    expect(out.textContent).not.toContain("shows in Bridge only");
    expect(out.textContent).not.toContain("runs in Bridge");
    expect(html).not.toContain("data-export-block");
  });

  it("fetches a repeated image once and stops at the cap before building any data URI", async () => {
    const big = new Uint8Array(2 * 1024 * 1024);
    const fetcher = vi.fn(async () => new Response(big, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    const btoa = vi.spyOn(globalThis, "btoa");
    const node = document.createElement("article");
    node.innerHTML = Array.from({ length: 40 }, () => '<img src="/p/pub_t/assets/big" alt="">').join("");
    await expect(articleHtml(node, page(), asset, fetcher)).rejects.toBeInstanceOf(ExportTooLarge);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(btoa).not.toHaveBeenCalled();
  });

  it("downloads at most four images at a time", async () => {
    let open = 0;
    let most = 0;
    const fetcher = (async () => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open -= 1;
      return new Response(PNG, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const node = document.createElement("article");
    node.innerHTML = Array.from({ length: 12 }, (_, index) => `<img src="/p/pub_t/assets/${index}" alt="">`).join("");
    const out = document.createElement("div");
    out.innerHTML = await articleHtml(node, page(), asset, fetcher);
    expect(most).toBe(4);
    expect([...out.querySelectorAll("img")].every((image) => image.getAttribute("src")?.startsWith("data:image/png;base64,"))).toBe(true);
  });

  it("points child-page links back at the viewer and keeps fragment links", async () => {
    const node = document.createElement("article");
    node.innerHTML = '<a href="/a/art_CHILDCHILDCHILDCHILDCHIL">Child</a><a href="#later">Later</a><a href="//evil.example/x">x</a>';
    const out = document.createElement("div");
    out.innerHTML = await articleHtml(node, page(), asset, (async () => new Response(null, { status: 404 })) as unknown as typeof fetch, "https://pages.example");
    expect([...out.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "https://pages.example/a/art_CHILDCHILDCHILDCHILDCHIL",
      "#later",
      "//evil.example/x",
    ]);
  });

  it("leaves the page on screen untouched", async () => {
    const node = article();
    const before = node.outerHTML;
    await articleHtml(node, page(), asset, (async () => new Response(null, { status: 404 })) as unknown as typeof fetch);
    expect(node.outerHTML).toBe(before);
  });
});
