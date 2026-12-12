import { describe, expect, it } from "vitest";
import { isBundle, splitPieces } from "./bundle";

const fence = (lang: string, body: string, marker = "```") => `${marker}${lang}\n${body}\n${marker}`;

describe("splitPieces", () => {
  it("splits every note-only block out of the Markdown, in order", () => {
    const markdown = [
      "# Plan",
      "",
      "> [!NOTE]",
      "> Ship it",
      "",
      fence("excalidraw", '{"type":"excalidraw","elements":[]}'),
      "![Chart](assets/0123456789abcdef.png)",
      '<database block="db-1">Tasks &amp; owners</database>',
      '<page url="bridge://a/art_ABCDEFGHIJKLMNOPQRSTUVWX">Next steps</page>',
      fence("html", "<script>alert(1)</script>"),
      fence("app", "{}"),
      fence("mermaid", "graph TD; A-->B"),
      "$$x^2$$",
    ].join("\n");
    expect(splitPieces(markdown)).toEqual([
      { kind: "markdown", text: "# Plan\n\n> [!NOTE]\n> Ship it\n" },
      { kind: "drawing", body: '{"type":"excalidraw","elements":[]}' },
      { kind: "image", alt: "Chart", shortHash: "0123456789abcdef" },
      { kind: "database", blockId: "db-1", title: "Tasks & owners" },
      { kind: "page", artifactId: "art_ABCDEFGHIJKLMNOPQRSTUVWX", title: "Next steps" },
      { kind: "notice", block: "html" },
      { kind: "notice", block: "app" },
      { kind: "markdown", text: `${fence("mermaid", "graph TD; A-->B")}\n$$x^2$$` },
    ]);
  });

  it("reads nested toggles, and never looks inside fenced code", () => {
    const markdown = [
      "<details><summary>Outer</summary>",
      "",
      "before",
      "<details>",
      "<summary>Inner</summary>",
      "deep",
      "</details>",
      fence("text", "</details>\n<database block=\"db-9\">x</database>", "````"),
      "</details>",
      "after",
    ].join("\n");
    expect(splitPieces(markdown)).toEqual([
      {
        kind: "toggle",
        summary: "Outer",
        pieces: [
          { kind: "markdown", text: "\nbefore" },
          { kind: "toggle", summary: "Inner", pieces: [{ kind: "markdown", text: "deep" }] },
          { kind: "markdown", text: fence("text", "</details>\n<database block=\"db-9\">x</database>", "````") },
        ],
      },
      { kind: "markdown", text: "after" },
    ]);
  });

  it("leaves an image that is not a page asset, and an unclosed fence, as Markdown", () => {
    expect(splitPieces("![x](https://example.org/a.png)")).toEqual([{ kind: "markdown", text: "![x](https://example.org/a.png)" }]);
    expect(splitPieces("```excalidraw\n{")).toEqual([{ kind: "drawing", body: "{" }]);
  });
});

describe("isBundle", () => {
  it("accepts schema 1 only", () => {
    const bundle = { schema: 1, title: "", markdown: "", features: [], databases: [], apps: [], images: [] };
    expect(isBundle(bundle)).toBe(true);
    expect(isBundle({ ...bundle, schema: 2 })).toBe(false);
    expect(isBundle(null)).toBe(false);
  });
});
