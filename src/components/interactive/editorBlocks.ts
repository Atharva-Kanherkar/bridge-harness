// An interactive block's id in the notes editor (A9): the rule
// `splitBundlePieces` and `notes/publish.rs` use, over the editor's document
// instead of its Markdown. The code block's `language` is the fence's whole
// info string, so `id=` survives editing.

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { blockIdFor, blockKindOf } from "../../artifactBundle";

/** The id of the HTML or app code block at `at`, or null when there is none there. */
export function editorBlockId(doc: ProseMirrorNode, at: number): string | null {
  const used = new Set<string>();
  const positions = { html: 0, app: 0 };
  let found: string | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name !== "codeBlock") return true;
    const info = String(node.attrs.language ?? "");
    const kind = blockKindOf(info);
    if (!kind) return false;
    positions[kind] += 1;
    const id = blockIdFor(kind, info, positions[kind], used);
    if (pos === at) found = id;
    return false;
  });
  return found;
}

/** The id of the HTML code block at `at`, or null when there is none there. */
export function editorHtmlBlockId(doc: ProseMirrorNode, at: number): string | null {
  const node = doc.nodeAt(at);
  return node && blockKindOf(String(node.attrs.language ?? "")) === "html" ? editorBlockId(doc, at) : null;
}
