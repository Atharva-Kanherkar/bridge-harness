import { describe, expect, it } from "vitest";
import vectors from "../testing/fixtures/html-block-ids.json";
import { htmlBlockId, splitBundlePieces, type BundlePiece } from "./artifactBundle";

function htmlPieces(pieces: BundlePiece[]): Extract<BundlePiece, { kind: "html" }>[] {
  return pieces.flatMap(piece => (piece.kind === "html" ? [piece] : piece.kind === "toggle" ? htmlPieces(piece.pieces) : []));
}

describe("HTML block ids (shared with notes/publish.rs)", () => {
  for (const vector of vectors.cases) {
    it(vector.name, () => {
      expect(htmlPieces(splitBundlePieces(vector.markdown, { interactive: true })).map(piece => piece.blockId)).toEqual(vector.ids);
    });
  }

  it("keeps the block's HTML as written", () => {
    const [piece] = htmlPieces(splitBundlePieces("```html id=calc\n<button>+1</button>\n<script>1</script>\n```\n", { interactive: true }));
    expect(piece).toEqual({ kind: "html", blockId: "calc", html: "<button>+1</button>\n<script>1</script>" });
  });

  it("is the web-only notice, or Markdown, when the surface does not run blocks", () => {
    const markdown = "```html id=calc\n<b></b>\n```\n";
    expect(splitBundlePieces(markdown, { notices: true })).toEqual([{ kind: "notice", block: "html" }]);
    expect(splitBundlePieces(markdown, { notices: false })).toEqual([{ kind: "markdown", text: "```html id=calc\n<b></b>\n```\n" }]);
  });

  it("marks each id it hands out", () => {
    const used = new Set<string>();
    expect([htmlBlockId("html id=a", 1, used), htmlBlockId("html id=a", 2, used), htmlBlockId("html", 3, used)]).toEqual(["a", "html-2", "html-3"]);
    expect([...used]).toEqual(["a", "html-2", "html-3"]);
  });
});
