// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderExportHtml } from "./pageExportRender";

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

  it("names an image it does not have instead of a broken picture", async () => {
    const html = await renderExportHtml({ title: "T", markdown: "![lost](assets/fedcba9876543210.png)", images: [] });
    expect(html).toContain("[Image unavailable: lost]");
    expect(html).not.toContain("<img");
  });
});
