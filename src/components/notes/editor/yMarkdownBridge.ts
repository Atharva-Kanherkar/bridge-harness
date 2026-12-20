import type { Editor, JSONContent } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { diff } from "../../../notesDraft";
import { richFenceKind } from "../../Markdown";
import { isDrawingFence } from "./drawing";

const MARK = "";

export interface Spot {
  at: number;
  opaque: boolean;
}

interface Manager {
  parse: (markdown: string) => JSONContent;
  serialize: (doc: JSONContent) => string;
}

const manager = (editor: Editor) => editor.markdown as unknown as Manager;

const write = (editor: Editor, doc: PmNode) => manager(editor).serialize(doc.toJSON() as JSONContent).replace(/(^|\n)&nbsp;(?=\n|$)/g, "$1");

export function mapOffset(from: string, to: string, offset: number): number {
  if (from === to) return Math.min(offset, to.length);
  let delta = 0;
  for (const hunk of diff(from.split(""), to.split(""))) {
    if (offset < hunk.start || (offset === hunk.start && hunk.start === hunk.end)) break;
    if (offset < hunk.end) return Math.max(0, Math.min(hunk.start + delta, to.length));
    delta += hunk.tokens.length - (hunk.end - hunk.start);
  }
  return Math.max(0, Math.min(offset + delta, to.length));
}

export function isOpaque(node: PmNode): boolean {
  if (node.type.name === "codeBlock") {
    const lang = String(node.attrs.language ?? "");
    return isDrawingFence(lang) || !!richFenceKind(lang);
  }
  return node.isBlock && node.isAtom;
}

function opaqueStart(doc: PmNode, pos: number): number | null {
  const after = doc.nodeAt(pos);
  if (after && after.isBlock && isOpaque(after)) return pos;
  const resolved = doc.resolve(pos);
  for (let depth = resolved.depth; depth > 0; depth -= 1) {
    if (isOpaque(resolved.node(depth))) return resolved.before(depth);
  }
  return null;
}

export function offsetOfPos(editor: Editor, pos: number, markdown: string): Spot {
  const { doc } = editor.state;
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const figure = opaqueStart(doc, clamped);
  const at = figure ?? clamped;
  let marked: string;
  try {
    const after = doc.resolve(at).nodeAfter;
    const node = editor.state.schema.text(MARK, after?.isText ? after.marks : []);
    const tr = editor.state.tr;
    try { tr.insert(at, node); } catch { tr.insertText(MARK, at); }
    marked = write(editor, tr.doc);
  } catch {
    return { at: 0, opaque: figure !== null };
  }
  const index = marked.indexOf(MARK);
  if (index < 0) return { at: 0, opaque: figure !== null };
  const written = write(editor, doc);
  const plain = marked.slice(0, index) + marked.slice(index + MARK.length);
  const offset = plain === written ? index : mapOffset(plain, written, index);
  return { at: mapOffset(written, markdown, offset), opaque: figure !== null };
}

function findMark(doc: PmNode): number | null {
  let found: number | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.isText) {
      const index = node.text?.indexOf(MARK) ?? -1;
      if (index >= 0) { found = pos + index; return false; }
      if (node.marks.some(mark => JSON.stringify(mark.attrs).includes(MARK))) { found = pos + node.nodeSize; return false; }
      return false;
    }
    if (JSON.stringify(node.attrs).includes(MARK)) { found = pos; return false; }
    return true;
  });
  return found;
}

export function posOfOffset(editor: Editor, offset: number, markdown: string): Spot {
  const { doc, schema } = editor.state;
  const written = write(editor, doc);
  const target = mapOffset(markdown, written, Math.max(0, Math.min(offset, markdown.length)));
  let pos: number | null = null;
  try {
    const parsed = schema.nodeFromJSON(manager(editor).parse(written.slice(0, target) + MARK + written.slice(target)));
    pos = findMark(parsed);
  } catch {
    pos = null;
  }
  const clamped = Math.max(0, Math.min(pos ?? 0, doc.content.size));
  const figure = opaqueStart(doc, clamped);
  if (figure !== null) return { at: figure, opaque: true };
  const resolved = doc.resolve(clamped);
  return { at: resolved.parent.inlineContent ? clamped : Math.min(clamped + 1, doc.content.size), opaque: false };
}
