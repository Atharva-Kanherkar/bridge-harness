// An HTML block's id in the notes editor (A9): the rule `splitBundlePieces`
// and `notes/publish.rs` use, over the editor's document instead of its
// Markdown. The code block's `language` is the fence's whole info string, so
// `id=` survives editing.

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { htmlBlockId, isHtmlInfo } from "../../artifactBundle";

/** The id of the HTML code block at `at`, or null when there is none there. */
export function editorHtmlBlockId(doc: ProseMirrorNode, at: number): string | null {
  const used = new Set<string>();
  let position = 0;
  let found: string | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name !== "codeBlock") return true;
    const info = String(node.attrs.language ?? "");
    if (!isHtmlInfo(info)) return false;
    position += 1;
    const id = htmlBlockId(info, position, used);
    if (pos === at) found = id;
    return false;
  });
  return found;
}
