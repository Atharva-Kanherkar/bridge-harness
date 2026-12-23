// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import vectors from "../../../testing/fixtures/html-block-ids.json";
import { noteExtensions } from "../notes/editor/extensions";
import { editorBlockId, editorHtmlBlockId, editorHtmlBlockNumber } from "./editorBlocks";

/** Each HTML code block's id, as the notes editor names it, in page order. */
function editorIds(markdown: string): string[] {
  const editor = new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
  const ids: string[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const id = editorHtmlBlockId(editor.state.doc, pos);
    if (id) ids.push(id);
    return false;
  });
  editor.destroy();
  return ids;
}

/** Each app code block's id, in page order. */
function editorAppIds(markdown: string): string[] {
  const editor = new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
  const ids: string[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    if (String(node.attrs.language ?? "").split(/\s/)[0] === "app") ids.push(editorBlockId(editor.state.doc, pos) ?? "");
    return false;
  });
  editor.destroy();
  return ids;
}

describe("editorHtmlBlockId", () => {
  for (const vector of vectors.cases) {
    it(`matches the shared vectors: ${vector.name}`, () => {
      expect(editorIds(vector.markdown)).toEqual(vector.ids);
      if ("apps" in vector) expect(editorAppIds(vector.markdown)).toEqual(vector.apps);
    });
  }

  it("keeps the fence's id when the block's text is edited", () => {
    const editor = new Editor({ extensions: noteExtensions(), content: "```html id=calc\n<b>1</b>\n```\n", contentType: "markdown" });
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "codeBlock") at = pos;
      return node.type.name !== "codeBlock";
    });
    editor.chain().setTextSelection(at + 2).insertContent("x").run();
    expect(editorHtmlBlockId(editor.state.doc, at)).toBe("calc");
    expect(editor.getMarkdown()).toContain("```html id=calc");
    editor.destroy();
  });

  it("is null where there is no HTML block", () => {
    const editor = new Editor({ extensions: noteExtensions(), content: "Text\n\n```js\n1\n```\n", contentType: "markdown" });
    expect(editorHtmlBlockId(editor.state.doc, 0)).toBeNull();
    editor.destroy();
  });
});

describe("editorHtmlBlockNumber", () => {
  it("counts HTML blocks from 1 in page order, past apps and other code", () => {
    const markdown = "```html id=chart\n<p>a</p>\n```\n\n```js\n1\n```\n\n```app\n{\"app\":\"x\"}\n```\n\n```html\n<p>b</p>\n```\n";
    const editor = new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
    const numbers: (number | null)[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "codeBlock") numbers.push(editorHtmlBlockNumber(editor.state.doc, pos));
      return true;
    });
    editor.destroy();
    expect(numbers).toEqual([1, null, null, 2]);
  });
});
