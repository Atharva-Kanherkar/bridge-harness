// @vitest-environment jsdom
// A15 slice 1: the editor writes HTML and other code blocks back as one
// block, whatever their body holds.
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { editorCodec } from "./codec";
import { noteExtensions } from "./extensions";
import { installMinimalEscaping } from "./markdownText";

const editors: Editor[] = [];
afterEach(() => { while (editors.length) editors.pop()?.destroy(); });

function codec() {
  const editor = new Editor({ extensions: noteExtensions(), content: "", contentType: "markdown" });
  installMinimalEscaping(editor);
  editors.push(editor);
  return { editor, codec: editorCodec(editor) };
}

const html = [
  "````html",
  "<p>How to fence code:</p>",
  "<pre>",
  "```js",
  "run()",
  "```",
  "</pre>",
  "",
  "<details><summary>More</summary>",
  "",
  "<p>Hidden</p>",
  "</details>",
  "````",
].join("\n");

describe("code blocks in the editor's Markdown", () => {
  it("keeps an HTML block holding triple backticks, blank lines and <details> as one block", () => {
    const { codec: blocks } = codec();
    expect(blocks.split(html)).toEqual([html]);
    const written = blocks.canon(html);
    expect(written).toBe(html);
    expect(blocks.split(written)).toEqual([written]);
  });

  it("survives an edit elsewhere on the page", () => {
    const { editor } = codec();
    editor.commands.setContent(`# Title\n\n${html}\n\nAfter.`, { contentType: "markdown" });
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " More.");
    const out = editor.getMarkdown();
    expect(out).toContain(html);
    expect(out).toContain("After. More.");
  });

  it("still writes a plain block with three backticks", () => {
    const { codec: blocks } = codec();
    expect(blocks.canon("```sh\nls -la\n```")).toBe("```sh\nls -la\n```");
  });
});
