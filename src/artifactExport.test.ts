import { describe, expect, it } from "vitest";
import { HTML_POLICY } from "../shared/interactive/frame";
import { BLOCK_FRAME_CSP, ExportTooLarge, HTML_EXPORT_LIMIT, exportMarkdown, fileName, htmlDocument, sandboxFrame, type ExportBundle } from "./artifactExport";

const ORIGIN = "https://pages.test";

function bundle(markdown: string, databases: ExportBundle["databases"] = []): ExportBundle {
  return { title: "Plan", markdown, databases };
}

describe("exportMarkdown", () => {
  it("turns a database into a GFM table, escaping pipes and line breaks", () => {
    const md = exportMarkdown(
      bundle("# Plan\n\n<database block=\"db-1\">Tasks</database>\n", [
        {
          blockId: "db-1",
          title: "Tasks",
          columns: [{ id: "c1", name: "Owner | lead" }, { id: "c2", name: "Done" }, { id: "c3", name: "Tags" }],
          rows: [{ title: "Ship\nit", cells: { c1: "Ada|Cy", c2: true, c3: ["a", "b"] } }],
          truncated: true,
          totalRows: 40,
        },
      ]),
      ORIGIN,
    );
    expect(md).toContain("**Tasks**\n\n| Name | Owner \\| lead | Done | Tags |\n| --- | --- | --- | --- |\n| Ship it | Ada\\|Cy | Yes | a, b |");
    expect(md).toContain("Showing 1 of 40 rows.");
    expect(md).not.toContain("<database");
  });

  it("turns a page link into a web link and keeps image lines", () => {
    const md = exportMarkdown(bundle(`# Plan\n\n<page url="bridge://a/art_${"A".repeat(24)}">Q1 &amp; Q2</page>\n\n![Chart](assets/0123456789abcdef.png)`), ORIGIN);
    expect(md).toContain(`[Q1 & Q2](${ORIGIN}/a/art_${"A".repeat(24)})`);
    expect(md).toContain("![Chart](assets/0123456789abcdef.png)");
  });

  it("never touches lines inside a code fence", () => {
    const source = "# Plan\n\n```md\n<database block=\"db-1\">Tasks</database>\n```\n\n~~~~\n<page url=\"bridge://a/art_AAAAAAAAAAAAAAAAAAAAAAAA\">X</page>\n~~~~";
    expect(exportMarkdown(bundle(source), ORIGIN)).toBe(source);
  });

  it("adds the title as a heading only when the page has none", () => {
    expect(exportMarkdown(bundle("hello"), ORIGIN)).toBe("# Plan\n\nhello");
    expect(exportMarkdown(bundle("# Own heading\n\nhello"), ORIGIN)).toBe("# Own heading\n\nhello");
  });

  it("names a database the bundle does not carry, rather than dropping it", () => {
    expect(exportMarkdown(bundle('<database block="db-9">Gone</database>'), ORIGIN)).toBe("# Plan\n\n**Gone**");
  });
});

describe("sandboxFrame", () => {
  it("runs an app's view on an opaque origin under a policy that reaches nothing", () => {
    const frame = sandboxFrame({ kind: "app", html: "<script>fetch('https://evil.example')</script>" });
    expect(frame).toMatch(/^<iframe sandbox="allow-scripts" /);
    expect(frame).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-downloads|allow-forms/);
    const doc = document_(frame);
    expect(doc.indexOf(`content="${BLOCK_FRAME_CSP.replace(/'/g, "&#39;")}"`)).toBeGreaterThan(-1);
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<script>fetch"));
  });

  it("runs an HTML block under the policy, theme and height it has on the page (A15)", () => {
    const frame = sandboxFrame({ kind: "html", html: '<script src="https://cdnjs.cloudflare.com/x.js"></script>', height: 512.4 }, { theme: "dark", variables: { "--chart-1": "#5688cf" } });
    expect(frame).toMatch(/^<iframe sandbox="allow-scripts" /);
    expect(frame).toContain("color-scheme:dark;width:100%;height:513px;");
    const doc = document_(frame);
    expect(doc).toContain(`content="${HTML_POLICY}"`);
    expect(doc).toContain("--chart-1:#5688cf");
    // Nobody answers `window.bridge` in a file: it answers itself, before the block's own script.
    expect(doc.indexOf("value:null,rev:0")).toBeGreaterThan(-1);
    expect(doc.indexOf("value:null,rev:0")).toBeLessThan(doc.indexOf("cdnjs.cloudflare.com/x.js"));
    expect(sandboxFrame({ kind: "html", html: "", height: 40 })).toContain("height:320px;");
  });

  it("cannot be broken out of by quotes, ampersands or a closing iframe", () => {
    const frame = sandboxFrame({ kind: "html", html: `</iframe><script>alert(1)</script>" onload="alert(2)&amp;` });
    expect(frame.match(/<iframe/g)).toHaveLength(1);
    expect(frame.match(/<\/iframe>/g)).toHaveLength(1);
    expect(frame.endsWith("></iframe>")).toBe(true);
    expect(frame).not.toContain('" onload="');
    expect(document_(frame)).toContain(`</iframe><script>alert(1)</script>" onload="alert(2)&amp;`);
  });
});

/** The srcdoc as the browser reads it, attribute entities decoded. */
function document_(frame: string): string {
  const raw = frame.match(/srcdoc="([^"]*)"/)?.[1] ?? "";
  return raw.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

describe("htmlDocument", () => {
  it("escapes the title and keeps the CSS inside its element", () => {
    const html = htmlDocument({ title: "<b>x</b>", css: "a{} </style><script>alert(1)</script> <!-- x", body: "<p>hi</p>" });
    expect(html).toContain("<title>&lt;b&gt;x&lt;/b&gt;</title>");
    expect(html.match(/<\/style/gi)).toHaveLength(1);
    expect(html).not.toContain("<!--");
    expect(html).toContain("<p>hi</p>");
    expect(html).not.toContain('class="dark"');
    expect(htmlDocument({ title: "", css: "", body: "", dark: true })).toContain('<html lang="en" class="dark">');
  });

  it("refuses a file above 50 MiB", () => {
    expect(() => htmlDocument({ title: "big", css: "", body: "x".repeat(HTML_EXPORT_LIMIT) })).toThrow(ExportTooLarge);
    expect(() => htmlDocument({ title: "ok", css: "", body: "x".repeat(HTML_EXPORT_LIMIT - 2000) })).not.toThrow();
  });
});

describe("fileName", () => {
  it("strips path, reserved and control characters and caps the length", () => {
    expect(fileName(`a/b\\c:d*e?f"g<h>i|j\u0007k`, "md")).toBe("a b c d e f g h i j k.md");
    expect(fileName("  ..hidden  ", "html")).toBe("hidden.html");
    expect(fileName("", "md")).toBe("Untitled.md");
    expect(fileName("x".repeat(300), "html")).toBe(`${"x".repeat(100)}.html`);
  });
});
