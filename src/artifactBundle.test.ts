import { describe, expect, it } from "vitest";
import vectors from "../testing/fixtures/html-block-ids.json";
import { appFenceBody, htmlBlockId, onlyHtmlBlock, splitBundlePieces, type BundlePiece } from "./artifactBundle";

function appPieces(pieces: BundlePiece[]): Extract<BundlePiece, { kind: "app" }>[] {
  return pieces.flatMap(piece => (piece.kind === "app" ? [piece] : piece.kind === "toggle" ? appPieces(piece.pieces) : []));
}

function htmlPieces(pieces: BundlePiece[]): Extract<BundlePiece, { kind: "html" }>[] {
  return pieces.flatMap(piece => (piece.kind === "html" ? [piece] : piece.kind === "toggle" ? htmlPieces(piece.pieces) : []));
}

describe("HTML block ids (shared with notes/publish.rs)", () => {
  for (const vector of vectors.cases) {
    it(vector.name, () => {
      const pieces = splitBundlePieces(vector.markdown, { interactive: true });
      expect(htmlPieces(pieces).map(piece => piece.blockId)).toEqual(vector.ids);
      if ("apps" in vector) expect(appPieces(pieces).map(piece => piece.blockId)).toEqual(vector.apps);
    });
  }

  it("keeps the block's HTML as written", () => {
    const [piece] = htmlPieces(splitBundlePieces("```html id=calc\n<button>+1</button>\n<script>1</script>\n```\n", { interactive: true }));
    expect(piece).toEqual({ kind: "html", blockId: "calc", html: "<button>+1</button>\n<script>1</script>" });
  });

  it("is the web-only notice, or Markdown, when the surface does not run blocks", () => {
    const markdown = "```html id=calc\n<b></b>\n```\n";
    expect(splitBundlePieces(markdown, { notices: true })).toEqual([{ kind: "notice", block: "html", blockId: "calc" }]);
    expect(splitBundlePieces(markdown, { notices: false })).toEqual([{ kind: "markdown", text: "```html id=calc\n<b></b>\n```\n" }]);
  });

  it("marks each id it hands out", () => {
    const used = new Set<string>();
    expect([htmlBlockId("html id=a", 1, used), htmlBlockId("html id=a", 2, used), htmlBlockId("html", 3, used)]).toEqual(["a", "html-2", "html-3"]);
    expect([...used]).toEqual(["a", "html-2", "html-3"]);
  });
});

describe("app blocks", () => {
  it("reads only an exact body, as notes/publish.rs does", () => {
    expect(appFenceBody('{"app":"triage"}')).toEqual({ appId: "triage", snapshot: false });
    expect(appFenceBody(' {"app":"triage","snapshot":true} ')).toEqual({ appId: "triage", snapshot: true });
    for (const body of ['{"app":"triage","cwd":"/x"}', "not json", '{"app":"Not Kebab"}', '{"app":"triage","snapshot":"yes"}', "[]", '{"app":""}']) expect(appFenceBody(body)).toBeNull();
  });

  it("is an app piece when blocks run, a notice on a surface that does not, and code when its body is not an app", () => {
    const markdown = '```app id=board\n{"app":"triage","snapshot":true}\n```\n\n```app\nnot json\n```\n';
    const pieces = splitBundlePieces(markdown, { interactive: true });
    expect(pieces[0]).toEqual({ kind: "app", blockId: "board", appId: "triage", snapshot: true });
    expect(pieces[1]?.kind === "markdown" && pieces[1].text.trim()).toBe("```app\nnot json\n```");
    expect(splitBundlePieces('```app\n{"app":"triage"}\n```\n', { notices: true })).toEqual([{ kind: "notice", block: "app", blockId: "app-1" }]);
  });
});

describe("a page that is one HTML block (A15)", () => {
  const only = (markdown: string) => onlyHtmlBlock(splitBundlePieces(markdown, { notices: false, interactive: true }));

  it("is that block, whatever blank lines are around it", () => {
    expect(only("\n\n```html id=calc\n<b></b>\n\n<i></i>\n```\n\n")).toEqual({ kind: "html", blockId: "calc", html: "<b></b>\n\n<i></i>" });
  });

  it.each([
    ["words before it", "Hello\n\n```html\n<b></b>\n```\n"],
    ["words after it", "```html\n<b></b>\n```\n\nBye\n"],
    ["a second block", "```html\n<b></b>\n```\n\n```html\n<i></i>\n```\n"],
    ["an app block", "```app\n{\"app\":\"issues\"}\n```\n"],
    ["the block in a toggle", "<details><summary>More</summary>\n\n```html\n<b></b>\n```\n\n</details>\n"],
    ["nothing", ""],
  ])("is not a page with %s", (_, markdown) => {
    expect(only(markdown)).toBeNull();
  });
});
