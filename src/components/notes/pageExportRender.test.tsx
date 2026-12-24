// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ExportTooLarge } from "../../artifactExport";
import { renderExportHtml, SLOW_DRAWING } from "./pageExportRender";

// A drawing whose code never arrives: the export must not print its placeholder.
vi.mock("./editor/drawingCanvas", () => new Promise(() => {}));

const PNG = "iVBORw0KGgo=";

describe("renderExportHtml", () => {
  it("draws the page as static HTML: images inline, HTML blocks sandboxed, no script", async () => {
    const html = await renderExportHtml({
      title: "Launch <plan>",
      markdown: [
        "Intro with <script>alert(1)</script> text.",
        "",
        "![chart](assets/0123456789abcdef.png)",
        "",
        "```html id=counter",
        "<button onclick=\"count++\">+1</button><script>let count = 0</script>",
        "```",
        "",
        "<page url=\"bridge://a/art_0123456789abcdefABCDEFgh\">Spec</page>",
      ].join("\n"),
      images: [{ shortHash: "0123456789abcdef", mime: "image/png", data: PNG }],
    });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("h1")?.textContent).toBe("Launch <plan>");
    expect(doc.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
    const frames = [...doc.querySelectorAll("iframe")];
    expect(frames).toHaveLength(1);
    expect(frames[0]!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frames[0]!.getAttribute("srcdoc")).toContain("count++");
    expect(doc.querySelectorAll("script")).toHaveLength(0);
    expect([...doc.querySelectorAll("*")].flatMap(node => [...node.attributes].map(attribute => attribute.name)).filter(name => name.startsWith("on"))).toEqual([]);
    expect(doc.querySelector("a")?.getAttribute("href")).toBe("bridge://a/art_0123456789abcdefABCDEFgh");
    expect(document.body.children).toHaveLength(0);
  });

  it("puts the page's images inside its HTML blocks, and counts them against the cap (A15)", async () => {
    const block = '```html\n<img src="assets/0123456789abcdef.png">\n```';
    const image = (data: string) => [{ shortHash: "0123456789abcdef", mime: "image/png", data }];
    const html = await renderExportHtml({ title: "T", markdown: block, images: image(PNG) });
    const frame = new DOMParser().parseFromString(html, "text/html").querySelector("iframe");
    expect(frame?.getAttribute("srcdoc")).toContain(`<img src="data:image/png;base64,${PNG}">`);
    // 9 MB at six blocks passes the 50 MB cap.
    await expect(renderExportHtml({ title: "T", markdown: Array.from({ length: 6 }, () => block).join("\n\n"), images: image("A".repeat(9 * 1024 * 1024)) })).rejects.toBeInstanceOf(ExportTooLarge);
    expect(document.body.children).toHaveLength(0);
  });

  it("draws a color theme as its sample, with nothing to press", async () => {
    const html = await renderExportHtml({ title: "Night", markdown: '```bridge-theme\n{"version":1,"name":"Night","appearance":"dark","colors":{"canvas":"#101418","text":"#f0f0f0"},"source":{"publisher":"Ana"}}\n```', images: [] });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector<HTMLElement>('[data-theme-half="dark"]')?.style.getPropertyValue("--background")).toBe("#101418");
    expect([doc.querySelector("[data-theme-credit]")?.textContent, doc.querySelector("button"), doc.body.textContent?.includes('"version"')]).toEqual(["By Ana", null, false]);
  });

  it("counts an image at every place it shows, and draws nothing past the cap", async () => {
    // About 700 KB once, about 70 MB at 100 places, toggles included.
    const data = "A".repeat(700_000);
    const line = "![x](assets/0123456789abcdef.png)";
    const markdown = [...Array.from({ length: 60 }, () => line), "<details><summary>More</summary>", "", ...Array.from({ length: 40 }, () => line), "", "</details>"].join("\n\n");
    const mounted = vi.spyOn(document.body, "append");
    await expect(renderExportHtml({ title: "T", markdown, images: [{ shortHash: "0123456789abcdef", mime: "image/png", data }] })).rejects.toBeInstanceOf(ExportTooLarge);
    expect(mounted).not.toHaveBeenCalled();
    await expect(renderExportHtml({ title: "T", markdown: line, images: [{ shortHash: "0123456789abcdef", mime: "image/png", data }] })).resolves.toContain("data:image/png");
  });

  it("fails, and can be tried again, when a drawing is still drawing at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const result = renderExportHtml({ title: "T", markdown: '```excalidraw\n{"type":"excalidraw","elements":[]}\n```', images: [] });
      const rejected = expect(result).rejects.toThrow(SLOW_DRAWING);
      await vi.advanceTimersByTimeAsync(8_100);
      await rejected;
      expect(document.body.children).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names an image it does not have instead of a broken picture", async () => {
    const html = await renderExportHtml({ title: "T", markdown: "![lost](assets/fedcba9876543210.png)", images: [] });
    expect(html).toContain("[Image unavailable: lost]");
    expect(html).not.toContain("<img");
  });
});
