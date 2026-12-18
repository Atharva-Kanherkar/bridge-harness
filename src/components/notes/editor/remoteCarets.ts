// Other people's carets on a live page: a 2 px bar in their color with their
// name, their selection tinted, and in a block drawn as a figure (a drawing,
// math, an image, a database) a bar along the block's edge instead.

import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface RemoteCaret {
  personId: string;
  name: string;
  color: string;
  anchor: number;
  head: number;
  /** In a figure: `head` is the block's start. */
  opaque: boolean;
}

export const remoteCaretsKey = new PluginKey<DecorationSet>("remoteCarets");

/** Cloud names the color; anything but a hex color draws in the ring color. */
const safeColor = (color: string) => (/^#[0-9a-f]{3,8}$/i.test(color) ? color : "var(--color-ring)");

function caretElement(caret: RemoteCaret): HTMLElement {
  const bar = document.createElement("span");
  bar.className = "note-remote-caret";
  bar.style.setProperty("--peer", safeColor(caret.color));
  bar.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "note-remote-label";
  label.textContent = caret.name;
  bar.append(label);
  return bar;
}

export function remoteDecorations(doc: PmNode, carets: RemoteCaret[]): DecorationSet {
  const size = doc.content.size;
  const clamp = (pos: number) => Math.max(0, Math.min(pos, size));
  const list: Decoration[] = [];
  for (const caret of carets) {
    const head = clamp(caret.head);
    const color = safeColor(caret.color);
    if (caret.opaque) {
      const node = doc.nodeAt(head);
      if (node) list.push(Decoration.node(head, head + node.nodeSize, { class: "note-remote-block", style: `--peer: ${color}`, "data-peer": caret.name }));
      continue;
    }
    const from = Math.min(clamp(caret.anchor), head);
    const to = Math.max(clamp(caret.anchor), head);
    if (from < to) list.push(Decoration.inline(from, to, { class: "note-remote-selection", style: `--peer: ${color}` }));
    list.push(Decoration.widget(head, () => caretElement(caret), { key: `${caret.personId}:${caret.name}:${color}`, side: -1, ignoreSelection: true }));
  }
  return DecorationSet.create(doc, list);
}

/** Set with `tr.setMeta(remoteCaretsKey, carets)`; mapped through edits between. */
export const RemoteCarets = Extension.create({
  name: "remoteCarets",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: remoteCaretsKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => {
            const carets = tr.getMeta(remoteCaretsKey) as RemoteCaret[] | undefined;
            return carets ? remoteDecorations(tr.doc, carets) : set.map(tr.mapping, tr.doc);
          },
        },
        props: { decorations: state => remoteCaretsKey.getState(state) },
      }),
    ];
  },
});
