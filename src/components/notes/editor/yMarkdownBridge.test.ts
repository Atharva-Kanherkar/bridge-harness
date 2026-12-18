// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { noteExtensions } from "./extensions";
import { installMinimalEscaping } from "./markdownText";
import { mapOffset, offsetOfPos, posOfOffset } from "./yMarkdownBridge";

const editors: Editor[] = [];
afterEach(() => { while (editors.length) editors.pop()?.destroy(); });

function open(markdown: string): Editor {
  const editor = new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
  installMinimalEscaping(editor);
  editors.push(editor);
  return editor;
}

/** Every caret position before a character of text, with that character. */
function textPositions(editor: Editor): { pos: number; char: string }[] {
  const out: { pos: number; char: string }[] = [];
  editor.state.doc.descendants((node, pos, parent) => {
    if (!node.isText || parent?.type.name === "codeBlock" && /excalidraw/.test(String(parent.attrs.language))) return;
    const text = node.text ?? "";
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0xdc00 && code <= 0xdfff) continue;
      out.push({ pos: pos + index, char: text[index] });
    }
  });
  return out;
}

describe("positions and Markdown offsets", () => {
  const pages = {
    headings: "# Plan\n\n## Risks\n\nShip it.",
    marks: "Some **bold**, *italic* and `code` words.",
    links: "Read [the guide](https://example.com/guide) first.",
    lists: "- one\n- two\n  - nested\n\n1. first\n2. second",
    tasks: "- [ ] open task\n- [x] done task",
    code: "Before\n\n```ts\nconst x = 1;\n```\n\nAfter",
    emoji: "Ship 😀 the beta 🚀 on Friday.",
    quote: "> quoted words\n\nplain",
  };

  for (const [name, markdown] of Object.entries(pages)) {
    it(`round-trips every caret position through ${name}`, () => {
      const editor = open(markdown);
      const positions = textPositions(editor);
      expect(positions.length).toBeGreaterThan(0);
      for (const { pos, char } of positions) {
        const spot = offsetOfPos(editor, pos, markdown);
        expect(spot.opaque, `${name} @${pos}`).toBe(false);
        expect(markdown.slice(spot.at, spot.at + char.length), `${name} @${pos}`).toBe(char);
        expect(posOfOffset(editor, spot.at, markdown), `${name} @${pos}`).toEqual({ at: pos, opaque: false });
      }
    });
  }

  it("counts offsets in the page's own bytes where it writes a block differently", () => {
    // The editor writes `**bold**`; the page keeps `__bold__` untouched.
    const markdown = "Keep __bold__ and _this_ as written.";
    const editor = open(markdown);
    for (const { pos, char } of textPositions(editor)) {
      const spot = offsetOfPos(editor, pos, markdown);
      expect(markdown[spot.at]).toBe(char);
      expect(posOfOffset(editor, spot.at, markdown).at).toBe(pos);
    }
  });

  it("maps a position in a drawing, an image or a formula to the block's start", () => {
    const markdown = "Intro\n\n```excalidraw\n{\"type\":\"excalidraw\",\"elements\":[]}\n```\n\n![chart](assets/a.png)\n\nOutro";
    const editor = open(markdown);
    let drawing = -1;
    let image = -1;
    editor.state.doc.forEach((node, offset) => {
      if (node.type.name === "codeBlock") drawing = offset;
      if (node.type.name === "image") image = offset;
    });
    expect(drawing).toBeGreaterThan(0);
    const inside = offsetOfPos(editor, drawing + 5, markdown);
    expect(inside).toEqual({ at: markdown.indexOf("```excalidraw"), opaque: true });
    expect(posOfOffset(editor, markdown.indexOf("elements"), markdown)).toEqual({ at: drawing, opaque: true });
    expect(offsetOfPos(editor, image, markdown)).toEqual({ at: markdown.indexOf("![chart]"), opaque: true });
    expect(posOfOffset(editor, markdown.indexOf("assets/a.png"), markdown)).toEqual({ at: image, opaque: true });
  });
});

describe("mapOffset", () => {
  it("keeps an offset on its character through changes around it", () => {
    const before = "alpha beta gamma";
    const at = before.indexOf("gamma");
    expect(mapOffset(before, "so alpha beta gamma", at)).toBe("so alpha beta gamma".indexOf("gamma"));
    expect(mapOffset(before, "alpha gamma", at)).toBe("alpha gamma".indexOf("gamma"));
    expect(mapOffset(before, "alpha beta gamma!", at)).toBe(at);
    expect(mapOffset(before, before, 4)).toBe(4);
  });

  it("puts an offset inside replaced text at the replacement's start and leaves it before an insert", () => {
    expect(mapOffset("alpha beta gamma", "alpha BETA gamma", 8)).toBe(6);
    expect(mapOffset("ab", "aXb", 1)).toBe(1);
    expect(mapOffset("😀 hi", "x😀 hi", 3)).toBe(4);
  });
});
